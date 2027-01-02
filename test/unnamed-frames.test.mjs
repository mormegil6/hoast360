// npm test (node --test test/*.test.mjs)
// The frames Firefox shows without naming them (UnnamedFrames.js), on a model
// of its callback: run at the first refresh after each 40 ms update, it names
// the newest frame up to the next refresh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import UnnamedFrames from '../dependencies/UnnamedFrames.js';

// Plays `ms` of video, each frame beginning up to `jitter` ms early or late.
// Returns for each frame copied what its last copy shows (as the 360 view does
// it: a named frame is copied when it is on, any other when it is due).
function play({ fps, hz, ms = 4000, start = 5.3, every = 40, u = new UnnamedFrames(), from = 0, t0 = 1000, ms1 = false, jitter = 0 }) {
    const refresh = 1000 / hz, length = 1000 / fps, named = new Set(), copies = new Map();
    let seed = 7;
    const shift = Array.from({ length: Math.ceil(ms / length) + 9 }, () => ((seed = (seed * 16807) % 2147483647) / 2147483647 * 2 - 1) * jitter);
    const on = (t) => { let n = Math.floor((t - t0 - start) / length) + 1; while (n >= 0 && t < t0 + start + n * length + (shift[n] || 0)) n--; return from + n; };
    const copy = (n, media, t) => { if (!copies.has(n) || u.wanted(media, t)) { copies.set(n, on(t)); u.copied(media, t); } };
    let update = t0 + 11, last = -1, wait = null, uploads = 0;
    for (let t = t0; t < t0 + ms; t += refresh) {
        if (wait && t >= wait.at - 1) { copy(wait.n, wait.media, t); wait = null; }
        if (t >= update) {
            update += every;
            const now = on(t), next = on(t + refresh), n = Math.max(now, next), media = ms1 ? Math.round(n * 1000 / fps) / 1000 : n / fps;
            if (n > last && n >= 0) {
                u.name(media, n > now ? t + refresh : t, t, n + 7); named.add(n); last = n;
                if (n > now) wait = { n: n, media: media, at: t + refresh }; else copy(n, media, t);
            }
        }
        const f = u.due(t, t, refresh);
        if (f) { copy(Math.round(f.mediaTime * fps), f.mediaTime, t); uploads++; }
    }
    return { named, copies, shown: on(t0 + ms) - from, u, uploads };
}
// the first half second only learns the rate; the last frame is not over yet
const wrong = ({ copies, shown }, fps, from = 0, learn = 0.5) => [...copies].filter(([n, shows]) => n !== shows && n - from > fps * learn && n - from < shown - 1);

for (const [fps, hz] of [[24, 60], [25, 60], [25, 120], [29.97, 60], [30, 60], [30, 90], [30, 119.4], [50, 60], [50, 120], [59.94, 60], [60, 60], [60, 90], [60, 120]]) {
    test(`${fps} fps on a ${hz} Hz screen: every frame is named or found, and is the one shown`, () => {
        const p = play({ fps, hz });
        assert.deepEqual(wrong(p, fps), []);
        for (let n = Math.ceil(fps * 0.5); n < p.shown - 2; n++) assert.ok(p.copies.has(n), `frame ${n} is missing`);
    });
}

// RTMP carries whole milliseconds, and the DASH segments keep them
test('media times rounded to 1 ms do not hide the rate', () => {
    for (const fps of [25, 29.97, 30, 60]) {
        const p = play({ fps, hz: 120, ms1: true });
        assert.deepEqual(wrong(p, fps), []);
        for (let n = Math.ceil(fps * 0.5); n < p.shown - 2; n++) assert.ok(p.copies.has(n), `${fps} fps: frame ${n} is missing`);
    }
});

// On a OnePlus 5T the beginning of a frame wanders by some milliseconds. 60 Hz
// draws each frame of 30 fps twice, and one of the two is 8 ms inside it.
test('frames that begin up to 6 ms early or late are copied right', () => {
    for (let start = 0; start < 33; start += 1.5) assert.deepEqual(wrong(play({ fps: 30, hz: 60, jitter: 6, start, ms: 8000 }), 30, 0, 1), [], `start ${start}`);
});

// As on a OnePlus 5T just after play()
test('one frame of an odd length hides the rate for half a second, not longer', () => {
    const u = new UnnamedFrames();
    for (let i = 0; i < 5; i++) u.name(i / 30, 900 + i * 100 / 3, 900 + i * 100 / 3, i + 1);
    u.name(0.19, 1090, 1090, 6);
    const { named, copies, shown } = play({ fps: 30, hz: 60, u, from: 7, t0: 1130, ms: 2000 });
    assert.ok(named.size < shown - 8);
    for (let n = 7 + 20; n < 7 + shown - 2; n++) assert.ok(copies.has(n), `frame ${n} is missing`);
});

test('a browser that names every frame: no other is found', () => {
    const { named, copies } = play({ fps: 30, hz: 120, every: 1 });
    [...copies.keys()].forEach((n) => assert.ok(named.has(n), `frame ${n}`));
});

test('a video that stands still without a pause: three frames at most', () => {
    const { u } = play({ fps: 30, hz: 120 });
    const found = new Set();
    for (let t = 5000; t < 6000; t += 1000 / 120) { const f = u.due(t, t, 1000 / 120); if (f) { u.copied(f.mediaTime, t); found.add(Math.round(f.mediaTime * 30)); } }
    assert.ok(found.size <= 3, `${found.size} found`);
});

test('after a jump in the clip nothing is found until the rate is known again', () => {
    const { u } = play({ fps: 30, hz: 120 });
    u.name(40, 5010, 5010, 400);
    assert.equal(u.due(5060, 5060, 1000 / 120), null);
    const p = play({ fps: 30, hz: 120, u, from: 1200, t0: 5050 });
    assert.deepEqual(wrong(p, 30, 1200), []);
    assert.ok(p.copies.size > p.named.size + 10);
});

test('frames of changing length are left alone', () => {
    const u = new UnnamedFrames();
    let media = 0, n = 0;
    for (let i = 0; i < 40; i++) { media += i % 2 ? 0.02 : 0.05; n++; u.name(media, 1000 + media * 1000, 1000 + media * 1000, n); }
    assert.equal(u.due(1000 + media * 1000 + 45, 1000 + media * 1000 + 45, 1000 / 120), null);
});
