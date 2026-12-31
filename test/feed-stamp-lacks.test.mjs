// npm test (node --test test/*.test.mjs)
// SegmentAudioFeed._heardAt: what the speakers play now, from an output
// timestamp that leaves out the way to them (Safari, WebKit bug 332977) and
// from one that does not, also when the output changes during playback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import SegmentAudioFeed from '../dependencies/SegmentAudioFeed.js';

globalThis.document = globalThis.document || { addEventListener() {}, removeEventListener() {} };
const node = () => ({ gain: { value: 1 }, connect() {}, disconnect() {} });

// Reads what is heard now, every 16 ms; the output changes from one latency to
// the other after 2 s. Returns the errors in ms before the change and after it.
function listen({ complete, from, to }) {
    const now0 = performance.now, context = { currentTime: 0, sampleRate: 48000, state: 'running', outputLatency: from, createGain: node, addEventListener() {}, removeEventListener() {} };
    let t = 1000;
    context.getOutputTimestamp = () => { const q = Math.floor(t * 48 / 128) * 128 / 48; return { contextTime: q / 1000 - (complete ? context.outputLatency : 0), performanceTime: q }; };
    const feed = new SegmentAudioFeed({ context, getElement: () => null, graphLatencyS: 0.006 }), before = [], after = [];
    feed.outputLatency = from + 0.006;       // read again only every tenth pump
    performance.now = () => t;
    try {
        for (; t < 5000; t += 16) {
            context.currentTime = t / 1000;
            if (t >= 3000) context.outputLatency = to;
            const err = (feed._heardAt(t) - (t / 1000 - context.outputLatency - 0.006)) * 1000;
            if (t < 3000) before.push(err); else after.push(err);
        }
    } finally { performance.now = now0; feed.destroy(); }
    return { before, after };
}
const worst = (a) => Math.max(...a.map(Math.abs));

for (const [name, complete] of [['a complete timestamp (Chrome)', true], ['one without the output latency (Safari)', false]])
    for (const [from, to] of [[0.16, 0.01], [0.01, 0.16]])
        test(`${name}: the sound heard, over a change of output from ${from * 1000} to ${to * 1000} ms`, () => {
            const { before, after } = listen({ complete, from, to });
            assert.ok(worst(before.slice(15)) < 0.1, `before ${worst(before.slice(15)).toFixed(1)} ms off`);
            assert.ok(worst(after) < 0.1, `after ${worst(after).toFixed(1)} ms off`);
        });
