// The video frames Firefox shows without naming them.
//
// Firefox runs requestVideoFrameCallback only when its media decoder updates
// the playback position, every 40 ms (MediaDecoder::UpdateLogicalPositionInternal),
// so of a 30 fps video it names 25 frames a second (Mozilla bug 1935256). The
// others are on the element all the same. The frames it does name give the
// length of a frame and when each one begins, and with that the 360 view can
// copy the others while they are on.
//
// To be removed when that bug is fixed (TEMPORARY-FIXES.md). A browser that
// names every frame leaves nothing to do here.
//
// Times are page times in milliseconds, media times in seconds.

const KEEP = 12;                // named frames looked back at, about half a second
const ENOUGH = 6;
const SAME_MS = 2.5;            // media times may be rounded to 1 ms (RTMP), so lengths differ by up to 2
const STEP_MS = 100;            // a larger change of phase is a stall, not the callback's own delay
const MAX_AHEAD = 3;            // 40 ms at 60 fps; more in a row is a video that stands still

export default class UnnamedFrames {
    constructor() {
        this.clear();
    }

    // after a seek or a pause the frames begin at other times
    clear() {
        /** @type {{ media: number, presented: number, phase: number, length: number }[]} */
        this.named = [];
        this.last = 0;          // media time of the newest frame, named or not
        /** @type {{ mediaTime: number, expectedDisplayTime: number, until: number }|null} */
        this.before = null;     // on the element now, before a frame named ahead of its time
    }

    // The length of a frame in ms, or 0 while it is not known or not constant.
    _length() {
        const known = this.named.filter((f) => f.length > 0);
        if (known.length < ENOUGH) return 0;
        const lengths = known.map((f) => f.length);
        if (Math.max.apply(null, lengths) - Math.min.apply(null, lengths) > SAME_MS) return 0;
        const a = this.named[0], b = this.named[this.named.length - 1];
        return (b.media - a.media) * 1000 / (b.presented - a.presented);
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
        const phase = at - media * 1000;
        let last = this.named[this.named.length - 1];
        if (last && (media <= last.media || presented <= last.presented || Math.abs(phase - last.phase) > STEP_MS)) {
            this.clear();
            last = undefined;
        }
        const length = last ? (media - last.media) * 1000 / (presented - last.presented) : 0;
        this.named = this.named.concat({ media: media, presented: presented, phase: phase, length: length }).slice(-KEEP);
        const known = this._length(), ahead = at > now;
        this.before = null;
        if (known && ahead && media * 1000 - known > this.last * 1000 + known / 2)
            this.before = { mediaTime: media - known / 1000, expectedDisplayTime: now, until: at };
        // The video may fall behind by less than STEP_MS. This frame, or the one
        // after it, is then not on at a time it should have been by the phases
        // from before, and these are forgotten.
        const earliest = now - media * 1000 - (ahead ? 0 : known) - 1;
        if (known) this.named = this.named.filter((f) => f.phase >= earliest);
        // a frame taken for one after this was not on either
        this.last = media;
    }

    // The frame to copy in a drawing at page time `now`, or null. It is taken as
    // late as is safe: a callback may still name it, and after a delay of the
    // video or of its decoder it is on later than it should be. FrameRing.js
    // corrects the copy if the browser names the frame after all.
    /**
     * @param {number} now
     * @param {number} refresh ms between drawings
     * @returns {{ mediaTime: number, expectedDisplayTime: number }|null}
     */
    due(now, refresh) {
        const before = this.before;
        this.before = null;
        if (before && now < before.until - 1) return before;
        const length = this._length();
        if (!length) return null;
        // a callback comes at the frame's first refresh or later, never before
        const phase = Math.min.apply(null, this.named.map((f) => f.phase));
        const newest = this.named[this.named.length - 1].media;
        for (;;) {
            const media = this.last + length / 1000, at = phase + media * 1000;
            if (media - newest > (MAX_AHEAD + 0.5) * length / 1000) return null;
            // The phase is up to one refresh late, so one before the last
            // drawing in the frame's time. The clocks are rounded to 1 ms.
            if (now < Math.max(at, at + length - 2 * refresh) - 1) return null;
            this.last = media;
            if (now < at + length - refresh / 2) return { mediaTime: media, expectedDisplayTime: at };
            // its time has passed with no drawing in it: the one after, perhaps
        }
    }
}
