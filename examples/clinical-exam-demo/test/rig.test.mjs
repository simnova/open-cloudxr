// Headless rig tests for the REAL OpenClinXR GLB cast, posed through the
// live tuning modules (public/clinical-pose.mjs + public/clinical-wardrobe.mjs).
//
// No renderer, no network, no headset. GLBs are parsed headlessly with
// THREE.GLTFLoader (geometry/rig/morphs only; textures cannot load in Node
// and are ignored). Run with: npm test (or node --test test/rig.test.mjs)
//
// Clean-checkout rule: source-contract + synthetic-bone tests ALWAYS run.
// Tests that need public/actors/*.glb SKIP when those files are missing.
// Ranges are deliberately loose: clinical-pose.mjs is being tuned, so this
// file must not freeze poses in snapshots. It checks finiteness, floor/
// seat placement, forward knees, head placement, and morph coverage.
//
// Uses clinical-pose.mjs / clinical-wardrobe.mjs directly; it does not test
// the older inline pose code inside clinical-cast.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// GLTFLoader expects browser globals; headless Node needs tiny shims.
globalThis.self ??= globalThis;
globalThis.ProgressEvent ??= class {
  constructor(type, init = {}) {
    this.type = type;
    this.loaded = init.loaded || 0;
    this.total = init.total || 0;
  }
};

const THREE = await import("three");
const { GLTFLoader } = await import("three/addons/loaders/GLTFLoader.js");
const { poseBody, RECOMMENDED_WRAPPER_Y } = await import("../public/clinical-pose.mjs");
const { fitWardrobe } = await import("../public/clinical-wardrobe.mjs");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const ACTORS = path.join(ROOT, "public", "actors");

const HAS_PATIENT = existsSync(path.join(ACTORS, "patient.glb"));
const HAS_NURSE = existsSync(path.join(ACTORS, "nurse.glb"));
const MISSING = (!HAS_PATIENT || !HAS_NURSE)
  ? `actor GLBs missing (patient:${HAS_PATIENT} nurse:${HAS_NURSE}); run node prepare-actors.mjs`
  : false;

const VISEMES = [
  "viseme_aa", "viseme_CH", "viseme_DD", "viseme_E", "viseme_FF",
  "viseme_I", "viseme_kk", "viseme_nn", "viseme_O", "viseme_PP",
  "viseme_RR", "viseme_sil", "viseme_SS", "viseme_TH", "viseme_U",
];

async function loadGltf(role) {
  const buf = readFileSync(path.join(ACTORS, `${role}.glb`));
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Promise((resolve, reject) => {
    new GLTFLoader().parse(ab, "", resolve, reject);
  });
}

function findBone(scene, dotted) {
  let out = null;
  scene.traverse((o) => {
    if (o.isBone && (o.userData?.name === dotted || o.name === dotted)) out = o;
  });
  return out;
}

function worldOf(bone) {
  const v = new THREE.Vector3();
  bone.getWorldPosition(v);
  return v;
}

// --- always-run source contracts (clean checkout still validates these) ---

test("(rig0) pose + wardrobe surface: exports, wrapper heights, error path", () => {
  assert.equal(typeof poseBody, "function", "poseBody must be a function");
  assert.equal(typeof fitWardrobe, "function", "fitWardrobe must be a function");
  for (const role of ["patient", "nurse"]) {
    const y = RECOMMENDED_WRAPPER_Y[role];
    assert.ok(Number.isFinite(y), `${role} wrapper y must be finite`);
  }
  assert.throws(() => fitWardrobe({}), /need \{ gltf \}/, "fitWardrobe must demand a scene");
  assert.throws(() => fitWardrobe(), /need \{ gltf \}/, "fitWardrobe must demand a scene");
  const empty = new THREE.Group();
  assert.equal(
    fitWardrobe({ gltf: { scene: empty }, role: "patient" }),
    null,
    "patient fit on empty scene returns null",
  );
  assert.equal(
    fitWardrobe({ gltf: { scene: new THREE.Group() }, role: "nurse" }),
    null,
    "nurse fit returns null",
  );
  assert.equal(
    fitWardrobe({ gltf: { scene: new THREE.Group() }, role: "unknown" }),
    null,
    "unknown role returns null",
  );
});

test("(rig-synth) poseBody on synthetic bones: finite, idempotent, side-aware", () => {
  const mk = (name) => {
    const b = new THREE.Bone();
    b.name = name;
    b.userData.name = name;
    return b;
  };
  for (const role of ["patient", "nurse"]) {
    // Mix dotted, sanitized, and underscore spellings; missing joints are OK.
    const bones = {
      a: mk("upperleg01.L"),
      b: mk("upperleg01L"),
      c: mk("upperleg01_L"),
      d: mk("lowerleg01.L"),
      e: mk("head"),
    };
    const bind = {};
    for (const b of Object.values(bones)) bind[b.userData.name] = b.quaternion.clone();
    assert.doesNotThrow(() => poseBody({ bones, role, bind }), `${role} must tolerate sparse rigs`);
    for (const b of Object.values(bones)) {
      const q = b.quaternion;
      assert.ok(Number.isFinite(q.x + q.y + q.z + q.w), `${role}/${b.userData.name} NaN quat`);
      assert.ok(Math.abs(Math.hypot(q.x, q.y, q.z, q.w) - 1) < 1e-3, `${role} non-unit quat`);
    }
    const before = bones.a.quaternion.clone();
    poseBody({ bones, role, bind });
    assert.ok(before.angleTo(bones.a.quaternion) < 1e-6, `${role} second pose must be idempotent`);
    assert.doesNotThrow(() => poseBody({ bones: {}, role, bind: {} }), "empty rig must not throw");
  }
});

// --- real-model tests: skip on a clean checkout without actor files ---

test("(rig1) posed bones: every joint finite with unit quaternions", { skip: MISSING }, async () => {
  for (const role of ["patient", "nurse"]) {
    const gltf = await loadGltf(role);
    const bones = {};
    gltf.scene.traverse((o) => { if (o.isBone) bones[o.name] = o; });
    assert.ok(Object.keys(bones).length >= 130, `${role}: too few bones`);
    const bind = {};
    for (const b of Object.values(bones)) {
      bind[b.userData?.name || b.name] = b.quaternion.clone();
    }
    poseBody({ bones, role, bind });
    gltf.scene.updateMatrixWorld(true);
    const v = new THREE.Vector3();
    for (const b of Object.values(bones)) {
      b.getWorldPosition(v);
      assert.ok(Number.isFinite(v.x + v.y + v.z), `${role}/${b.userData?.name || b.name} NaN world pos`);
      const q = b.quaternion;
      const l = Math.hypot(q.x, q.y, q.z, q.w);
      assert.ok(Number.isFinite(l) && Math.abs(l - 1) < 1e-3, `${role} non-unit quat`);
    }
  }
});

test("(rig2) posed placement: hips at seat, knees forward, feet down, head up", { skip: MISSING }, async () => {
  for (const role of ["patient", "nurse"]) {
    const gltf = await loadGltf(role);
    const bones = {};
    gltf.scene.traverse((o) => { if (o.isBone) bones[o.name] = o; });
    const bind = {};
    for (const b of Object.values(bones)) bind[b.userData?.name || b.name] = b.quaternion.clone();
    poseBody({ bones, role, bind });
    fitWardrobe({ gltf, role, bones, group: new THREE.Group() });
    gltf.scene.updateMatrixWorld(true);
    const wy = RECOMMENDED_WRAPPER_Y[role] || 0;
    const W = (dotted) => {
      const b = findBone(gltf.scene, dotted);
      assert.ok(b, `${role} missing joint ${dotted}`);
      const v = worldOf(b);
      return new THREE.Vector3(v.x, v.y + wy, v.z);
    };
    const hip = W("upperleg01.L");
    const knee = W("lowerleg01.L");
    const foot = W("foot.L");
    const head = W("head");
    const eyeL = W("eye.L");
    const eyeR = W("eye.R");
    for (const [n, v] of [["hip", hip], ["knee", knee], ["foot", foot], ["head", head]]) {
      assert.ok(Number.isFinite(v.x + v.y + v.z), `${role} ${n} NaN`);
    }
    // Feet planted near the floor for both roles.
    assert.ok(foot.y > -0.05 && foot.y < 0.2, `${role} foot y=${foot.y}`);
    // Head above the hips, eyes ahead (+Z) of the head joint, eyes level.
    assert.ok(head.y > hip.y + 0.4, `${role} head must sit above hips`);
    assert.ok(eyeL.z > head.z, `${role} eyes must face +Z ahead of head`);
    assert.ok(Math.abs(eyeL.y - eyeR.y) < 0.02, `${role} eyes must be level`);
    const sep = Math.abs(eyeL.x - eyeR.x);
    assert.ok(sep > 0.03 && sep < 0.09, `${role} eye separation=${sep}`);
    if (role === "patient") {
      // Seated: hips near the exam-table seat (0.52), thighs forward so the
      // knees and feet sit well ahead (+Z) of the hips.
      assert.ok(hip.y > 0.45 && hip.y < 0.65, `patient hip y=${hip.y}`);
      assert.ok(knee.z > hip.z + 0.15, `patient knee must swing forward (knee z=${knee.z} hip z=${hip.z})`);
      assert.ok(foot.z > hip.z + 0.15, `patient foot must land forward (foot z=${foot.z})`);
      assert.ok(head.y > 1.0 && head.y < 1.4, `patient head y=${head.y}`);
    } else {
      // Standing: hips high, legs under the torso, head at standing height.
      assert.ok(hip.y > 0.8 && hip.y < 1.0, `nurse hip y=${hip.y}`);
      assert.ok(head.y > 1.4 && head.y < 1.8, `nurse head y=${head.y}`);
    }
  }
});

test("(rig3) morph coverage from real models: 47 targets incl. visemes", { skip: MISSING }, async () => {
  for (const role of ["patient", "nurse"]) {
    const gltf = await loadGltf(role);
    const sets = [];
    gltf.scene.traverse((o) => {
      if ((o.isMesh || o.isSkinnedMesh) && o.morphTargetDictionary) {
        sets.push({ name: o.name, dict: o.morphTargetDictionary });
      }
    });
    assert.ok(sets.length >= 1, `${role}: no morph sets on parsed scene`);
    const widest = sets.reduce((a, b) =>
      Object.keys(b.dict).length > Object.keys(a.dict).length ? b : a);
    const names = Object.keys(widest.dict);
    assert.ok(names.length >= 47, `${role} morph count=${names.length} on ${widest.name}`);
    for (const v of VISEMES) assert.ok(names.includes(v), `${role} missing ${v}`);
    for (const e of ["eye-left-closure", "eye-right-closure", "mouth-open"]) {
      assert.ok(names.includes(e), `${role} missing ${e}`);
    }
  }
});

test("(rig4) wardrobe on real models: returns null, hides only the stray shell", { skip: MISSING }, async () => {
  for (const role of ["patient", "nurse"]) {
    const gltf = await loadGltf(role);
    let skinned = 0;
    gltf.scene.traverse((o) => { if (o.isSkinnedMesh) skinned++; });
    assert.ok(skinned >= 8, `${role}: only ${skinned} skinned meshes`);
    const bones = {};
    gltf.scene.traverse((o) => { if (o.isBone) bones[o.name] = o; });
    const out = fitWardrobe({ gltf, role, bones, group: new THREE.Group() });
    assert.equal(out, null, `${role} fitWardrobe must return null (no per-frame update)`);
    // Never hides a whole body part: only the zero-area declared shell goes
    // invisible; every skinned garment/body mesh stays visible.
    const hidden = [];
    gltf.scene.traverse((o) => {
      if (!o.visible) hidden.push(o.name);
      if (o.isSkinnedMesh) assert.ok(o.visible, `${role} skinned mesh ${o.name} must stay visible`);
    });
    for (const n of hidden) {
      assert.ok(
        n.includes("openclinxr_declared_upper_layers"),
        `${role} must only hide the stray shell, hid: ${n}`,
      );
    }
  }
});
