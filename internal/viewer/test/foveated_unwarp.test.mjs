import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fovFwd1D, fovInv1D, fovFwdUV, fovInvUV, fovDensity1D, QUEST_FOVEATED_REPROJECT_FS,
} from '../web/foveated-unwarp.mjs';

test('identity at k = 0', () => {
  for (let i = 0; i <= 100; i++) {
    const u = i / 100;
    assert.equal(fovFwd1D(u, 0.5, 0), u);
    assert.equal(fovInv1D(u, 0.5, 0), u);
  }
});

test('exact analytical round-trip across [0,1]^2, off-center gaze, and k in [0, 1.2]', () => {
  const centers = [
    [0.5, 0.5], [0.20, 0.80], [0.80, 0.20], [0.68, 0.38], [0.33, 0.61],
  ];
  const ks = [0.0, 0.25, 0.35, 0.50, 0.85, 1.00, 1.20];
  let maxErr = 0;
  for (const [cx, cy] of centers) {
    for (const k of ks) {
      for (let ix = 0; ix <= 40; ix++) {
        for (let iy = 0; iy <= 40; iy++) {
          const u = ix / 40;
          const v = iy / 40;
          const [ex, ey] = fovFwdUV(u, v, cx, cy, k, k);
          assert.ok(ex >= 0 && ex <= 1 && ey >= 0 && ey <= 1, 'encoded UV out of bounds');
          const [ru, rv] = fovInvUV(ex, ey, cx, cy, k, k);
          maxErr = Math.max(maxErr, Math.abs(ru - u), Math.abs(rv - v));
          // Also check float32 precision round-trip (matching GPU shader)
          const ex32 = Math.fround(ex), ey32 = Math.fround(ey);
          const [ru32, rv32] = fovInvUV(ex32, ey32, Math.fround(cx), Math.fround(cy), Math.fround(k), Math.fround(k));
          assert.ok(Math.abs(ru32 - u) < 1e-5 && Math.abs(rv32 - v) < 1e-5, 'float32 round-trip drift');
        }
      }
      // Gaze center is a fixed point
      const [gx, gy] = fovFwdUV(cx, cy, cx, cy, k, k);
      assert.ok(Math.abs(gx - cx) < 1e-12 && Math.abs(gy - cy) < 1e-12);
      // Center linear density == 1 + k, edge == 1 / (1 + k)
      assert.ok(Math.abs(fovDensity1D(cx, cx, k) - (1 + k)) < 1e-9);
      assert.ok(Math.abs(fovDensity1D(1.0, cx, k) - 1 / (1 + k)) < 1e-9);
      assert.ok(Math.abs(fovDensity1D(0.0, cx, k) - 1 / (1 + k)) < 1e-9);
    }
  }
  assert.ok(maxErr < 1e-12, `float64 round-trip error too large: ${maxErr}`);
});

test('Quest GLSL shader string contains required uniforms and boundary guards', () => {
  for (const tok of ['uniform vec2 uFovCenter', 'uniform vec2 uFovK', 'fovFwd1D', 'texture2D(t, encUV)']) {
    assert.ok(QUEST_FOVEATED_REPROJECT_FS.includes(tok), `missing token ${tok}`);
  }
});
