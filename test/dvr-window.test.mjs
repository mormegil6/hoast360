// npm test (node --test test/*.test.mjs)
// dvrStartDelta: how much later the sound starts than the picture at the start of a live manifest's window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dvrStartDelta, firstPlayIsLate, FIRST_PLAY_SLACK_S } from '../dependencies/DvrWindow.js';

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

test('first Play: a page that waited is late, one that did not is left alone', () => {
    const w = { start: 0, end: 120 };
    assert.equal(firstPlayIsLate(w, 30, 90), false);
    assert.equal(firstPlayIsLate(w, 30, 90 - FIRST_PLAY_SLACK_S), false);
    assert.equal(firstPlayIsLate(w, 30, 80), true);
});

test('first Play: a show younger than the live delay starts at its beginning', () => {
    assert.equal(firstPlayIsLate({ start: 0, end: 12 }, 30, 0), false);
    // the window has moved on past the position
    assert.equal(firstPlayIsLate({ start: 100, end: 120 }, 30, 50), true);
});

test('first Play: never moves a page back, nor without a window or a delay', () => {
    assert.equal(firstPlayIsLate({ start: 0, end: 120 }, 30, 110), false);
    assert.equal(firstPlayIsLate(null, 30, 10), false);
    assert.equal(firstPlayIsLate({ start: 0, end: NaN }, 30, 10), false);
    assert.equal(firstPlayIsLate({ start: 0, end: 120 }, NaN, 10), false);
    assert.equal(firstPlayIsLate({ start: 0, end: 120 }, 30, NaN), false);
});
