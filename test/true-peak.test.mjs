// npm test (node --test test/*.test.mjs)
// truePeak: the level of the waveform between the samples (ITU-R BS.1770-5 Annex 2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { truePeak } from '../dependencies/TruePeak.js';

const db = (x) => 20 * Math.log10(x);
const sine = (f, amp, phase, n = 4800) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin(2 * Math.PI * f * i / 48000 + phase));

test('a quarter-rate sine sampled off its crests reads 3 dB more than its samples', () => {
    // 12 kHz at 45 degrees: every sample is 0.707 of the crest
    const s = sine(12000, 1, Math.PI / 4);
    assert.ok(Math.abs(db(Math.max(...s.map(Math.abs))) + 3.01) < 0.01);
    assert.ok(Math.abs(db(truePeak(s))) < 0.3, `${db(truePeak(s))} dBTP`);
});

test('within the tolerance EBU Tech 3341 gives a meter, +0.2 to -0.4 dB, up to 12 kHz', () => {
    for (const f of [997, 3000, 6000, 8000, 12000])
        for (const ph of [0, 0.3, Math.PI / 4, 1.1]) {
            // faded at both ends: a sine switched on at once really does overshoot
            const s = sine(f, 0.5, ph).map((x, i, a) => x * Math.min(1, i / 480, (a.length - 1 - i) / 480));
            const e = db(truePeak(s)) - db(0.5);
            assert.ok(e < 0.2 && e > -0.4, `${f} Hz, phase ${ph}: ${e.toFixed(2)} dB off`);
        }
});

test('never below the largest sample, also at the ends of the buffer', () => {
    for (const at of [0, 5, 63, 64, 99]) {
        const s = new Float32Array(100); s[at] = -0.8;
        assert.ok(truePeak(s) >= Math.fround(0.8) - 1e-7);
    }
    assert.equal(truePeak(new Float32Array(64)), 0);
});

test('skipping quiet blocks changes nothing', () => {
    let seed = 1; const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647 * 2 - 1;
    const plain = (b) => { // every place, no skipping: one sample at a time
        let m = 0;
        for (let i = 0; i + 12 <= b.length; i++) m = Math.max(m, truePeak(b.subarray(i, i + 12)));
        return m;
    };
    for (let r = 0; r < 20; r++) {
        const s = Float32Array.from({ length: 1000 }, (_, i) => rnd() * (0.05 + 0.95 * ((i + 37 * r) % 400 < 20)));
        assert.equal(truePeak(s), plain(s));
        assert.equal(truePeak(s, 0.01), plain(s));
        assert.equal(truePeak(s, 5), 5);
    }
});
