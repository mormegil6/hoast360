// Vendored from videojs-xr 0.1.0 (https://github.com/thomasdeppisch/videojs-xr,
// MIT, see LICENSE in this directory) for HOAST360. Upstream is unmaintained
// (frozen at 0.1.0 since 2022), so the plugin source lives here.
// HOAST360 modifications:
//  - orientation controls are enabled on mobile/tablet/VR devices (upstream
//    hardcoded `orientation: false`); override via the plugin `orientation` option
//  - new enableOrientation() requests the iOS 13+ DeviceOrientation permission;
//    call it from a user gesture handler (hoast360.js wires it to 'play')
//  - dropped the babel-polyfill import (not needed for current browsers) and the
//    package.json version import
//  - plugin.css is imported here so the cardboard/VR buttons are styled
//  - the equirect sphere is tessellated 256x128 instead of the upstream 32x32:
//    the coarse mesh made straight lines visibly bow (UV interpolation is linear
//    across each quad while the equirect->sphere map is not), worst at the poles.
//    Applies to ALL content, not just test cards. See sphereGeometry() in
//    projection.js.
//  - a `projection` option ('360' default, '180', '180_LR', '360_TB') selects the
//    movie screen: the full sphere, a 180-degree hemisphere, VR180 side-by-side
//    stereo with one hemisphere per eye, or stereo 360 top and bottom with one
//    full sphere per eye. Built in projection.js; the 180 variants also turn on
//    the controls' half-view azimuth limit for a dragged window view.
//  - init() keeps the scene when loadedmetadata fires again on the same video
//    element (a MediaSource re-attach); see the comment there.
//  - each drawing takes the frame that belongs to the sound heard when it
//    reaches the screen (../FrameRing.js, ../PresentationDelay.js); without
//    requestVideoFrameCallback the newest frame, as upstream

import videojs from 'video.js';
import WebXRPolyfill from 'webxr-polyfill';
import * as THREE from 'three';
import OrbitOrientationControls from './orbit-orientation-controls.js';
import { buildMovieScreens, normalizeProjection, isHalfSphere } from './projection.js';
import CanvasPlayerControls from './canvas-player-controls';
import { isMobileTabletVRDevice } from '../UserAgentChecker.js';
import PresentationDelay from '../PresentationDelay.js';
import FrameRing, { LEAD_S } from '../FrameRing.js';
import UnnamedFrames from '../UnnamedFrames.js';
import './big-vr-play-button';
import './cardboard-button';
import './plugin.css';

const VERSION = '0.1.0-hoast360';

const Plugin = videojs.getPlugin('plugin');

// Default options for the plugin.
const defaults = {};

// From the presentation time to the light, which no page can learn: 10 ms on a
// OnePlus 5T (60 Hz), 6 on a Galaxy S25 and a ZenFone 9 (120 Hz), measured with
// a photodiode (studies/av-offset, 2026-12-30 and 31). The middle leaves 2 ms.
const PANEL_MS = 8;
// From the drawing to the presentation while nothing has been measured: what
// Chrome on Android starts with, and what a photodiode saw on an iPhone XS in
// Safari, which does not report it (2026-12-31 and 2027-01-01). A browser that
// begins to report it is measured without a change here (TEMPORARY-FIXES.md).
const PATH_MS = PresentationDelay.supported() ? 50 : 34;
// Firefox on Android, which reports nothing either, takes a number of refreshes:
// it composites at the next one (CompositorVsyncScheduler), Android takes the
// result at the one after and shows it at the third. A photodiode saw 29 ms at
// 120 Hz and 62 at 60 on a ZenFone 9, and 59 at 60 on a OnePlus 5T, and on some
// flashes one refresh more, when a frame too many waits in Android's queue;
// no page can tell which (2027-01-01). Not used once Firefox reports the time
// (TEMPORARY-FIXES.md).
const PATH_REFRESHES = typeof navigator !== 'undefined' && /Android.*Firefox\//.test(navigator.userAgent) ? 3 : 0;
// Firefox names some frames one refresh before they are on, and until then a
// copy of the element still gives the picture before: with all 390 frames named
// so and none of 1097 others, in Firefox 163 with numbered frames. The callback
// looks as far as the next refresh (HTMLVideoElement::WillFireVideoFrameCallbacks),
// the copy only as far as now (HTMLMediaElement::GetCurrentImage). To be removed
// when Mozilla bug 2113363 is fixed (TEMPORARY-FIXES.md).
const COPIES_LAG = typeof navigator !== 'undefined' && /Firefox\//.test(navigator.userAgent);
// Firefox names at most 25 frames a second; the 360 view finds the others itself
// (../UnnamedFrames.js). To be removed when Mozilla bug 1935256 is fixed
// (TEMPORARY-FIXES.md).
const NAMES_TOO_FEW = COPIES_LAG;

class Xr extends Plugin {

    /**
     * Create a Xr plugin instance.
     *
     * @param  {Player} player
     *         A Video.js Player instance.
     *
     * @param  {Object} [options]
     *         An optional options object.
     *
     *         While not a core part of the Video.js plugin architecture, a
     *         second argument of options is a convenient way to accept inputs
     *         from your plugin's caller.
     */
    constructor(player, options) {
        // the parent class will add player under this.player
        super(player);

        this.options = videojs.mergeOptions(defaults, options);
        this.bigPlayButtonIndex_ = player.children().indexOf(player.getChild('BigPlayButton')) || 0;

        // The polyfill's phone viewer looks up the device in an online list
        // (https://dpdb.webvr.rocks/dpdb.json) by default. The package already
        // carries a copy of that list, and a phone that is not in it gets
        // generic measurements either way, so the request is switched off:
        // it was the only thing this player asked a third-party host for.
        if (!navigator.xr)
            this.polyfill_ = new WebXRPolyfill({ cardboardConfig: { DPDB_URL: '' } });

        this.handleVrDisplayActivate_ = videojs.bind(this, this.handleVrDisplayActivate_);
        this.handleVrDisplayDeactivate_ = videojs.bind(this, this.handleVrDisplayDeactivate_);
        this.onXRSessionEnd_ = videojs.bind(this, this.onXRSessionEnd_);
        this.handleResize_ = videojs.bind(this, this.handleResize_);
        this.handleHidden_ = videojs.bind(this, this.handleHidden_);
        this.animate_ = videojs.bind(this, this.animate_);
        this.currentSession = null;

        // NO 360 PICTURE MUST NOT MEAN NO SOUND. Chrome sometimes refuses the
        // page a WebGL context (seen on Android when an earlier player tab is
        // still open: 13 of 52 sessions with one kept, 2026-12-14), and then
        // the renderer throws inside init(). 'initialized' never fired, and
        // HOAST360 waits for it before it builds the audio graph, so the
        // picture played on as a plain video in silence. A failure is reported
        // as 'initfailed' instead, HOAST360 sets the sound up facing front, and
        // the session stays on the plain video: retrying did not help
        // (6 of 16 still silent with eight tries half a second apart), and a
        // 360 view built later would turn a picture whose sound no longer
        // follows it.
        this.on(player, 'loadedmetadata', () => {
            if (this.initFailed_)
                return;
            try {
                this.init();
            } catch (e) {
                this.undoFailedInit_();
                this.initFailed_ = String((e && e.message) || e);
                this.trigger('initfailed');
            }
        });

        this.player.ready(() => {
            this.player.addClass('vjs-xr');
        });
    }

    handleVrDisplayActivate_() {
        if (!this.xrSupported)
            return;

        var self = this;
        var sessionInit = { optionalFeatures: ['local-floor'] };
        // A REFUSED SESSION MUST NOT LEAVE THE BUTTON LATCHED. The cardboard
        // button flips its own active_ flag before this runs, so a rejection
        // here used to leave it believing VR was on: the next tap called
        // deactivate on a session that never existed. Report the reason and put
        // the button back.
        navigator.xr.requestSession('immersive-vr', sessionInit).catch(function (err) {
            console.warn('videojs-xr: immersive-vr session refused: '
                + (err && err.message ? err.message : err));
            // Put the button back where it was; it flipped its own flag before
            // asking, so without this the next tap tries to end a session that
            // was never created.
            try {
                const btn = self.player.controlBar.getChild('CardboardButton');
                if (btn) btn.active_ = false;
            } catch (e) { /* button already gone */ }
            self.trigger('xrSessionRefused');
            return null;
        }).then(function (session) {
            if (!session) return;
            self.renderer.xr.setSession(session);
            session.addEventListener('end', self.onXRSessionEnd_);
            self.xrActive = true;
            self.currentSession = session;
            session.requestReferenceSpace('local')
            .then((referenceSpace) => {
                self.xrReferenceSpace = referenceSpace;
            })
            self.controls3d.disable();
            self.trigger('xrSessionActivated');
            self.animationFrameId_ = self.requestAnimationFrame(self.animate_);
        });
    }

    handleVrDisplayDeactivate_() {
        if (this.currentSession) this.currentSession.end();
    }

    // Leave VR from code, for a page that wants to hand the person back to the
    // flat page when a run is over. Does nothing outside a session.
    exitXr() {
        if (this.currentSession) {
            try { this.currentSession.end(); } catch (e) { /* already ended */ }
        }
    }

    onXRSessionEnd_() {
        // A session can end without the button: the headset's own menu, or the
        // page calling exitXr(). The button flipped its flag when it was
        // pressed and would otherwise keep believing VR is on, so the next
        // press asked to leave a session that no longer existed and entering
        // VR a second time never worked.
        try {
            const btn = this.player.controlBar.getChild('CardboardButton');
            if (btn) btn.active_ = false;
        } catch (e) { /* button already gone */ }
        if (this.animationFrameId_ && this.currentSession) {
            this.currentSession.cancelAnimationFrame(this.animationFrameId_);
            this.animationFrameId_ = 0;
        }
        this.currentSession = null;
        this.xrActive = false;
        // HAND THE CANVAS BACK, or leaving VR leaves a black player.
        // three.js keeps rendering into the XR framebuffer until the session is
        // cleared, and the session is gone, so every frame after this went
        // nowhere: an iPhone Xs on 2026-08-28 reported audio continuing over a
        // black picture after exiting VR, recoverable only by reloading. The
        // resize restores the drawing buffer and the camera aspect, which the
        // XR session had taken over.
        try {
            if (this.renderer && this.renderer.xr) this.renderer.xr.setSession(null);
        } catch (e) {
            console.warn('videojs-xr: could not clear the XR session', e);
        }
        this.controls3d.enable();
        this.handleResize_();
        this.trigger('xrSessionDeactivated');
        this.animationFrameId_ = this.requestAnimationFrame(this.animate_);
    }

    requestAnimationFrame(fn) {
        if (this.xrActive)
            return this.currentSession.requestAnimationFrame(fn);
        else
            return this.player.requestAnimationFrame(fn);
    }

    cancelAnimationFrame(id) {
        return this.player.cancelAnimationFrame(id);
    }

    togglePlay_() {
        if (this.player.paused()) {
            this.player.play();
        } else {
            this.player.pause();
        }
    }

    // Select the movie screen ('360', '180', '180_LR', '360_TB'; see projection.js). Takes
    // effect when the scene is built: on the first loadedmetadata after the
    // plugin is created or reset(). Call it before the source is set.
    setProjection(projection) {
        this.options.projection = normalizeProjection(projection);
    }

    // request the iOS 13+ DeviceOrientation permission and attach the sensor;
    // must be called from a user gesture handler, no-op everywhere else
    enableOrientation() {
        if (this.controls3d)
            this.controls3d.enableOrientation();
    }

    animate_(xrTimestamp, xrFrame) {
        if (!this.initialized_) {
            return;
        }
        // The mono drawing buffer is sized only once, in init(), from
        // player.currentWidth()/currentHeight(). On mobile those can read 0 at
        // that instant (vjs-fluid applies its aspect-ratio height after the
        // loadedmetadata that drives init) and no window 'resize' event need
        // follow, so the buffer stays 0-area and the CSS-stretched canvas paints
        // solid black with no recovery. Re-apply the size whenever the player's
        // reported size changes to a valid value. Skipped while an XR session
        // presents, because WebXRManager owns the framebuffer/viewport then.
        if (!this.xrActive) {
            const w = this.player.currentWidth();
            const h = this.player.currentHeight();
            if (w && h && (w !== this.lastWidth_ || h !== this.lastHeight_)) {
                this.handleResize_();
            }
        }
        // UPLOAD A FRAME ONLY WHEN THERE IS A NEW ONE. This ran on every
        // animation frame, so a 60 Hz display re-uploaded 24 fps content 60
        // times a second. At 3840x1920 RGB8 that is 22.1 MB per upload, about
        // 1.3 GB/s of texture traffic for 530 MB/s of actual frames, and it is
        // the largest single load this player puts on a phone. An iPhone Xs
        // raised MEDIA_ERR_DECODE on the 4K rung after about 34 s on
        // 2026-08-28 while carrying this plus 16 convolvers and a WASM Opus
        // worker; the stream itself was measured conformant and well inside
        // H.264 level 5.1, so the decoder was starved rather than fed
        // something illegal.
        //
        // requestVideoFrameCallback is the exact signal and Safari has had it
        // since 15.4; where it is missing, the decoded frame counter changes
        // once per decoded frame and is just as precise. The readyState check
        // stays: neither source says anything useful before there is data.
        const vEl = this.getVideoEl_();
        if (this.videoTexture && vEl.readyState === vEl.HAVE_ENOUGH_DATA) {
            if (this.framesFrom_ !== vEl) {
                this.framesFrom_ = vEl;
                this.frameCallbackSupported_ = typeof vEl.requestVideoFrameCallback === 'function';
                if (this.frameCallbackSupported_) {
                    const frameCame = (now, metadata) => {
                        if (this.getVideoEl_() !== vEl) return;
                        vEl.requestVideoFrameCallback(frameCame);
                        if (this.initialized_) this.frameCame_(now, metadata);
                    };
                    vEl.requestVideoFrameCallback(frameCame);
                    vEl.addEventListener('seeking', () => { if (this.getVideoEl_() === vEl) this.seeking_(); });
                }
            }
            if (!this.frameCallbackSupported_) {
                const n = vEl.webkitDecodedFrameCount;
                if (n === undefined) {
                    this.videoTexture.needsUpdate = true;      // no signal; keep the old behaviour
                } else if (n !== this.lastDecodedFrames_) {
                    this.lastDecodedFrames_ = n;
                    this.videoTexture.needsUpdate = true;
                }
            }
        }

        if (!this.xrActive)
            this.controls3d.update();

        if (this.xrActive && xrFrame) {
            this.xrPose = xrFrame.getViewerPose(this.xrReferenceSpace);
            this.trigger('xrCameraUpdate');
        }

        this.camera.getWorldDirection(this.cameraVector);
        this.animationFrameId_ = this.requestAnimationFrame(this.animate_);

        // Drawn at every refresh, also when neither the frame nor the view
        // changed. A phone in the hand moves the view at every refresh anyway,
        // and on a OnePlus 5T the canvas takes 30 ms to the screen when drawn 30
        // times a second and 50 ms when drawn 60 times (Chrome's queue stays one
        // refresh deeper), so drawing on change made the delay follow the hand,
        // faster than the sound can (studies/av-offset, opor, 2026-12-30).
        //
        // The canvas hidden and the video element itself on screen: a 4K copy
        // per frame for a picture nobody sees costs the element its even pace.
        if (!this.canvasShown_()) return;
        // a headset session runs beside the page, whose timeline may stand
        const at = this.xrActive ? performance.now() : document.timeline.currentTime;
        this.chooseFrame_(at);
        this.renderer.render(this.scene, this.camera);
        // a headset session presents on its own, not with the page
        if (!this.xrActive) this.presentationDelay_.frameDrawn(at);
    }

    canvasShown_() {
        return this.xrActive || (!document.hidden && this.renderer.domElement.getClientRects().length > 0);
    }

    // A hidden page draws nothing and is told of no frames, while the clip may
    // play on: the frames waiting are then of a place long left.
    handleHidden_() {
        if (this.initialized_ && !this.canvasShown_()) this.dropFrames_();
    }

    dropFrames_() {
        this.frames_.clear();
        this.named_ = null;
        if (this.unnamed_) this.unnamed_.clear();
    }

    // The element names a new frame: copied at once, or where its picture
    // cannot be had before the frame is on (COPIES_LAG), as soon as it is.
    frameCame_(now, metadata) {
        if (this.unnamed_) this.unnamed_.name(metadata.mediaTime, metadata.expectedDisplayTime, metadata.presentationTime, metadata.presentedFrames);
        if (this.copiesLag_ && metadata.expectedDisplayTime > metadata.presentationTime) {
            this.takeNamed_(now);
            this.named_ = { now: now, metadata: metadata };
        } else {
            this.named_ = null;       // the element shows this one already
            this.storeFrame_(now, metadata);
        }
    }

    takeNamed_(now) {
        const f = this.named_;
        if (!f || now < f.metadata.expectedDisplayTime - 1) return;      // the clocks are rounded to 1 ms
        this.named_ = null;
        this.storeFrame_(f.now, f.metadata);
    }

    // Copies a frame the element shows without having named it (NAMES_TOO_FEW).
    takeUnnamed_(at, refresh) {
        const el = this.getVideoEl_();
        if (this.standing_ || el.paused || el.seeking || el.playbackRate !== 1 || el.readyState < el.HAVE_FUTURE_DATA) { this.unnamed_.clear(); return; }
        // the element may have moved on since the refresh began
        const f = this.unnamed_.due(performance.now(), at, refresh);
        if (f && f.mediaTime < el.duration) this.storeFrame_(at, f, false, true);
    }

    // Copies the element's new frame into a texture of its own.
    storeFrame_(now, metadata, provisional, found) {
        this.standing_ = false;
        if (!this.canvasShown_()) { this.dropFrames_(); return; }
        // Safari gives the frame's time on another clock (WebKit bug 336220): the callback's own then
        const edt = metadata.expectedDisplayTime, media = metadata.mediaTime;
        const last = this.frames_.newest(), t = performance.now();
        // a copy made further inside the frame's time is the better one (UnnamedFrames.js)
        const keep = this.unnamed_ && last && Math.abs(last.media - media) < 0.002 && !this.unnamed_.wanted(media, t);
        const slot = this.frames_.store(media, Math.abs(edt - now) < 1000 ? edt : now, provisional || this.getVideoEl_().seeking, found);
        if (slot < 0 || keep) return;
        if (this.unnamed_) this.unnamed_.copied(media, t);
        if (!this.frameTextures_.length) this.videoTexture.dispose();     // no longer needed
        if (!this.frameTextures_[slot]) this.frameTextures_[slot] = this.videoTexture_(THREE.Texture);
        this.frameTextures_[slot].needsUpdate = true;
        this.renderer.initTexture(this.frameTextures_[slot]);      // copied now: the element moves on
    }

    // A seek: the frames waiting are of the place left. Not when a looping clip
    // starts again, which it does only while it plays: its last frames belong to
    // sound still to come.
    seeking_() {
        const el = this.getVideoEl_(), last = this.initialized_ ? this.frames_.newest() : null;
        if (last && !(el.loop && !el.paused && el.currentTime < 0.5 && el.duration - last.media < 0.5)) this.dropFrames_();
    }

    // Puts the frame on the screens that is due when a drawing begun at page
    // time `at` is seen.
    chooseFrame_(at) {
        this.takeNamed_(at);
        const passed = this.lastDrawnAt_ === null ? 0 : at - this.lastDrawnAt_;
        if (this.lastDrawnAt_ !== null) this.refreshes_ = this.refreshes_.concat(passed).slice(-31);
        this.lastDrawnAt_ = at;
        const refresh = this.refreshes_.slice().sort((a, b) => a - b)[this.refreshes_.length >> 1] || 0;
        if (this.unnamed_) this.takeUnnamed_(at, refresh);
        const el = this.getVideoEl_();
        // Back on a view that was hidden, with the element paused: no frame may
        // be reported any more. The element's picture is taken, until one is.
        if (el.paused && !el.seeking && this.frameTextures_.length && !this.frames_.newest() && el.readyState >= el.HAVE_CURRENT_DATA)
            this.storeFrame_(at, { mediaTime: el.currentTime, expectedDisplayTime: at }, true);
        // from here until its next frame comes the element stands still
        if ((el.paused && !el.ended) || el.readyState < el.HAVE_FUTURE_DATA || (el.seeking && this.frames_.landing)) this.standing_ = true;
        let slot;
        if (this.standing_ && !el.ended) slot = this.frames_.hold(passed);
        else {
            const path = this.xrActive ? null : this.presentationDelay_.seconds();
            const pathMs = path === null ? (this.pathRefreshes_ * refresh || PATH_MS) : path * 1000;
            // the middle of the refresh the drawing is on the screen for
            const seen = at + pathMs + PANEL_MS + refresh / 2;
            const held = !!this.soundIsHeld && this.soundIsHeld();
            slot = this.frames_.pick(at, refresh, { media: held ? this.pictureDue(seen) : null, at: seen - (held ? LEAD_S * 1000 : 0) });
        }
        if (slot >= 0) this.movieScreen.material.map = this.frameTextures_[slot];  // the screens share one material
    }

    // Seconds the sound is to be held behind the element so that the frames are
    // there when due; null where they cannot be kept.
    pictureLead() {
        return this.frameCallbackSupported_ ? LEAD_S : null;
    }

    videoTexture_(Type) {
        const t = new Type(this.getVideoEl_());
        t.generateMipmaps = false;
        t.minFilter = THREE.LinearFilter;
        t.magFilter = THREE.LinearFilter;
        t.format = THREE.RGBFormat;
        return t;
    }

    handleResize_() {
        const width = this.player.currentWidth();
        const height = this.player.currentHeight();

        // A collapsed layout (mobile can report 0 while vjs-fluid has not yet
        // applied its aspect-ratio height) must not bake a 0-area buffer or a
        // W/0 == Infinity aspect. Leave the last good size and retry next tick.
        if (!width || !height) {
            return;
        }

        // Upstream videojs-vr resizes the renderer on every resize; this fork
        // dropped it, which is why the mono buffer stayed frozen at its init
        // size and rendered black when init sampled 0. Restore it here.
        // updateStyle is false on purpose: init() styles the canvas
        // width/height as 100% so it tracks the player, and setSize's default
        // would overwrite that with fixed pixel values and break fluid layouts.
        // Only the drawing buffer should change here.
        if (this.renderer) {
            this.renderer.setSize(width, height, false);
        }

        this.camera.aspect = width / height;
        this.camera.updateProjectionMatrix();

        this.lastWidth_ = width;
        this.lastHeight_ = height;
    }

    init() {
        // A MediaSource re-attach (dash.js's MEDIA_ERR_DECODE recovery,
        // HOAST360._recoverInPlace) fires loadedmetadata again on the same
        // <video>. Nothing built here depends on the source, so keep the camera,
        // controls, renderer and scene: rebuilding them left HOAST360's
        // listeners on the old controls, and from then on the sound field no
        // longer followed the view. Only reset() forces a rebuild. 'initialized'
        // is not re-triggered: HOAST360 wires itself up once.
        if (this.initialized_ && this.videoTexture && this.videoTexture.image === this.getVideoEl_())
            return;

        this.reset();

        // The renderer first: when the WebGL context is refused this throws
        // before anything else is built or the page is touched.
        this.createRenderer_();
        this.presentationDelay_ = new PresentationDelay(this.player.el());

        this.xrSupported = false;
        this.camera = new THREE.PerspectiveCamera(75, this.player.currentWidth() / this.player.currentHeight(), 1, 1000);
        // Store vector representing the direction in which the camera is looking, in world space.
        this.cameraVector = new THREE.Vector3();
        this.camera.layers.enable(1);

        this.scene = new THREE.Scene();
        // on the screens until the first frame has been stored, and for good
        // where the browser does not announce its frames
        this.videoTexture = this.videoTexture_(THREE.VideoTexture);
        this.frames_ = new FrameRing();
        this.named_ = null;
        this.copiesLag_ = COPIES_LAG;
        this.unnamed_ = NAMES_TOO_FEW ? new UnnamedFrames() : null;
        this.pathRefreshes_ = PATH_REFRESHES;
        this.frameTextures_ = [];
        this.refreshes_ = [];
        this.lastDrawnAt_ = null;
        this.standing_ = false;

        // One mesh for the 360 sphere and the 180 mono screen, two (one per eye, on
        // layers 1 and 2) for VR180 side by side and stereo 360 top and bottom.
        // See projection.js.
        this.projection_ = normalizeProjection(this.options.projection);
        this.movieScreens = buildMovieScreens(THREE, this.projection_, this.videoTexture);
        this.movieScreen = this.movieScreens[0];
        this.movieScreens.forEach((mesh) => this.scene.add(mesh));
        // The half-sphere projections leave the back of the view empty, which
        // would show the renderer's white clear colour; a black sphere just
        // outside the picture fills it, as players of 180° video do. The
        // picture is nearer and wins wherever it exists. Layer 0: the window
        // camera and both eye cameras see it.
        if (isHalfSphere(this.projection_)) {
            this.scene.add(new THREE.Mesh(new THREE.SphereBufferGeometry(260, 32, 16),
                new THREE.MeshBasicMaterial({ color: 0x000000, side: THREE.BackSide })));
        }

        this.player.removeChild('BigPlayButton');
        this.player.addChild('BigVrPlayButton', {}, this.bigPlayButtonIndex_);
        this.player.bigPlayButton = this.player.getChild('BigVrPlayButton');

        this.camera.position.set(0, 0, 0);

        // window.__hoastDprCorrect (set by hoast360.js, default on since
        // 2026-08-17, ?legacydpr forces it off): render at the display's real
        // pixel ratio. The devicePixelRatio key passed to the WebGLRenderer
        // constructor above is NOT a renderer option - three.js reads the
        // ratio only through setPixelRatio - so without this the canvas is
        // allocated at CSS size and the browser upscales it, which on a 2x
        // display softens the image by 2x in each direction.
        // Applied HERE because the renderer does not exist earlier: a first
        // attempt to do it from hoast360.js silently did nothing.
        // Was gated pending measurement: Quest 3 (2026-08-16, controlled A/B)
        // showed no measurable framerate cost against the 16-convolver
        // ambisonic graph running alongside (90 fps sustained either way).
        if (window.__hoastDprCorrect) {
            // Full device ratio, on every device. A cap of 2 for touch screens
            // was added on 2026-08-28 while hunting a tab death believed to be
            // GPU or memory pressure; the cause turned out to be an infinite
            // loop in the audio scheduler, and the cap never made any
            // measurable difference to it. Sharpness on a 3x phone screen is a
            // real loss, so it goes back rather than staying on a justification
            // that evaporated. Re-cap here if a device is ever shown to need it.
            this.renderer.setPixelRatio(window.devicePixelRatio || 1);
        }
        this.renderer.setSize(this.player.currentWidth(), this.player.currentHeight());

        this.renderedCanvas = this.renderer.domElement;
        this.renderedCanvas.setAttribute('style', 'width: 100%; height: 100%; position: absolute; top:0;');

        const videoElStyle = this.getVideoEl_().style;

        this.player.el().insertBefore(this.renderedCanvas, this.player.el().firstChild);
        videoElStyle.zIndex = '-1';
        videoElStyle.opacity = '0';
        this.xrActive = false;

        if (!this.controls3d) {
            // self.controls3d = new OrbitControls(self.camera, self.renderedCanvas);
            const orientation = this.options.orientation !== undefined ?
                !!this.options.orientation : isMobileTabletVRDevice();
            const options = {
                camera: this.camera,
                canvas: this.renderedCanvas,
                // A 180-degree hemisphere has nothing behind the viewer, so a dragged
                // window view is kept turned towards the picture. Not while the
                // gyro steers: the controls integrate its deltas, so a stop would
                // shift the picture away from where the phone points, and a
                // headset never clamps either.
                halfView: isHalfSphere(this.projection_) && !orientation,
                orientation: orientation
            };

            this.controls3d = new OrbitOrientationControls(options);
            this.canvasPlayerControls = new CanvasPlayerControls(this.player, this.renderedCanvas);
        }

        if (window.navigator.xr) {
            this.renderer.xr.enabled = true;
            // this.renderer.xr.setReferenceSpaceType('local');
            var self = this;
            navigator.xr.isSessionSupported('immersive-vr').then(function (supported) {
                self.xrSupported = supported;
                // DO NOT OFFER VR WHERE IT ONLY BREAKS THE PLAYER. iOS answers
                // isSessionSupported('immersive-vr') with true on a phone that
                // has no headset, and taking it up gives a black canvas, then a
                // freeze that only a reload clears, with audio still running
                // underneath. Measured repeatedly on an iPhone Xs on
                // 2026-08-28, including after the session-teardown fix, so the
                // button is a trap rather than a feature there. The engine test
                // is the same one used elsewhere for iOS: ManagedMediaSource as
                // the only media engine.
                var mmsOnly = !window.MediaSource && !!window.ManagedMediaSource;
                if (supported && mmsOnly) {
                    console.log('videojs-xr: immersive-vr reported supported, but this '
                        + 'engine cannot present it usefully; not offering the VR button');
                    self.xrSupported = false;
                    return;
                }
                if (supported) {
                    self.addCardboardButton_();
                    console.log('webxr session supported');
                } else {
                    console.log('web xr device not found, using orbit controls');
                }
            });
        } else {
            console.log('web xr not available');
        }

        self.completeInitialization(); // wait until controls are initialized
        this.animationFrameId_ = this.requestAnimationFrame(this.animate_);

        this.on(this.player, 'fullscreenchange', this.handleResize_);
        window.addEventListener('vrdisplaypresentchange', this.handleResize_, true);
        window.addEventListener('resize', this.handleResize_, true);
        document.addEventListener('visibilitychange', this.handleHidden_);
        // these are triggered by the carboard button:
        window.addEventListener('vrdisplayactivate', this.handleVrDisplayActivate_, true);
        window.addEventListener('vrdisplaydeactivate', this.handleVrDisplayDeactivate_, true);

    }

    createRenderer_() {
        // A NORMAL, DOUBLE-BUFFERED CANVAS ON EVERY PLATFORM. v1.6.2 drew the
        // view on Android on Chrome's low-latency canvas (desynchronized: true),
        // which is scanned out from a single buffer: the frame reached a
        // OnePlus 5T's screen 11 to 16 ms after Chrome's expectedDisplayTime
        // instead of about 64 ms (studies/av-offset, op22 and op23). The screen
        // reads that buffer while the next frame is being drawn into it, so the
        // picture tears, a horizontal break between two frames, and it showed
        // on a Galaxy S25 in Brave while the view was dragged (2026-12-15). The
        // canvas's extra delay is allowed for in the sound instead
        // (SegmentAudioFeed, the view on the canvas).
        this.renderer = new THREE.WebGLRenderer({
            devicePixelRatio: window.devicePixelRatio,
            alpha: false,
            clearColor: 0xffffff,
            antialias: true
        });
    }

    // Puts the page back as it was before a failed init(): the plain player,
    // its big play button and a visible <video>.
    undoFailedInit_() {
        const vrButton = this.player.getChild('BigVrPlayButton');
        if (vrButton) {
            this.player.removeChild(vrButton);
            vrButton.dispose();
        }
        if (!this.player.getChild('BigPlayButton'))
            this.player.addChild('BigPlayButton', {}, this.bigPlayButtonIndex_);
        this.player.bigPlayButton = this.player.getChild('BigPlayButton');
        const videoEl = this.getVideoEl_();
        if (videoEl) {
            videoEl.style.opacity = '';
            videoEl.style.zIndex = '';
        }
        if (this.renderedCanvas && this.renderedCanvas.parentNode)
            this.renderedCanvas.parentNode.removeChild(this.renderedCanvas);
    }

    completeInitialization() {
        this.initialized_ = true;
        this.trigger('initialized');
    }

    addCardboardButton_() {
        if (!this.player.controlBar.getChild('CardboardButton')) {
            this.player.controlBar.addChild('CardboardButton', {});
        }
    }

    getVideoEl_() {
        return this.player.el().getElementsByTagName('video')[0];
    }

    reset() {
        this.initFailed_ = null;
        if (this.presentationDelay_) {
            this.presentationDelay_.dispose();
            this.presentationDelay_ = null;
        }
        if (this.frameTextures_) {
            this.frameTextures_.forEach((t) => t.dispose());
            this.frameTextures_ = null;
        }
        if (!this.initialized_) {
            return;
        }

        if (this.controls3d) {
            this.controls3d.dispose();
            this.controls3d = null;
        }

        if (this.canvasPlayerControls) {
            this.canvasPlayerControls.dispose();
            this.canvasPlayerControls = null;
        }

        window.removeEventListener('resize', this.handleResize_, true);
        document.removeEventListener('visibilitychange', this.handleHidden_);
        window.removeEventListener('vrdisplaypresentchange', this.handleResize_, true);
        window.removeEventListener('vrdisplayactivate', this.handleVrDisplayActivate_, true);
        window.removeEventListener('vrdisplaydeactivate', this.handleVrDisplayDeactivate_, true);

        // re-add the big play button to player
        if (!this.player.getChild('BigPlayButton')) {
            this.player.addChild('BigPlayButton', {}, this.bigPlayButtonIndex_);
        }

        if (this.player.getChild('BigVrPlayButton')) {
            this.player.removeChild('BigVrPlayButton');
        }

        // remove the cardboard button: it lives in the control bar, and a removed
        // component keeps listening to the player until it is disposed
        const cardboardButton = this.player.controlBar.getChild('CardboardButton');
        if (cardboardButton) {
            this.player.controlBar.removeChild(cardboardButton);
            cardboardButton.dispose();
        }

        // reset the video element style so that it will be displayed
        const videoElStyle = this.getVideoEl_().style;

        videoElStyle.zIndex = '';
        videoElStyle.opacity = '';

        // remove the old canvas
        if (this.renderedCanvas) {
            this.renderedCanvas.parentNode.removeChild(this.renderedCanvas);
        }

        if (this.animationFrameId_) {
            this.cancelAnimationFrame(this.animationFrameId_);
        }

        this.initialized_ = false;
    }

    dispose() {
        this.reset();
        super.dispose();
    }

    polyfillVersion() {
        return WebXRPolyfill.version;
    }

}

// Define default values for the plugin's `state` object here.
Xr.defaultState = {};

// Include the version number.
Xr.VERSION = VERSION;

// Register the plugin with video.js.
videojs.registerPlugin('xr', Xr);

export default Xr;
