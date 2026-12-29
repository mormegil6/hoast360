// npm test (node --test test/*.test.mjs)
// SegmentAudioFeed.destroy(): the decoder made for the feed goes with it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import SegmentAudioFeed from '../dependencies/SegmentAudioFeed.js';

globalThis.document = { addEventListener() {}, removeEventListener() {} };
const node = () => ({ gain: { value: 1 }, connect() {}, disconnect() {} });
const context = { currentTime: 0, sampleRate: 48000, state: 'running', createGain: node, addEventListener() {}, removeEventListener() {} };

test('destroying the feed destroys its decode backend, once', () => {
    let destroyed = 0;
    const feed = new SegmentAudioFeed({ context, getElement: () => null, decodeBackend: { destroy() { destroyed++; } } });
    feed.destroy();
    feed.destroy();
    assert.equal(destroyed, 1);
});

test('a feed without a backend (native decoding) can be destroyed', () => {
    const feed = new SegmentAudioFeed({ context, getElement: () => null });
    feed.destroy();
    assert.equal(feed.destroyed, true);
});
