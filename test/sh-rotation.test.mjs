// npm test (node --test test/*.test.mjs)
// SHRotation.js against matrices that spherical-harmonic-transform 0.1.1 (with numeric.js) produced for
// the same angles, and the properties any rotation of real spherical harmonics must have.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getSHrotMtx, yawPitchRoll2Rzyx, identity } from '../dependencies/SHRotation.js';

const ref = JSON.parse(readFileSync(new URL('./sh-rotation.reference.json', import.meta.url), 'utf8'));

test('matches spherical-harmonic-transform exactly', () => {
    assert.ok(ref.cases.length >= 32);
    for (const c of ref.cases) {
        const R = getSHrotMtx(yawPitchRoll2Rzyx(...c.ypr), c.order);
        // through JSON, which keeps every double exactly and writes -0 as 0, as the reference file does
        assert.equal(JSON.stringify(R), JSON.stringify(c.R), `ypr ${c.ypr} order ${c.order}`);
    }
});

test('every matrix is orthogonal (R R^T = I) up to order 5', () => {
    for (let k = 0; k < 200; k++) {
        const ypr = [Math.sin(k) * Math.PI, Math.cos(3 * k) * Math.PI / 2, Math.sin(7 * k) * Math.PI];
        const R = getSHrotMtx(yawPitchRoll2Rzyx(...ypr), 5);
        for (let i = 0; i < R.length; i++) for (let j = 0; j < R.length; j++) {
            let s = 0; for (let n = 0; n < R.length; n++) s += R[i][n] * R[j][n];
            assert.ok(Math.abs(s - (i === j ? 1 : 0)) < 1e-12, `ypr ${ypr} [${i}][${j}] = ${s}`);
        }
    }
});

test('no rotation gives the identity', () => {
    assert.deepEqual(getSHrotMtx(yawPitchRoll2Rzyx(0, 0, 0), 3), identity(16));
});
