// OpenCloudXR clinical-exam-demo: static anatomical limb posing.
//
// poseBody({ bones, role, bind }) — called ONCE per actor at rest, before
// gaze/motion. It mutates ONLY local quaternions of the actual THREE.Bone
// objects (positions/scales untouched).
//
//   bones: dict or array of THREE.Bone. The dotted MPFB joint name is read
//          from bone.userData.name when present, else bone.name
//          (e.g. "upperleg01.L"). Underscore variants ("upperleg01_L")
//          are normalised to dots.
//   role:  "patient" | "nurse".
//   bind:  dict of original local quaternions keyed by joint name.
//
// Method: numerical forward kinematics on the real GLB rig (node-side THREE
// replica of the glTF joint hierarchy). Local delta-Eulers below were solved
// so that, in world space with the actor facing +Z:
//   patient (seated): thighs horizontal forward (+Z), slightly apart; knees
//     ~90deg with shins hanging vertical; feet flat on the floor; arms down,
//     slightly forward, hands resting ON the lap (wrists just above the
//     thigh-top surface, palms down).
//   nurse (standing): bind legs with a slight stance; arms adducted to the
//     sides, slight elbow bend, hands gently forward of the abdomen.
//
// Sign conventions were determined empirically from the bind rig and several
// are the opposite of the naive guess:
//   legs:  hip flexion (thigh forward) is local -X, knee flexion local +X,
//          the seated ankle keeps the near-bind angle (foot ~+0.05) so the
//          sole stays planted; outward spread on the LEFT leg is local -Y
//          (with a touch of -Z), mirrored on the right.
//   arms:  bringing the arm forward is local +X (NOT -X), adduction toward the
//          torso is local -Z on the left, elbow flexion local +X, and finger
//          curl is local +X on every phalanx.

import * as THREE from "three";

const _e = new THREE.Euler();
const _q = new THREE.Quaternion();

function deltaQuat(ex, ey, ez) {
  _e.set(ex, ey, ez, "YXZ");
  return _q.setFromEuler(_e).clone();
}

function dotted(name) {
  if (typeof name !== "string") return "";
  // "upperleg01_L" -> "upperleg01.L", leave dotted names alone.
  if (name.includes(".") || !name.includes("_")) return name;
  const i = name.lastIndexOf("_");
  return i < 0 ? name : `${name.slice(0, i)}.${name.slice(i + 1)}`;
}

function boneKey(bone) {
  const ud = bone && bone.userData;
  return dotted((ud && (ud.name || ud.originalName)) || bone.name || "");
}

// Per-side (LEFT) local Euler offsets [ex, ey, ez] in radians, order YXZ.
// Right side mirrors: ex identical, ey/ez negated. Midline joints use sfx "".
const PATIENT_OFFSETS = {
  // Seated legs: thigh forward to horizontal, slightly apart (abduction via
  // local -Y on the left, mirrored on the right); knees bent ~90deg with
  // shins hanging vertical; feet keep the near-bind ankle angle so the soles
  // stay planted flat.
  "upperleg01": [-1.45, -0.2, -0.1],
  "lowerleg01": [1.35, 0, 0],
  "lowerleg02": [0, 0, 0],
  "foot": [0.05, 0, 0],
  "toe1-1": [0, 0, 0],
  // Lap arms: adducted, slightly forward, elbows bent, wrists over mid-thigh.
  // Restrained clinical hunch: spine tips forward, chin stays up.
  "spine01": [0.07, 0, 0],
  "spine03": [0.05, 0, 0],
  "spine04": [0.03, 0, 0],
  "neck01": [-0.05, 0, 0],
};

const NURSE_OFFSETS = {
  // Standing: bind legs with a slight natural stance.
  "upperleg01": [0, 0, -0.03],
  // Bedside arms: adducted to the sides, elbows bent, hands gently forward
  // of the abdomen.
  "spine01": [0.015, 0, 0],
};

// Recommended wrapper (actor group) heights, in metres, for the world
// contract floor y=0 / exam-table seat top y=0.52 with the bind root joint at
// world y=0.9517. Patient -0.405 puts the hip joints at ~0.54 (buttocks on
// the 0.52 seat, thighs resting forward level) and the soles flat on the
// floor (~0.0). Nurse keeps the bind stance (feet at 0.07/0.01).
export const RECOMMENDED_WRAPPER_Y = { patient: -0.405, nurse: 0 };

function fingerDepth(name) {
  // "finger3-2.L" -> segment 2 of the chain (1-based from the knuckle).
  const m = /^finger\d-(\d)\.[LR]$/.exec(name);
  if (!m) return 0;
  return Number(m[1]);
}

export function poseBody({ bones, role, bind }) {
  const table = role === "nurse" ? NURSE_OFFSETS : PATIENT_OFFSETS;
  const list = Array.isArray(bones) ? bones : Object.values(bones || {});
  const byName = new Map();
  for (const bone of list) {
    if (!bone || !bone.isBone) continue;
    const key = boneKey(bone);
    if (key && !byName.has(key)) byName.set(key, bone);
  }
  const bindFor = (name) => {
    if (!bind) return null;
    // Accept dotted ("upperleg01.L"), stripped ("upperleg01L", as stored in
    // the GLB node names) and underscored ("upperleg01_L") bind keys.
    return bind[name] || bind[dotted(name)] || bind[name.replace(/\./g, "")] || null;
  };

  // Idempotent: start from bind so a second call cannot compound offsets.
  for (const [name, bone] of byName) {
    const b = bindFor(name);
    if (b) bone.quaternion.copy(b);
  }

  const applySide = (base, sfx, mirror) => {
    const entry = table[base];
    if (!entry) return;
    const name = sfx ? `${base}.${sfx}` : base;
    const bone = byName.get(name);
    if (!bone) return;
    let [ex, ey, ez] = entry;
    if (mirror) {
      ey = -ey;
      ez = -ez;
    }
    const b = bindFor(name) || bone.quaternion;
    bone.quaternion.copy(b).multiply(deltaQuat(ex, ey, ez));
  };

  for (const base of Object.keys(table)) {
    if (base.startsWith("spine") || base.startsWith("neck")) {
      applySide(base, "", false);
      continue;
    }
    applySide(base, "L", false);
    applySide(base, "R", true);
  }

  // Natural finger curl (knuckle flexes most). Flexion is local +X on this
  // rig; patient hands rest open on the lap, nurse hands relaxed by the side.
  const curl = role === "nurse" ? 0.18 : 0.12;
  const curlScale = [0, 1, 0.7, 0.45];
  for (const [name, bone] of byName) {
    const depth = fingerDepth(name);
    if (!depth) continue;
    const exo = curl * (curlScale[depth] ?? 0.4) * (name.includes("finger1-") ? 0.6 : 1);
    const b = bindFor(name) || bone.quaternion;
    bone.quaternion.copy(b).multiply(deltaQuat(exo, 0, 0));
  }
}

export default poseBody;
