import test from 'node:test';
import assert from 'node:assert/strict';
import { computeReprojectHomography, homographyCoversViewport } from '../web/q72-reproject.mjs';

function rotYXZ(yaw, pitch, roll) {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const cx = Math.cos(pitch), sx = Math.sin(pitch);
  const cz = Math.cos(roll), sz = Math.sin(roll);
  // Column-major 4x4 rotation matrix
  return new Float32Array([
    cy * cz + sy * sx * sz, cx * sz, -sy * cz + cy * sx * sz, 0,
    -cy * sz + sy * sx * cz, cx * cz, sy * sz + cy * sx * cz, 0,
    sy * cx, -sx, cy * cx, 0,
    0, 1.6, 0, 1,
  ]);
}

test('computeReprojectHomography cancels identical non-zero 3D head orientation to pure overscan scale', () => {
  const curProj = new Float32Array([
    0.9027, 0, 0, 0,
    0, 0.8355, 0, 0,
    -0.2425, -0.1932, -1.0002, -1,
    0, 0, -0.20002, 0,
  ]);
  const capProj = new Float32Array(curProj);
  capProj[0] /= 1.20;
  capProj[5] /= 1.20;

  for (const [y, p, r] of [[0.7, 0.4, -0.2], [-1.2, -0.5, 0.3], [2.4, 0.6, 0.1]]) {
    const pose = rotYXZ(y, p, r);
    const H = computeReprojectHomography(pose, capProj, pose, curProj);
    assert.equal(homographyCoversViewport(H), true, `failed for y=${y} p=${p} r=${r} H=${Array.from(H)}`);
    assert.ok(Math.abs(H[0] - 1 / 1.20) < 1e-4, `H[0]=${H[0]}`);
    assert.ok(Math.abs(H[4] - 1 / 1.20) < 1e-4, `H[4]=${H[4]}`);
    assert.ok(Math.abs(H[1]) < 1e-5 && Math.abs(H[2]) < 1e-5 && Math.abs(H[3]) < 1e-5 && Math.abs(H[5]) < 1e-5);
  }
});
