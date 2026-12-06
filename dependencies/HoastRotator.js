// this file is based on ambi-sceneRotator.js from JSAmbisonics
// adapted to be used with HOAST360
//
// Thomas Deppisch, 2020

////////////////////////////////////////////////////////////////////
//  Archontis Politis
//  archontis.politis@aalto.fi
//  David Poirier-Quinot
//  davipoir@ircam.fr
////////////////////////////////////////////////////////////////////
//
//  JSAmbisonics a JavaScript library for higher-order Ambisonics
//  The library implements Web Audio blocks that perform
//  typical ambisonic processing operations on audio signals.
//
////////////////////////////////////////////////////////////////////

/////////////////
/* HOA ROTATOR */
/////////////////

import * as jshlib from 'spherical-harmonic-transform';
import * as numeric from 'numeric';
import GainGlide from './GainGlide.js';

export default class HOASTRotator {

    constructor(audioCtx, order) {

        this.ctx = audioCtx;
        this.order = order;
        this.nCh = (order + 1) * (order + 1);
        this.yaw = 0;
        this.pitch = 0;
        this.roll = 0;
        this.rotMtx = numeric.identity(this.nCh);
        this.rotMtxNodes = new Array(this.order);
        // Input and output nodes
        this.in = this.ctx.createChannelSplitter(this.nCh);
        this.out = this.ctx.createChannelMerger(this.nCh);
        
        // Initialize rotation gains to identity matrix
        for (var n = 1; n <= this.order; n++) {
            
            var gains_n = new Array(2 * n + 1);
            for (var i = 0; i < 2 * n + 1; i++) {
                gains_n[i] = new Array(2 * n + 1);
                for (var j = 0; j < 2 * n + 1; j++) {
                    gains_n[i][j] = this.ctx.createGain();
                    if (i == j) gains_n[i][j].gain.value = 1;
                    else gains_n[i][j].gain.value = 0;
                }
            }
            this.rotMtxNodes[n - 1] = gains_n;
        }
        
        // Create connections
        this.in.connect(this.out, 0, 0); // zeroth order ch. does not rotate
        
        var band_idx = 1;
        for (n = 1; n <= this.order; n++) {
            for (i = 0; i < 2 * n + 1; i++) {
                for (j = 0; j < 2 * n + 1; j++) {
                    this.in.connect(this.rotMtxNodes[n - 1][i][j], band_idx + j, 0);
                    this.rotMtxNodes[n - 1][i][j].connect(this.out, 0, band_idx + i);
                }
            }
            band_idx = band_idx + 2 * n + 1;
        }

        // the gains glide to each new matrix (see GainGlide.js)
        this.glide_ = new GainGlide(this.ctx, (fn) => {
            let band_idx = 1;
            for (let n = 1; n < this.order + 1; n++) {
                for (let i = 0; i < 2 * n + 1; i++) {
                    for (let j = 0; j < 2 * n + 1; j++)
                        fn(this.rotMtxNodes[n - 1][i][j].gain, this.rotMtx[band_idx + i][band_idx + j]);
                }
                band_idx = band_idx + 2 * n + 1;
            }
        });
    }

    updateRotMtx() {

        var yaw = this.yaw * Math.PI / 180;
        var pitch = this.pitch * Math.PI / 180;
        var roll = this.roll * Math.PI / 180;

        this.rotMtx = jshlib.getSHrotMtx(jshlib.yawPitchRoll2Rzyx(yaw, pitch, roll), this.order);
        // console.log('ypr');
        // console.log(this.rotMtx);

        this.applyRotMtx_();
    }

    applyRotMtx_() {
        this.glide_.update();
    }

    // matrix4 is a column-major camera-to-world pose (camera.matrixWorld, or a
    // WebXR view transform): columns 0, 1 and 2 are the camera's right, up and
    // back axes in world space. The picture's world frame is front -Z, left -X,
    // up +Y (dependencies/videojs-xr/projection.js), and ambisonics use x front,
    // y left, z up. With T mapping world to ambisonic axes and R the camera
    // rotation, the field the listener hears is the scene rotated by T R^T T^T:
    //   [[ m10,  m8, -m9 ],
    //    [  m2,  m0, -m1 ],
    //    [ -m6, -m4,  m5 ]]
    // The original matrix lacked the four minus signs: it built the same
    // rotation in a frame turned 180 degrees in yaw, which leaves yaw exact and
    // reverses pitch and roll. Looking 30 degrees up at a source put it 60
    // degrees up instead of straight ahead, and tilting the head in a headset
    // rolled the sound field the wrong way. ?legacyrot restores the old matrix
    // for an A/B by ear (hoast360.js sets window.__hoastLegacyRotation). The
    // switch is read on every call, but this method runs only when the view
    // changes (a head or finger move, and every frame in a headset), so on a
    // view that rests still a flip reaches the gains at the next view change.
    updateRotationFromCamera(matrix4) {
        const m = matrix4;
        const legacy = typeof window !== 'undefined' && window.__hoastLegacyRotation === true;
        const rot = legacy
            ? [[m[10], m[8], m[9]], [m[2], m[0], m[1]], [m[6], m[4], m[5]]]
            : [[m[10], m[8], -m[9]], [m[2], m[0], -m[1]], [-m[6], -m[4], m[5]]];
        this.rotMtx = jshlib.getSHrotMtx(rot, this.order);

        // console.log(this.rotMtx);

        this.applyRotMtx_();
    }
}
