// npm test (node --test test/*.test.mjs)
// SegmentAudioFeed._endNodes(): a stopped source stays connected until its
// ended event. WebKit never frees one that is disconnected before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import SegmentAudioFeed from '../dependencies/SegmentAudioFeed.js';

globalThis.document = { addEventListener() {}, removeEventListener() {} };
const gain = () => ({ gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {}, off: 0, disconnect() { this.off++; } });
const setup = () => {
    const context = { currentTime: 10, sampleRate: 48000, state: 'running', createGain: gain, addEventListener() {}, removeEventListener() {} };
    const feed = new SegmentAudioFeed({ context, getElement: () => null });
    const nodes = [12, 14].map(end => ({ src: { onended: null, stops: [], stop(t) { this.stops.push(t); } }, gain: gain(), ctxStart: end - 2, endCtx: end }));
    feed.nodes = nodes.slice();
    const bus = feed.runBus = gain();
    return { feed, nodes, bus };
};

test('a flush stops the nodes and disconnects each on its ended event, the bus after the last', async () => {
    const { feed, nodes, bus } = setup();
    feed._flush(0.01);
    assert.deepEqual(nodes.map(n => n.src.stops.length), [1, 1]);
    assert.equal(feed.nodes.length, 0);
    await new Promise(r => setTimeout(r, 120));   // the clock of the context stood still meanwhile
    assert.deepEqual([nodes[0].gain.off, nodes[1].gain.off, bus.off], [0, 0, 0]);
    nodes[1].src.onended();
    assert.deepEqual([nodes[0].gain.off, nodes[1].gain.off, bus.off], [0, 1, 0]);
    nodes[0].src.onended();
    assert.deepEqual([nodes[0].gain.off, nodes[1].gain.off, bus.off], [1, 1, 1]);
    feed.destroy();   // its timers would keep the test run open
});

test('a flush without nodes lets the bus go at once', () => {
    const { feed, bus } = setup();
    feed.nodes = [];
    feed._flush(0.01);
    assert.equal(bus.off, 1);
    feed.destroy();
});

test('destroy() keeps the feed connected until the last node has ended', () => {
    const { feed, nodes } = setup();
    feed.destroy();
    assert.equal(feed.feedBus.off, 0);
    nodes.forEach(n => n.src.onended());
    assert.equal(feed.feedBus.off, 1);
});

test('destroy() without nodes disconnects the feed at once', () => {
    const { feed } = setup();
    feed.nodes = [];
    feed.destroy();
    assert.equal(feed.feedBus.off, 1);
});
