import test from 'node:test';
import assert from 'node:assert/strict';
import { markOpenGopKeyframes } from '../dependencies/OpenGopKeyframes.js';

const u32 = (...v) => v.flatMap(x => [x >>> 24, (x >>> 16) & 255, (x >>> 8) & 255, x & 255]);
const box = (type, ...body) => { const b = body.flat(); return [...u32(b.length + 8), ...[...type].map(c => c.charCodeAt(0)), ...b]; };
const tag = s => [...s].map(c => c.charCodeAt(0));
const sbgp = (type, ...entries) => box('sbgp', u32(0), tag(type), u32(entries.length), u32(...entries.flat()));
// as GPAC writes it: data offset, first-sample flags, then size and composition offset per sample
const trunFirst = (first, n, offset = 641) => box('trun', u32(0xa05, n, offset, first), u32(...Array(n * 2).fill(7)));
const trunNone = n => box('trun', u32(0xa01, n, 641), u32(...Array(n * 2).fill(7)));
const trunEach = flags => box('trun', u32(0x701, flags.length, 641), u32(...flags.flatMap(f => [512, 7, f])));
const segment = (...traf) => new Uint8Array([...box('styp', tag('msdh')), ...box('moof', box('mfhd', u32(0, 1)), box('traf', box('tfhd', u32(0x20000, 1)), ...traf)), ...box('mdat', u32(1, 2, 3))]).buffer;
const same = (a, b) => assert.deepEqual(new Uint8Array(a), new Uint8Array(b));
const KEY3 = 0x02010000, DELTA = 0x01010000, KEY1 = 0x02000000;

test('the key frame of an open GOP gets the sync flag, and nothing else changes', () => {
    const traf = f => [sbgp('rap ', [1, 1], [59, 0]), trunFirst(f, 60)];
    const s = segment(...traf(KEY3));
    assert.equal(markOpenGopKeyframes(s), s);
    same(s, segment(...traf(KEY1)));
});

test('a second run changes nothing more', () => {
    for (const trun of [trunFirst(KEY3, 60), trunNone(60)]) {
        const once = markOpenGopKeyframes(segment(sbgp('rap ', [1, 1], [59, 0]), trun)), copy = once.slice(0);
        assert.equal(markOpenGopKeyframes(once), once);
        same(once, copy);
    }
});

test('with flags per sample, every key frame in the group is marked', () => {
    const s = segment(sbgp('rap ', [1, 1], [2, 0], [1, 1], [1, 0]), trunEach([KEY3, DELTA, DELTA, KEY3, DELTA]));
    markOpenGopKeyframes(s);
    same(s, segment(sbgp('rap ', [1, 1], [2, 0], [1, 1], [1, 0]), trunEach([KEY1, DELTA, DELTA, KEY1, DELTA])));
});

test('the group runs on over several truns', () => {
    const s = segment(sbgp('rap ', [2, 0], [1, 1], [1, 0]), trunEach([KEY1, DELTA]), trunEach([KEY3, DELTA]));
    markOpenGopKeyframes(s);
    same(s, segment(sbgp('rap ', [2, 0], [1, 1], [1, 0]), trunEach([KEY1, DELTA]), trunEach([KEY1, DELTA])));
});

test('a fragment without flags of its own gets them for the first sample, and still points at its data', () => {
    const s = segment(sbgp('rap ', [1, 1], [59, 0]), trunNone(60)), before = s.slice(0);
    const out = markOpenGopKeyframes(s);
    same(s, before); // a copy is returned
    same(out, segment(sbgp('rap ', [1, 1], [59, 0]), trunFirst(KEY1, 60, 645)));
});

test('two such fragments in one segment are both changed', () => {
    const one = trun => [...new Uint8Array(segment(sbgp('rap ', [1, 1], [3, 0]), trun))];
    const join = (...a) => new Uint8Array(a.flat()).buffer;
    same(markOpenGopKeyframes(join(one(trunNone(4)), one(trunNone(4)))), join(one(trunFirst(KEY1, 4, 645)), one(trunFirst(KEY1, 4, 645))));
});

test('no rap group, another group, or samples outside it: untouched', () => {
    for (const traf of [[trunFirst(DELTA, 4)], [sbgp('roll', [1, 1]), trunFirst(KEY3, 4)], [sbgp('rap ', [4, 0]), trunFirst(KEY3, 4)], [sbgp('rap '), trunFirst(KEY3, 4)], [trunNone(4)]]) {
        const s = segment(...traf), before = s.slice(0);
        assert.equal(markOpenGopKeyframes(s), s);
        same(s, before);
    }
});

test('cut off or damaged bytes end quietly or throw a RangeError, never a wrong mark', () => {
    for (const trun of [trunFirst(KEY3, 60), trunNone(60)]) {
        const whole = new Uint8Array(segment(sbgp('rap ', [1, 1], [59, 0]), trun));
        for (let n = 0; n < whole.length; n += 3) {
            const s = whole.slice(0, n).buffer;
            try { markOpenGopKeyframes(s); } catch (e) { assert.ok(e instanceof RangeError, String(e)); }
        }
    }
});
