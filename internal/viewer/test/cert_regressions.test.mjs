// cert_regressions.test.mjs — Regression tests locking down every historical
// Quest 3 failure mode (v6 sky/walk warp, v7 look-down sway + binocular P[8]
// divergence, v8 cadence, v9 floor-desync + post-burst queue latency).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  adaptivePhysicalSwayInvDepth,
  applyHomography,
  computeAdaptiveReprojectHomography,
  computeReprojectHomography,
  homographyCoversViewport,
} from '../web/q72-reproject.mjs';
import { IWSDKInputLocomotor } from '../web/iwsdk-input-locomotion.mjs';

function rotYXZ(yaw, pitch, roll, tx = 0, ty = 1.6, tz = 0) {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const cx = Math.cos(pitch), sx = Math.sin(pitch);
  const cz = Math.cos(roll), sz = Math.sin(roll);
  return new Float32Array([
    cy * cz + sy * sx * sz, cx * sz, -sy * cz + cy * sx * sz, 0,
    -cy * sz + sy * sx * cz, cx * cz, sy * sz + cy * sx * cz, 0,
    sy * cx, -sx, cy * cx, 0,
    tx, ty, tz, 1,
  ]);
}

function questProj(eye, os = 1.0) {
  const p8 = eye === 0 ? -0.2425 : 0.2425;
  return new Float32Array([
    0.9027 / os, 0, 0, 0,
    0, 0.8355 / os, 0, 0,
    p8, -0.1932, -1.0002, -1,
    0, 0, -0.20002, 0,
  ]);
}

describe('Certification Regressions (v6-v9)', () => {
  it('v6 sky-walk invariant: looking up >= +12 deg yields invDepth === 0 and pure rotational ATW', () => {
    for (const pitchDeg of [13, 25, 40, 55, 75]) {
      const pitch = (pitchDeg * Math.PI) / 180;
      const cap = rotYXZ(0.2, pitch, 0, 0, 1.6, 0);
      const cur = rotYXZ(0.2, pitch, 0, 0.05, 1.6, -0.12);
      assert.equal(adaptivePhysicalSwayInvDepth(cur), 0, `pitch=${pitchDeg}deg must have invDepth=0`);
      const HAdapt = computeAdaptiveReprojectHomography(cap, questProj(0, 1.18), cur, questProj(0, 1.0), 1.0);
      const HPure = computeReprojectHomography(cap, questProj(0, 1.18), cur, questProj(0, 1.0), 0);
      for (let i = 0; i < 9; i++) {
        assert.ok(Math.abs(HAdapt[i] - HPure[i]) < 1e-6, `pitch=${pitchDeg}deg H[${i}] diverged from pure rotation`);
      }
    }
  });

  it('v6/v7 tangential-only invariant: forward/backward physical lean produces ZERO Hitchcock zoom & ZERO Quest P[8] cross-eye shift', () => {
    // Looking down -30 deg at chessboard, head leans forward along view axis (pure tz)
    const pitch = (-30 * Math.PI) / 180;
    const cap = rotYXZ(0, pitch, 0, 0, 1.6, 0);
    // Forward direction in world is -col2 = (0, sin(pitch), -cos(pitch))
    const fwdX = -cap[8], fwdY = -cap[9], fwdZ = -cap[10];
    const cur = rotYXZ(0, pitch, 0, fwdX * 0.08, 1.6 + fwdY * 0.08, fwdZ * 0.08);
    for (const eye of [0, 1]) {
      const HAdapt = computeAdaptiveReprojectHomography(cap, questProj(eye, 1.18), cur, questProj(eye, 1.0), 1.0);
      const HPure = computeReprojectHomography(cap, questProj(eye, 1.18), cur, questProj(eye, 1.0), 0);
      for (let i = 0; i < 9; i++) {
        assert.ok(Math.abs(HAdapt[i] - HPure[i]) < 1e-5, `eye=${eye} forward lean leaked into H[${i}]`);
      }
    }
  });

  it('v7 look-down chessboard VOR lock: lateral sway shifts both asymmetric Quest eyes identically with zero cross-eye vergence error', () => {
    const pitch = (-32 * Math.PI) / 180;
    const cap = rotYXZ(0, pitch, 0, 0, 1.6, 0);
    const cur = rotYXZ(0, pitch, 0, 0.06, 1.6, 0); // 6 cm lateral sway right
    const invD = adaptivePhysicalSwayInvDepth(cur);
    assert.ok(invD > 0.4 && invD < 1.3, `expected tabletop/floor invD in (0.4, 1.3), got ${invD}`);

    const HL = computeAdaptiveReprojectHomography(cap, questProj(0, 1.2), cur, questProj(0, 1.0), 1.0);
    const HR = computeAdaptiveReprojectHomography(cap, questProj(1, 1.2), cur, questProj(1, 1.0), 1.0);
    assert.equal(homographyCoversViewport(HL), true);
    assert.equal(homographyCoversViewport(HR), true);

    const uvPureL = applyHomography(computeReprojectHomography(cap, questProj(0, 1.2), cap, questProj(0, 1.0), 0), 0, 0);
    const uvPureR = applyHomography(computeReprojectHomography(cap, questProj(1, 1.2), cap, questProj(1, 1.0), 0), 0, 0);
    const uvL = applyHomography(HL, 0, 0);
    const uvR = applyHomography(HR, 0, 0);
    const duL = uvL.u - uvPureL.u;
    const duR = uvR.u - uvPureR.u;
    assert.ok(duL > 0.01 && duR > 0.01, `expected positive VOR shift, got duL=${duL}, duR=${duR}`);
    assert.ok(Math.abs(duL - duR) < 1e-4, `binocular divergence detected: duL=${duL} vs duR=${duR}`);
  });

  it('v7/v9 swayReprojectGain disables during thumbstick walk and engages briskly (45..135 ms) after stop', () => {
    const loc = new IWSDKInputLocomotor({ slideSpeed: 2.0, deadzone: 0.16 });
    loc.lastTimeMs = 1000;
    loc.stepLocomotion({ dtSec: 0.05, headForwardXZ: [0, -1], leftStickY: -0.9 });
    assert.equal(loc.swayReprojectGain(1000), 0);
    assert.equal(loc.swayReprojectGain(1040), 0);
    const mid = loc.swayReprojectGain(1090);
    assert.ok(mid > 0.45 && mid < 0.55, `expected smooth midpoint ~0.5 at +90 ms, got ${mid}`);
    assert.equal(loc.swayReprojectGain(1140), 1);
  });

  it('v9 floor-lock invariant: clearing absorbMat keeps local-floor Y and +Y gravity exact with zero tilt', () => {
    const loc = new IWSDKInputLocomotor();
    loc.rigX = 1.25;
    loc.rigZ = -0.8;
    loc.rigYaw = Math.PI / 4;
    // Simulate clearing absorbMat on refSpace.reset
    loc.absorbMat = null;
    const localHead = rotYXZ(0.3, -0.2, 0.0, 0.1, 1.62, -0.2);
    const world = loc.worldMatrix(localHead);
    // Floor height Y must remain exact (1.62 m) and horizon roll must stay 0 (rightY == 0)
    assert.ok(Math.abs(world[13] - 1.62) < 1e-6, `floor Y drifted: ${world[13]}`);
    assert.ok(Math.abs(world[1]) < 1e-6, `horizon tilted (rightY=${world[1]})`);
  });
});
