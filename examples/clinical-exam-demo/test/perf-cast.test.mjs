// node --test test/perf-cast.test.mjs — GLB tests skip if actors missing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

globalThis.self ??= globalThis;
globalThis.ProgressEvent ??= class {
  constructor(type, init = {}) { this.type = type; this.loaded = init.loaded || 0; this.total = init.total || 0; }
};
// Strand hair's off switch: no fetch/import/network in these tests.
globalThis.location = new URL("http://test/?hair=cards");

const THREE = await import("three");
const { GLTFLoader } = await import("three/addons/loaders/GLTFLoader.js");
const { createActors } = await import("../public/clinical-cast.mjs");
const { buildAnimatedRest, ANIMATED_BONE_NAMES } = await import("../public/cast-perf.mjs");

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ACTORS = path.join(ROOT, "public", "actors");
const MISSING = (!existsSync(path.join(ACTORS, "patient.glb")) || !existsSync(path.join(ACTORS, "nurse.glb")))
  ? "actor GLBs missing; run node prepare-actors.mjs" : false;

const origLoadAsync = GLTFLoader.prototype.loadAsync;
GLTFLoader.prototype.loadAsync = function (url) {
  const m = String(url ?? "").match(/(patient|nurse)\.glb/);
  if (!m) return origLoadAsync.call(this, url);
  const buf = readFileSync(path.join(ACTORS, `${m[1]}.glb`));
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Promise((resolve, reject) => new GLTFLoader().parse(ab, "", resolve, reject));
};

// angleTo assumes unit quaternions (it clamps the raw dot), so normalize.
const ang = (a, b) => a.clone().normalize().angleTo(b.clone().normalize());
const boneName = (b) => b.userData?.name || b.name;

test("(perf-cast0) buildAnimatedRest: exact subset, normalized clones, source contract", () => {
  const bones = {}, restQ = new Map();
  for (const n of ["head", "jaw", "spine04", "wrist.R", "foot.L", "root", "finger1-1.L"]) {
    bones[n] = { name: n };
    restQ.set(bones[n], new THREE.Quaternion(2, 0, 0, 0)); // non-unit on purpose
  }
  const out = buildAnimatedRest({
    bones, rest: [...restQ],
    fingers: [[bones["finger1-1.L"]]], gesture: [[bones["wrist.R"]]],
  });
  const picked = new Map(out);
  assert.equal(out.length, 5, "head+jaw+spine04+wrist.R+finger, deduped");
  assert.ok(!picked.has(bones["foot.L"]) && !picked.has(bones["root"]));
  for (const [b, quat] of out) {
    assert.notEqual(quat, restQ.get(b), "stored rest must be a clone");
    assert.ok(Math.abs(quat.length() - 1) < 1e-12, "stored rest must be unit");
  }
  assert.equal(restQ.get(bones.head).length(), 2, "input rest not mutated");
  for (const n of "spine01 spine02 spine03 spine04 neck02 neck03 head eye.L eye.R jaw upperleg01.L upperleg01.R lowerleg01.L upperarm01.L upperarm01.R lowerarm01.L lowerarm01.R wrist.L wrist.R shoulder01.L clavicle.L shoulder01.R clavicle.R".split(" "))
    assert.ok(ANIMATED_BONE_NAMES.includes(n), n);
  assert.ok(!ANIMATED_BONE_NAMES.includes("foot.L") && !ANIMATED_BONE_NAMES.includes("root"));

  const src = readFileSync(path.join(ROOT, "public", "clinical-cast.mjs"), "utf8");
  assert.match(src, /actor\.animatedRest/);
  assert.ok(!/for \(const \[joint,q\] of actor\.rest\)/.test(src), "full-rig reset must stay gone");
  assert.equal(src.split("updateMatrixWorld(true)").length - 1, 1, "only the load-time forced update");
  assert.ok((src.match(/\.clone\(\)\.normalize\(\)/g) || []).length >= 3, "bind/rest/gesture normalized clones");
});

async function createCast() {
  const scene = new THREE.Group();
  const { update, heads } = await createActors(scene);
  const groups = scene.children.filter((g) => g.name === "patient" || g.name === "nurse");
  assert.equal(groups.length, 2, "actor groups missing");
  return { scene, update, heads, groups };
}
const bonesIn = (g) => { const o = []; g.traverse((x) => { if (x.isBone) o.push(x); }); return o; };
const bonesOf = (c) => c.groups.flatMap(bonesIn);
const boneIn = (g, n) => bonesIn(g).find((b) => boneName(b) === n);

test("(perf-cast1) real GLBs: dynamic bones reset after pulses, no full traversal", { skip: MISSING }, async () => {
  const pulsed = await createCast(), idle = await createCast();
  const a0 = bonesOf(pulsed), b0 = bonesOf(idle);
  assert.equal(a0.length, b0.length);
  const DT = 0.016, P = { t: 0 }, I = { t: 0 };
  const drive = (cast, n, st, opts = {}) => {
    for (let i = 0; i < n; i++) {
      st.t += DT;
      cast.update({ time: st.t, dt: DT, head: [0, 1.6, 0], activeActor: "", speaking: false, viseme: "sil", amplitude: 0, anim: "idle", ...opts });
    }
  };

  // One update(): recompose counts only (old code forced the full graph).
  let nodes = 0;
  for (const g of pulsed.groups) g.traverse((o) => { if (o !== g) nodes++; });
  let matrixCalls = 0;
  const orig = THREE.Object3D.prototype.updateMatrix;
  THREE.Object3D.prototype.updateMatrix = function (...a) { matrixCalls++; return orig.apply(this, a); };
  try { drive(pulsed, 1, P); }
  finally { THREE.Object3D.prototype.updateMatrix = orig; }
  assert.ok(matrixCalls > 0 && matrixCalls < nodes / 2, `recomposed ${matrixCalls}/${nodes} matrices`);
  for (const key of ["patient", "nurse"]) { // heads fresh standalone, no scene update
    const g = pulsed.groups.find((x) => x.name === key);
    const L = boneIn(g, "eye.L").getWorldPosition(new THREE.Vector3());
    const R = boneIn(g, "eye.R").getWorldPosition(new THREE.Vector3());
    assert.ok(pulsed.heads[key].distanceTo(L.add(R).multiplyScalar(0.5)) < 1e-9, `${key} heads stale`);
  }

  drive(pulsed, 49, P); drive(idle, 50, I); // same absolute times from here on
  const snap = new Map(a0.map((b) => [b, b.quaternion.clone().normalize()]));
  const speak = { activeActor: "patient", speaking: true, viseme: "aa", amplitude: 0.6 };
  drive(pulsed, 40, P, { ...speak, anim: "point_chest" });
  drive(pulsed, 40, P, { activeActor: "nurse", speaking: true, viseme: "aa", amplitude: 0.6, anim: "cough" });
  drive(idle, 40, I, speak);
  drive(idle, 40, I, { activeActor: "nurse", speaking: true, viseme: "aa", amplitude: 0.6 });

  // Actual dynamic bones: named/finger bones, plus any bone the pulses moved.
  const dyn = new Set();
  for (const b of a0) {
    const n = boneName(b);
    if (n.startsWith("finger") || ANIMATED_BONE_NAMES.includes(n) || ang(b.quaternion, snap.get(b)) > 1e-3) dyn.add(b);
  }
  const patient = pulsed.groups.find((g) => g.name === "patient");
  assert.ok(dyn.has(boneIn(patient, "spine04")), "patient spine04 must be a real dynamic bone");

  drive(pulsed, 180, P); drive(idle, 180, I); // identical tail: pulses/blends decay out
  let max = 0, worst = "", lenDev = 0, lenWorst = "";
  for (let i = 0; i < a0.length; i++) {
    const dev = Math.abs(a0[i].quaternion.length() - 1);
    if (dev > lenDev) { lenDev = dev; lenWorst = boneName(a0[i]); }
    if (!dyn.has(a0[i])) continue;
    const n = boneName(a0[i]), angle = ang(a0[i].quaternion, b0[i].quaternion);
    // Finger phase uses per-load finger.id; code amps bound the gap to 2*0.0225.
    if (n.startsWith("finger")) assert.ok(angle < 0.05, `${n} finger drift ${angle}`);
    else if (angle > max) { max = angle; worst = n; }
  }
  assert.ok(max < 1e-4, `pulse residue: ${worst} angle=${max}`);
  assert.ok(lenDev < 1e-6, `non-unit quaternion: ${lenWorst} dev=${lenDev}`);
  assert.ok(pulsed.heads.patient.distanceTo(idle.heads.patient) < 1e-4);
  assert.ok(pulsed.heads.nurse.distanceTo(idle.heads.nurse) < 1e-4);

  // Stereo sequence: one scene update, autoUpdate off, heads match matrixWorld.
  pulsed.scene.updateMatrixWorld();
  pulsed.scene.matrixWorldAutoUpdate = false;
  try {
    for (const key of ["patient", "nurse"]) {
      const g = pulsed.groups.find((x) => x.name === key);
      const e = (n) => boneIn(g, n).matrixWorld.elements;
      const L = e("eye.L"), R = e("eye.R");
      const mid = new THREE.Vector3((L[12] + R[12]) / 2, (L[13] + R[13]) / 2, (L[14] + R[14]) / 2);
      assert.ok(pulsed.heads[key].distanceTo(mid) < 1e-9, `${key} stereo heads`);
    }
  } finally { pulsed.scene.matrixWorldAutoUpdate = true; }
});
