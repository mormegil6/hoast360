// Movie-screen meshes for each supported video projection. Kept apart from
// plugin.js so the geometry can be checked without a browser.
//
//  '360'    full equirectangular sphere, one mesh on layer 0, seen by every
//           camera. Built exactly as before this module existed.
//  '180'    180 degrees, mono: the frame is one half-equirect image
//           covering the front hemisphere, 180 degrees across and 180
//           degrees top to bottom.
//  '180_LR' VR180 (180 degrees in stereo), side by side: the left half of
//           the frame is the left eye's hemisphere and the right half the
//           right eye's. Each half gets
//           its own mesh on its own layer. three.js's WebXR cameras render layer
//           1 to the left eye and layer 2 to the right eye (WebXRManager:
//           cameraL.layers.enable(1), cameraR.layers.enable(2)), and the
//           window camera in plugin.js enables layer 1, so a flat screen shows
//           the left eye.
//
// Orientation is the same for every projection: the centre of the image is
// straight ahead (-Z, where the window camera and a WebXR session both start
// out looking), left of the image is to the viewer's left and the top is up.
// The ambisonic rotation is driven by the camera alone (HoastRotator relies on
// this same frame), so keeping the image centre at -Z keeps picture and sound
// aligned exactly as on the 360 path.

export const PROJECTIONS = ['360', '180', '180_LR'];

// Spellings accepted from a URL or a caller. Anything else falls back to '360',
// so a mistyped parameter plays the ordinary stream instead of breaking it.
const ALIASES = {
    '360': '360',
    '180': '180',
    '180mono': '180',
    '180_mono': '180',
    '180_lr': '180_LR',
    '180lr': '180_LR',
    '180sbs': '180_LR',
    'vr180': '180_LR'
};

export function normalizeProjection(value) {
    if (typeof value !== 'string') return '360';
    const key = value.trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(ALIASES, key) ? ALIASES[key] : '360';
}

export function isHalfSphere(projection) {
    return projection === '180' || projection === '180_LR';
}

const RADIUS = 256;

// Segment count matters more than it looks. UV interpolation across a quad is
// LINEAR, but the equirect->sphere mapping is not, so every quad bends whatever
// straight line crosses it. At the stock 32x32 a quad spans 11.25 deg of
// azimuth and the error is plainly visible on a test card: grid lines and
// colour-bar edges visibly undulate, worst at the poles where the azimuth
// segments converge into thin slivers (which is why the DOWN view looked the
// worst). 256x128 puts a quad at ~1.4 deg, cutting the error by roughly the
// square of that ratio, for 65k triangles, nothing for any GPU that is already
// decoding 8K. A hemisphere spans half the azimuth, so 128x128 keeps the same
// ~1.4 deg quad.
function sphereGeometry(THREE, half) {
    return half
        ? new THREE.SphereBufferGeometry(RADIUS, 128, 128, Math.PI / 2, Math.PI)
        : new THREE.SphereBufferGeometry(RADIUS, 256, 128);
}

// Squeeze the geometry's horizontal texture coordinate into one half of a
// side-by-side frame. three.js shifts each pole row by half a segment so every
// pole triangle samples its own quad's midpoint; that leaves one vertex per pole
// just outside 0..1, used by no triangle. The clamp only keeps those two inside
// the eye's half and changes nothing that is drawn. (Linear filtering still
// blends half a texel across the u = 0.5 seam, as any side-by-side player does.)
function remapToHalf(geometry, offset) {
    const uv = geometry.attributes.uv;
    for (let i = 0; i < uv.count; i++) {
        const u = Math.min(1, Math.max(0, uv.getX(i)));
        uv.setX(i, u * 0.5 + offset);
    }
    uv.needsUpdate = true;
}

// The transform the 360 path has always used: mirror X so the image is not
// reversed when seen from inside, then turn a quarter so the image centre
// faces -Z. A hemisphere spanning phi = 90..270 degrees lands centred on -Z
// under the same transform, which is why it starts at Math.PI / 2.
function placeScreen(mesh) {
    mesh.position.set(0, 0, 0);
    mesh.scale.x = -1;
    mesh.quaternion.setFromAxisAngle({ x: 0, y: 1, z: 0 }, -Math.PI / 2);
    return mesh;
}

export function buildMovieScreens(THREE, projection, texture) {
    const p = normalizeProjection(projection);
    const material = new THREE.MeshBasicMaterial({ map: texture, side: THREE.BackSide });

    if (p === '360') {
        return [placeScreen(new THREE.Mesh(sphereGeometry(THREE, false), material))];
    }

    if (p === '180') {
        return [placeScreen(new THREE.Mesh(sphereGeometry(THREE, true), material))];
    }

    // '180_LR'
    const leftGeometry = sphereGeometry(THREE, true);
    remapToHalf(leftGeometry, 0);
    const left = placeScreen(new THREE.Mesh(leftGeometry, material));
    left.layers.set(1);

    const rightGeometry = sphereGeometry(THREE, true);
    remapToHalf(rightGeometry, 0.5);
    const right = placeScreen(new THREE.Mesh(rightGeometry, material));
    right.layers.set(2);

    return [left, right];
}
