// Which of the last video frames the 360 view draws.
//
// The browser shows a frame in the 360 view's canvas when the page draws it and
// some time later, and that time depends on the phone and changes during
// playback (PresentationDelay.js). The sound is scheduled up to 12 s ahead and
// cannot follow such changes without audible corrections; a drawing can, since
// it chooses its frame anew at every refresh. So the sound leads: it is held a
// fixed LEAD_S behind the video element, the decoded frames wait here, and each
// drawing takes the one that belongs to the sound heard when that drawing
// reaches the screen.
//
// This is only the bookkeeping. The textures and the clocks are the plugin's
// (videojs-xr/plugin.js). Times are page times in milliseconds, media times in
// seconds.

// Longer than the longest path from a decoded frame to the light measured so
// far (about 105 ms, a OnePlus 5T), so that the frame is there when it is due.
export const LEAD_S = 0.120;
// The slots follow from the frame rate: five at 25 and 30 fps, nine at 60. More
// are never made, since each holds a whole picture (29 MB at 3840x1920). Above
// 66 fps the frames closer together than this are left out, so that nine still
// reach back LEAD_S. By media time: the page times fall on the screen's
// refreshes, and 60 fps on a 90 Hz screen come 11 and 22 ms apart in turn.
const MAX_SLOTS = 9;
const MIN_APART_MS = LEAD_S * 1000 / (MAX_SLOTS - 1) - 0.5;
// How far a frame may be from its due time for the sake of an even pace. The
// clocks a page can read jitter by up to 3 ms (Safari's by one block of 128
// samples), and at a frame's edge that alone would give frames one and three
// refreshes in turn, for seconds. A browser's own video element trades the same
// way (Chromium's VideoRendererAlgorithm, there by up to half a frame).
const PACE_MS = 3;

export default class FrameRing {
    constructor() {
        /** @type {{ media: number, at: number, found?: boolean }[]} */
        this.slots = [];
        /** @type {number[]} */
        this.order = [];        // the slots holding a frame, in the order they came
        this.shown = -1;        // the slot drawn last, -1 while there is none
        this.shownAt = 0;       // page time of its first drawing
        this.landing = true;    // nothing drawn yet of what plays now
        this.passing = false;   // the newest frame may still be of the place left
    }

    // the viewer has gone elsewhere: the frames waiting are not shown any more
    clear() {
        this.order = [];
        this.shown = -1;
        this.landing = true;
        this.passing = false;
    }

    newest() {
        return this.order.length ? this.slots[this.order[this.order.length - 1]] : null;
    }

    // Takes a new frame: its media time and the page time the element shows it
    // at. Returns the slot to copy the picture into, or -1 to leave it out. One
    // that was worked out may come again, for a better copy.
    // One that comes while the element is still seeking may be the last of the
    // place left (Chrome delivers it 2 ms into the seek), and nothing in it says
    // so for certain: it is kept until the next one comes, and no longer.
    /**
     * @param {number} media
     * @param {number} at
     * @param {boolean} [seeking]
     * @param {boolean} [found] not named by the browser but worked out (UnnamedFrames.js)
     */
    store(media, at, seeking, found) {
        if (this.passing) this.order.pop();
        this.passing = !!seeking && this.landing;
        if (!found) {
            const slot = this._correct(media, at);
            if (slot >= 0) return slot;
        }
        const last = this.newest();
        if (found && last && Math.abs(last.media - media) < 1) {
            if (Math.abs(last.media - media) * 1000 < MIN_APART_MS) return this.order[this.order.length - 1];
            if (media < last.media) return -1;
        }
        if (last && Math.abs(media - last.media) * 1000 < MIN_APART_MS) return -1;
        const slot = this._free(media, at);
        if (slot < 0) return -1;
        this.slots[slot] = { media: media, at: at, found: !!found };
        this.order.push(slot);
        return slot;
    }

    // The browser names a frame. Later ones that were worked out were not on
    // yet, so their pictures are wrong. The frame itself, if it was worked out,
    // may have been copied too early: returns its slot, to be copied again, or -1.
    /**
     * @param {number} media
     * @param {number} at
     */
    _correct(media, at) {
        for (let last = this.newest(); last && last.found && Math.abs(last.media - media) < 1; last = this.newest()) {
            if (Math.abs(last.media - media) * 1000 < MIN_APART_MS) {
                last.media = media;
                last.at = at;
                last.found = false;
                return this.order[this.order.length - 1];
            }
            if (last.media < media) break;
            this.order.pop();
        }
        return -1;
    }

    // An unused slot, or the oldest frame's once the one after it is on for
    // everything still due, or a new one; -1 while there is none to give. The
    // media times say when that is: frames that come late, as when a clip opens,
    // come close together in page time, and by that alone each would get a slot
    // that is never needed again. Where a clip loops the media time starts again
    // and the page times say it.
    /**
     * @param {number} media
     * @param {number} at
     */
    _free(media, at) {
        for (let i = 0; i < this.slots.length; i++) if (this.order.indexOf(i) < 0) return i;
        const full = this.order.length >= MAX_SLOTS;
        const second = this.order.length > 1 ? this.slots[this.order[1]] : null;
        const over = second && (media - second.media >= LEAD_S - 1e-6 || at - second.at >= LEAD_S * 1000);
        // the frame on the screen stays, also when a last one comes after a pause
        if (this.order[0] !== this.shown && (full || over)) return /** @type {number} */ (this.order.shift());
        return full ? -1 : this.slots.length;
    }

    // The element stands still (paused, waiting for data) for ms: so do the
    // frames waiting. Returns the slot to go on drawing: the one before, or the
    // newest after a seek.
    /** @param {number} ms */
    hold(ms) {
        this.slots.forEach((s) => { s.at += ms; });
        this.shownAt += ms;
        if (this.order.length && (this.landing || this.shown < 0)) this.shown = this.order[this.order.length - 1];
        return this.shown;
    }

    // The slot to draw, or -1 while there is no frame. By media time where the
    // sound says which is due, else by page time, LEAD_S behind the element or
    // not at all.
    /**
     * @param {number} now page time of the drawing
     * @param {number} refresh ms between drawings
     * @param {{ media?: number|null, at: number }} due
     */
    pick(now, refresh, due) {
        if (!this.order.length) return -1;
        const bySound = due.media !== undefined && due.media !== null;
        const x = bySound ? /** @type {number} */ (due.media) * 1000 : due.at;
        const begins = (slot) => (bySound ? this.slots[slot].media * 1000 : this.slots[slot].at);
        // the last one that has begun, or the first to begin
        let slot = this.order.reduce((a, b) => (begins(b) < begins(a) ? b : a));
        this.order.forEach((s) => { if (begins(s) <= x + 0.1 && begins(s) >= begins(slot)) slot = s; });
        const i = this.order.indexOf(this.shown), next = i < 0 ? undefined : this.order[i + 1];
        // One frame early, as when the sound takes over from the page's time:
        // it stays until its time has come. A step back would be seen.
        if (i > 0 && slot === this.order[i - 1]) slot = this.shown;
        if (next !== undefined && (slot === this.shown || slot === next)) {
            // it or the one after it: whichever keeps the pace, within PACE_MS
            // the frame's own length; page times jitter by a refresh, and only
            // they go on where a clip loops
            const own = (this.slots[next].media - this.slots[this.shown].media) * 1000;
            const length = own > 0 ? own : this.slots[next].at - this.slots[this.shown].at;
            const over = now - this.shownAt + refresh / 2 > length;
            const slack = Math.min(PACE_MS, refresh / 3);
            slot = x >= begins(next) + (over ? -slack : slack) ? next : this.shown;
        }
        if (slot !== this.shown) this.shownAt = now;
        this.shown = slot;
        this.landing = false;
        return slot;
    }
}
