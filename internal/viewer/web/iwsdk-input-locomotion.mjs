// iwsdk-input-locomotion.mjs — Meta IWSDK-aligned unified Hands/Controllers
// input manager and comfort-first Locomotor (Slide + Snap/Smooth Turn +
// Floor Teleport) for OpenCloudXR WebXR sessions.
//
// Modeled on Meta Immersive Web SDK (@iwsdk/xr-input + @iwsdk/locomotor)
// architecture with zero external runtime dependencies so the single
// opencloudxr binary works offline in Meta Quest Browser out of the box.
// Also supports optional delegation when a host page attaches an @iwsdk/core
// Locomotor via window.__iwsdkLocomotor.

export const INPUT_LEN = 252;
export const COMBINED_LEN = 536; // 4 ('Q72X') + 280 (Q72P) + 252 (Q72I)
export const HAPTIC_LEN = 20;
const M_INPUT = new TextEncoder().encode('Q72I');
const M_COMBINED = new TextEncoder().encode('Q72X');
const M_HAPTIC = new TextEncoder().encode('Q72H');

const HAND_TIPS = [
  'thumb-tip',
  'index-finger-tip',
  'middle-finger-tip',
  'ring-finger-tip',
  'pinky-finger-tip',
];

function emptyHand() {
  return {
    mode: 0, // 0=inactive, 1=controller, 2=hand
    stick: [0, 0], // thumbstick X, Y in [-1, 1]
    buttons: 0, // Touch v3 button mask (bit0..7)
    grip: [0, 0, 0],
    aim: [0, 0, -1],
    trigger: 0,
    squeeze: 0,
    tips: [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ],
  };
}

// Multiply 4x4 column-major matrices: out = rig * local
export function composeRigMat4(rigX, rigZ, rigYaw, localMat, out = new Float32Array(16)) {
  const c = Math.cos(rigYaw);
  const s = Math.sin(rigYaw);
  // Rig transform R_y(rigYaw) with translation (rigX, 0, rigZ):
  // col0=(c, 0, -s, 0), col1=(0, 1, 0, 0), col2=(s, 0, c, 0), col3=(rigX, 0, rigZ, 1)
  for (let col = 0; col < 4; col++) {
    const o = col * 4;
    const lx = localMat[o];
    const ly = localMat[o + 1];
    const lz = localMat[o + 2];
    const lw = localMat[o + 3];
    out[o] = c * lx + s * lz + (col === 3 ? rigX * lw : 0);
    out[o + 1] = ly;
    out[o + 2] = -s * lx + c * lz + (col === 3 ? rigZ * lw : 0);
    out[o + 3] = lw;
  }
  return out;
}

function transformPoint(rigX, rigZ, rigYaw, x, y, z) {
  const c = Math.cos(rigYaw);
  const s = Math.sin(rigYaw);
  return [c * x + s * z + rigX, y, -s * x + c * z + rigZ];
}

function transformDir(rigYaw, x, y, z) {
  const c = Math.cos(rigYaw);
  const s = Math.sin(rigYaw);
  const rx = c * x + s * z;
  const rz = -s * x + c * z;
  const l = Math.hypot(rx, y, rz) || 1;
  return [rx / l, y / l, rz / l];
}

// Encode a 252-byte little-endian Q72I input datagram matching internal/transport/wire.go.
export function encodeInputDatagram(state) {
  const b = new Uint8Array(INPUT_LEN);
  b.set(M_INPUT, 0);
  const v = new DataView(b.buffer);
  v.setUint32(4, (state.seq >>> 0) || 1, true);
  v.setFloat32(8, state.teleX || 0, true);
  v.setFloat32(12, state.teleZ || 0, true);
  v.setUint32(16, state.teleActive ? 1 : 0, true);

  for (let i = 0; i < 2; i++) {
    const base = 20 + i * 116;
    const h = state.hands?.[i] || emptyHand();
    b[base] = h.mode & 0xff;
    const sx = Math.max(-1, Math.min(1, h.stick?.[0] || 0));
    const sy = Math.max(-1, Math.min(1, h.stick?.[1] || 0));
    v.setInt8(base + 1, Math.round(sx * 127));
    v.setInt8(base + 2, Math.round(sy * 127));
    b[base + 3] = (h.buttons || 0) & 0xff;
    v.setFloat32(base + 4, h.grip[0] || 0, true);
    v.setFloat32(base + 8, h.grip[1] || 0, true);
    v.setFloat32(base + 12, h.grip[2] || 0, true);
    v.setFloat32(base + 16, h.aim[0] || 0, true);
    v.setFloat32(base + 20, h.aim[1] || 0, true);
    v.setFloat32(base + 24, h.aim[2] || -1, true);
    v.setFloat32(base + 28, h.trigger || 0, true);
    v.setFloat32(base + 32, h.squeeze || 0, true);
    for (let f = 0; f < 5; f++) {
      const foff = base + 36 + f * 16;
      const tip = h.tips?.[f] || [0, 0, 0, 0];
      v.setFloat32(foff, tip[0] || 0, true);
      v.setFloat32(foff + 4, tip[1] || 0, true);
      v.setFloat32(foff + 8, tip[2] || 0, true);
      v.setFloat32(foff + 12, tip[3] || 0, true);
    }
  }
  return b;
}

// Pack a 280-byte Q72P pose and 252-byte Q72I input payload into one atomic
// 536-byte Q72X datagram so WebTransport highWaterMark=1 never drops inputs.
export function encodeCombinedDatagram(poseDg, inputDg, out = new Uint8Array(COMBINED_LEN)) {
  out.set(M_COMBINED, 0);
  out.set(poseDg, 4);
  out.set(inputDg, 4 + poseDg.length);
  return out;
}

export function isQ72H(u8) {
  return (
    u8 instanceof Uint8Array &&
    u8.length === HAPTIC_LEN &&
    u8[0] === M_HAPTIC[0] &&
    u8[1] === M_HAPTIC[1] &&
    u8[2] === M_HAPTIC[2] &&
    u8[3] === M_HAPTIC[3]
  );
}

export function decodeQ72H(u8) {
  if (!isQ72H(u8) || u8[4] !== 1 || u8[5] > 1) throw new Error('Q72H: invalid haptic datagram');
  const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  return {
    hand: u8[5],
    intensity: u8[6],
    flags: u8[7],
    durationMs: v.getUint32(8, true),
    seq: v.getUint32(12, true),
  };
}

// IWSDK-aligned comfort-first Locomotor + Unified Hand/Controller Input Manager.
// - Left thumbstick: head-directed Slide locomotion (2.2 m/s, deadzone 0.16)
// - Right thumbstick X: comfort Snap Turn (30 deg with hysteresis)
// - Right thumbstick Y forward (push & release): floor Teleport with landing ring
// - Supports both Quest Touch Plus controllers and WebXR articulated hand-tracking
export class IWSDKInputLocomotor {
  constructor({
    slideSpeed = 2.2,
    snapTurnDeg = 30,
    deadzone = 0.16,
    turnMode = 'snap', // 'snap' | 'smooth' | 'off'
    smoothTurnDps = 75,
  } = {}) {
    this.slideSpeed = slideSpeed;
    this.snapTurnRad = (snapTurnDeg * Math.PI) / 180;
    this.deadzone = deadzone;
    this.turnMode = turnMode;
    this.smoothTurnRad = (smoothTurnDps * Math.PI) / 180;

    this.rigX = 0;
    this.rigZ = 0;
    this.rigYaw = 0;
    this.absorbMat = null; // identity until XRReferenceSpace 'reset' fires with event.transform
    this._absScratch = new Float32Array(16);
    this.snapArmed = true;
    this.teleAiming = false;
    this.teleX = 0;
    this.teleZ = 0;
    this.lastTimeMs = 0;
    this.lastLocomotionMs = -1e9;
    this.seq = 0;
    this.hands = [emptyHand(), emptyHand()];
  }

  // Step locomotion directly from stick axes + head world forward (pure, unit-testable).
  // Optional headLocalXZ pivots snap/smooth turns in-place around the user's standing head
  // rather than swinging them sideways around the Guardian floor origin.
  stepLocomotion({ dtSec, headForwardXZ, headLocalXZ = null, leftStickX = 0, leftStickY = 0, rightStickX = 0, rightStickY = 0, rightStickSampled, aimOrigin, aimDir, ...extraInputs }) {
    if (this.turnMode === 'off') {
      this.teleAiming = false;
      this.snapArmed = true;
      return;
    }
    const dt = Math.min(Math.max(dtSec || 0, 0), 0.1);
    // Distinguishes a real release (right gamepad sampled this frame, stick
    // centred) from a controller dropout (no gamepad this frame, stick unset
    // at 0). Omitted by legacy direct callers: default to sampled (old
    // behaviour). A couple of intuitive aliases for the same flag are accepted.
    const sampledInput =
      rightStickSampled ??
      extraInputs.rightGamepadSampled ??
      extraInputs.rightControllerSampled ??
      extraInputs.teleStickSampled ??
      extraInputs.stickSampled;
    const rightStickWasSampled = sampledInput === undefined ? true : !!sampledInput;

    // 1. Slide locomotion (left stick, head-yaw directed on floor plane)
    const lx = Math.abs(leftStickX) > this.deadzone ? leftStickX : 0;
    const ly = Math.abs(leftStickY) > this.deadzone ? leftStickY : 0;
    if ((lx !== 0 || ly !== 0) && headForwardXZ) {
      const fl = Math.hypot(headForwardXZ[0], headForwardXZ[1]) || 1;
      const fx = headForwardXZ[0] / fl;
      const fz = headForwardXZ[1] / fl;
      // Right vector on XZ plane: cross(forward, up(0,1,0)) = (-fz, fx)
      const rx = -fz;
      const rz = fx;
      // WebXR gamepad Y axis is -1 when pushed forward
      const forwardAmt = -ly;
      const dx = (fx * forwardAmt + rx * lx) * this.slideSpeed * dt;
      const dz = (fz * forwardAmt + rz * lx) * this.slideSpeed * dt;
      this.rigX = Math.max(-18, Math.min(18, this.rigX + dx));
      this.rigZ = Math.max(-18, Math.min(18, this.rigZ + dz));
      this.lastLocomotionMs = this.lastTimeMs;
    }

    // 2. Turn (right stick X: comfort snap turn or smooth turn, pivoted in-place around head XZ)
    const oldYaw = this.rigYaw;
    if (this.turnMode === 'smooth') {
      if (Math.abs(rightStickX) > this.deadzone) {
        this.rigYaw -= rightStickX * this.smoothTurnRad * dt;
      }
    } else {
      if (Math.abs(rightStickX) > 0.65 && this.snapArmed) {
        this.rigYaw += rightStickX > 0 ? -this.snapTurnRad : this.snapTurnRad;
        this.snapArmed = false;
      } else if (Math.abs(rightStickX) < 0.25) {
        this.snapArmed = true;
      }
    }
    if (this.rigYaw !== oldYaw && headLocalXZ) {
      const hx = headLocalXZ[0] || 0;
      const hz = headLocalXZ[1] || 0;
      const c0 = Math.cos(oldYaw), s0 = Math.sin(oldYaw);
      const c1 = Math.cos(this.rigYaw), s1 = Math.sin(this.rigYaw);
      const oldWx = c0 * hx + s0 * hz + this.rigX;
      const oldWz = -s0 * hx + c0 * hz + this.rigZ;
      this.rigX = Math.max(-18, Math.min(18, oldWx - (c1 * hx + s1 * hz)));
      this.rigZ = Math.max(-18, Math.min(18, oldWz - (-s1 * hx + c1 * hz)));
    }

    // 3. Floor Teleport (push right stick forward to aim landing ring, release to teleport)
    const pushingTele = rightStickY < -0.65;
    if (!rightStickWasSampled) {
      // Right controller missing this frame (slept, disconnected, or the
      // source is now a hand): cancel the aim without moving the rig. Only a
      // sampled release may commit, so a returning centred stick cannot jump
      // to this stale target either (teleAiming stays false from here).
      this.teleAiming = false;
    } else if (pushingTele) {
      if (aimOrigin && aimDir && aimDir[1] < -0.05) {
        const tFloor = -aimOrigin[1] / aimDir[1];
        if (tFloor > 0.2 && tFloor < 16.0) {
          this.teleX = Math.max(-18, Math.min(18, aimOrigin[0] + aimDir[0] * tFloor));
          this.teleZ = Math.max(-18, Math.min(18, aimOrigin[2] + aimDir[2] * tFloor));
          this.teleAiming = true;
        } else {
          this.teleAiming = false;
        }
      } else {
        // No valid floor hit (ray at/above horizon or missing aim): clear any
        // stale ring so release does not jump to the previous target.
        this.teleAiming = false;
      }
    } else if (this.teleAiming) {
      // Commit teleport on release: land the head (rig + R(rigYaw) * headLocalXZ,
      // same convention as the snap-turn block above) on the aimed ring.
      const hx = headLocalXZ ? (headLocalXZ[0] || 0) : 0;
      const hz = headLocalXZ ? (headLocalXZ[1] || 0) : 0;
      const c = Math.cos(this.rigYaw), s = Math.sin(this.rigYaw);
      this.rigX = Math.max(-18, Math.min(18, this.teleX - (c * hx + s * hz)));
      this.rigZ = Math.max(-18, Math.min(18, this.teleZ - (-s * hx + c * hz)));
      this.teleAiming = false;
      this.lastLocomotionMs = this.lastTimeMs;
    }
  }

  // Absorb a WebXR XRReferenceSpaceEvent('reset') transform (T = new origin in old space)
  // so local_new = inv(T) * local_old composes as absorb_new * local_new = absorb_old * local_old.
  // Keeps world pose, hands, and cached stereo reprojection 100% continuous across sitting<->standing
  // Guardian floor shifts and Meta-button recenters with zero world jump or flash.
  absorbResetTransform(T) {
    if (!T || T.length !== 16) return false;
    if (!this.absorbMat) {
      this.absorbMat = new Float32Array(T);
    } else {
      const a = this.absorbMat;
      const out = new Float32Array(16);
      for (let c = 0; c < 4; c++) {
        const b0 = T[c * 4], b1 = T[c * 4 + 1], b2 = T[c * 4 + 2], b3 = T[c * 4 + 3];
        out[c * 4 + 0] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
        out[c * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
        out[c * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
        out[c * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
      }
      this.absorbMat = out;
    }
    return true;
  }

  // Absorb only the planar (yaw + XZ) part of a reset transform. Local-floor
  // spaces are gravity-aligned, so the event's Y shift and pitch/roll are
  // contamination: absorbing them would break the v9 floor-lock invariant
  // (exact local-floor Y and zero horizon tilt). Drop Y/pitch/roll entirely.
  absorbPlanarResetTransform(T) {
    if (!T || T.length !== 16) return false;
    // Every element consulted below (either yaw path, plus XZ translation).
    for (const i of [0, 2, 8, 10, 12, 14]) {
      if (!Number.isFinite(T[i])) return false;
    }
    let yaw = Math.atan2(T[8], T[10]);
    if (Math.hypot(T[8], T[10]) < 1e-6) yaw = Math.atan2(-T[2], T[0]);
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    const planar = new Float32Array([
      c, 0, -s, 0,
      0, 1, 0, 0,
      s, 0, c, 0,
      T[12], 0, T[14], 1,
    ]);
    return this.absorbResetTransform(planar);
  }

  // True when no absorb is in effect, or the absorb leaves Y and tilt alone
  // (pure planar yaw+XZ: Y row/column untouched), keeping the floor locked.
  get floorLocked() {
    const a = this.absorbMat;
    if (!a) return true;
    const eps = 1e-6;
    return (
      Math.abs(a[1]) <= eps &&
      Math.abs(a[9]) <= eps &&
      Math.abs(a[13]) <= eps &&
      Math.abs(a[4]) <= eps &&
      Math.abs(a[6]) <= eps &&
      Math.abs(a[5] - 1) <= eps
    );
  }

  _absorbMat4(localMat) {
    const a = this.absorbMat;
    if (!a || !localMat) return localMat;
    const out = this._absScratch;
    for (let c = 0; c < 4; c++) {
      const b0 = localMat[c * 4], b1 = localMat[c * 4 + 1], b2 = localMat[c * 4 + 2], b3 = localMat[c * 4 + 3];
      out[c * 4 + 0] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
      out[c * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
      out[c * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
      out[c * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
    }
    return out;
  }

  _absorbPoint(x, y, z) {
    const a = this.absorbMat;
    if (!a) return [x, y, z];
    return [
      a[0] * x + a[4] * y + a[8] * z + a[12],
      a[1] * x + a[5] * y + a[9] * z + a[13],
      a[2] * x + a[6] * y + a[10] * z + a[14],
    ];
  }

  _absorbDir(x, y, z) {
    const a = this.absorbMat;
    if (!a) return [x, y, z];
    return [
      a[0] * x + a[4] * y + a[8] * z,
      a[1] * x + a[5] * y + a[9] * z,
      a[2] * x + a[6] * y + a[10] * z,
    ];
  }

  // Returns [0, 1] gain for tangential physical-sway ATW: 0 while actively
  // sliding/teleporting with thumbstick (pure rotational ATW, zero walk warp),
  // smoothly ramping back to 1 over 90 ms once artificial locomotion stops.
  swayReprojectGain(nowMs) {
    const dt = (nowMs || 0) - this.lastLocomotionMs;
    if (dt < 45) return 0;
    if (dt >= 135) return 1;
    const u = (dt - 45) / 90;
    return u * u * (3 - 2 * u);
  }

  // Transform a local XR view matrix into world rig coordinates (rig * absorb * local).
  worldMatrix(localMat, out = new Float32Array(16)) {
    return composeRigMat4(this.rigX, this.rigZ, this.rigYaw, this._absorbMat4(localMat), out);
  }

  // Sample all WebXR controllers + articulated hands, update locomotion, and
  // return the 252-byte Q72I datagram payload ready for WebTransport.
  updateFromXRFrame(frame, refSpace, headLocalC2W, nowMs) {
    const dtSec = this.lastTimeMs ? (nowMs - this.lastTimeMs) / 1000 : 1 / 90;
    this.lastTimeMs = nowMs;

    const localHands = [emptyHand(), emptyHand()];
    let leftStickX = 0;
    let leftStickY = 0;
    let rightStickX = 0;
    let rightStickY = 0;
    // True only when a right controller gamepad was actually sampled this
    // frame. A missing source/gamepad (or a right hand) leaves this false so
    // stepLocomotion cancels any teleport aim instead of reading the centred
    // default stick (0) as a release.
    let rightStickSampled = false;

    const session = frame?.session;
    if (session && refSpace) {
      for (const src of session.inputSources || []) {
        const idx = src.handedness === 'left' ? 0 : src.handedness === 'right' ? 1 : -1;
        if (idx < 0) continue;

        const out = localHands[idx];
        // Aim ray (shared by both controllers & hand tracking via targetRaySpace)
        let aimOriginLocal = null;
        let aimDirLocal = [0, 0, -1];
        if (src.targetRaySpace) {
          const tp = frame.getPose(src.targetRaySpace, refSpace);
          if (tp) {
            const m = tp.transform.matrix;
            aimOriginLocal = [m[12], m[13], m[14]];
            aimDirLocal = [-m[8], -m[9], -m[10]];
          }
        }

        if (src.hand && typeof frame.getJointPose === 'function') {
          // Articulated WebXR Hand Tracking mode (no thumbstick gamepad)
          if (idx === 1) rightStickSampled = false;
          const wrist = src.hand.get('middle-finger-metacarpal') || src.hand.get('wrist');
          const wp = wrist ? frame.getJointPose(wrist, refSpace) : null;
          if (!wp && !aimOriginLocal) continue;
          out.mode = 2;
          if (wp) {
            const p = wp.transform.position;
            out.grip = [p.x, p.y, p.z];
          } else if (aimOriginLocal) {
            out.grip = aimOriginLocal;
          }
          out.aim = aimDirLocal;

          for (let f = 0; f < HAND_TIPS.length; f++) {
            const j = src.hand.get(HAND_TIPS[f]);
            const jp = j ? frame.getJointPose(j, refSpace) : null;
            if (jp) {
              const p = jp.transform.position;
              out.tips[f] = [p.x, p.y, p.z, 1];
            }
          }
          // Pinch strength from thumb-tip to index-finger-tip distance (< 4.5 cm)
          if (out.tips[0][3] > 0.5 && out.tips[1][3] > 0.5) {
            const d = Math.hypot(
              out.tips[0][0] - out.tips[1][0],
              out.tips[0][1] - out.tips[1][1],
              out.tips[0][2] - out.tips[1][2],
            );
            out.trigger = Math.max(0, Math.min(1, (0.045 - d) / 0.03));
          }
        } else {
          // 6-DoF Controller mode (Meta Quest Touch Plus)
          const gp = src.gripSpace ? frame.getPose(src.gripSpace, refSpace) : null;
          const posLocal = gp
            ? [gp.transform.position.x, gp.transform.position.y, gp.transform.position.z]
            : aimOriginLocal;
          if (posLocal) {
            out.mode = 1;
            out.grip = posLocal;
            out.aim = aimDirLocal;
          }
          const pad = src.gamepad;
          if (pad) {
            out.trigger = pad.buttons?.[0]?.value ?? 0;
            out.squeeze = pad.buttons?.[1]?.value ?? 0;
            const ax = pad.axes?.length >= 4 ? pad.axes[2] : (pad.axes?.[0] ?? 0);
            const ay = pad.axes?.length >= 4 ? pad.axes[3] : (pad.axes?.[1] ?? 0);
            out.stick = [ax, ay];
            let mask = 0;
            if (pad.buttons?.[3]?.pressed) mask |= 1 << 0; // thumbstick click
            if (pad.buttons?.[4]?.pressed) mask |= 1 << 1; // X / A pressed
            if (pad.buttons?.[5]?.pressed) mask |= 1 << 2; // Y / B pressed
            if (pad.buttons?.[3]?.touched) mask |= 1 << 3; // thumbstick touch
            if (pad.buttons?.[4]?.touched) mask |= 1 << 4; // X / A touch
            if (pad.buttons?.[5]?.touched) mask |= 1 << 5; // Y / B touch
            if (idx === 0 && pad.buttons?.[6]?.pressed) mask |= 1 << 6; // left menu
            if (pad.buttons?.[6]?.touched || pad.buttons?.[7]?.touched) mask |= 1 << 7; // thumbrest
            out.buttons = mask;
            if (idx === 0) {
              leftStickX = ax;
              leftStickY = ay;
            } else {
              rightStickX = ax;
              rightStickY = ay;
              rightStickSampled = true;
            }
          } else if (idx === 1) {
            // Right controller source present but no gamepad this frame.
            rightStickSampled = false;
          }
        }
      }
    }

    // Compute world head forward & aim ray in current rig space, then step locomotion.
    let headFwdXZ = [0, -1];
    let headLocalXZ = null;
    if (headLocalC2W) {
      const absHead = this._absorbMat4(headLocalC2W);
      const worldHead = composeRigMat4(this.rigX, this.rigZ, this.rigYaw, absHead);
      headFwdXZ = [-worldHead[8], -worldHead[10]];
      headLocalXZ = [absHead[12] || 0, absHead[14] || 0];
    }
    const teleLocal = localHands[1].mode > 0 ? localHands[1] : localHands[0];
    const teleGripAbs = teleLocal.mode > 0 ? this._absorbPoint(...teleLocal.grip) : null;
    const teleAimAbs = teleLocal.mode > 0 ? this._absorbDir(...teleLocal.aim) : null;
    this.stepLocomotion({
      dtSec,
      headForwardXZ: headFwdXZ,
      headLocalXZ,
      leftStickX,
      leftStickY,
      rightStickX,
      rightStickY,
      rightStickSampled,
      aimOrigin: teleGripAbs ? transformPoint(this.rigX, this.rigZ, this.rigYaw, ...teleGripAbs) : null,
      aimDir: teleAimAbs ? transformDir(this.rigYaw, ...teleAimAbs) : null,
    });

    // Transform hands/controllers using the UPDATED rig so head & hands share
    // the exact same world frame even on snap-turn, teleport, or refSpace reset frames.
    const hands = [emptyHand(), emptyHand()];
    for (let i = 0; i < 2; i++) {
      const srcH = localHands[i];
      const dstH = hands[i];
      dstH.mode = srcH.mode;
      dstH.stick = [srcH.stick[0], srcH.stick[1]];
      dstH.buttons = srcH.buttons;
      dstH.trigger = srcH.trigger;
      dstH.squeeze = srcH.squeeze;
      if (srcH.mode > 0) {
        const gAbs = this._absorbPoint(...srcH.grip);
        const aAbs = this._absorbDir(...srcH.aim);
        dstH.grip = transformPoint(this.rigX, this.rigZ, this.rigYaw, ...gAbs);
        dstH.aim = transformDir(this.rigYaw, ...aAbs);
        for (let f = 0; f < 5; f++) {
          if (srcH.tips[f][3] > 0.5) {
            const tAbs = this._absorbPoint(srcH.tips[f][0], srcH.tips[f][1], srcH.tips[f][2]);
            const w = transformPoint(this.rigX, this.rigZ, this.rigYaw, ...tAbs);
            dstH.tips[f] = [w[0], w[1], w[2], 1];
          }
        }
      }
    }

    this.hands = hands;
    this.seq++;
    return encodeInputDatagram({
      seq: this.seq,
      teleX: this.teleX,
      teleZ: this.teleZ,
      teleActive: this.teleAiming,
      hands,
    });
  }
}
