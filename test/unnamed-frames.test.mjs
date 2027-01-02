// npm test (node --test test/*.test.mjs)
// The frames Firefox shows without naming them (UnnamedFrames.js), on a model
// of its callback: run at the first refresh after each 40 ms update, it names
// the newest frame up to the next refresh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import UnnamedFrames from '../dependencies/UnnamedFrames.js';

// Plays `ms` of video. Returns what was named, what was found, and for each
// one found the frame the element showed at that moment.
function play({ fps, hz, ms = 4000, start = 5.3, every = 40, u = new UnnamedFrames(), from = 0, t0 = 1000, ms1 = false }) {
    const refresh = 1000 / hz, length = 1000 / fps, named = new Set(), found = [];
    const on = (t) => from + Math.floor((t - t0 - start) / length);
    let update = t0 + 11, last = -1;
    for (let t = t0; t < t0 + ms; t += refresh) {
        if (t >= update) {
            update += every;
            const now = on(t), next = on(t + refresh), n = Math.max(now, next);
            if (n > last && n >= 0) { u.name(ms1 ? Math.round(n * 1000 / fps) / 1000 : n / fps, n > now ? t + refresh : t, t, n + 7); named.add(n); last = n; }
        }
        const f = u.due(t, refresh);
        if (f) found.push({ frame: Math.round(f.mediaTime * fps), shows: on(t), at: t });
    }
    return { named, found, shown: on(t0 + ms) - from, u };
}

for (const [fps, hz] of [[24, 60], [25, 60], [25, 120], [29.97, 60], [30, 60], [30, 90], [30, 119.4], [50, 60], [50, 120], [59.94, 60], [60, 60], [60, 90], [60, 120]]) {
    test(`${fps} fps on a ${hz} Hz screen: every frame is named or found, and is the one shown`, () => {
        const { named, found, shown } = play({ fps, hz });
        found.forEach((f) => assert.equal(f.frame, f.shows, `at ${f.at}`));
        const all = new Set([...named, ...found.map((f) => f.frame)]);
        // the first half second only learns the rate
        for (let n = Math.ceil(fps * 0.5); n < shown - 2; n++) assert.ok(all.has(n), `frame ${n} is missing`);
    });
}

// RTMP carries whole milliseconds, and the DASH segments keep them
test('media times rounded to 1 ms do not hide the rate', () => {
    for (const fps of [25, 29.97, 30, 60]) {
        const { named, found, shown } = play({ fps, hz: 120, ms1: true });
        found.forEach((f) => assert.equal(f.frame, f.shows));
        const all = new Set([...named, ...found.map((f) => f.frame)]);
        for (let n = Math.ceil(fps * 0.5); n < shown - 2; n++) assert.ok(all.has(n), `${fps} fps: frame ${n} is missing`);
    }
});

test('a browser that names every frame: nothing is found', () => {
    assert.equal(play({ fps: 30, hz: 120, every: 1 }).found.length, 0);
});

test('a video that stands still without a pause: three frames at most', () => {
    const { u } = play({ fps: 30, hz: 120 });
    let n = 0;
    for (let t = 5000; t < 6000; t += 1000 / 120) if (u.due(t, 1000 / 120)) n++;
    assert.ok(n <= 3, `${n} found`);
});

test('after a jump in the clip nothing is found until the rate is known again', () => {
    const { u } = play({ fps: 30, hz: 120 });
    u.name(40, 5010, 5010, 400);
    assert.equal(u.due(5060, 1000 / 120), null);
    const { found } = play({ fps: 30, hz: 120, u, from: 1200, t0: 5050 });
    found.forEach((f) => assert.equal(f.frame, f.shows));
    assert.ok(found.length > 10);
});

test('frames of changing length are left alone', () => {
    const u = new UnnamedFrames();
    let media = 0, n = 0;
    for (let i = 0; i < 40; i++) { media += i % 2 ? 0.02 : 0.05; n++; u.name(media, 1000 + media * 1000, 1000 + media * 1000, n); }
    assert.equal(u.due(1000 + media * 1000 + 45, 1000 / 120), null);
});
