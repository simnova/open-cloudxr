import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  INPUT_LEN,
  COMBINED_LEN,
  HAPTIC_LEN,
  composeRigMat4,
  encodeInputDatagram,
  encodeCombinedDatagram,
  isQ72H,
  decodeQ72H,
  IWSDKInputLocomotor,
} from '../web/iwsdk-input-locomotion.mjs';
import { computeReprojectHomography } from '../web/q72-reproject.mjs';

function id4() {
  return new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ]);
}

function questProj() {
  return new Float32Array([
    0.85, 0, 0, 0,
    0, 0.85, 0, 0,
    -0.24, -0.19, -1.001, -1,
    0, 0, -0.1, 0,
  ]);
}

// YXZ rotation (R = Ry * Rx * Rz) in column-major order, as in cert_regressions.
function rotYXZMat4(yaw, pitch, roll, tx = 0, ty = 0, tz = 0) {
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

// Pure planar yaw+XZ matrix, built independently from known yaw/tx/tz.
function planarMat4(yaw, tx, tz) {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return new Float32Array([
    c, 0, -s, 0,
    0, 1, 0, 0,
    s, 0, c, 0,
    tx, 0, tz, 1,
  ]);
}

function mulMat4(a, b) {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

// Inverse of a rigid transform (orthonormal rotation + translation).
function invertRigidMat4(m) {
  const out = new Float32Array(16);
  out[0] = m[0]; out[1] = m[4]; out[2] = m[8];
  out[4] = m[1]; out[5] = m[5]; out[6] = m[9];
  out[8] = m[2]; out[9] = m[6]; out[10] = m[10];
  const tx = m[12], ty = m[13], tz = m[14];
  out[12] = -(out[0] * tx + out[4] * ty + out[8] * tz);
  out[13] = -(out[1] * tx + out[5] * ty + out[9] * tz);
  out[14] = -(out[2] * tx + out[6] * ty + out[10] * tz);
  out[15] = 1;
  return out;
}

function matYaw(m) {
  return Math.atan2(m[8], m[10]);
}

function angleDiff(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return d;
}

describe('IWSDKInputLocomotor & Q72I wire encoding', () => {
  it('encodes a 252-byte Q72I datagram with exact little-endian offsets', () => {
    const dg = encodeInputDatagram({
      seq: 77,
      teleX: -1.5,
      teleZ: 2.25,
      teleActive: true,
      hands: [
        {
          mode: 1,
          grip: [-0.3, 1.1, -0.4],
          aim: [0, 0, -1],
          trigger: 0.75,
          squeeze: 0.25,
          tips: [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]],
        },
        {
          mode: 2,
          grip: [0.3, 1.2, -0.5],
          aim: [0.1, -0.2, -0.97],
          trigger: 0.9,
          squeeze: 0.0,
          tips: [
            [0.25, 1.25, -0.55, 1],
            [0.27, 1.26, -0.56, 1],
            [0.30, 1.27, -0.57, 1],
            [0.33, 1.26, -0.56, 1],
            [0.35, 1.24, -0.54, 1],
          ],
        },
      ],
    });
    assert.equal(dg.length, INPUT_LEN);
    assert.equal(new TextDecoder().decode(dg.subarray(0, 4)), 'Q72I');
    const v = new DataView(dg.buffer);
    assert.equal(v.getUint32(4, true), 77);
    assert.equal(v.getFloat32(8, true), -1.5);
    assert.equal(v.getFloat32(12, true), 2.25);
    assert.equal(v.getUint32(16, true), 1);
    // Left controller (offset 20)
    assert.equal(dg[20], 1);
    assert.ok(Math.abs(v.getFloat32(24, true) - (-0.3)) < 1e-6);
    assert.ok(Math.abs(v.getFloat32(48, true) - 0.75) < 1e-6);
    // Right articulated hand (offset 20 + 116 = 136)
    assert.equal(dg[136], 2);
    assert.ok(Math.abs(v.getFloat32(136 + 36, true) - 0.25) < 1e-6);
    assert.equal(v.getFloat32(136 + 36 + 12, true), 1);

    // Combined 536-byte Q72X wrapper
    const fakePose = new Uint8Array(280);
    fakePose.set(new TextEncoder().encode('Q72P'), 0);
    const comb = encodeCombinedDatagram(fakePose, dg);
    assert.equal(comb.length, COMBINED_LEN);
    assert.equal(new TextDecoder().decode(comb.subarray(0, 4)), 'Q72X');
    assert.equal(new TextDecoder().decode(comb.subarray(4, 8)), 'Q72P');
    assert.equal(new TextDecoder().decode(comb.subarray(284, 288)), 'Q72I');
  });

  it('slides forward along head XZ direction and respects deadzone', () => {
    const loc = new IWSDKInputLocomotor({ slideSpeed: 2.0, deadzone: 0.16 });
    // Within deadzone -> zero motion
    loc.stepLocomotion({ dtSec: 0.1, headForwardXZ: [0, -1], leftStickX: 0.1, leftStickY: -0.1 });
    assert.equal(loc.rigX, 0);
    assert.equal(loc.rigZ, 0);

    // Push forward (WebXR gamepad Y = -1) -> move along (0, -1) by 0.2 m
    loc.stepLocomotion({ dtSec: 0.1, headForwardXZ: [0, -1], leftStickY: -1.0 });
    assert.ok(Math.abs(loc.rigX) < 1e-6);
    assert.ok(Math.abs(loc.rigZ - (-0.2)) < 1e-6);

    // Strafe right (X = +1) when facing -Z -> moves along +X
    loc.stepLocomotion({ dtSec: 0.1, headForwardXZ: [0, -1], leftStickX: 1.0 });
    assert.ok(Math.abs(loc.rigX - 0.2) < 1e-6);
  });

  it('performs comfort Snap Turn with hysteresis and Smooth Turn when configured', () => {
    const loc = new IWSDKInputLocomotor({ snapTurnDeg: 30, turnMode: 'snap' });
    // Push right -> -30 deg
    loc.stepLocomotion({ dtSec: 0.011, headForwardXZ: [0, -1], rightStickX: 0.9 });
    assert.ok(Math.abs(loc.rigYaw - (-Math.PI / 6)) < 1e-6);
    // Holding right -> does NOT re-trigger until released below 0.25
    loc.stepLocomotion({ dtSec: 0.011, headForwardXZ: [0, -1], rightStickX: 0.9 });
    assert.ok(Math.abs(loc.rigYaw - (-Math.PI / 6)) < 1e-6);
    // Release -> re-arms; push left -> back to 0
    loc.stepLocomotion({ dtSec: 0.011, headForwardXZ: [0, -1], rightStickX: 0.0 });
    loc.stepLocomotion({ dtSec: 0.011, headForwardXZ: [0, -1], rightStickX: -0.9 });
    assert.ok(Math.abs(loc.rigYaw) < 1e-6);

    // Smooth turn mode
    loc.turnMode = 'smooth';
    loc.stepLocomotion({ dtSec: 0.1, headForwardXZ: [0, -1], rightStickX: 1.0 });
    assert.ok(loc.rigYaw < -0.1);
  });

  it('aims floor Teleport landing ring while held and commits rig position on release', () => {
    const loc = new IWSDKInputLocomotor();
    // Aim down-forward from y=1.2 along (0, -0.4, -0.9165) -> hits y=0 at t=3.0, z=-2.75
    loc.stepLocomotion({
      dtSec: 0.011,
      headForwardXZ: [0, -1],
      rightStickY: -0.9,
      aimOrigin: [0, 1.2, 0],
      aimDir: [0, -0.4, -0.9165151],
    });
    assert.equal(loc.teleAiming, true);
    assert.equal(loc.rigZ, 0); // not teleported yet
    assert.ok(Math.abs(loc.teleZ - (-2.749545)) < 1e-3);

    // Release stick -> commits teleport
    loc.stepLocomotion({ dtSec: 0.011, headForwardXZ: [0, -1], rightStickY: 0.0 });
    assert.equal(loc.teleAiming, false);
    assert.ok(Math.abs(loc.rigZ - (-2.749545)) < 1e-3);
  });

  it('teleport commit lands head on aimed ring at yaw 0 when head is offset from Guardian origin', () => {
    const loc = new IWSDKInputLocomotor();
    // Head 1 m right and 1 m back of origin; aim ray hits floor at (1, -0.6):
    // t = -1 / -0.5 = 2, teleZ = 0.4 + (-0.5 * 2) = -0.6.
    loc.stepLocomotion({
      dtSec: 0.011,
      headForwardXZ: [0, -1],
      headLocalXZ: [1, 1],
      rightStickY: -0.9,
      aimOrigin: [1, 1, 0.4],
      aimDir: [0, -0.5, -0.5],
    });
    assert.equal(loc.teleAiming, true);
    assert.ok(Math.abs(loc.teleX - 1) < 1e-6);
    assert.ok(Math.abs(loc.teleZ - (-0.6)) < 1e-6);
    assert.equal(loc.rigX, 0); // not teleported yet
    assert.equal(loc.rigZ, 0);

    // Release: rig = tele - R(0) * [1, 1] = (0, -1.6), so head world = (1, -0.6).
    loc.stepLocomotion({
      dtSec: 0.011,
      headForwardXZ: [0, -1],
      headLocalXZ: [1, 1],
      rightStickY: 0.0,
    });
    assert.equal(loc.teleAiming, false);
    assert.ok(Math.abs(loc.rigX - 0) < 1e-6, `rigX ${loc.rigX} != 0`);
    assert.ok(Math.abs(loc.rigZ - (-1.6)) < 1e-6, `rigZ ${loc.rigZ} != -1.6`);
  });

  it('teleport commit lands head on aimed ring at non-zero yaw when head is offset', () => {
    const loc = new IWSDKInputLocomotor();
    loc.rigYaw = Math.PI / 2;
    const headLocalXZ = [1, 1];
    // Straight down from (2, 1.2, -1) -> ring at (2, -1).
    loc.stepLocomotion({
      dtSec: 0.011,
      headForwardXZ: [0, -1],
      headLocalXZ,
      rightStickY: -0.9,
      aimOrigin: [2, 1.2, -1],
      aimDir: [0, -1, 0],
    });
    assert.equal(loc.teleAiming, true);
    assert.ok(Math.abs(loc.teleX - 2) < 1e-6);
    assert.ok(Math.abs(loc.teleZ - (-1)) < 1e-6);
    assert.equal(loc.rigX, 0);
    assert.equal(loc.rigZ, 0);

    loc.stepLocomotion({
      dtSec: 0.011,
      headForwardXZ: [0, -1],
      headLocalXZ,
      rightStickY: 0.0,
    });
    assert.equal(loc.teleAiming, false);
    // R(pi/2) * [1, 1] = (cos*1 + sin*1, -sin*1 + cos*1) ~= (1, -1),
    // so rig = (2, -1) - (1, -1) = (1, 0) and head world lands on (2, -1).
    assert.ok(Math.abs(loc.rigX - 1) < 1e-6, `rigX ${loc.rigX} != 1`);
    assert.ok(Math.abs(loc.rigZ - 0) < 1e-6, `rigZ ${loc.rigZ} != 0`);
    const c = Math.cos(loc.rigYaw), s = Math.sin(loc.rigYaw);
    assert.ok(Math.abs(loc.rigX + (c * headLocalXZ[0] + s * headLocalXZ[1]) - loc.teleX) < 1e-6);
    assert.ok(Math.abs(loc.rigZ + (-s * headLocalXZ[0] + c * headLocalXZ[1]) - loc.teleZ) < 1e-6);
  });

  it('aim-then-point-up-then-release clears teleAiming while held and does not move rig on release', () => {
    const loc = new IWSDKInputLocomotor();
    const aimValid = {
      dtSec: 0.011,
      headForwardXZ: [0, -1],
      rightStickY: -0.9,
      aimOrigin: [0, 1.2, 0],
      aimDir: [0, -0.4, -0.9165151],
    };
    loc.stepLocomotion(aimValid);
    assert.equal(loc.teleAiming, true);

    // Still holding, but ray points at/above the horizon: stale ring must clear.
    loc.stepLocomotion({
      dtSec: 0.011,
      headForwardXZ: [0, -1],
      rightStickY: -0.9,
      aimOrigin: [0, 1.2, 0],
      aimDir: [0, 0.1, -0.9949874],
    });
    assert.equal(loc.teleAiming, false);
    assert.equal(loc.rigX, 0);
    assert.equal(loc.rigZ, 0);

    // Release must not jump to the stale target.
    loc.stepLocomotion({ dtSec: 0.011, headForwardXZ: [0, -1], rightStickY: 0.0 });
    assert.equal(loc.teleAiming, false);
    assert.equal(loc.rigX, 0);
    assert.equal(loc.rigZ, 0);

    // Missing aim while held also clears a stale ring.
    loc.stepLocomotion(aimValid);
    assert.equal(loc.teleAiming, true);
    loc.stepLocomotion({ dtSec: 0.011, headForwardXZ: [0, -1], rightStickY: -0.9 });
    assert.equal(loc.teleAiming, false);
    loc.stepLocomotion({ dtSec: 0.011, headForwardXZ: [0, -1], rightStickY: 0.0 });
    assert.equal(loc.rigX, 0);
    assert.equal(loc.rigZ, 0);

    // Out-of-range floor hit while held also clears a stale ring (t = 20 > 16).
    loc.stepLocomotion(aimValid);
    assert.equal(loc.teleAiming, true);
    loc.stepLocomotion({
      dtSec: 0.011,
      headForwardXZ: [0, -1],
      rightStickY: -0.9,
      aimOrigin: [0, 1.2, 0],
      aimDir: [0, -0.06, -0.998198],
    });
    assert.equal(loc.teleAiming, false);
    loc.stepLocomotion({ dtSec: 0.011, headForwardXZ: [0, -1], rightStickY: 0.0 });
    assert.equal(loc.rigX, 0);
    assert.equal(loc.rigZ, 0);
  });

  it('updateFromXRFrame teleport commit lands head on ring with an offset head pose', () => {
    const loc = new IWSDKInputLocomotor();
    // Head local pose offset 1 m right / 1 m back of the Guardian origin.
    const headLocal = id4();
    headLocal[12] = 1;
    headLocal[13] = 1.6;
    headLocal[14] = 1;
    const makeFrame = (rightStickY) => {
      const gripMat = id4();
      gripMat[12] = 1; gripMat[13] = 1; gripMat[14] = 0.4;
      const aimMat = id4();
      aimMat[12] = 1; aimMat[13] = 1; aimMat[14] = 0.4;
      // Aim dir local = [-m8, -m9, -m10] = [0, -1/sqrt(2), -1/sqrt(2)]:
      // from y=1 hits floor at t=sqrt(2), z = 0.4 - 1 = -0.6, x = 1.
      aimMat[8] = 0;
      aimMat[9] = Math.SQRT1_2;
      aimMat[10] = Math.SQRT1_2;
      return {
        session: {
          inputSources: [{
            handedness: 'right',
            targetRaySpace: { id: 'ray' },
            gripSpace: { id: 'grip' },
            gamepad: {
              axes: [0, 0, 0, rightStickY],
              buttons: Array.from({ length: 8 }, () => ({ value: 0, pressed: false, touched: false })),
            },
          }],
        },
        getPose(space) {
          const m = space.id === 'grip' ? gripMat : aimMat;
          return { transform: { matrix: m, position: { x: m[12], y: m[13], z: m[14] } } };
        },
      };
    };

    loc.updateFromXRFrame(makeFrame(-0.9), {}, headLocal, 1000);
    assert.equal(loc.teleAiming, true);
    assert.ok(Math.abs(loc.teleX - 1) < 1e-5, `teleX ${loc.teleX} != 1`);
    assert.ok(Math.abs(loc.teleZ - (-0.6)) < 1e-5, `teleZ ${loc.teleZ} != -0.6`);
    assert.equal(loc.rigX, 0);
    assert.equal(loc.rigZ, 0);

    loc.updateFromXRFrame(makeFrame(0), {}, headLocal, 1016);
    assert.equal(loc.teleAiming, false);
    // rig = tele - [1, 1] = (0, -1.6); head world must equal the aimed ring.
    assert.ok(Math.abs(loc.rigX - 0) < 1e-5, `rigX ${loc.rigX} != 0`);
    assert.ok(Math.abs(loc.rigZ - (-1.6)) < 1e-5, `rigZ ${loc.rigZ} != -1.6`);
    const worldHead = loc.worldMatrix(headLocal);
    assert.ok(Math.abs(worldHead[12] - loc.teleX) < 1e-5, `head world X ${worldHead[12]} != teleX ${loc.teleX}`);
    assert.ok(Math.abs(worldHead[14] - loc.teleZ) < 1e-5, `head world Z ${worldHead[14]} != teleZ ${loc.teleZ}`);
  });

  // --- Teleport must never commit because the right controller dropped out ---
  // Shared XR-frame helpers: head offset [1, 1], right controller aiming at
  // ring (1, -0.6). A real release therefore lands the rig at (0, -1.6).
  const headOffsetLocal = () => {
    const m = id4();
    m[12] = 1;
    m[13] = 1.6;
    m[14] = 1;
    return m;
  };
  const makeRightControllerFrame = (rightStickY) => {
    const gripMat = id4();
    gripMat[12] = 1; gripMat[13] = 1; gripMat[14] = 0.4;
    const aimMat = id4();
    aimMat[12] = 1; aimMat[13] = 1; aimMat[14] = 0.4;
    aimMat[8] = 0;
    aimMat[9] = Math.SQRT1_2;
    aimMat[10] = Math.SQRT1_2;
    return {
      session: {
        inputSources: [{
          handedness: 'right',
          targetRaySpace: { id: 'ray' },
          gripSpace: { id: 'grip' },
          gamepad: {
            axes: [0, 0, 0, rightStickY],
            buttons: Array.from({ length: 8 }, () => ({ value: 0, pressed: false, touched: false })),
          },
        }],
      },
      getPose(space) {
        const m = space.id === 'grip' ? gripMat : aimMat;
        return { transform: { matrix: m, position: { x: m[12], y: m[13], z: m[14] } } };
      },
    };
  };
  const makeRightHandFrame = () => {
    const aimMat = id4();
    aimMat[12] = 1; aimMat[13] = 1; aimMat[14] = 0.4;
    aimMat[8] = 0;
    aimMat[9] = Math.SQRT1_2;
    aimMat[10] = Math.SQRT1_2;
    const joints = new Map([
      ['middle-finger-metacarpal', { id: 'palm' }],
      ['wrist', { id: 'palm' }],
      ['thumb-tip', { id: 'thumb' }],
      ['index-finger-tip', { id: 'index' }],
      ['middle-finger-tip', { id: 'middle' }],
      ['ring-finger-tip', { id: 'ring' }],
      ['pinky-finger-tip', { id: 'pinky' }],
    ]);
    const jointPos = {
      palm: { x: 1, y: 1, z: 0.4 },
      thumb: { x: 1.02, y: 1.05, z: 0.35 },
      index: { x: 1.01, y: 1.06, z: 0.35 },
      middle: { x: 1.03, y: 1.09, z: 0.34 },
      ring: { x: 1.05, y: 1.08, z: 0.34 },
      pinky: { x: 1.07, y: 1.06, z: 0.34 },
    };
    return {
      session: {
        inputSources: [{
          handedness: 'right',
          targetRaySpace: { id: 'ray' },
          hand: joints,
        }],
      },
      getPose() {
        return { transform: { matrix: aimMat, position: { x: aimMat[12], y: aimMat[13], z: aimMat[14] } } };
      },
      getJointPose(j) {
        return { transform: { position: jointPos[j.id] } };
      },
    };
  };
  const makeEmptyFrame = () => ({
    session: { inputSources: [] },
    getPose() { return null; },
  });
  const aimRightStickAtRing = (loc, headLocal) => {
    loc.updateFromXRFrame(makeRightControllerFrame(-0.9), {}, headLocal, 1000);
    assert.equal(loc.teleAiming, true);
    assert.ok(Math.abs(loc.teleX - 1) < 1e-5, `teleX ${loc.teleX} != 1`);
    assert.ok(Math.abs(loc.teleZ - (-0.6)) < 1e-5, `teleZ ${loc.teleZ} != -0.6`);
    assert.equal(loc.rigX, 0);
    assert.equal(loc.rigZ, 0);
  };

  it('cancels aim without moving rig when right source vanishes while aiming', () => {
    const loc = new IWSDKInputLocomotor();
    const headLocal = headOffsetLocal();
    aimRightStickAtRing(loc, headLocal);

    // Controller sleeps/disconnects: next XR frame has no input sources.
    loc.updateFromXRFrame(makeEmptyFrame(), {}, headLocal, 1016);
    assert.equal(loc.teleAiming, false);
    assert.equal(loc.rigX, 0);
    assert.equal(loc.rigZ, 0);
  });

  it('cancels aim without moving rig when right source becomes a hand while aiming', () => {
    const loc = new IWSDKInputLocomotor();
    const headLocal = headOffsetLocal();
    aimRightStickAtRing(loc, headLocal);

    // Headset switches to hand tracking: right source is now a hand, no gamepad.
    loc.updateFromXRFrame(makeRightHandFrame(), {}, headLocal, 1016);
    assert.equal(loc.hands[1].mode, 2);
    assert.equal(loc.teleAiming, false);
    assert.equal(loc.rigX, 0);
    assert.equal(loc.rigZ, 0);
  });

  it('returning centred controller after a dropout cancel does not commit the old target', () => {
    const loc = new IWSDKInputLocomotor();
    const headLocal = headOffsetLocal();
    aimRightStickAtRing(loc, headLocal);

    loc.updateFromXRFrame(makeEmptyFrame(), {}, headLocal, 1016);
    assert.equal(loc.teleAiming, false);
    assert.equal(loc.rigX, 0);
    assert.equal(loc.rigZ, 0);

    // Controller returns with a centred stick: must not commit the old ring.
    loc.updateFromXRFrame(makeRightControllerFrame(0), {}, headLocal, 1032);
    assert.equal(loc.teleAiming, false);
    assert.equal(loc.rigX, 0);
    assert.equal(loc.rigZ, 0);
  });

  it('real thumbstick release with controller sampled still lands head on the ring', () => {
    const loc = new IWSDKInputLocomotor();
    const headLocal = headOffsetLocal();
    aimRightStickAtRing(loc, headLocal);

    loc.updateFromXRFrame(makeRightControllerFrame(0), {}, headLocal, 1016);
    assert.equal(loc.teleAiming, false);
    assert.ok(Math.abs(loc.rigX - 0) < 1e-5, `rigX ${loc.rigX} != 0`);
    assert.ok(Math.abs(loc.rigZ - (-1.6)) < 1e-5, `rigZ ${loc.rigZ} != -1.6`);
    const worldHead = loc.worldMatrix(headLocal);
    assert.ok(Math.abs(worldHead[12] - loc.teleX) < 1e-5, `head world X ${worldHead[12]} != teleX ${loc.teleX}`);
    assert.ok(Math.abs(worldHead[14] - loc.teleZ) < 1e-5, `head world Z ${worldHead[14]} != teleZ ${loc.teleZ}`);
  });

  it('stepLocomotion rightStickSampled:false cancels aim, omitted flag keeps legacy release-commit', () => {
    const loc = new IWSDKInputLocomotor();
    loc.stepLocomotion({
      dtSec: 0.011,
      headForwardXZ: [0, -1],
      rightStickY: -0.9,
      rightStickSampled: true,
      aimOrigin: [0, 1.2, 0],
      aimDir: [0, -0.4, -0.9165151],
    });
    assert.equal(loc.teleAiming, true);

    // Unsampled frame (controller gone): cancel, no rig movement.
    loc.stepLocomotion({
      dtSec: 0.011,
      headForwardXZ: [0, -1],
      rightStickY: 0,
      rightStickSampled: false,
    });
    assert.equal(loc.teleAiming, false);
    assert.equal(loc.rigX, 0);
    assert.equal(loc.rigZ, 0);

    // Legacy direct caller (flag omitted): release still commits.
    loc.stepLocomotion({
      dtSec: 0.011,
      headForwardXZ: [0, -1],
      rightStickY: -0.9,
      aimOrigin: [0, 1.2, 0],
      aimDir: [0, -0.4, -0.9165151],
    });
    assert.equal(loc.teleAiming, true);
    loc.stepLocomotion({ dtSec: 0.011, headForwardXZ: [0, -1], rightStickY: 0 });
    assert.equal(loc.teleAiming, false);
    assert.ok(Math.abs(loc.rigZ - (-2.749545)) < 1e-3);
  });

  it('composeRigMat4 preserves orthogonality and stays exact with rotational reprojection', () => {
    const local = id4();
    local[12] = 0.032; local[13] = 1.6; local[14] = -0.1;
    const yaw = -Math.PI / 6; // -30 deg snap turn
    const world = composeRigMat4(1.2, -2.4, yaw, local);
    // Column 0 & Column 2 remain orthonormal
    const len0 = Math.hypot(world[0], world[1], world[2]);
    const len2 = Math.hypot(world[8], world[9], world[10]);
    const dot02 = world[0] * world[8] + world[1] * world[9] + world[2] * world[10];
    assert.ok(Math.abs(len0 - 1) < 1e-6);
    assert.ok(Math.abs(len2 - 1) < 1e-6);
    assert.ok(Math.abs(dot02) < 1e-6);

    // Homography from identical world pose is exact identity even after snap turn + slide
    const P = questProj();
    const H = computeReprojectHomography(world, P, world, P);
    assert.ok(Math.abs(H[0] - 1) < 1e-5 && Math.abs(H[4] - 1) < 1e-5 && Math.abs(H[8] - 1) < 1e-5);
    assert.ok(Math.abs(H[6]) < 1e-5 && Math.abs(H[7]) < 1e-5);
  });

  it('samples WebXR articulated hand tracking and detects thumb-index pinch', () => {
    const loc = new IWSDKInputLocomotor();
    const joints = new Map([
      ['middle-finger-metacarpal', { id: 'palm' }],
      ['thumb-tip', { id: 'thumb' }],
      ['index-finger-tip', { id: 'index' }],
      ['middle-finger-tip', { id: 'middle' }],
      ['ring-finger-tip', { id: 'ring' }],
      ['pinky-finger-tip', { id: 'pinky' }],
    ]);
    const jointPos = {
      palm: { x: 0.2, y: 1.2, z: -0.4 },
      thumb: { x: 0.22, y: 1.25, z: -0.45 },
      index: { x: 0.225, y: 1.255, z: -0.45 }, // ~7 mm apart -> strong pinch!
      middle: { x: 0.24, y: 1.29, z: -0.46 },
      ring: { x: 0.26, y: 1.28, z: -0.45 },
      pinky: { x: 0.28, y: 1.26, z: -0.44 },
    };
    const fakeFrame = {
      session: {
        inputSources: [
          {
            handedness: 'right',
            targetRaySpace: { id: 'ray' },
            hand: joints,
          },
        ],
      },
      getPose() {
        return { transform: { matrix: id4(), position: { x: 0.2, y: 1.2, z: -0.4 } } };
      },
      getJointPose(j) {
        return { transform: { position: jointPos[j.id] } };
      },
    };
    const dg = loc.updateFromXRFrame(fakeFrame, {}, id4(), 100);
    assert.equal(dg.length, INPUT_LEN);
    assert.equal(loc.hands[1].mode, 2);
    assert.ok(loc.hands[1].trigger > 0.9, `expected pinch trigger > 0.9, got ${loc.hands[1].trigger}`);
    assert.equal(loc.hands[1].tips[0][3], 1);
    assert.equal(loc.hands[1].tips[4][3], 1);
  });

  for (const [handedness, idx] of [['left', 0], ['right', 1]]) {
    it(`cancels ${handedness} hand tracking loss and recovers with joint or ray poses`, () => {
      const loc = new IWSDKInputLocomotor();
      let tracked = true;
      let rayOnly = false;
      const hand = new Map(['wrist', 'thumb-tip', 'index-finger-tip'].map(name => [name, { name }]));
      const frame = {
        session: { inputSources: [{ handedness, hand, targetRaySpace: {} }] },
        getPose: () => rayOnly ? { transform: { matrix: Object.assign(id4(), { 12: 0.3, 13: 1.1, 14: -0.4 }), position: { x: 0.3, y: 1.1, z: -0.4 } } } : null,
        getJointPose: () => tracked ? { transform: { position: { x: 0.3, y: 1.1, z: -0.4 } } } : null,
      };
      loc.updateFromXRFrame(frame, {}, id4(), 100);
      assert.equal(loc.hands[idx].mode, 2);
      assert.equal(loc.hands[idx].trigger, 1);
      tracked = false;
      const packet = loc.updateFromXRFrame(frame, {}, id4(), 116);
      assert.equal(packet.length, INPUT_LEN);
      assert.equal(loc.hands[idx].mode, 0);
      assert.equal(loc.hands[idx].trigger, 0);
      assert.ok(loc.hands[idx].tips.every(tip => tip[3] === 0));
      rayOnly = true;
      loc.updateFromXRFrame(frame, {}, id4(), 132);
      assert.equal(loc.hands[idx].mode, 2);
      assert.ok(loc.hands[idx].grip.every((v, i) => Math.abs(v - [0.3, 1.1, -0.4][i]) < 1e-6));
      tracked = true;
      rayOnly = false;
      loc.updateFromXRFrame(frame, {}, id4(), 148);
      assert.equal(loc.hands[idx].mode, 2);
      assert.equal(loc.hands[idx].trigger, 1);
      assert.ok(loc.hands[idx].grip.every((v, i) => Math.abs(v - [0.3, 1.1, -0.4][i]) < 1e-6));
    });
  }

  it('packs Touch v3 thumbstick + buttons inside 252B Q72I pads and decodes 20B Q72H haptics', () => {
    const dg = encodeInputDatagram({
      seq: 5,
      teleX: 0,
      teleZ: 0,
      teleActive: false,
      hands: [
        { mode: 1, stick: [-0.5, 1.0], buttons: 0x15, grip: [0, 1, 0], aim: [0, 0, -1], trigger: 0.9, squeeze: 0.2 },
        { mode: 0, stick: [0, 0], buttons: 0, grip: [0, 0, 0], aim: [0, 0, -1], trigger: 0, squeeze: 0 },
      ],
    });
    assert.equal(dg.length, INPUT_LEN);
    const dv = new DataView(dg.buffer);
    assert.equal(dv.getInt8(21), -63);
    assert.equal(dv.getInt8(22), 127);
    assert.equal(dg[23], 0x15);

    const h = new Uint8Array(HAPTIC_LEN);
    h.set(new TextEncoder().encode('Q72H'), 0);
    h[4] = 1;
    h[5] = 1;
    h[6] = 200;
    h[7] = 1;
    const hdv = new DataView(h.buffer);
    hdv.setUint32(8, 35, true);
    hdv.setUint32(12, 9, true);
    assert.equal(isQ72H(h), true);
    const dec = decodeQ72H(h);
    assert.deepEqual(dec, { hand: 1, intensity: 200, flags: 1, durationMs: 35, seq: 9 });
  });

  it('pivots Snap Turn in-place around standing head XZ without sideways swing', () => {
    const loc = new IWSDKInputLocomotor({ snapTurnDeg: 30, turnMode: 'snap' });
    const headLocal = id4();
    headLocal[12] = 0.65;
    headLocal[14] = -0.45;
    const before = loc.worldMatrix(headLocal);
    loc.stepLocomotion({
      dtSec: 1 / 90,
      headForwardXZ: [0, -1],
      headLocalXZ: [headLocal[12], headLocal[14]],
      rightStickX: 0.9,
    });
    const after = loc.worldMatrix(headLocal);
    assert.ok(Math.abs(after[12] - before[12]) < 1e-5, `head world X swung: ${before[12]} -> ${after[12]}`);
    assert.ok(Math.abs(after[14] - before[14]) < 1e-5, `head world Z swung: ${before[14]} -> ${after[14]}`);
  });

  it('absorbs WebXR reference-space reset transforms continuously with zero world teleport or yaw snap', () => {
    const loc = new IWSDKInputLocomotor();
    loc.rigX = 1.4;
    loc.rigZ = -2.2;
    loc.rigYaw = 0.65;

    const rigidMat = (yaw, tx, ty, tz) => {
      const c = Math.cos(yaw), s = Math.sin(yaw);
      return new Float32Array([
        c, 0, -s, 0,
        0, 1, 0, 0,
        s, 0, c, 0,
        tx, ty, tz, 1,
      ]);
    };
    const invertRigid = (m) => {
      const out = new Float32Array(16);
      out[0] = m[0]; out[1] = m[4]; out[2] = m[8];
      out[4] = m[1]; out[5] = m[5]; out[6] = m[9];
      out[8] = m[2]; out[9] = m[6]; out[10] = m[10];
      const tx = m[12], ty = m[13], tz = m[14];
      out[12] = -(out[0] * tx + out[4] * ty + out[8] * tz);
      out[13] = -(out[1] * tx + out[5] * ty + out[9] * tz);
      out[14] = -(out[2] * tx + out[6] * ty + out[10] * tz);
      out[15] = 1;
      return out;
    };
    const mul4 = (a, b) => {
      const out = new Float32Array(16);
      for (let c = 0; c < 4; c++) {
        for (let r = 0; r < 4; r++) {
          out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
        }
      }
      return out;
    };

    const local0 = rigidMat(0.4, 0.35, 1.15, -0.25);
    const worldBefore = loc.worldMatrix(local0);

    // Reset 1: sitting -> standing floor shift + 135-deg Meta-button recenter.
    const T1 = rigidMat(2.356, 0.5, -0.45, 0.8);
    const local1 = mul4(invertRigid(T1), local0);
    assert.equal(loc.absorbResetTransform(T1), true);
    const worldAfter1 = loc.worldMatrix(local1);
    for (let i = 0; i < 16; i++) {
      assert.ok(Math.abs(worldAfter1[i] - worldBefore[i]) < 1e-4, `reset1 mismatch idx=${i}: ${worldAfter1[i]} vs ${worldBefore[i]}`);
    }

    // Reset 2: second Guardian boundary recenter stacked on top of Reset 1.
    const T2 = rigidMat(-1.1, -0.9, 0.15, 0.4);
    const local2 = mul4(invertRigid(T2), local1);
    assert.equal(loc.absorbResetTransform(T2), true);
    const worldAfter2 = loc.worldMatrix(local2);
    for (let i = 0; i < 16; i++) {
      assert.ok(Math.abs(worldAfter2[i] - worldBefore[i]) < 1e-4, `reset2 mismatch idx=${i}: ${worldAfter2[i]} vs ${worldBefore[i]}`);
    }
  });

  it('absorbPlanarResetTransform absorbs yaw+XZ only: two tilted/Y-shifted resets stay world-continuous and floor-locked', () => {
    const loc = new IWSDKInputLocomotor();
    loc.rigX = 1.25;
    loc.rigZ = -0.8;
    loc.rigYaw = 0.65;

    // Head pose with zero roll, so the world right vector must keep rightY === 0.
    let localCur = rotYXZMat4(0.35, -0.18, 0.0, 0.22, 1.58, -0.31);
    const worldBefore = loc.worldMatrix(localCur);
    const yawBefore = matYaw(worldBefore);
    assert.equal(loc.floorLocked, true);

    // Controller poses in the pre-reset local space.
    let gripCur = rotYXZMat4(0.5, -0.3, 0.1, 0.32, 1.22, -0.55);
    let aimCur = rotYXZMat4(0.45, -0.55, -0.05, 0.3, 1.28, -0.5);
    const controllerFrame = (gripMat, aimMat) => ({
      session: {
        inputSources: [{
          handedness: 'right',
          targetRaySpace: { id: 'ray' },
          gripSpace: { id: 'grip' },
          gamepad: {
            axes: [0, 0, 0, 0],
            buttons: Array.from({ length: 8 }, () => ({ value: 0, pressed: false, touched: false })),
          },
        }],
      },
      getPose(space) {
        const m = space.id === 'grip' ? gripMat : aimMat;
        return { transform: { matrix: m, position: { x: m[12], y: m[13], z: m[14] } } };
      },
    });
    const sampleController = (gripMat, aimMat, headLocal, nowMs) => {
      loc.updateFromXRFrame(controllerFrame(gripMat, aimMat), {}, headLocal, nowMs);
      assert.equal(loc.hands[1].mode, 1);
      return { grip: [...loc.hands[1].grip], aim: [...loc.hands[1].aim] };
    };
    const ctrlBefore = sampleController(gripCur, aimCur, localCur, 1000);

    // Distinct yaw/XZ per reset so a wrong composition order cannot pass.
    // Local-floor spaces are gravity-aligned: after a reset the head pose is
    // inverse(planar part of T) * local_old. The Y shift and pitch/roll in
    // the event matrix are contamination and must be ignored.
    const resets = [
      { yaw: 1.9, pitch: 0.14, roll: -0.09, tx: 0.5, ty: -0.45, tz: 0.8 },
      { yaw: -1.15, pitch: -0.11, roll: 0.07, tx: -0.9, ty: 0.22, tz: 0.4 },
    ];
    let expectedAbsorb = id4();
    resets.forEach((r, idx) => {
      const T = rotYXZMat4(r.yaw, r.pitch, r.roll, r.tx, r.ty, r.tz);
      const planar = planarMat4(r.yaw, r.tx, r.tz);
      const invPlanar = invertRigidMat4(planar);
      const localNext = mulMat4(invPlanar, localCur);
      const gripNext = mulMat4(invPlanar, gripCur);
      const aimNext = mulMat4(invPlanar, aimCur);

      assert.equal(loc.absorbPlanarResetTransform(T), true, `reset ${idx + 1} must absorb`);
      // absorb_new = absorb_old * planar (independently built expectation).
      expectedAbsorb = mulMat4(expectedAbsorb, planar);
      for (let i = 0; i < 16; i++) {
        assert.ok(Math.abs(loc.absorbMat[i] - expectedAbsorb[i]) < 1e-5, `reset ${idx + 1} absorb mismatch idx=${i}: ${loc.absorbMat[i]} vs ${expectedAbsorb[i]}`);
      }

      const worldAfter = loc.worldMatrix(localNext);
      assert.ok(Math.abs(angleDiff(matYaw(worldAfter), yawBefore)) < 1e-4, `reset ${idx + 1} world yaw jumped: ${matYaw(worldAfter)} vs ${yawBefore}`);
      assert.ok(Math.abs(worldAfter[12] - worldBefore[12]) < 1e-4, `reset ${idx + 1} world X jumped: ${worldAfter[12]} vs ${worldBefore[12]}`);
      assert.ok(Math.abs(worldAfter[14] - worldBefore[14]) < 1e-4, `reset ${idx + 1} world Z jumped: ${worldAfter[14]} vs ${worldBefore[14]}`);
      assert.ok(Math.abs(worldAfter[13] - localNext[13]) < 1e-6, `reset ${idx + 1} world Y must equal local Y: ${worldAfter[13]} vs ${localNext[13]}`);
      assert.ok(Math.abs(worldAfter[1]) < 1e-6, `reset ${idx + 1} horizon tilted (rightY=${worldAfter[1]})`);
      assert.equal(loc.floorLocked, true, `reset ${idx + 1} must keep floorLocked`);

      const ctrlAfter = sampleController(gripNext, aimNext, localNext, 1016 + idx * 16);
      for (let i = 0; i < 3; i++) {
        assert.ok(Math.abs(ctrlAfter.grip[i] - ctrlBefore.grip[i]) < 1e-4, `reset ${idx + 1} grip[${i}] jumped: ${ctrlAfter.grip[i]} vs ${ctrlBefore.grip[i]}`);
        assert.ok(Math.abs(ctrlAfter.aim[i] - ctrlBefore.aim[i]) < 1e-4, `reset ${idx + 1} aim[${i}] jumped: ${ctrlAfter.aim[i]} vs ${ctrlBefore.aim[i]}`);
      }

      localCur = localNext;
      gripCur = gripNext;
      aimCur = aimNext;
    });
  });

  it('absorbPlanarResetTransform rejects invalid input unchanged and floorLocked reports full absorbs', () => {
    const loc = new IWSDKInputLocomotor();
    assert.equal(loc.floorLocked, true);
    assert.equal(loc.absorbPlanarResetTransform(planarMat4(0.4, 0.3, -0.2)), true);
    assert.equal(loc.floorLocked, true);
    const refBefore = loc.absorbMat;
    const snapBefore = [...loc.absorbMat];

    const nanMat = planarMat4(0.4, 0.3, -0.2);
    nanMat[8] = NaN;
    const infMat = planarMat4(0.4, 0.3, -0.2);
    infMat[12] = Infinity;
    for (const bad of [null, undefined, new Float32Array(15), nanMat, infMat]) {
      assert.equal(loc.absorbPlanarResetTransform(bad), false);
      assert.equal(loc.absorbMat, refBefore, 'invalid input must leave absorbMat untouched');
      assert.deepEqual([...loc.absorbMat], snapBefore);
    }

    const fresh = new IWSDKInputLocomotor();
    assert.equal(fresh.absorbPlanarResetTransform(null), false);
    assert.equal(fresh.absorbMat, null);

    // The full (non-planar) absorb path can break the floor lock...
    const locY = new IWSDKInputLocomotor();
    assert.equal(locY.absorbResetTransform(rotYXZMat4(0.3, 0, 0, 0.2, 0.45, -0.1)), true);
    assert.equal(locY.floorLocked, false, 'Y shift in absorbMat must unlock the floor');

    const locTilt = new IWSDKInputLocomotor();
    assert.equal(locTilt.absorbResetTransform(rotYXZMat4(0.3, 0.25, 0.1, 0, 0, 0)), true);
    assert.equal(locTilt.floorLocked, false, 'tilt in absorbMat must unlock the floor');
  });

  it('absorbPlanarResetTransform falls back to the +X basis when the +Z basis degenerates', () => {
    const loc = new IWSDKInputLocomotor();
    // Pitch of +90deg zeroes T[8]/T[10] (hypot < 1e-6); yaw must come from T[0]/T[2].
    const T = rotYXZMat4(0.7, Math.PI / 2, 0, 0.45, 0.3, -0.6);
    assert.equal(loc.absorbPlanarResetTransform(T), true);
    const expected = planarMat4(0.7, 0.45, -0.6);
    for (let i = 0; i < 16; i++) {
      assert.ok(Math.abs(loc.absorbMat[i] - expected[i]) < 1e-5, `fallback mismatch idx=${i}: ${loc.absorbMat[i]} vs ${expected[i]}`);
    }
    assert.equal(loc.floorLocked, true);
  });
});


describe('locomotion off', () => {
  it('preserves the rig and cancels aim until snap is restored', () => {
    const l = new IWSDKInputLocomotor();
    const step = (axes = {}) => l.stepLocomotion({ dtSec: 0.1, headForwardXZ: [0, -1], aimOrigin: [0, 1.6, 0], aimDir: [0, -0.5, -1], ...axes });
    step({ rightStickY: -1 });
    assert.equal(l.teleAiming, true);
    const rig = [l.rigX, l.rigZ, l.rigYaw];
    l.turnMode = 'off';
    for (let i = 0; i < 10; i++) step({ leftStickY: -1, rightStickY: -1, rightStickX: 1 });
    step();
    assert.deepEqual([l.rigX, l.rigZ, l.rigYaw], rig);
    assert.equal(l.teleAiming, false);
    l.turnMode = 'snap';
    step({ rightStickX: 1 });
    assert.notEqual(l.rigYaw, rig[2]);
  });
});
