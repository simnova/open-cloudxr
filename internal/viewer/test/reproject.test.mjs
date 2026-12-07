import test from 'node:test';
import assert from 'node:assert/strict';
import {
  adaptivePhysicalSwayInvDepth,
  applyHomography,
  computeAdaptiveReprojectHomography,
  computeReprojectHomography,
  DEFAULT_PARALLAX_DEPTH_M,
  homographyCoversViewport,
} from '../web/q72-reproject.mjs';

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

function symProj(f = 1.0, os = 1.0) {
  return new Float32Array([
    f / os, 0, 0, 0,
    0, f / os, 0, 0,
    0, 0, -1.001, -1,
    0, 0, -0.10005, 0,
  ]);
}

test('planar-parallax reprojection compensates lateral sway in exact VOR direction', () => {
  const curProj = symProj(1.0, 1.0);
  const capProj = symProj(1.0, 1.15);
  const capC2W = rotYXZ(0, 0, 0);
  const curC2W = rotYXZ(0, 0, 0);
  // Head sways RIGHT by +0.11 m. A stationary object directly ahead at z = -2.2 m
  // now sits at current NDC x = -0.11 / 2.2 = -0.05 (to the user's left).
  curC2W[12] += 0.11;

  const H = computeReprojectHomography(capC2W, capProj, curC2W, curProj, DEFAULT_PARALLAX_DEPTH_M);
  assert.equal(homographyCoversViewport(H), true);
  // Sampling at current NDC x = -0.05 must land back on capture center (u = 0.5, v = 0.5).
  const uvObj = applyHomography(H, -0.11 / DEFAULT_PARALLAX_DEPTH_M, 0);
  assert.equal(uvObj.valid, true);
  assert.ok(Math.abs(uvObj.u - 0.5) < 1e-4, `expected u=0.5, got ${uvObj.u}`);
  assert.ok(Math.abs(uvObj.v - 0.5) < 1e-4, `expected v=0.5, got ${uvObj.v}`);
  // Center of current viewport (nx = 0) samples to the RIGHT of capture center (u > 0.5),
  // shifting the rendered world LEFT on screen.
  const uvCenter = applyHomography(H, 0, 0);
  assert.ok(uvCenter.u > 0.52, `expected u > 0.52, got ${uvCenter.u}`);
});

test('planar-parallax reprojection magnifies smoothly on forward sway', () => {
  const curProj = symProj(1.0, 1.0);
  const capProj = symProj(1.0, 1.15);
  const capC2W = rotYXZ(0, 0, 0);
  const curC2W = rotYXZ(0, 0, 0);
  // Head leans FORWARD by 0.15 m along -Z.
  curC2W[14] -= 0.15;

  const H = computeReprojectHomography(capC2W, capProj, curC2W, curProj, DEFAULT_PARALLAX_DEPTH_M);
  assert.equal(homographyCoversViewport(H), true);
  // An off-center pixel (nx = +0.5) samples closer to capture center than pure identity (zoom-in / loom).
  const uvPure = applyHomography(computeReprojectHomography(capC2W, capProj, capC2W, curProj), 0.5, 0);
  const uvLoom = applyHomography(H, 0.5, 0);
  assert.equal(uvLoom.valid, true);
  assert.ok(uvLoom.u < uvPure.u, `expected forward loom uvLoom.u (${uvLoom.u}) < uvPure.u (${uvPure.u})`);
});

test('planar-parallax reprojection clamps large sways and skips teleport jumps cleanly', () => {
  const curProj = symProj(1.0, 1.0);
  const capProj = symProj(1.0, 1.15);
  const capC2W = rotYXZ(0.8, 0, 0);
  // 1) Teleport jump (3.0 m): skips parallax, stays exact rotational identity.
  const teleC2W = rotYXZ(0.8, 0, 0);
  teleC2W[12] += 3.0;
  const Htele = computeReprojectHomography(capC2W, capProj, teleC2W, curProj);
  const Hpure = computeReprojectHomography(capC2W, capProj, capC2W, curProj);
  assert.deepEqual(Array.from(Htele), Array.from(Hpure));
  // 2) Extreme single-frame sway (0.50 m): clamped to 0.18 m, keeps H[8] > 0.
  const bigSway = rotYXZ(0.8, 0, 0);
  bigSway[14] += 0.50;
  const Hbig = computeReprojectHomography(capC2W, capProj, bigSway, curProj);
  assert.ok(Hbig && Hbig[8] > 0.5, `expected positive H[8], got ${Hbig?.[8]}`);
});

test('directional frustum shift P[8] extends turn coverage with zero stationary distortion', () => {
  const curProj = symProj(1.0, 1.0);
  const capProj = symProj(1.0, 1.20);
  capProj[8] += 0.04; // shift capture frustum slightly right for a rightward whip-pan
  const capC2W = rotYXZ(0, 0, 0);
  // 1) Stationary head: viewport still covered with exact center ray mapping cleanly.
  const Hstill = computeReprojectHomography(capC2W, capProj, capC2W, curProj);
  assert.equal(homographyCoversViewport(Hstill), true);
  // 2) Rightward yaw turn (yaw = -0.10 rad -> looking right in RH coords): covered cleanly!
  const curTurnR = rotYXZ(-0.10, 0, 0);
  const Hturn = computeReprojectHomography(capC2W, capProj, curTurnR, curProj);
  assert.equal(homographyCoversViewport(Hturn), true);
});

test('sitting-to-standing vertical shift compensates smoothly and guards >90deg snap turns cleanly', () => {
  const curProj = new Float32Array([
    0.9027, 0, 0, 0,
    0, 0.8355, 0, 0,
    -0.2425, -0.1932, -1.0002, -1,
    0, 0, -0.20002, 0,
  ]);
  const capProj = new Float32Array(curProj);
  capProj[0] /= 1.18;
  capProj[5] /= 1.18;

  // Smooth stand-up (+0.12 m over 55 ms) on asymmetric Quest 3 optics: stays covered & VOR-aligned.
  const sitC2W = rotYXZ(0.2, -0.05, 0);
  sitC2W[13] = 1.10;
  const standStep = new Float32Array(sitC2W);
  standStep[13] = 1.22;
  const Hstand = computeReprojectHomography(sitC2W, capProj, standStep, curProj, DEFAULT_PARALLAX_DEPTH_M);
  assert.ok(Hstand && Hstand[8] > 0.5);
  assert.equal(homographyCoversViewport(Hstand), true);

  // Instant +0.65 m sitting->standing Guardian reset: clamped safely, finite H[8] > 0.
  const standJump = new Float32Array(sitC2W);
  standJump[13] = 1.75;
  const Hjump = computeReprojectHomography(sitC2W, capProj, standJump, curProj, DEFAULT_PARALLAX_DEPTH_M);
  assert.ok(Hjump && Number.isFinite(Hjump[8]) && Hjump[8] > 0.5);

  // 180-degree behind-the-head snap-turn: homography rejects cleanly (H[8] <= 0 or null) without NaN.
  const behind = rotYXZ(0.2 + Math.PI, -0.05, 0);
  const Hbehind = computeReprojectHomography(sitC2W, capProj, behind, curProj, DEFAULT_PARALLAX_DEPTH_M);
  assert.ok(!Hbehind || !(Hbehind[8] > 1e-6), 'expected 180-deg turn to reject cleanly');
});

test('pure rotational ATW (refDepthM=0) has zero sky warp and zero asymmetric binocular vergence shift when walking forward looking up', () => {
  // Real Quest 3 asymmetric optics: P[8] = -0.2425 (L) and +0.2425 (R).
  const curProjL = new Float32Array([0.9027385, 0, 0, 0, 0, 0.83547896, 0, 0, -0.24251266, -0.19318742, -1.0002, -1, 0, 0, -0.20002, 0]);
  const curProjR = new Float32Array([0.9027385, 0, 0, 0, 0, 0.83547896, 0, 0, +0.24251266, -0.19318742, -1.0002, -1, 0, 0, -0.20002, 0]);
  const capProjL = new Float32Array(curProjL); capProjL[0] /= 1.15; capProjL[5] /= 1.15;
  const capProjR = new Float32Array(curProjR); capProjR[0] /= 1.15; capProjR[5] /= 1.15;

  const pitch = 45 * Math.PI / 180;
  const cap = rotYXZ(0, pitch, 0);
  const cur = new Float32Array(cap);
  cur[14] -= 0.14; // walked forward 14 cm while looking up 45 deg at the sky

  const H_stillL = computeReprojectHomography(cap, capProjL, cap, curProjL, 0);
  const H_walkL = computeReprojectHomography(cap, capProjL, cur, curProjL, 0);
  const H_stillR = computeReprojectHomography(cap, capProjR, cap, curProjR, 0);
  const H_walkR = computeReprojectHomography(cap, capProjR, cur, curProjR, 0);

  assert.equal(homographyCoversViewport(H_walkL), true);
  assert.equal(homographyCoversViewport(H_walkR), true);
  for (const [nx, ny] of [[0, -0.8], [0, 0], [0, 0.8], [0.8, 0.8], [-0.8, 0.8]]) {
    const aL = applyHomography(H_stillL, nx, ny);
    const bL = applyHomography(H_walkL, nx, ny);
    const aR = applyHomography(H_stillR, nx, ny);
    const bR = applyHomography(H_walkR, nx, ny);
    assert.ok(Math.abs(bL.u - aL.u) < 1e-6 && Math.abs(bL.v - aL.v) < 1e-6, `L sky warp at (${nx},${ny})`);
    assert.ok(Math.abs(bR.u - aR.u) < 1e-6 && Math.abs(bR.v - aR.v) < 1e-6, `R sky warp at (${nx},${ny})`);
  }
});

test('computeAdaptiveReprojectHomography locks look-down sway without sky warp or binocular vergence shift', () => {
  const curProjL = new Float32Array([0.9027385, 0, 0, 0, 0, 0.83547896, 0, 0, -0.24251266, -0.19318742, -1.0002, -1, 0, 0, -0.20002, 0]);
  const curProjR = new Float32Array([0.9027385, 0, 0, 0, 0, 0.83547896, 0, 0, +0.24251266, -0.19318742, -1.0002, -1, 0, 0, -0.20002, 0]);
  const capProjL = new Float32Array(curProjL); capProjL[0] /= 1.15; capProjL[5] /= 1.15;
  const capProjR = new Float32Array(curProjR); capProjR[0] /= 1.15; capProjR[5] /= 1.15;

  // 1) Looking UP (+35 deg at sky) while moving: invD == 0 -> exact pure rotation (0 px sky warp).
  const upCap = rotYXZ(0, 35 * Math.PI / 180, 0);
  const upCur = new Float32Array(upCap); upCur[14] -= 0.12; upCur[12] += 0.05;
  assert.equal(adaptivePhysicalSwayInvDepth(upCur), 0);
  const HupStill = computeAdaptiveReprojectHomography(upCap, capProjL, upCap, curProjL, 1.0);
  const HupMove = computeAdaptiveReprojectHomography(upCap, capProjL, upCur, curProjL, 1.0);
  assert.deepEqual(Array.from(HupMove), Array.from(HupStill));

  // 2) Looking DOWN (-50 deg at chessboard/floor) and swaying RIGHT (+6 cm):
  //    VOR shifts view symmetrically in L and R (identical du in both eyes -> 0 binocular vergence shift!).
  const dnCap = rotYXZ(0, -50 * Math.PI / 180, 0);
  const dnCur = new Float32Array(dnCap); dnCur[12] += 0.06;
  const invD = adaptivePhysicalSwayInvDepth(dnCur);
  assert.ok(invD > 0.6 && invD < 1.1, `expected downward invD ~0.8 m^-1, got ${invD}`);
  const HdnL0 = computeAdaptiveReprojectHomography(dnCap, capProjL, dnCap, curProjL, 1.0);
  const HdnL1 = computeAdaptiveReprojectHomography(dnCap, capProjL, dnCur, curProjL, 1.0);
  const HdnR0 = computeAdaptiveReprojectHomography(dnCap, capProjR, dnCap, curProjR, 1.0);
  const HdnR1 = computeAdaptiveReprojectHomography(dnCap, capProjR, dnCur, curProjR, 1.0);
  assert.equal(homographyCoversViewport(HdnL1), true);
  assert.equal(homographyCoversViewport(HdnR1), true);
  const duL = applyHomography(HdnL1, 0, 0).u - applyHomography(HdnL0, 0, 0).u;
  const duR = applyHomography(HdnR1, 0, 0).u - applyHomography(HdnR0, 0, 0).u;
  assert.ok(duL > 0.015, `expected positive VOR shift duL > 0.015, got ${duL}`);
  assert.ok(Math.abs(duL - duR) < 1e-5, `expected zero L/R vergence divergence, got duL=${duL} duR=${duR}`);

  // 3) Pure axial movement along gaze ray (tz only) when looking down: 0 px zoom & 0 px vergence!
  const fwd = [-dnCap[8], -dnCap[9], -dnCap[10]];
  const dnAxial = new Float32Array(dnCap);
  dnAxial[12] += fwd[0] * 0.08; dnAxial[13] += fwd[1] * 0.08; dnAxial[14] += fwd[2] * 0.08;
  const HaxL = computeAdaptiveReprojectHomography(dnCap, capProjL, dnAxial, curProjL, 1.0);
  assert.ok(Math.abs(applyHomography(HaxL, 0.7, 0.7).u - applyHomography(HdnL0, 0.7, 0.7).u) < 1e-5);
  assert.ok(Math.abs(applyHomography(HaxL, 0.7, 0.7).v - applyHomography(HdnL0, 0.7, 0.7).v) < 1e-5);

  // 4) Thumbstick slide active (swayGain=0): exact pure rotation even when looking down!
  const Hslide = computeAdaptiveReprojectHomography(dnCap, capProjL, dnCur, curProjL, 0.0);
  assert.deepEqual(Array.from(Hslide), Array.from(HdnL0));
});
