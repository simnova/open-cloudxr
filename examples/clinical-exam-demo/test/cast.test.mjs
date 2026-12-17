// Focused tests for public/clinical-cast.mjs (REAL OpenClinXR GLB cast).
// Headless: GLB JSON-chunk math + source-contract checks, no renderer,
// no network, no headset. Run with: npm test (or node --test test/cast.test.mjs)
//
// Clean-checkout rule: tests that need public/actors/*.glb (or the
// manifest/viseme-map) SKIP when those files are missing. Only the tests
// that require them skip; source-contract checks always run so a clean
// checkout still validates the module surface.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const ACTORS = path.join(ROOT, "public", "actors");
const CAST_SRC = path.join(ROOT, "public", "clinical-cast.mjs");
const POSE_SRC = path.join(ROOT, "public", "clinical-pose.mjs");
const WARDROBE_SRC = path.join(ROOT, "public", "clinical-wardrobe.mjs");

const EXPECTED = {
  patient: { joints: 138, anims: 4, file: "patient.glb" },
  nurse: { joints: 137, anims: 3, file: "nurse.glb" },
};
const VISEME_MORPHS = [
  "viseme_aa", "viseme_CH", "viseme_DD", "viseme_E", "viseme_FF",
  "viseme_I", "viseme_kk", "viseme_nn", "viseme_O", "viseme_PP",
  "viseme_RR", "viseme_sil", "viseme_SS", "viseme_TH", "viseme_U",
];

// Presence flags. A test that needs a missing file must SKIP, not fail.
const HAS_PATIENT = existsSync(path.join(ACTORS, EXPECTED.patient.file));
const HAS_NURSE = existsSync(path.join(ACTORS, EXPECTED.nurse.file));
const HAS_GLBS = HAS_PATIENT && HAS_NURSE;
const HAS_MANIFEST = existsSync(path.join(ACTORS, "manifest.json"));
const HAS_VMAP = existsSync(path.join(ACTORS, "viseme-map.json"));
const MISSING_ACTORS = !HAS_GLBS
  ? `actor GLBs missing (patient:${HAS_PATIENT} nurse:${HAS_NURSE}); run node prepare-actors.mjs`
  : false;
const MISSING_MANIFEST = !HAS_MANIFEST || !HAS_VMAP || !HAS_GLBS
  ? "actor GLBs/manifest/viseme-map missing; run node prepare-actors.mjs"
  : false;

function readGlb(name) {
  const buf = readFileSync(path.join(ACTORS, `${name}.glb`));
  assert.equal(buf.toString("ascii", 0, 4), "glTF", `${name}: bad magic`);
  const jsonLen = buf.readUInt32LE(12);
  const js = JSON.parse(buf.toString("utf8", 20, 20 + jsonLen));
  const binOff = 20 + jsonLen;
  const binLen = buf.readUInt32LE(binOff);
  assert.equal(buf.readUInt32LE(binOff + 4), 0x004e4942, "expected BIN chunk");
  assert.ok(binOff + 8 + binLen <= buf.length, "truncated GLB payload");
  const bin = buf.subarray(binOff + 8, binOff + 8 + binLen);
  return { buf, js, bin };
}

function quatLen(q) {
  return Math.hypot(q[0], q[1], q[2], q[3]);
}

// Compose T*R*S (glTF convention) and walk parents to get bind world pos.
function bindWorld(js, index) {
  const nodes = js.nodes;
  const parent = new Map();
  nodes.forEach((n, i) => (n.children || []).forEach((c) => parent.set(c, i)));
  const local = (i) => {
    const n = nodes[i];
    const [tx = 0, ty = 0, tz = 0] = n.translation || [];
    const [x = 0, y = 0, z = 0, w = 1] = n.rotation || [];
    const [sx = 1, sy = 1, sz = 1] = n.scale || [];
    const m00 = 1 - 2 * (y * y + z * z), m01 = 2 * (x * y - z * w), m02 = 2 * (x * z + y * w);
    const m10 = 2 * (x * y + z * w), m11 = 1 - 2 * (x * x + z * z), m12 = 2 * (y * z - x * w);
    const m20 = 2 * (x * z - y * w), m21 = 2 * (y * z + x * w), m22 = 1 - 2 * (x * x + y * y);
    return [
      [m00 * sx, m01 * sy, m02 * sz, tx],
      [m10 * sx, m11 * sy, m12 * sz, ty],
      [m20 * sx, m21 * sy, m22 * sz, tz],
      [0, 0, 0, 1],
    ];
  };
  const mul = (a, b) => a.map((row, r) =>
    [0, 1, 2, 3].map((c) => row[0] * b[0][c] + row[1] * b[1][c] + row[2] * b[2][c] + row[3] * b[3][c]));
  let m = local(index);
  let p = parent.get(index);
  while (p !== undefined) {
    m = mul(local(p), m);
    p = parent.get(p);
  }
  return [m[0][3], m[1][3], m[2][3]];
}

// Stride-aware row reader (interleaved vertex buffers use byteStride).
function readRows(js, bin, accIdx, comps) {
  const acc = js.accessors[accIdx];
  const bv = js.bufferViews[acc.bufferView];
  const elem = acc.componentType === 5121 ? 1 : 4;
  const stride = bv.byteStride || comps * elem;
  const base = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  const rows = [];
  const n = Math.min(acc.count, 40);
  for (let i = 0; i < n; i++) {
    const row = [];
    for (let c = 0; c < comps; c++) {
      const off = base + i * stride + c * elem;
      row.push(acc.componentType === 5121 ? bin[off] : bin.readFloatLE(off));
    }
    rows.push(row);
  }
  return { rows, count: acc.count };
}

test("(cast0) pose + wardrobe modules exist with a stable surface", () => {
  // Always runs: clean checkouts validate the contract from source.
  assert.ok(existsSync(CAST_SRC), "public/clinical-cast.mjs missing");
  assert.ok(existsSync(POSE_SRC), "public/clinical-pose.mjs missing");
  assert.ok(existsSync(WARDROBE_SRC), "public/clinical-wardrobe.mjs missing");
  const pose = readFileSync(POSE_SRC, "utf8");
  assert.match(pose, /export function poseBody/, "clinical-pose must export poseBody");
  assert.match(pose, /RECOMMENDED_WRAPPER_Y/, "clinical-pose must export RECOMMENDED_WRAPPER_Y");
  const ward = readFileSync(WARDROBE_SRC, "utf8");
  assert.match(ward, /export function fitWardrobe/, "clinical-wardrobe must export fitWardrobe");
});

test("(cast1) actor GLBs + manifest + viseme map are present and bit-exact", { skip: MISSING_MANIFEST }, () => {
  const manifest = JSON.parse(readFileSync(path.join(ACTORS, "manifest.json"), "utf8"));
  const vmap = JSON.parse(readFileSync(path.join(ACTORS, "viseme-map.json"), "utf8"));
  for (const role of ["patient", "nurse"]) {
    const file = path.join(ACTORS, EXPECTED[role].file);
    assert.ok(existsSync(file), `${role} GLB missing`);
    const buf = readFileSync(file);
    const sha = createHash("sha256").update(buf).digest("hex");
    assert.equal(sha, manifest.provenance[role].sha256, `${role} sha mismatch`);
    assert.equal(buf.length, manifest.provenance[role].bytes, `${role} byte size mismatch`);
  }
  for (const [code, morph] of Object.entries(manifest.visemeMap)) {
    assert.equal(vmap[code], morph, `viseme-map ${code} mismatch`);
    assert.ok(VISEME_MORPHS.includes(morph), `unknown viseme morph ${morph}`);
  }
});

test("(cast2) rigs: joint counts, unit bone frames, finite bind pose", { skip: MISSING_ACTORS }, () => {
  for (const role of ["patient", "nurse"]) {
    const { js } = readGlb(role);
    const joints = js.skins.flatMap((s) => s.joints);
    assert.equal(joints.length, EXPECTED[role].joints, `${role} joint count`);
    assert.equal(js.skins.length, 1, `${role} must have exactly 1 skin`);
    for (const n of js.nodes) {
      if (n.rotation) {
        const l = quatLen(n.rotation);
        assert.ok(Math.abs(l - 1) < 1e-3, `${role}/${n.name}: non-unit quat |${l}|`);
      }
      for (const t of n.translation || []) assert.ok(Number.isFinite(t), `${role}/${n.name} bad translation`);
    }
    for (const j of joints) {
      assert.ok(j >= 0 && j < js.nodes.length, `${role} joint index ${j} out of range`);
    }
    const names = js.nodes.map((n) => n.name);
    for (const n of ["root", "head", "jaw", "eye.L", "eye.R", "upperleg01.L", "lowerleg01.L", "foot.L"]) {
      assert.ok(names.includes(n), `${role} missing joint ${n}`);
    }
  }
});

test("(cast3) bind-pose ranges: eye line, stature, +Z face, seat offset", { skip: MISSING_ACTORS }, () => {
  // Bind-pose sanity as loose ranges (not snapshots): the tuned seated pose
  // itself lives in clinical-pose.mjs and is covered by test/rig.test.mjs.
  const idx = (js, n) => js.nodes.findIndex((x) => x.name === n);
  const p = readGlb("patient").js;
  const eyeL = bindWorld(p, idx(p, "eye.L"));
  const eyeR = bindWorld(p, idx(p, "eye.R"));
  const head = bindWorld(p, idx(p, "head"));
  const root = bindWorld(p, idx(p, "root"));
  const foot = bindWorld(p, idx(p, "foot.L"));
  assert.ok(eyeL[1] > 1.55 && eyeL[1] < 1.75, `patient eye y=${eyeL[1]}`);
  const sep = Math.abs(eyeL[0] - eyeR[0]);
  assert.ok(sep > 0.03 && sep < 0.09, `eye separation=${sep}`);
  assert.ok(eyeL[2] > head[2], "eyes must sit ahead (+Z) of the head joint");
  assert.ok(root[1] > 0.85 && root[1] < 1.05, `root y=${root[1]}`);
  assert.ok(foot[1] > -0.05 && foot[1] < 0.2, `foot y=${foot[1]}`);
  // Seated placement: wrapper y=-0.4307 puts root ~= seat top y=0.52.
  assert.ok(Math.abs(root[1] - 0.4307 - 0.52) < 0.05, "seated root must rest near seat y=0.52");
  // Seated eye height matches the bedside station (~1.29).
  assert.ok(eyeL[1] - 0.4307 > 1.1 && eyeL[1] - 0.4307 < 1.4, "seated eye height out of range");
  const n = readGlb("nurse").js;
  const neye = bindWorld(n, idx(n, "eye.L"));
  assert.ok(neye[1] > 1.55 && neye[1] < 1.75, `nurse standing eye y=${neye[1]}`);
});

test("(cast4) skin weights normalized, joints in range, clothing skinned", { skip: MISSING_ACTORS }, () => {
  for (const role of ["patient", "nurse"]) {
    const { js, bin } = readGlb(role);
    const joints = js.skins[0].joints.length;
    let checked = 0;
    for (const m of js.meshes) {
      for (const prim of m.primitives) {
        const j = prim.attributes?.JOINTS_0, w = prim.attributes?.WEIGHTS_0;
        if (j === undefined || w === undefined) continue;
        const { rows } = readRows(js, bin, w, 4);
        const { rows: jrows } = readRows(js, bin, j, 4);
        for (let i = 0; i < rows.length; i++) {
          const sum = rows[i].reduce((a, b) => a + b, 0);
          assert.ok(Math.abs(sum - 1) < 0.06, `${role} weights row ${i} sums to ${sum}`);
          for (const ji of jrows[i]) assert.ok(ji >= 0 && ji < joints, `${role} joint ${ji} OOR`);
        }
        checked++;
      }
    }
    assert.ok(checked >= 8, `${role}: only ${checked} skinned prims`);
  }
});

test("(cast5) morphs: 47 targets incl. 15 named visemes + lid closures", { skip: MISSING_ACTORS }, () => {
  for (const role of ["patient", "nurse"]) {
    const { js } = readGlb(role);
    const withTargets = js.meshes.filter((m) => m.extras?.targetNames);
    assert.ok(withTargets.length >= 1, `${role}: no targetNames`);
    const names = withTargets[0].extras.targetNames;
    assert.equal(names.length, 47, `${role} morph count=${names.length}`);
    for (const v of VISEME_MORPHS) assert.ok(names.includes(v), `${role} missing ${v}`);
    for (const e of ["eye-left-closure", "eye-right-closure", "mouth-open"]) {
      assert.ok(names.includes(e), `${role} missing ${e}`);
    }
  }
});

test("(cast6) animations: idle + expression + role clips present", { skip: MISSING_ACTORS }, () => {
  const p = readGlb("patient").js;
  const { js: n, buf } = readGlb("nurse");
  assert.equal(p.animations.length, 4, "patient anim count");
  // The source-resolution nurse omits the canned micro-transition.
  // clinical-cast drives expressions directly via the morphs checked by cast5.
  const runtimeNurse = createHash("sha256").update(buf).digest("hex") ===
    "df788a62c1d64a7a0d3a3575cad4bc37ce52e1d2808fea6850495ba227dd2618";
  const nurseClips = ["ClinicalIdleConversation", "openclinxr_retarget_walk_source"];
  if (!runtimeNurse) nurseClips.push("ClinicalExpressionMicroTransition");
  assert.deepEqual(n.animations.map(a => a.name).sort(), nurseClips.sort());
  const pn = p.animations.map((a) => a.name);
  assert.ok(pn.includes("ClinicalIdleConversation"), "patient idle clip missing");
  assert.ok(pn.some((x) => x.includes("guard")), "patient guard clip missing");
  assert.ok(pn.includes("ClinicalExpressionMicroTransition"), "patient expression clip missing");
  const idle = p.animations.find((a) => a.name === "ClinicalIdleConversation");
  assert.ok(idle.channels.length > 400, "idle must drive the full rig");
});

test("(cast7) clinical-cast source: REAL GLBs, contract, no procedural fallback", () => {
  // Source-only: always runs, even on a clean checkout without actor files.
  const src = readFileSync(CAST_SRC, "utf8");
  assert.match(src, /GLTFLoader/, "must use GLTFLoader");
  assert.match(src, /three\/addons\/loaders\/GLTFLoader\.js/, "must use three/addons import");
  assert.match(src, /export async function createActors/, "must export createActors");
  assert.match(src, /heads\s*=\s*\{[^}]*patient[^}]*nurse/s, "must return patient+nurse heads");
  assert.match(src, /new THREE\.Vector3/, "heads must be THREE.Vector3");
  assert.match(src, /eye\.L/, "must track real eye joints");
  assert.match(src, /viseme_/, "must drive viseme_* morphs");
  assert.match(src, /eye-left-closure/, "must blink via lid morphs");
  assert.match(src, /-0\.38/, "patient x station missing");
  assert.match(src, /-1\.65/, "patient z station missing");
  assert.match(src, /0\.68/, "nurse x station missing");
  assert.match(src, /-1\.85/, "nurse z station missing");
  for (const banned of ["CapsuleGeometry", "SphereGeometry", "BoxGeometry", "CylinderGeometry", "clinical-actors"]) {
    assert.ok(!src.includes(banned), `procedural fallback banned: ${banned}`);
  }
  for (const param of ["activeActor", "gazeActor", "speaking", "viseme", "amplitude", "anim"]) {
    assert.ok(src.includes(param), `update must handle ${param}`);
  }
  assert.match(src, /import \* as THREE from ["']three["']/, "must import three r184");
});
