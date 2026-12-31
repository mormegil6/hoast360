// npm test (node --test test/*.test.mjs)
// The 360 view's choice of a frame (videojs-xr/plugin.js: storeFrame_, seeking_,
// handleHidden_, chooseFrame_) on an element that is paused, sought and hidden.
// What the plugin draws with (video.js, three, its buttons) is replaced by
// empty stand-ins: only the bundler can load it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const REAL = /(FrameRing|PresentationDelay|plugin)\.js$/;
registerHooks({
    resolve: (specifier, context, next) => (REAL.test(specifier) || specifier.startsWith('node:') || /\.test\.mjs/.test(specifier) ? next(specifier, context) : { url: 'standin:' + specifier, shortCircuit: true }),
    load: (url, context, next) => (url.startsWith('standin:') ? { format: 'module', shortCircuit: true, source: `
        export default { getPlugin: () => class {}, registerPlugin() {}, bind: (o, f) => f.bind(o) };
        export class Texture {} export const buildMovieScreens = null, normalizeProjection = null, isHalfSphere = null, isMobileTabletVRDevice = null;` } : next(url, context)),
});
globalThis.document = globalThis.document || {};
const { default: Xr } = await import('../dependencies/videojs-xr/plugin.js');
const { default: FrameRing } = await import('../dependencies/FrameRing.js');

const REFRESH = 1000 / 60;
class View {
    constructor(o) {
        this.t = 1000;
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
