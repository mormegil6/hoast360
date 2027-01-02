// The video frames Firefox shows without naming them.
//
// Firefox runs requestVideoFrameCallback only when its media decoder updates
// the playback position, every 40 ms (MediaDecoder::UpdateLogicalPositionInternal),
// so of a 30 fps video it names 25 frames a second (Mozilla bug 1935256). The
// others are on the element all the same. The frames it does name give the
// length of a frame and when each one begins, and with that the 360 view can
// copy the others while they are on.
//
// The element changes its picture when its own clock says so, between two
// refreshes of the screen, and that moment wanders by some milliseconds
// (EDGE_MS). A copy made close to it may hold the frame before or after. So a
// frame copied near its beginning or end is copied again at the next drawing,
// if that one is further inside the frame's time. Where many frames last for
// one drawing only, as at 60 fps on a 60 or 90 Hz screen, there is no second
// chance, and the frames are taken one after another.
//
// To be removed when that bug is fixed (TEMPORARY-FIXES.md).
//
// Times are page times in milliseconds, media times in seconds.

const KEEP = 96;                // named frames looked back at for their beginning, about four seconds
const RATE_KEEP = 12;           // and for their length, which can be odd just after play(): half a second
const ENOUGH = 6;
const SAME_MS = 2.5;            // media times may be rounded to 1 ms (RTMP), so lengths differ by up to 2
const STEP_MS = 100;            // a larger change of phase is a stall
const EDGE_MS = 8;              // measured on a OnePlus 5T, 3300 numbered frames
const TWICE = 1.75;             // refreshes a frame must last to be copied again
const MAX_AHEAD = 3.5;          // in frames, 40 ms at 60 fps; more in a row is a video that stands still

export default class UnnamedFrames {
    constructor() {
        this.clear();
    }

    // after a seek or a pause the frames begin at other times
    clear() {
        /** @type {{ media: number, presented: number, after: number, by: number, length: number }[]} */
        this.named = [];
        this.until = 0;         // the newest named frame is on from this page time
        /** @type {{ media: number, inside: number }[]} */
        this.copies = [];       // the last frames copied, and how far inside their time
        this.once = false;      // a frame lasts for one drawing only
    }

    // The length of a frame in ms, or 0 while it is not known or not constant.
    _length() {
        const recent = this.named.slice(-RATE_KEEP), known = recent.filter((f) => f.length > 0);
        if (known.length < ENOUGH) return 0;
        const lengths = known.map((f) => f.length);
        if (Math.max.apply(null, lengths) - Math.min.apply(null, lengths) > SAME_MS) return 0;
        const a = recent[0], b = recent[recent.length - 1];
        return (b.media - a.media) * 1000 / (b.presented - a.presented);
    }

    // Page time minus media time at a frame's beginning. Every named frame had
    // begun by one time and not before another: the middle of what all allow,
    // and how far off that may be.
    /** @param {number} length */
    _phase(length) {
        const by = Math.min.apply(null, this.named.map((f) => f.by));
        const after = Math.max.apply(null, this.named.map((f) => Math.max(f.after, f.by - length)));
        return { at: (by + after) / 2, off: Math.abs(by - after) / 2 + EDGE_MS };
    }

    // How far inside a frame's time `now` is.
    /**
     * @param {number} media
     * @param {number} now
     * @param {number} length
     */
    _inside(media, now, length) {
        const since = now - this._phase(length).at - media * 1000;
        return Math.min(since, length - since);
    }

    /**
     * @param {number} media
     * @param {number} length
     */
    _copy(media, length) {
        return this.copies.filter((c) => Math.abs(c.media - media) * 1000 < length / 2)[0];
    }

    // The browser names a frame: its media time, the page time it is on at, the
    // time of the callback's refresh and the count of frames shown so far. A
    // frame that is on only at the next refresh (at > now) is not on yet.
    /**
     * @param {number} media
     * @param {number} at
     * @param {number} now
     * @param {number} presented
     */
    name(media, at, now, presented) {
        const by = at - media * 1000, after = at > now ? now - media * 1000 : -Infinity;
        let last = this.named[this.named.length - 1];
        if (last && (media <= last.media || presented <= last.presented || Math.abs(by - last.by) > STEP_MS)) {
            this.clear();
            last = undefined;
        }
        const length = last ? (media - last.media) * 1000 / (presented - last.presented) : 0;
        this.named = this.named.concat({ media: media, presented: presented, after: after, by: by, length: length }).slice(-KEEP);
        this.until = at;
        // one copied as a later frame was not that one
        this.copies = this.copies.filter((c) => c.media < media + 0.002);
        const known = this._length();
        if (!known) return;
        // The video may fall behind, or catch up, by less than STEP_MS. What
        // the frames before say about the phase is then past.
        const from = Math.max(after, by - known);
        this.named = this.named.filter((f) => f.by >= from - EDGE_MS && Math.max(f.after, f.by - known) <= by + EDGE_MS);
    }

    // The frame on the element at page time `now`, in the drawing of the refresh
    // at `drawn`, if a copy of it is wanted, else null. FrameRing.js corrects the
    // copy if the browser names the frame after all.
    /**
     * @param {number} now
     * @param {number} drawn
     * @param {number} refresh ms between drawings
     * @returns {{ mediaTime: number, expectedDisplayTime: number }|null}
     */
    due(now, drawn, refresh) {
        const length = this._length();
        if (!length) return null;
        this.once = length < TWICE * refresh;
        const newest = this.named[this.named.length - 1].media * 1000, phase = this._phase(length).at;
        // the browser has said whether the newest named one is on yet
        const ahead = drawn < this.until - 1;
        if (this.once && !ahead) return this._next(drawn, refresh, length);
        const n = ahead ? -1 : Math.max(Math.floor((now - phase - newest) / length), 0);
        const media = (newest + n * length) / 1000;
        if (n > MAX_AHEAD || (this.once ? this._copy(media, length) : !this.wanted(media, now))) return null;
        return { mediaTime: media, expectedDisplayTime: phase + media * 1000 };
    }

    // The frame after the last one copied or named, once its time has come.
    /**
     * @param {number} drawn
     * @param {number} refresh
     * @param {number} length
     */
    _next(drawn, refresh, length) {
        const newest = this.named[this.named.length - 1].media;
        // a callback comes at the frame's first refresh or later, never before
        const phase = Math.min.apply(null, this.named.slice(-RATE_KEEP).map((f) => f.by));
        let media = this.copies.reduce((a, c) => Math.max(a, c.media), newest);
        for (;;) {
            media += length / 1000;
            const at = phase + media * 1000;
            if (media - newest > MAX_AHEAD * length / 1000 || drawn < at - 1) return null;
            if (drawn < at + length - refresh / 2) return { mediaTime: media, expectedDisplayTime: at };
            // its time has passed with no drawing in it: the one after, perhaps
        }
    }

    // Whether to copy a frame at page time `now`: there is no copy of it, or one
    // made near its beginning or end, and this one would be further inside.
    /**
     * @param {number} media
     * @param {number} now
     */
    wanted(media, now) {
        const length = this._length();
        if (!length || this.once) return true;
        const copy = this._copy(media, length);
        return !copy || (copy.inside < this._phase(length).off && this._inside(media, now, length) > copy.inside);
    }

    // A frame has been copied at page time `now`.
    /**
     * @param {number} media
     * @param {number} now
     */
    copied(media, now) {
        const length = this._length();
        if (!length) return;
        this.copies = this.copies.filter((c) => Math.abs(c.media - media) * 1000 >= length / 2)
            .concat({ media: media, inside: this._inside(media, now, length) }).slice(-4);
    }
}
