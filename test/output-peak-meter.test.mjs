// npm test (node --test test/*.test.mjs)
// OutputPeakMeter: every sample is measured, by a worker that has only its own
// source text, and by the page itself where there is no worker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { OutputPeakMeter, WORKER_SOURCE } from '../dependencies/OutputPeakMeter.js';
import { truePeak } from '../dependencies/TruePeak.js';

const RATE = 48000;

// A context whose analysers show the last fftSize samples of the given ears.
function graph(ears) {
    const ctx = {
        currentTime: 0, sampleRate: RATE,
        createChannelSplitter: () => ({ connect(a, i) { a.ear = ears[i]; } }),
        createAnalyser: () => ({
            getFloatTimeDomainData(buf) {
                const end = Math.round(ctx.currentTime * RATE);
                for (let k = 0; k < buf.length; k++) buf[k] = this.ear[end - buf.length + k] || 0;
            }
        })
    };
    return { ctx, node: { connect() {} } };
}

// A worker that knows nothing but its source, and answers when told to.
function fakeWorker() {
    const self = { postMessage: (m) => out.push(m) }, out = [], inbox = [];
    vm.runInNewContext(WORKER_SOURCE(), { self });
    const w = {
        sent: [], ended: false,
        postMessage(d) { w.sent.push(d[0].length); inbox.push(d); },
        terminate() { w.ended = true; },
        answer() {
            while (inbox.length) self.onmessage({ data: inbox.shift() });
            while (out.length) w.onmessage({ data: out.shift() });
        }
    };
    return w;
}

const quiet = (n) => Float32Array.from({ length: n }, (_, i) => 0.1 * Math.sin(i * 0.3));

test('a click anywhere, in either ear, is reported once, one read later', () => {
    for (const [ear, at] of [[0, 11990], [1, 12010], [0, 23999], [1, 30000]]) {
        const ears = [quiet(RATE), quiet(RATE)];
        ears[ear][at] = 0.875;
        const { ctx, node } = graph(ears), w = fakeWorker(), m = new OutputPeakMeter(ctx, node, () => w);
        const seen = [];
        for (let t = 1; t <= 4; t++) { ctx.currentTime = t / 4; seen.push(m.read()); w.answer(); }
        seen.push(m.read());
        const first = 1 + Math.floor(at / 12000);
        assert.ok(seen[first] >= 0.875, `sample ${at}: ${seen}`);
        assert.ok(seen.slice(0, first).every((p) => p < 0.2), `sample ${at}: ${seen}`);
    }
});

test('only the new sound goes to the worker, with the overlap', () => {
    const { ctx, node } = graph([quiet(RATE), quiet(RATE)]), w = fakeWorker(), m = new OutputPeakMeter(ctx, node, () => w);
    ctx.currentTime = 0.25; m.read(); w.answer();
    ctx.currentTime = 0.5; m.read(); w.answer();
    m.read(); // the clock has not moved: nothing to measure
    assert.deepEqual(w.sent, [12000 + 4096, 12000 + 4096]);
});

test('a slow worker is not given a queue, and the sound it missed is measured later', () => {
    const ears = [quiet(RATE), quiet(RATE)]; ears[0][30000] = 0.875; // in the third read
    const { ctx, node } = graph(ears), w = fakeWorker(), m = new OutputPeakMeter(ctx, node, () => w);
    for (const t of [0.25, 0.5, 0.75]) { ctx.currentTime = t; m.read(); }
    assert.equal(w.sent.length, 2);
    w.answer(); m.read(); w.answer();
    assert.ok(m.read() >= 0.875);
});

test('without a worker, or when it fails, the page measures at once', () => {
    const ears = [quiet(RATE), quiet(RATE)]; ears[1][5000] = 0.8; ears[1][20000] = 0.875;
    const a = graph(ears), none = new OutputPeakMeter(a.ctx, a.node, () => { throw new Error('refused'); });
    a.ctx.currentTime = 0.25;
    assert.equal(none.read(), truePeak(ears[1].slice(0, 12000)));
    const b = graph(ears), w = fakeWorker(), failed = new OutputPeakMeter(b.ctx, b.node, () => w);
    b.ctx.currentTime = 0.25; failed.read(); w.onerror();
    assert.ok(w.ended);
    b.ctx.currentTime = 0.5;
    assert.ok(failed.read() >= 0.875);
});

test('closing ends the worker', () => {
    const { ctx, node } = graph([quiet(10), quiet(10)]), w = fakeWorker(), m = new OutputPeakMeter(ctx, node, () => w);
    m.close();
    assert.ok(w.ended);
});
