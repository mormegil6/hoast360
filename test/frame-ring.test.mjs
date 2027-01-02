// npm test (node --test test/*.test.mjs)
// FrameRing: which stored video frame a drawing takes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import FrameRing, { LEAD_S } from '../dependencies/FrameRing.js';

const LEAD = LEAD_S * 1000;
// n frames at fps from media time m0, each on the element at page time t0 + its time
function fill(ring, n, fps, m0 = 0, t0 = 1000) {
    for (let i = 0; i < n; i++) ring.store(m0 + i / fps, t0 + i * 1000 / fps);
}
const drawn = (r) => (r.shown < 0 ? null : +r.slots[r.shown].media.toFixed(4));
const bySound = (r, media, now = 5000) => { r.shown = -1; r.pick(now, 16.7, { media, at: 0 }); return drawn(r); };
const byPage = (r, at, now = at) => { r.pick(now, 16.7, { media: null, at }); return drawn(r); };

// Plays a clip: frames come as the element shows them, drawings at every
// refresh, due by the sound LEAD_S behind with a jitter in ms. Returns how many
// refreshes each frame was drawn for, the largest error and the slots used.
function play({ fps, hz, s = 20, jitter = () => 0, path = 40, phase = 0, ppm = 0 }) {
    const r = new FrameRing(), T = 1000 / hz, holds = [], wrong = []; let next = 0, last = null, n = 0;
    for (let k = 0; k * T < s * 1000; k++) {
        const now = k * T;
        // a browser shows a frame, and gives its time, on a refresh
        while (next * 1000 / fps + phase <= now) { r.store(next / fps, now); next++; }
        const due = (now + path - phase - LEAD) * (1 + ppm * 1e-6) + jitter(k);
        r.pick(now, T, { media: due / 1000, at: 0 });
        if (now < 500) continue;
        const m = drawn(r); if (m === last) n++; else { if (last !== null) holds.push(n); last = m; n = 1; }
        wrong.push(due - m * 1000);
    }
    holds.shift();
    return { holds, min: Math.min(...wrong), max: Math.max(...wrong), slots: r.slots.length };
}
const uneven = (holds, even) => holds.filter((h) => !even.includes(h)).length;

test('no frame yet: nothing to draw', () => {
    const r = new FrameRing();
    assert.equal(r.pick(0, 16.7, { media: 1, at: 0 }), -1);
    assert.equal(r.hold(16), -1);
});

test('the last frame that has begun is drawn, the first when none has', () => {
    const r = new FrameRing(); fill(r, 4, 25);
    assert.equal(bySound(r, 0.05), 0.04);
    assert.equal(bySound(r, 0.08), 0.08);
    assert.equal(bySound(r, 0.079), 0.04);
    assert.equal(bySound(r, -1), 0);
    assert.equal(bySound(r, 9), 0.12);
});

for (const [fps, slots] of [[15, 3], [24, 5], [25, 5], [30000 / 1001, 5], [30, 5], [50, 8], [60, 9], [90, 9], [120, 9]])
    for (const hz of [60, 75, 90, 120, 144])
        test(`${fps.toFixed(2)} fps on ${hz} Hz: each frame in its time, in ${slots} textures at most`, () => {
            const shown = Math.min(fps, fps / Math.ceil(fps / 66.5)), T = 1000 / shown;
            for (const path of [20, 60, 105]) {
                const p = play({ fps, hz, path });
                assert.ok(p.slots <= slots, `${p.slots} slots`);
                assert.ok(p.min >= -3.2 && p.max <= Math.max(T, 1000 / hz) + 3.2, `path ${path}: due ${p.min.toFixed(1)} to ${p.max.toFixed(1)} ms into the frame drawn`);
            }
        });

for (const [fps, hz, even] of [[30, 60, [2]], [30, 120, [4]], [60, 120, [2]], [25, 60, [2, 3]], [24, 60, [2, 3]], [24, 120, [5]], [30, 90, [3]]])
    test(`${fps} fps on ${hz} Hz keeps its pace under a clock that jitters by 2.7 ms and drifts`, () => {
        let x = 7; const noise = () => { x = (x * 16807) % 2147483647; return (x / 2147483647 - 0.5) * 5.4; };
        // the edges of the frames drift through the refreshes, 1 ms every 2 s
        const p = play({ fps, hz, s: 60, jitter: noise, ppm: 500 });
        assert.ok(uneven(p.holds, even) <= 6, `${uneven(p.holds, even)} of ${p.holds.length} frames out of pace`);
    });

test('frames that come late and close together at the start take no textures of their own', () => {
    // media and page times of a ZenFone 9 opening a 7680x3840 clip, then every second frame in a burst
    const start = [[100, 9756], [200, 9789], [233, 9806], [300, 9881], [333, 9923], [367, 9939], [400, 9973], [433, 10006], [467, 10040], [500, 10073]];
    const r = new FrameRing(); start.forEach(([m, at]) => { r.pick(at, 8.3, { media: (m - LEAD + 40) / 1000, at: 0 }); r.store(m / 1000, at); });
    assert.equal(r.slots.length, 5);
    for (let i = 0; i < 12; i++) { const m = 533.3 + i * 33.3, at = 10300 + i * 8.3; r.pick(at, 8.3, { media: (m - LEAD + 40) / 1000, at: 0 }); r.store(m / 1000, at); }
    assert.equal(r.slots.length, 5);
    assert.equal(bySound(r, 0.82), 0.7997);                             // the oldest still due is there
});

test('paused: the picture stays, a late frame after the pause does not move it, and it plays on from there', () => {
    const r = new FrameRing(); fill(r, 5, 25);                       // 0 to 0.16 s, the last at 1160 ms
    assert.equal(byPage(r, 1165 - LEAD, 1165), 0.04);
    r.hold(16); r.store(0.2, 1200 + 16); r.hold(984);                // one second standing still
    assert.equal(drawn(r), 0.04);
    assert.equal(byPage(r, 1165 + 1000 + 40 - LEAD, 2205), 0.08);
});

test('a seek: the new place is shown at once, also while paused, in the textures there are', () => {
    const r = new FrameRing(); fill(r, 5, 30, 10); bySound(r, 10.05); const had = r.slots.length;
    r.clear(); assert.equal(r.hold(16), -1);
    r.store(50, 2000); r.hold(16);
    assert.equal(drawn(r), 50);
    r.store(50.0333, 2033); r.hold(16);
    assert.equal(drawn(r), 50.0333, 'the last frame of the way there');
    assert.equal(r.slots.length, had);
    r.clear(); r.store(3, 2100);
    assert.equal(byPage(r, 2110 - LEAD, 2110), 3);
});

test('a seek while paused: a last frame of the place left, then the new one right behind it', () => {
    const r = new FrameRing(); fill(r, 5, 30); byPage(r, 1100);
    r.clear(); r.store(0.1667, 2000, true); r.hold(8); r.hold(8);      // Chrome, 2 and 19 ms into the seek
    assert.ok(r.store(50, 2017) >= 0); r.hold(8);
    assert.equal(drawn(r), 50);
    r.store(50.0333, 2050);
    assert.deepEqual(r.order.map((s) => r.slots[s].media), [50, 50.0333]);      // nothing left of the old place
});

test('one frame early when the sound takes over: it stays, no step back; further off goes back', () => {
    const r = new FrameRing(); fill(r, 5, 30);
    r.pick(1100, 16.7, { media: 0.07, at: 0 }); assert.equal(drawn(r), 0.0667);
    r.pick(1117, 16.7, { media: 0.05, at: 0 }); assert.equal(drawn(r), 0.0667);
    r.pick(1133, 16.7, { media: 0.01, at: 0 }); assert.equal(drawn(r), 0);
});

test('a looping clip plays its last frames out before the first', () => {
    const r = new FrameRing(), seen = [];                            // a clip of 2 s at 25 fps, wrapping at page time 2000
    for (let now = 0, n = 0; now < 2600; now += 20) {
        while (n * 40 <= now) { r.store((n % 50) / 25, n * 40); n++; }
        if (now < 1600) continue;
        const at = now + 40 - LEAD, m = (at % 2000) / 1000;
        // the sound says what is due, except for 100 ms after the wrap
        r.pick(now, 20, { media: now >= 2000 && now < 2100 ? null : m, at });
        if (seen[seen.length - 1] !== drawn(r)) seen.push(drawn(r));
    }
    const from = seen.indexOf(1.8); assert.ok(from >= 0);
    assert.deepEqual(seen.slice(from, from + 9), [1.8, 1.84, 1.88, 1.92, 1.96, 0, 0.04, 0.08, 0.12]);
});

test('while the element plays the sound itself, the newest frame', () => {
    const r = new FrameRing(); fill(r, 5, 25);
    assert.equal(byPage(r, 1165), 0.16);
});

// Frames Firefox does not name are worked out (UnnamedFrames.js) and may be wrong.
test('a frame that was worked out and is named after all is copied again into its slot', () => {
    const r = new FrameRing(); fill(r, 3, 30);
    const slot = r.store(3 / 30, 1100, false, true);
    assert.equal(r.store(3 / 30 + 0.0004, 1104), slot);
    assert.deepEqual(r.order.map((s) => r.slots[s].found), [false, false, false, false]);
    assert.equal(r.store(3 / 30 + 0.0004, 1104), -1, 'named twice: nothing to do');
});

test('a named frame throws out later ones that were worked out', () => {
    const r = new FrameRing(); fill(r, 3, 30);
    r.store(3 / 30, 1100, false, true); r.store(4 / 30, 1133, false, true);
    const slot = r.store(3 / 30, 1140);
    assert.deepEqual(r.order.map((s) => Math.round(r.slots[s].media * 30)), [0, 1, 2, 3]);
    assert.equal(r.order[3], slot);
});
