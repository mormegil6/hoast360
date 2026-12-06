// Vendored from videojs-xr 0.1.0 (MIT, see LICENSE in this directory) for HOAST360.
// HOAST360 modifications:
//  - DeviceOrientationControls no longer auto-connects in its constructor; when no
//    permission API exists (Android, desktop) it is connected immediately, while on
//    iOS 13+ connection is deferred to enableOrientation(), which must be called
//    from a user gesture so DeviceOrientationEvent.requestPermission() succeeds.
//  - update() waits for the sensor's first real angles, and that first reading
//    sets the view's elevation to the phone's, keeping its heading; enable()
//    starts over from the next reading after an XR session
//  - the heading and tilt steps are taken the short way round (wrapAngle)
//  - the tilt step comes from the elevation of the phone's look direction and
//    the heading step from its azimuth (blended into upstream's Quat2Angle
//    heading near the poles); upstream used Quat2Angle's heading and bank,
//    which a turn of the phone about its screen also moves
//  - the phone turns the view by its own motion; upstream multiplied it by
//    1 + speed, which now sets only the drag rate for fingers and the mouse
//  - halfView (VR180) limits the azimuth to what keeps the horizon filled: 90
//    degrees minus the camera's current horizontal half field of view, recomputed
//    every update, because the player's aspect and the zoom both change it.
//    Upstream used a fixed +-45 degrees, which showed black on a wide player and
//    left the picture's edges out of reach on a narrow one.

import * as THREE from 'three';
import { OrbitControls } from './OrbitControls.js';
import { DeviceOrientationControls } from './DeviceOrientationControls.js';

/**
 * Convert a quaternion to an angle
 *
 * Taken from https://stackoverflow.com/a/35448946
 * Thanks P. Ellul
 */
function Quat2Angle(x, y, z, w) {
    const test = x * y + z * w;

    // singularity at north pole
    if (test > 0.499) {
        const yaw = 2 * Math.atan2(x, w);
        const pitch = Math.PI / 2;
        const roll = 0;

        return new THREE.Vector3(pitch, roll, yaw);
    }

    // singularity at south pole
    if (test < -0.499) {
        const yaw = -2 * Math.atan2(x, w);
        const pitch = -Math.PI / 2;
        const roll = 0;

        return new THREE.Vector3(pitch, roll, yaw);
    }

    const sqx = x * x;
    const sqy = y * y;
    const sqz = z * z;
    const yaw = Math.atan2(2 * y * w - 2 * x * z, 1 - 2 * sqy - 2 * sqz);
    const pitch = Math.asin(2 * test);
    const roll = Math.atan2(2 * x * w - 2 * y * z, 1 - 2 * sqx - 2 * sqz);

    return new THREE.Vector3(pitch, roll, yaw);
}

/**
 * Shortest signed angle, in (-PI, PI]. Quat2Angle's angles wrap at +-PI, so a
 * raw difference taken across the wrap is a whole turn, which update() handed
 * to the orbit as one step. In heading, under the x1.5 gain update() used to
 * apply, that was 540 degrees: the view and the sound field flipped to face
 * backwards once per turn of the phone. In tilt, a whole turn pins the view at
 * a pole.
 */
function wrapAngle(a) {
    a %= 2 * Math.PI;
    if (a > Math.PI) a -= 2 * Math.PI;
    else if (a <= -Math.PI) a += 2 * Math.PI;
    return a;
}

class OrbitOrientationControls {
    constructor(options) {
        this.object = options.camera;
        this.domElement = options.canvas;
        this.orbit = new OrbitControls(this.object, this.domElement);

        // the speed of finger and mouse drags; the phone's own motion turns
        // the view 1:1 (see update())
        this.speed = 0.5;
        this.orbit.target.set(0, 1, -1);
        this.orbit.enableZoom = true;
        this.orbit.enablePan = false;
        this.orbit.rotateSpeed = -this.speed;

        // if orientation is supported
        if (options.orientation) {
            this.orientation = new DeviceOrientationControls(this.object);

            // without a permission API the sensor can be attached right away;
            // iOS 13+ has to wait for enableOrientation() inside a user gesture
            if (!this.orientationNeedsPermission())
                this.orientation.connect();
        }

        // if projection is not full view, limit the rotation so the back half
        // is never shown (recomputed every update, see the header)
        this.halfView = !!options.halfView;
        if (this.halfView)
            this.limitAzimuth_();
    }

    orientationNeedsPermission() {
        return window.DeviceOrientationEvent !== undefined &&
            typeof window.DeviceOrientationEvent.requestPermission === 'function';
    }

    // call from a user gesture handler (click/touchend)
    enableOrientation() {
        if (this.orientation)
            this.orientation.connect();
    }

    limitAzimuth_() {
        const cam = this.object;
        const halfH = Math.atan(Math.tan(cam.fov * Math.PI / 360) * cam.aspect);
        // The aspect is width over height and the player can report a zero
        // size while it is still laying out (0 / 0 is NaN). A NaN limit would
        // make OrbitControls clamp the azimuth to NaN and the camera would
        // never recover, so keep the previous limits until the aspect is real.
        if (!Number.isFinite(halfH)) return;
        const lim = Math.max(0, Math.PI / 2 - halfH);
        this.orbit.minAzimuthAngle = -lim;
        this.orbit.maxAzimuthAngle = lim;
    }

    update() {
        // orientation updates the camera using quaternions and
        // orbit updates the camera using angles. They are incompatible
        // and one update overrides the other. So before
        // orbit overrides orientation we convert our quaternion changes to
        // an angle change. Then save the angle into orbit so that
        // it will take those into account when it updates the camera and overrides
        // our changes
        if (this.orientation && this.orientation.enabled && this.hasOrientationReading_()) {
            this.orientation.update();

            const quat = this.orientation.object.quaternion;
            const currentAngle = Quat2Angle(quat.x, quat.y, quat.z, quat.w);

            // Where the phone points: the elevation and azimuth of its look
            // direction. Turning the phone about its own screen (portrait to
            // landscape) moves neither of them.
            const look = new THREE.Vector3(0, 0, -1).applyQuaternion(quat);
            const el = Math.asin(THREE.MathUtils.clamp(look.y, -1, 1));
            const az = Math.atan2(-look.x, -look.z);

            // The first real reading seeds the last angles. The view keeps its
            // heading (the video's front unless a finger moved it) and takes
            // the elevation the phone actually points at, so an upright phone
            // starts at the horizon; from then on it follows the phone 1:1.
            if (typeof this.lastAngle_ === 'undefined') {
                this.lastAngle_ = currentAngle;
                this.lastEl_ = el;
                this.lastAz_ = az;
                const offset = this.object.position.clone().sub(this.orbit.target);
                const phi = Math.acos(THREE.MathUtils.clamp(offset.y / offset.length(), -1, 1));
                this.orbit.rotateUp(phi - (Math.PI / 2 + el));
            }

            // The tilt step is the change in elevation, which stays within
            // +-90 degrees, so a look past a pole and back ends where it
            // started. The heading step is the change in azimuth near the
            // horizon, blended by cos^2(elevation) into the change in
            // Quat2Angle's heading near the poles, where the azimuth of a look
            // straight up or down is undefined and Quat2Angle's heading (the
            // azimuth of the phone's right edge) is not. Quat2Angle's heading
            // and bank alone moved the view when the phone turned about its
            // screen: until the browser reported the new screen angle, a turn
            // to landscape swung the view sideways and towards a pole, and
            // could leave the tilt off for good.
            const w = Math.cos(el) * Math.cos(el);
            this.orbit.rotateLeft(w * wrapAngle(this.lastAz_ - az) +
                (1 - w) * wrapAngle(this.lastAngle_.z - currentAngle.z));
            this.orbit.rotateUp(this.lastEl_ - el);
            this.lastAngle_ = currentAngle;
            this.lastEl_ = el;
            this.lastAz_ = az;
        }

        if (this.halfView)
            this.limitAzimuth_();
        this.orbit.update();
    }

    // Until an event with real angles arrives, DeviceOrientationControls poses
    // the camera from alpha = beta = gamma = 0, which is straight down. The
    // sensor starts after the listener is attached, so frames run in that
    // state, and seeding the last angle from it made the first real event hand
    // the orbit the phone's whole tilt as one step (90 degrees for an upright
    // phone, 135 under the old x1.5 gain), which pinned the view at the zenith.
    // Where the browser has no sensor data it sends one event with all three
    // angles null.
    hasOrientationReading_() {
        const d = this.orientation.deviceOrientation;
        return !!d && (d.alpha != null || d.beta != null || d.gamma != null);
    }

    dispose() {
        this.orbit.dispose();

        if (this.orientation) {
            this.orientation.dispose();
        }
    }

    enable() {
        this.orbit.enabled = true;

        if (this.orientation) {
            this.orientation.enabled = this.orientation.connected;
            // Seed again from the next reading: the phone moved while the
            // controls were off (during an XR session), and the old last angle
            // would hand the whole difference to the view as one jump.
            this.lastAngle_ = undefined;
        }
    }

    disable() {
        this.orbit.enabled = false;

        if (this.orientation)
            this.orientation.enabled = false;
    }

}

export default OrbitOrientationControls;
