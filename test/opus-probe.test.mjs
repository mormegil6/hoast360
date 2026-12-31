// The Opus probe answers for a browser that cannot decode, and leaves no
// unhandled rejection behind: decodeAudioData calls the error callback AND
// rejects the promise it returns.
import test from 'node:test';
import assert from 'node:assert/strict';
import { probeOpusSupport } from '../dependencies/OpusProbe.js';

// decode(bytes) -> true/false; promise: whether decodeAudioData returns one
const browser = (decode, promise) => {
    globalThis.window = {
        OfflineAudioContext: class {
            decodeAudioData(buf, ok, bad) {
                const good = decode(buf.byteLength), e = new Error('Decoding failed');
                queueMicrotask(() => (good ? ok({}) : bad(e)));
                if (promise) return good ? Promise.resolve({}) : Promise.reject(e);
            }
        }
    };
};
const probe = async () => {
    const unhandled = [], on = (e) => unhandled.push(e);
    process.on('unhandledRejection', on);
    const r = await probeOpusSupport();
    await new Promise((done) => setTimeout(done, 20));
    process.off('unhandledRejection', on);
    return { diagnosis: r.diagnosis, unhandled: unhandled.length };
};

test('no Opus at all: said so, no unhandled rejection', async () => {
    browser(() => false, true);
    assert.deepEqual(await probe(), { diagnosis: 'no-opus', unhandled: 0 });
});
test('stereo only: said so, no unhandled rejection', async () => {
    browser((bytes) => bytes < 20000, true);
    assert.deepEqual(await probe(), { diagnosis: 'multichannel-only-failure', unhandled: 0 });
});
test('a browser whose decodeAudioData returns no promise', async () => {
    browser(() => false, false);
    assert.deepEqual(await probe(), { diagnosis: 'no-opus', unhandled: 0 });
    browser(() => true, false);
    assert.deepEqual(await probe(), { diagnosis: 'ok', unhandled: 0 });
});
