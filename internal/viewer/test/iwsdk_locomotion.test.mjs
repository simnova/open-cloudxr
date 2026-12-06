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
});
