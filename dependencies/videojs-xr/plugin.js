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

import videojs from 'video.js';
import WebXRPolyfill from 'webxr-polyfill';
import * as THREE from 'three';
import OrbitOrientationControls from './orbit-orientation-controls.js';
import { buildMovieScreens, normalizeProjection, isHalfSphere } from './projection.js';
import CanvasPlayerControls from './canvas-player-controls';
import { isMobileTabletVRDevice } from '../UserAgentChecker.js';
import './big-vr-play-button';
import './cardboard-button';
import './plugin.css';

const VERSION = '0.1.0-hoast360';

const Plugin = videojs.getPlugin('plugin');

// Default options for the plugin.
const defaults = {};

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
            if (this.frameCallbackSupported_ === undefined) {
                this.frameCallbackSupported_ = typeof vEl.requestVideoFrameCallback === 'function';
                if (this.frameCallbackSupported_) {
                    const markFrame = () => {
                        this.newVideoFrame_ = true;
                        if (this.getVideoEl_() === vEl) vEl.requestVideoFrameCallback(markFrame);
                    };
                    vEl.requestVideoFrameCallback(markFrame);
                }
            }
            if (this.frameCallbackSupported_) {
                if (this.newVideoFrame_) {
                    this.videoTexture.needsUpdate = true;
                    this.newVideoFrame_ = false;
                }
            } else {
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

        this.renderer.render(this.scene, this.camera);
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

        this.xrSupported = false;
        this.camera = new THREE.PerspectiveCamera(75, this.player.currentWidth() / this.player.currentHeight(), 1, 1000);
        // Store vector representing the direction in which the camera is looking, in world space.
        this.cameraVector = new THREE.Vector3();
        this.camera.layers.enable(1);

        this.scene = new THREE.Scene();
        this.videoTexture = new THREE.VideoTexture(this.getVideoEl_());

        // shared regardless of wether VideoTexture is used or
        // an image canvas is used
        this.videoTexture.generateMipmaps = false;
        this.videoTexture.minFilter = THREE.LinearFilter;
        this.videoTexture.magFilter = THREE.LinearFilter;
        this.videoTexture.format = THREE.RGBFormat;

        // One mesh for the 360 sphere and the 180 mono screen, two (one per eye, on
        // layers 1 and 2) for VR180 side by side and stereo 360 top and bottom.
        // See projection.js.
        this.projection_ = normalizeProjection(this.options.projection);
        this.movieScreens = buildMovieScreens(THREE, this.projection_, this.videoTexture);
        this.movieScreen = this.movieScreens[0];
        this.movieScreens.forEach((mesh) => this.scene.add(mesh));
        // The half-sphere projections leave the back of the view empty. With
        // no colour clear (createRenderer_, Android) it would keep old frames,
        // so a black sphere just outside the picture fills it; the picture is
        // nearer and wins wherever it exists. Layer 0: the window camera and
        // both eye cameras see it.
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
        // these are triggered by the carboard button:
        window.addEventListener('vrdisplayactivate', this.handleVrDisplayActivate_, true);
        window.addEventListener('vrdisplaydeactivate', this.handleVrDisplayDeactivate_, true);

    }

    createRenderer_() {
        // ANDROID ONLY: A LOW-LATENCY CANVAS. Drawing the video through WebGL
        // put the frame on a OnePlus 5T's screen about 64 ms after Chrome's
        // expectedDisplayTime for it, against 26 ms for the same clip played
        // as a plain video, so with the sound tied to that time the 360 picture
        // came about 40 ms after its sound (studies/av-offset, op22). With
        // desynchronized: true the canvas is scanned out from a single buffer
        // and the frame showed 11 to 16 ms after it (op23); in the player the
        // offset went from -32 to between +11 and +19 ms (op27). Only Android's
        // Chromium works this way: on Windows the option is a separate swap
        // chain with no measured gain, Mac and Linux Chromium have no
        // low-latency path, and Firefox and Safari ignore it for WebGL.
        // getContextAttributes() reports the request whether or not it is
        // honoured, so it cannot be detected, only decided by platform.
        const lowLatency = /Android/.test(navigator.userAgent) && !/Firefox/.test(navigator.userAgent);
        let canvas, context;
        if (lowLatency) {
            canvas = document.createElement('canvas');
            // three.js's own attributes for these options, plus desynchronized
            const attrs = { alpha: false, depth: true, stencil: true, antialias: true, premultipliedAlpha: true,
                preserveDrawingBuffer: false, powerPreference: 'default', desynchronized: true };
            context = canvas.getContext('webgl2', attrs) || canvas.getContext('webgl', attrs) || undefined;
            // no context: three.js asks for one itself below, and throws the
            // same way as without the option when the page is refused
            if (!context)
                canvas = undefined;
        }
        this.renderer = new THREE.WebGLRenderer({
            canvas: canvas,
            context: context,
            devicePixelRatio: window.devicePixelRatio,
            alpha: false,
            clearColor: 0xffffff,
            antialias: true
        });
        // On the single buffer a clear before each frame reaches the screen:
        // the picture dimmed up to three times in a half-second flash (7 to 15
        // dips a run, op24 and op25), and none in 13 runs without it. The
        // sphere, or the backdrop behind a half sphere (init), covers every
        // pixel of the view, so nothing needs clearing.
        if (context)
            this.renderer.autoClearColor = false;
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
