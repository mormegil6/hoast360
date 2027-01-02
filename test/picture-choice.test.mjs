// npm test (node --test test/*.test.mjs)
// The 360 view's choice of a frame (videojs-xr/plugin.js: storeFrame_, seeking_,
// handleHidden_, chooseFrame_) on an element that is paused, sought and hidden.
// What the plugin draws with (video.js, three, its buttons) is replaced by
// empty stand-ins: only the bundler can load it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const REAL = /(FrameRing|UnnamedFrames|PresentationDelay|plugin)\.js$/;
registerHooks({
    resolve: (specifier, context, next) => (REAL.test(specifier) || specifier.startsWith('node:') || /\.test\.mjs/.test(specifier) ? next(specifier, context) : { url: 'standin:' + specifier, shortCircuit: true }),
    load: (url, context, next) => (url.startsWith('standin:') ? { format: 'module', shortCircuit: true, source: `
        export default { getPlugin: () => class {}, registerPlugin() {}, bind: (o, f) => f.bind(o) };
        export class Texture {} export const buildMovieScreens = null, normalizeProjection = null, isHalfSphere = null, isMobileTabletVRDevice = null;` } : next(url, context)),
});
globalThis.document = globalThis.document || {};
let clock = null;           // the page's time in the test that runs, for copies
performance.now = () => clock.t;
const { default: Xr } = await import('../dependencies/videojs-xr/plugin.js');
const { default: FrameRing } = await import('../dependencies/FrameRing.js');
const { default: UnnamedFrames } = await import('../dependencies/UnnamedFrames.js');

const REFRESH = 1000 / 60;
class View {
    constructor(o) {
        this.t = 1000;
        clock = this;
        this.el = Object.assign({ HAVE_CURRENT_DATA: 2, HAVE_FUTURE_DATA: 3, readyState: 4, paused: false, ended: false, seeking: false, loop: false, duration: 100, currentTime: 0 }, o);
        this.x = Object.assign(Object.create(Xr.prototype), {
            initialized_: true, xrActive: false, frames_: new FrameRing(), frameTextures_: [], refreshes_: [], lastDrawnAt_: null, standing_: false,
            videoTexture: { dispose() {} }, presentationDelay_: { seconds: () => 0.03 }, movieScreen: { material: {} },
            renderer: { domElement: { getClientRects: () => (this.displayed === false ? [] : [1]) }, initTexture: (tex) => { tex.shows = this.el.picture; } },
            getVideoEl_: () => this.el, videoTexture_: () => ({}), soundIsHeld: () => true, pictureDue: () => null,
        });
        document.hidden = false;
    }
    // a frame the element reports; without a time, one it only shows
    frame(media) { this.el.picture = media; this.x.storeFrame_(this.t, { mediaTime: media, expectedDisplayTime: this.t }); }
    draw(ms) { for (const end = this.t + ms; this.t < end; this.t += REFRESH) if (this.x.canvasShown_()) this.x.chooseFrame_(this.t); return this; }
    play(from, ms, fps = 30) { for (let i = 0; i < ms * fps / 1000; i++) { this.el.currentTime = from + i / fps; this.frame(this.el.currentTime); this.draw(1000 / fps - 0.01); } return this; }
    pause() { this.el.paused = true; return this.draw(100); }
    seek(to, frames) { this.el.currentTime = to; this.el.seeking = true; this.x.seeking_(); frames(); this.el.seeking = false; return this; }
    get drawn() { return this.x.movieScreen.material.map.shows; }
}

test('a looping clip, paused at its end: a seek to the start shows the start', () => {
    const v = new View({ loop: true, duration: 10 }).play(9, 800).pause();
    v.seek(0.2, () => { v.frame(0.2); v.draw(20); }).draw(100);
    assert.equal(v.drawn, 0.2);
});

test('a looping clip that starts again plays its last frames out', () => {
    const v = new View({ loop: true, duration: 10 }).play(9, 960);
    v.seek(0, () => {}); v.frame(0); v.draw(REFRESH);
    assert.ok(v.drawn > 9.8, `drawn ${v.drawn}`);
});

test('hidden while playing and paused there: back on the page, the place it stands at', () => {
    for (const reported of [true, false]) {
        const v = new View().play(9, 1000);
        document.hidden = true; v.x.handleHidden_(); v.t += 60000;
        v.el.currentTime = v.el.picture = 70; v.el.paused = true;
        document.hidden = false; v.draw(30); if (reported) v.frame(70); v.draw(100);
        assert.equal(v.drawn, 70);
        v.el.paused = false; v.play(70.033, 500);
        assert.ok(v.drawn > 70.3 && v.x.frames_.order.every((s) => v.x.frames_.slots[s].media > 70), 'and it plays on from there');
    }
});

test('the canvas taken off the page while paused, and put back after a seek', () => {
    const v = new View().play(9, 1000).pause();
    v.displayed = false; v.seek(40, () => { v.frame(40); }); v.t += 5000; v.displayed = true; v.draw(100);
    assert.equal(v.drawn, 40);
});

test('two seeks in quick succession: nothing of the first place is left', () => {
    const v = new View().play(9, 1000);
    v.seek(50, () => { v.frame(10); v.draw(20); }); v.frame(50);
    v.seek(70, () => { v.frame(50.033); v.draw(20); }); v.play(70, 500);
    assert.ok(v.drawn >= 70 && v.x.frames_.order.every((s) => v.x.frames_.slots[s].media >= 70));
});

// Firefox: a frame is named one refresh before it is on, and the element gives
// the picture before it until then; others are named once they are on.
test('a frame named before it is on is copied when it is', () => {
    const v = new View(); v.x.copiesLag_ = true;
    for (let i = 0; i < 60; i++) {
        const media = i / 30, ahead = i % 4 === 1;
        const name = () => v.x.frameCame_(v.t, { mediaTime: media, presentationTime: v.t, expectedDisplayTime: v.t + (ahead ? REFRESH : 0) });
        if (ahead) { name(); v.draw(REFRESH - 0.01); v.el.picture = media; v.draw(REFRESH - 0.01); }
        else { v.el.picture = media; name(); v.draw(2 * REFRESH - 0.01); }
        v.x.frames_.order.forEach((s) => assert.equal(v.x.frameTextures_[s].shows, v.x.frames_.slots[s].media));
    }
});

test('a frame named just before a seek is not shown after it', () => {
    const v = new View().play(9, 1000); v.x.copiesLag_ = true;
    v.x.frameCame_(v.t, { mediaTime: 10, presentationTime: v.t, expectedDisplayTime: v.t + REFRESH });
    v.seek(50, () => { v.draw(2 * REFRESH); }); v.frame(50); v.draw(100);
    assert.equal(v.drawn, 50);
    assert.ok(v.x.frames_.order.every((s) => v.x.frames_.slots[s].media >= 50));
});

// Firefox names 25 frames a second: here every sixth of 30 is not named.
test('a frame that is not named is copied too, and a paused or faster video is left alone', () => {
    const play = (o) => {
        const v = new View({ playbackRate: 1, ...o }), media = [], store = v.x.storeFrame_; v.x.copiesLag_ = true; v.x.unnamed_ = new UnnamedFrames();
        v.x.storeFrame_ = function (now, m, p, found) { media.push(Math.round(m.mediaTime * 30)); store.call(this, now, m, p, found); };
        for (let i = 0; i < 90; i++) {
            v.el.picture = i / 30;
            if (i % 6 !== 5) v.x.frameCame_(v.t, { mediaTime: i / 30, presentationTime: v.t, expectedDisplayTime: v.t, presentedFrames: i + 1 });
            v.draw(2 * REFRESH - 0.01);
            // the newest may still get a better copy
            v.x.frames_.order.slice(0, -1).forEach((s) => assert.ok(Math.abs(v.x.frameTextures_[s].shows - v.x.frames_.slots[s].media) < 1e-6));
        }
        return new Set(media.filter((m) => m > 20 && m % 6 === 5)).size;
    };
    assert.equal(play(), 12);           // 23, 29 ... 89
    assert.equal(play({ playbackRate: 2 }), 0);
    assert.equal(play({ paused: true }), 0);
});

// The video falls 60 ms behind without a pause, and no callback says so.
test('after a short hitch of the video the pictures are right again within three callbacks', () => {
    const v = new View({ playbackRate: 1 }), begins = (i) => v0 + i * 100 / 3 + (i >= 60 ? 60 : 0), v0 = v.t + 5, wrong = [];
    v.x.copiesLag_ = true; v.x.unnamed_ = new UnnamedFrames();
    const on = (t) => { let i = 0; while (begins(i + 1) <= t) i++; return i; };
    for (let t = v.t + 11, upd = t, last = -1; t < 5000; t += REFRESH) {
        v.t = t; v.el.picture = on(t) / 30;
        if (t >= upd) {
            upd += 40;
            const i = on(t + REFRESH);
            if (i > last) v.x.frameCame_(t, { mediaTime: i / 30, presentationTime: t, expectedDisplayTime: i > on(t) ? t + REFRESH : t, presentedFrames: i + 1 });
            last = i;
        }
        v.x.chooseFrame_(t);
        if (v.x.frames_.order.some((s) => Math.abs(v.x.frameTextures_[s].shows - v.x.frames_.slots[s].media) > 1e-6)) wrong.push(t);
    }
    assert.ok(!wrong.length || wrong[wrong.length - 1] - wrong[0] < 250, `wrong from ${wrong[0]} to ${wrong[wrong.length - 1]}`);
});

// Firefox on Android reports no presentation time, and its path to the screen
// is three refreshes, whatever they last.
test('where the path is a number of refreshes, it follows the screen\'s rate', () => {
    for (const refresh of [1000 / 60, 1000 / 120]) {
        const v = new View(), due = []; v.x.pathRefreshes_ = 3; v.x.presentationDelay_.seconds = () => null;
        v.x.pictureDue = (seen) => { due.push(seen - v.t); return null; };
        for (let i = 0; i < 40; i++) { v.x.chooseFrame_(v.t); v.t += refresh; }
        assert.ok(Math.abs(due[due.length - 1] - (3.5 * refresh + 8)) < 0.01, `${due[due.length - 1]} ms at ${refresh}`);
        assert.ok(Math.abs(due[0] - (34 + 8)) < 0.01, 'the fixed value until the rate is known');
    }
});
