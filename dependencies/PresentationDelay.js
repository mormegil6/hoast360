// When what the page draws into the 360 view's canvas reaches the screen,
// measured on the device while it plays.
//
// requestVideoFrameCallback describes the video element's own path. The 360
// view takes another one: the frame is drawn into a WebGL canvas at the next
// animation frame, the canvas is composited with the page, and the result
// waits in the system's queue. How long that takes depends on the device and
// changes during playback (a OnePlus 5T: 58 to 93 ms from the draw to the
// light, in steps of one refresh), so no fixed value fits.
//
// Element Timing gives the missing time. An element with an elementtiming
// attribute that is first painted in an animation frame is reported with that
// frame's presentationTime (W3C Paint Timing; Chrome 145), and whatever the
// page drew into the canvas in the same animation frame is presented with it.
// On the OnePlus 5T a photodiode saw the canvas change 10.0 to 10.8 ms after
// that time on every one of 21 flashes, while the queue moved by 34 ms
// (studies/av-offset, ptop, 2026-12-30). The rest is the screen's own delay.
//
// In a cross-origin isolated page the time is exact; otherwise it is rounded
// up to 4 ms.
//
// The page draws at every refresh and gives the time its animation frame began;
// seconds() is what lies between that and the presentation. FrameRing.js uses
// it to draw the frame that is due when the drawing is seen.

const MARK_FIRST = 5;           // the first marks come close together, so that the picture soon goes by a measured value
const MARK_FIRST_MS = 100;
const MARK_MS = 500;            // afterwards two a second
const MARK_LOST_MS = 1000;      // no report by then (a hidden page paints nothing): mark again
const MAX_MS = 500;             // a longer delay is a stall, not the path
// Painting the mark can hold its own frame back by one refresh, and nothing
// shows an element without painting it: on a ZenFone 9 all 997 frames without a
// mark were on the screen 24 ms after their animation frame began, and those
// with one after 24 or 32 in about equal parts (2026-12-31, system traces). A
// mark never makes its frame earlier, so the least of the last few is taken.
// The path itself changes in steps of one refresh that last seconds (a OnePlus
// 5T: 49, 66 and 82 ms, some three times a minute), and the picture may follow
// each: it moves by a frame, the sound not at all. A mean over 12 s, as the
// sound would have needed, was 8 to 13 ms off on that phone and this is 3 to 6,
// replayed on the marks of 80 runs.
const NEAR_MARKS = 4;
const HOLD_MS = 3;              // smaller changes are the clock's, not a refresh
const NAME = 'hoast360-frame';

export default class PresentationDelay {
    static supported() {
        return typeof PerformanceObserver === 'function'
            && (PerformanceObserver.supportedEntryTypes || []).includes('element')
            && typeof PerformanceElementTiming === 'function'
            && 'presentationTime' in PerformanceElementTiming.prototype;
    }

    /** @param {HTMLElement} container the element the canvas is in, so that the mark is painted in fullscreen too */
    constructor(container) {
        this.container = container;
        /** @type {number[]} */
        this.near = [];         // the last few reports, in ms after the animation frame's start
        /** @type {number|null} */
        this.held = null;
        this.marks = 0;
        /** @type {{ id: string, el: HTMLElement, at: number, drawnAt: number }|null} */
        this.pending = null;
        this.lastMarkAt = -Infinity;
        this.observer = null;
        if (!PresentationDelay.supported()) return;
        this.observer = new PerformanceObserver((list) => {
            list.getEntries().forEach((e) => this._report(/** @type {any} */ (e)));
        });
        this.observer.observe({ type: 'element', buffered: false });
    }

    // Call in the animation frame that drew the canvas, with the time that
    // animation frame began.
    /** @param {number} drawnAt */
    frameDrawn(drawnAt) {
        if (!this.observer) return;
        const now = performance.now();
        if (this.pending) {
            if (now - this.pending.at < MARK_LOST_MS) return;
            this._removeMark();
        }
        if (now - this.lastMarkAt < (this.marks < MARK_FIRST ? MARK_FIRST_MS : MARK_MS)) return;
        // Text is reported once per element, so each mark is a new one. It lies
        // under the canvas, which covers it.
        const el = document.createElement('span'), id = NAME + '-' + (++this.marks);
        el.setAttribute('elementtiming', id);
        el.setAttribute('aria-hidden', 'true');
        el.style.cssText = 'position:absolute;left:50%;top:50%;font:10px sans-serif;color:#000;pointer-events:none;user-select:none';
        el.textContent = '.';
        this.container.insertBefore(el, this.container.firstChild);
        this.pending = { id: id, el: el, at: now, drawnAt: drawnAt };
        this.lastMarkAt = now;
    }

    /** @param {{ identifier: string, presentationTime: number|null }} entry */
    _report(entry) {
        const p = this.pending;
        if (!p || entry.identifier !== p.id) return;
        this._removeMark();
        if (!entry.presentationTime) return;
        const d = entry.presentationTime - p.drawnAt;
        if (!(d > 0 && d < MAX_MS)) return;
        this.near = this.near.concat(d).slice(-NEAR_MARKS);
        const least = Math.min.apply(null, this.near);
        if (this.held === null || Math.abs(least - this.held) > HOLD_MS) this.held = least;
    }

    _removeMark() {
        if (this.pending) this.pending.el.remove();
        this.pending = null;
    }

    // seconds from the animation frame's start to the presentation, or null while nothing has been measured
    seconds() {
        return this.held === null ? null : this.held / 1000;
    }

    dispose() {
        if (this.observer) this.observer.disconnect();
        this.observer = null;
        this._removeMark();
    }
}
