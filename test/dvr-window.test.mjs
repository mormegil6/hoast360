// npm test (node --test test/*.test.mjs)
// dvrStartDelta: how much later the sound starts than the picture at the start of a live manifest's window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dvrStartDelta } from '../dependencies/DvrWindow.js';

const set = (mime, timescale, t, pto) => `<AdaptationSet mimeType="${mime}/mp4"><SegmentTemplate timescale="${timescale}"` +
    (pto === undefined ? '' : ` presentationTimeOffset="${pto}"`) + '><SegmentTimeline>' +
    (t === null ? '' : `<S t="${t}" d="${2 * timescale}" r="5"/>`) + '</SegmentTimeline></SegmentTemplate></AdaptationSet>';
const mpd = (type, ...periods) => `<MPD type="${type}">` + periods.map((p, i) => `<Period id="p${i}">${p.join('')}</Period>`).join('') + '</MPD>';

test('one Period, the sound window starts 100 s after the picture window', () => {
    // a 3 s GOP against 2 s sound under a window counted in segments
    assert.equal(dvrStartDelta(mpd('dynamic', [set('video', 90000, 90000 * 50), set('audio', 48000, 48000 * 150)])), 100);
});

test('of two sound tracks the later start counts', () => {
    const m = mpd('dynamic', [set('video', 90000, 0), set('audio', 48000, 48000 * 2), set('audio', 44100, 44100 * 4)]);
    assert.equal(dvrStartDelta(m), 4);
});

test('sound that starts with or before the picture gives zero or less', () => {
    assert.equal(dvrStartDelta(mpd('dynamic', [set('video', 90000, 90000 * 10), set('audio', 48000, 48000 * 10)])), 0);
    assert.ok(dvrStartDelta(mpd('dynamic', [set('video', 90000, 6030), set('audio', 48000, 0)])) < 0);
});

test('a presentationTimeOffset is taken off each track', () => {
    const m = mpd('dynamic', [set('video', 90000, 90000 * 110, 90000 * 100), set('audio', 48000, 48000 * 12, 0)]);
    assert.equal(dvrStartDelta(m), 2);
});

test('only the first Period is read: timelines of two Periods share no origin', () => {
    // the first Period has only sound left in the window, the second starts near zero
    const m = mpd('dynamic', [set('video', 90000, null), set('audio', 48000, 48000 * 186)], [set('video', 90000, 0), set('audio', 48000, 0)]);
    assert.equal(dvrStartDelta(m), null);
    const n = mpd('dynamic', [set('video', 90000, 90000 * 180), set('audio', 48000, 48000 * 182)], [set('video', 90000, 0), set('audio', 48000, 0)]);
    assert.equal(dvrStartDelta(n), 2);
});

test('no answer for a static manifest, one without Periods, or no manifest', () => {
    assert.equal(dvrStartDelta(mpd('static', [set('video', 90000, 0), set('audio', 48000, 48000 * 4)])), null);
    assert.equal(dvrStartDelta('<MPD type="dynamic"></MPD>'), null);
    assert.equal(dvrStartDelta(undefined), null);
});
