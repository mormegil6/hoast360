// npm test (node --test test/*.test.mjs)
// PresentationDelay: how long a frame drawn into the canvas takes to the screen,
// against a stand-in for the browser's Element Timing.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import PresentationDelay from '../dependencies/PresentationDelay.js';

const saved = {}; let now, observer, box;
class Observer {
    static supportedEntryTypes = ['element'];
    constructor(cb) { this.cb = cb; observer = this; }
    observe(o) { this.options = o; }
    disconnect() { this.off = true; }
}
class Timing { get presentationTime() { return 0; } }
const report = (el, presentationTime) => observer.cb({ getEntries: () => [{ identifier: el.attrs.elementtiming, presentationTime }] });
const stub = { PerformanceObserver: Observer, PerformanceElementTiming: Timing, performance: { now: () => now },
    document: { createElement: () => ({ attrs: {}, style: {}, setAttribute(k, v) { this.attrs[k] = v; }, remove() { box.children = box.children.filter(c => c !== this); } }) } };

beforeEach(() => {
    now = 1000; observer = null;
    box = { children: [], get firstChild() { return this.children[0] || null; }, insertBefore(el) { this.children.unshift(el); } };
    for (const k in stub) { saved[k] = Object.getOwnPropertyDescriptor(globalThis, k); Object.defineProperty(globalThis, k, { value: stub[k], configurable: true, writable: true }); }
});
afterEach(() => { for (const k in stub) if (saved[k]) Object.defineProperty(globalThis, k, saved[k]); else delete globalThis[k]; });

// one frame drawn and, if it was marked, reported delay ms after its animation frame began
function frame(d, delay) {
    const at = now + 5; d.frameDrawn(at);
    const el = box.children[0]; if (el && delay !== undefined) report(el, at + delay);
    return el;
}

test('nothing is known until a marked frame has been reported', () => {
    const d = new PresentationDelay(box);
    assert.equal(d.seconds(), null);
    assert.ok(frame(d), 'the first frame is marked');
    assert.equal(d.seconds(), null);
    report(box.children[0], now + 5 + 50);
    assert.equal(d.seconds(), 0.05);
    assert.equal(box.children.length, 0, 'the mark is taken off the page');
});

test('five marks close together, then two a second', () => {
    const d = new PresentationDelay(box); let marks = 0;
    for (let t = 0; t < 10000; t += 1000 / 30) { now = 1000 + t; if (frame(d, 50)) marks++; }
    assert.ok(marks >= 21 && marks <= 25, `${marks} marks in 10 s`);
});

test('a lasting step of the path is followed within four marks, and one late frame is left out', () => {
    const d = new PresentationDelay(box); const mark = v => { now += 510; frame(d, v); return d.seconds(); };
    for (let i = 0; i < 24; i++) mark(50);
    assert.equal(mark(200), 0.05);
    let n = 0; while (mark(67) < 0.067) n++;
    assert.ok(n <= 4, `${n} marks`);
    assert.equal(mark(49), 0.049, 'an earlier presentation counts at once');
});

test('a jitter below a refresh hands out one value', () => {
    const d = new PresentationDelay(box); const seen = new Set();
    for (let i = 0; i < 60; i++) { now += 510; frame(d, 65 + (i * 7 % 3) / 2); seen.add(d.seconds()); }
    assert.equal(seen.size, 1);
});

test('a mark that is never reported is replaced after a second, and its late report ignored', () => {
    const d = new PresentationDelay(box); const lost = frame(d);
    now += 500; frame(d); assert.equal(box.children[0], lost);
    now += 600; const next = frame(d); assert.notEqual(next, lost); assert.equal(box.children.length, 1);
    report(lost, now + 300); assert.equal(d.seconds(), null);
});

test('no presentation time, and a stall, count for nothing', () => {
    const d = new PresentationDelay(box); const el = frame(d); report(el, null); assert.equal(d.seconds(), null);
    now += 1100; frame(d, 900); assert.equal(d.seconds(), null);
});

test('a browser without presentationTime gets no marks and no value', () => {
    globalThis.PerformanceElementTiming = class {};
    const d = new PresentationDelay(box); assert.equal(frame(d), undefined); assert.equal(d.seconds(), null); d.dispose();
});

test('dispose takes the mark away and stops the observer', () => {
    const d = new PresentationDelay(box); frame(d); const o = observer; d.dispose();
    assert.equal(box.children.length, 0); assert.ok(o.off); assert.equal(frame(d), undefined);
});

test('a mark that holds its own frame back by a refresh does not move the value', () => {
    // a ZenFone 9: 24 ms without a mark, 24 or 32 with one, in no order
    const d = new PresentationDelay(box); const seen = new Set();
    for (const late of '110100110101100110100101101001') { now += 510; frame(d, 24 + 8 * late); if (seen.size || late === '0') seen.add(d.seconds()); }
    const last = d.seconds();
    assert.ok(Math.abs(last - 0.024) <= 0.003, `${last}`);
});

test('a presentation before the drawing is not believed', () => {
    const d = new PresentationDelay(box); frame(d, -20); assert.equal(d.seconds(), null);
});
