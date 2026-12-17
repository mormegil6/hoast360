// Rotation matrices for real spherical harmonics, the two functions of the
// spherical-harmonic-transform package that HoastRotator uses, written out in
// plain JavaScript so the player no longer pulls in numeric.js. numeric.js
// builds most of its operations at load time with Function(), which a page
// with a Content Security Policy can only allow by permitting 'unsafe-eval'
// for every script it loads. The arithmetic is the package's own, in the same
// order; test/sh-rotation.test.mjs checks it against
// matrices the package produced (bit-identical over 9 million entries when
// the port was made, orders 1 to 5).
//
// The licence block below is kept in dist/hoast360.bundle.js.LICENSE.txt.
/*!
 * Ported from spherical-harmonic-transform (src/index.js) by Archontis
 * Politis, under its BSD 3-clause licence:
 *
 * Copyright (c) 2016, polarch
 * All rights reserved.
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * * Redistributions of source code must retain the above copyright notice, this
 *   list of conditions and the following disclaimer.
 *
 * * Redistributions in binary form must reproduce the above copyright notice,
 *   this list of conditions and the following disclaimer in the documentation
 *   and/or other materials provided with the distribution.
 *
 * * Neither the name of spherical-harmonic-transform nor the names of its
 *   contributors may be used to endorse or promote products derived from
 *   this software without specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
 * AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
 * IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */

// An n x n matrix of zeros, or the identity with one = true.
export function zeros(rows, cols) {
    const m = new Array(rows);
    for (let i = 0; i < rows; i++) m[i] = new Array(cols).fill(0);
    return m;
}

export function identity(n) {
    const m = zeros(n, n);
    for (let i = 0; i < n; i++) m[i][i] = 1;
    return m;
}

function mul3(A, B) {
    const C = zeros(3, 3);
    for (let i = 0; i < 3; i++)
        for (let j = 0; j < 3; j++)
            C[i][j] = A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j];
    return C;
}

// The rotation matrix for ZY'X'' (yaw, pitch, roll) angles in radians.
export function yawPitchRoll2Rzyx(yaw, pitch, roll) {
    const Rx = roll == 0 ? identity(3)
        : [[1, 0, 0], [0, Math.cos(roll), Math.sin(roll)], [0, -Math.sin(roll), Math.cos(roll)]];
    const Ry = pitch == 0 ? identity(3)
        : [[Math.cos(pitch), 0, -Math.sin(pitch)], [0, 1, 0], [Math.sin(pitch), 0, Math.cos(pitch)]];
    const Rz = yaw == 0 ? identity(3)
        : [[Math.cos(yaw), Math.sin(yaw), 0], [-Math.sin(yaw), Math.cos(yaw), 0], [0, 0, 1]];
    return mul3(Rx, mul3(Ry, Rz));
}

// Term P of U, V and W (Ivanic and Ruedenberg, Table II).
function P(i, l, a, b, R_1, R_lm1) {
    const ri1 = R_1[i + 1][2];
    const rim1 = R_1[i + 1][0];
    const ri0 = R_1[i + 1][1];
    if (b == -l) return ri1 * R_lm1[a + l - 1][0] + rim1 * R_lm1[a + l - 1][2 * l - 2];
    if (b == l) return ri1 * R_lm1[a + l - 1][2 * l - 2] - rim1 * R_lm1[a + l - 1][0];
    return ri0 * R_lm1[a + l - 1][b + l - 1];
}

function U(l, m, n, R_1, R_lm1) {
    return P(0, l, m, n, R_1, R_lm1);
}

function V(l, m, n, R_1, R_lm1) {
    if (m == 0) return P(1, l, 1, n, R_1, R_lm1) + P(-1, l, -1, n, R_1, R_lm1);
    if (m > 0) {
        const d = m == 1 ? 1 : 0;
        return P(1, l, m - 1, n, R_1, R_lm1) * Math.sqrt(1 + d) - P(-1, l, -m + 1, n, R_1, R_lm1) * (1 - d);
    }
    const d = m == -1 ? 1 : 0;
    return P(1, l, m + 1, n, R_1, R_lm1) * (1 - d) + P(-1, l, -m - 1, n, R_1, R_lm1) * Math.sqrt(1 + d);
}

// Called only for m != 0, where the w coefficient is non-zero.
function W(l, m, n, R_1, R_lm1) {
    if (m > 0) return P(1, l, m + 1, n, R_1, R_lm1) + P(-1, l, -m - 1, n, R_1, R_lm1);
    return P(1, l, m - 1, n, R_1, R_lm1) - P(-1, l, -m + 1, n, R_1, R_lm1);
}

// The (L+1)^2 x (L+1)^2 block-diagonal rotation matrix for real spherical
// harmonics up to order L, from the 3 x 3 rotation Rxyz, by the recursion of
// Ivanic and Ruedenberg (Eq. 8.1).
export function getSHrotMtx(Rxyz, L) {
    const Nsh = (L + 1) * (L + 1);
    const R = zeros(Nsh, Nsh);
    R[0][0] = 1;

    // the first band is the rotation matrix itself, in the order y, z, x
    const R_1 = [
        [Rxyz[1][1], Rxyz[1][2], Rxyz[1][0]],
        [Rxyz[2][1], Rxyz[2][2], Rxyz[2][0]],
        [Rxyz[0][1], Rxyz[0][2], Rxyz[0][0]],
    ];
    for (let i = 0; i < 3; i++)
        for (let j = 0; j < 3; j++) R[1 + i][1 + j] = R_1[i][j];

    let R_lm1 = R_1;
    let band_idx = 3;
    for (let l = 2; l < L + 1; l++) {
        const R_l = zeros(2 * l + 1, 2 * l + 1);
        for (let m = -l; m < l + 1; m++) {
            for (let n = -l; n < l + 1; n++) {
                const d = m == 0 ? 1 : 0;
                const denom = Math.abs(n) == l ? (2 * l) * (2 * l - 1) : (l * l - n * n);
                let u = Math.sqrt((l * l - m * m) / denom);
                let v = Math.sqrt((1 + d) * (l + Math.abs(m) - 1) * (l + Math.abs(m)) / denom) * (1 - 2 * d) * 0.5;
                let w = Math.sqrt((l - Math.abs(m) - 1) * (l - Math.abs(m)) / denom) * (1 - d) * (-0.5);
                if (u != 0) u = u * U(l, m, n, R_1, R_lm1);
                if (v != 0) v = v * V(l, m, n, R_1, R_lm1);
                if (w != 0) w = w * W(l, m, n, R_1, R_lm1);
                R_l[m + l][n + l] = u + v + w;
            }
        }
        for (let i = 0; i < 2 * l + 1; i++)
            for (let j = 0; j < 2 * l + 1; j++) R[band_idx + 1 + i][band_idx + 1 + j] = R_l[i][j];
        R_lm1 = R_l;
        band_idx = band_idx + 2 * l + 1;
    }
    return R;
}
