// Actor-animation behavior on the REAL OpenClinXR GLB cast.
//
// Headless: no renderer, no network, no headset. GLBs are parsed headlessly
// via GLTFLoader with loadAsync intercepted to read local files (textures
// cannot load in Node and are ignored). Run with:
//   node --test test/actor-animation.test.mjs
//
// Clean-checkout rule: every test SKIPS when public/actors/*.glb are missing.
// No source inspection: all assertions are behavioral (joint worlds, quats,
// morph influences, visibility) against the live update() loop.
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
const { createActors } = await import("../public/clinical-cast.mjs");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ACTORS = path.join(HERE, "..", "public", "actors");

const HAS_PATIENT = existsSync(path.join(ACTORS, "patient.glb"));
const HAS_NURSE = existsSync(path.join(ACTORS, "nurse.glb"));
const MISSING = (!HAS_PATIENT || !HAS_NURSE)
  ? `actor GLBs missing (patient:${HAS_PATIENT} nurse:${HAS_NURSE}); run node prepare-actors.mjs`
  : false;

// Intercept GLB network loads: serve local files, parse headlessly.
// Falls through to the original loader for anything else.
const origLoadAsync = GLTFLoader.prototype.loadAsync;
GLTFLoader.prototype.loadAsync = function (url) {
  const s = String(url ?? "");
  const m = s.match(/(patient|nurse)\.glb/);
  if (!m) return origLoadAsync.call(this, url);
  const buf = readFileSync(path.join(ACTORS, `${m[1]}.glb`));
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Promise((resolve, reject) => {
    new GLTFLoader().parse(ab, "", resolve, reject);
  });
};

async function createCast() {
  const scene = new THREE.Group();
  const { update, heads } = await createActors(scene);
  const patientGroup = scene.children.find((g) => g.name === "patient");
  const nurseGroup = scene.children.find((g) => g.name === "nurse");
  assert.ok(patientGroup, "patient group missing");
  assert.ok(nurseGroup, "nurse group missing");
  return { scene, update, heads, patientGroup, nurseGroup };
}

function boneIn(group, name) {
  let out = null;
  group.traverse((o) => {
    if (o.isBone && (o.userData?.name === name || o.name === name)) out = o;
  });
  return out;
}

function worldOf(bone, out = new THREE.Vector3()) {
  return bone.getWorldPosition(out);
}

function allBones(group) {
  const out = [];
  group.traverse((o) => { if (o.isBone) out.push(o); });
  return out;
}

function morphSetsIn(group) {
  const out = [];
  group.traverse((o) => {
    if (o.isMesh && o.morphTargetDictionary && o.morphTargetInfluences) out.push(o);
  });
  return out;
}

function widestMorph(group) {
  const sets = morphSetsIn(group);
  assert.ok(sets.length >= 1, "no morph sets found");
  return sets.reduce((a, b) =>
    Object.keys(b.morphTargetDictionary).length > Object.keys(a.morphTargetDictionary).length ? b : a);
}

function morphVal(mesh, name) {
  const i = mesh.morphTargetDictionary[name];
  if (!Number.isInteger(i)) return NaN;
  return mesh.morphTargetInfluences[i];
}

function assertFiniteVec(v, label) {
  assert.ok(Number.isFinite(v.x + v.y + v.z), `${label} NaN (${v.x},${v.y},${v.z})`);
}

function assertUnitQuat(q, label) {
  const l = Math.hypot(q.x, q.y, q.z, q.w);
  assert.ok(Number.isFinite(l) && Math.abs(l - 1) < 1e-3, `${label} non-unit quat |${l}|`);
}

function visibleSkinnedCount(group) {
  let n = 0;
  group.traverse((o) => { if (o.isSkinnedMesh && o.visible) n++; });
  return n;
}

test("(actor-anim1) 2000 gaze tilts: finite, placed, non-accumulating", { skip: MISSING }, async () => {
  const { scene, update, heads, patientGroup, nurseGroup } = await createCast();
  const dt = 0.016;
  let t = 0;
  // Tilt examiner gaze between left/right targets; swap speaker halfway so
  // each actor takes a turn gazing at the examiner and at each other.
  for (let i = 0; i < 2000; i++) {
    t += dt;
    const phase = Math.floor(i / 500) % 2;
    const hx = phase === 0 ? -0.8 : 0.8;
    const active = i < 1000 ? "patient" : "nurse";
    update({
      time: t, dt, head: [hx, 1.6, 0.2],
      activeActor: active, speaking: true, viseme: "aa", amplitude: 0.6, anim: "idle",
    });
  }
  scene.updateMatrixWorld(true);

  // Finiteness: every bone world + quat, every morph influence, both heads.
  for (const [label, group] of [["patient", patientGroup], ["nurse", nurseGroup]]) {
    for (const b of allBones(group)) {
      const v = worldOf(b);
      assert.ok(Number.isFinite(v.x + v.y + v.z), `${label}/${b.userData?.name || b.name} NaN world`);
      assertUnitQuat(b.quaternion, `${label}/${b.userData?.name || b.name}`);
    }
    for (const m of morphSetsIn(group)) {
      for (const v of m.morphTargetInfluences) {
        assert.ok(Number.isFinite(v) && v > -0.01 && v < 1.01, `${label}/${m.name} morph ${v}`);
      }
    }
    assert.ok(visibleSkinnedCount(group) >= 8, `${label} visible skinned=${visibleSkinnedCount(group)}`);
  }
  assertFiniteVec(heads.patient, "heads.patient");
  assertFiniteVec(heads.nurse, "heads.nurse");

  // Natural placement after animation (loose ranges, not snapshots).
  const W = (group, n) => {
    const b = boneIn(group, n);
    assert.ok(b, `missing joint ${n}`);
    return worldOf(b).clone();
  };
  const pEyeL = W(patientGroup, "eye.L"), pEyeR = W(patientGroup, "eye.R");
  const pHead = W(patientGroup, "head"), pHip = W(patientGroup, "upperleg01.L");
  const pKnee = W(patientGroup, "lowerleg01.L"), pFoot = W(patientGroup, "foot.L");
  assert.ok(pEyeL.y > 1.1 && pEyeL.y < 1.4, `patient eye y=${pEyeL.y}`);
  assert.ok(Math.abs(pEyeL.y - pEyeR.y) < 0.02, "patient eyes level");
  assert.ok(Math.abs(pEyeL.x - pEyeR.x) > 0.03 && Math.abs(pEyeL.x - pEyeR.x) < 0.09, "patient eye sep");
  assert.ok(pEyeL.z > pHead.z, "patient eyes ahead of head");
  assert.ok(pHead.y > pHip.y + 0.4, "patient head above hips");
  assert.ok(pHip.y > 0.45 && pHip.y < 0.65, `patient hip y=${pHip.y}`);
  assert.ok(pKnee.z > pHip.z + 0.15, `patient knee forward (knee ${pKnee.z} hip ${pHip.z})`);
  assert.ok(pFoot.y > -0.05 && pFoot.y < 0.2, `patient foot y=${pFoot.y}`);
  assert.ok(pFoot.z > pHip.z + 0.15, "patient foot forward");
  assert.ok(pHead.y > 1.0 && pHead.y < 1.4, `patient head y=${pHead.y}`);

  const nEyeL = W(nurseGroup, "eye.L"), nEyeR = W(nurseGroup, "eye.R");
  const nHead = W(nurseGroup, "head"), nHip = W(nurseGroup, "upperleg01.L");
  const nFoot = W(nurseGroup, "foot.L");
  assert.ok(nEyeL.y > 1.5 && nEyeL.y < 1.8, `nurse eye y=${nEyeL.y}`);
  assert.ok(nEyeL.z > nHead.z, "nurse eyes ahead of head");
  assert.ok(nHip.y > 0.8 && nHip.y < 1.0, `nurse hip y=${nHip.y}`);
  assert.ok(nHead.y > 1.4 && nHead.y < 1.8, `nurse head y=${nHead.y}`);
  assert.ok(nFoot.y > -0.05 && nFoot.y < 0.2, `nurse foot y=${nFoot.y}`);

  // Non-accumulation: identical neutral updates must converge, not drift.
  const snap = new Map();
  for (const g of [patientGroup, nurseGroup]) {
    for (const b of allBones(g)) snap.set(b, b.quaternion.clone());
  }
  for (let i = 0; i < 200; i++) {
    t += dt;
    update({ time: t, dt, head: [0, 1.6, 0], activeActor: "", speaking: false, viseme: "sil", amplitude: 0, anim: "idle" });
  }
  scene.updateMatrixWorld(true);
  let maxAngle = 0;
  for (const g of [patientGroup, nurseGroup]) {
    for (const b of allBones(g)) {
      const a = snap.get(b).angleTo(b.quaternion);
      if (a > maxAngle) maxAngle = a;
      assertUnitQuat(b.quaternion, "post-settle");
    }
  }
  // Restoring the posed rest skeleton each frame bounds drift: 200 identical
  // frames settle (including lowering the nurse's raised speaking arm back to
  // rest), and the last frame is a fixed point (no per-frame growth).
  assert.ok(maxAngle < 1.2, `drift too large angle=${maxAngle}`);
  const snap2 = new Map();
  for (const g of [patientGroup, nurseGroup]) {
    for (const b of allBones(g)) snap2.set(b, b.quaternion.clone());
  }
  for (let i = 0; i < 20; i++) {
    t += 0.016;
    update({ time: t, dt: 0.016, head: [0, 1.6, 0], activeActor: "", speaking: false, viseme: "sil", amplitude: 0, anim: "idle" });
  }
  let step = 0;
  for (const g of [patientGroup, nurseGroup]) {
    for (const b of allBones(g)) step = Math.max(step, snap2.get(b).angleTo(b.quaternion));
  }
  assert.ok(step < 0.12, `per-frame accumulation step=${step}`);
});

test("(actor-anim2) point_chest moves patient right hand to chest", { skip: MISSING }, async () => {
  const { scene, update, patientGroup, nurseGroup } = await createCast();
  let t = 0;
  const stepIdle = () => {
    t += 0.016;
    update({ time: t, dt: 0.016, head: [0, 1.6, 0], activeActor: "", speaking: false, viseme: "sil", amplitude: 0, anim: "idle" });
  };
  for (let i = 0; i < 60; i++) stepIdle();
  scene.updateMatrixWorld(true);
  const visBefore = visibleSkinnedCount(patientGroup) + visibleSkinnedCount(nurseGroup);
  const pR0 = worldOf(boneIn(patientGroup, "wrist.R")).clone();
  const pL0 = worldOf(boneIn(patientGroup, "wrist.L")).clone();
  const nR0 = worldOf(boneIn(nurseGroup, "wrist.R")).clone();

  for (let i = 0; i < 150; i++) {
    t += 0.016;
    update({ time: t, dt: 0.016, head: [0, 1.6, 0], activeActor: "patient", speaking: true, viseme: "sil", amplitude: 0.5, anim: "point_chest" });
  }
  scene.updateMatrixWorld(true);
  const pR1 = worldOf(boneIn(patientGroup, "wrist.R"));
  const pL1 = worldOf(boneIn(patientGroup, "wrist.L"));
  const nR1 = worldOf(boneIn(nurseGroup, "wrist.R"));
  assertFiniteVec(pR1, "patient wrist.R chest");
  const movedR = pR1.distanceTo(pR0);
  const movedL = pL1.distanceTo(pL0);
  const movedN = nR1.distanceTo(nR0);
  // Right hand rises from the lap to the sternum; left hand stays put and
  // the nurse (not gesturing) stays put.
  assert.ok(movedR > 0.08, `right wrist must travel to chest, moved=${movedR}`);
  assert.ok(movedL < 0.05, `left wrist must stay on lap, moved=${movedL}`);
  assert.ok(movedN < 0.06, `nurse wrist must stay, moved=${movedN}`);
  // Sternum target from the arm solver: local (-0.114,0.905,0.213) offset by
  // the patient wrapper position.
  const chest = new THREE.Vector3(
    patientGroup.position.x - 0.114, 0.905, patientGroup.position.z + 0.213);
  assert.ok(pR1.distanceTo(chest) < 0.06, `wrist near sternum dist=${pR1.distanceTo(chest)} chest=${chest.toArray()} wrist=${pR1.toArray()}`);
  // Gesture keeps the hand visible: no skinned mesh is culled by the motion.
  const visAfter = visibleSkinnedCount(patientGroup) + visibleSkinnedCount(nurseGroup);
  assert.equal(visAfter, visBefore, "gesture must not change visibility");
});

test("(actor-anim3) closed consonant shuts, vowel opens, lids blink", { skip: MISSING }, async () => {
  const { scene, update, patientGroup } = await createCast();
  let t = 0;
  const drive = (viseme, amp, frames) => {
    for (let i = 0; i < frames; i++) {
      t += 0.016;
      update({ time: t, dt: 0.016, head: [0, 1.6, 0], activeActor: "patient", speaking: true, viseme, amplitude: amp, anim: "idle" });
    }
    scene.updateMatrixWorld(true);
  };
  const jaw = () => boneIn(patientGroup, "jaw").quaternion.clone();

  // Closed consonant PP: lips together, no mouth-open gain, jaw near rest.
  drive("PP", 0.9, 90);
  const meshPP = widestMorph(patientGroup);
  const ppVal = morphVal(meshPP, "viseme_PP");
  const ppAA = morphVal(meshPP, "viseme_aa");
  const ppMO = morphVal(meshPP, "mouth-open");
  const ppJaw = jaw();
  assert.ok(ppVal > 0.15 && ppVal < 0.4, `PP weight=${ppVal}`);
  assert.ok(Math.abs(ppAA) < 0.02, `aa must stay shut during PP, aa=${ppAA}`);
  assert.ok(Math.abs(ppMO) < 0.03, `mouth-open must stay shut for PP, mo=${ppMO}`);

  // Open vowel aa: strong lip morph plus mouth-open gain and wider jaw.
  drive("aa", 0.9, 90);
  const meshAA = widestMorph(patientGroup);
  const aaVal = morphVal(meshAA, "viseme_aa");
  const aaPP = morphVal(meshAA, "viseme_PP");
  const aaMO = morphVal(meshAA, "mouth-open");
  const aaJaw = jaw();
  assert.ok(aaVal > 0.4 && aaVal < 0.7, `aa weight=${aaVal}`);
  assert.ok(Math.abs(aaPP) < 0.03, `PP must release during aa, pp=${aaPP}`);
  assert.ok(aaMO > 0.05 && aaMO < 0.2, `vowel mouth-open=${aaMO}`);
  const jawOpen = ppJaw.angleTo(aaJaw);
  assert.ok(jawOpen > 0.02, `jaw must open wider for vowel than PP, angle=${jawOpen}`);

  // Blink: deterministic lid schedule pulses shut then reopens.
  let maxLid = 0, minLid = 1;
  for (let i = 0; i < 600; i++) {
    t += 0.016;
    update({ time: t, dt: 0.016, head: [0, 1.6, 0], activeActor: "", speaking: false, viseme: "sil", amplitude: 0, anim: "idle" });
    if (i % 2 === 0) {
      const m = widestMorph(patientGroup);
      const v = morphVal(m, "eye-left-closure");
      if (Number.isFinite(v)) {
        if (v > maxLid) maxLid = v;
        if (v < minLid) minLid = v;
      }
    }
  }
  assert.ok(maxLid > 0.5, `blink must close lids, max=${maxLid}`);
  assert.ok(minLid < 0.15, `lids must reopen, min=${minLid}`);
});

test("(actor-anim4) listening holds gaze with single ack, no nod loops, blink continues", { skip: MISSING }, async () => {
  const { scene, update, patientGroup, nurseGroup } = await createCast();
  let t = 0;
  const DT = 0.016;
  const idleFrame = (state) => {
    t += DT;
    update({ time: t, dt: DT, head: [0, 1.6, 0], activeActor: "", speaking: false, viseme: "sil", amplitude: 0, anim: "idle", state: state || null });
  };
  const headQuat = (group) => boneIn(group, "head").quaternion.clone();
  for (let i = 0; i < 60; i++) idleFrame(null);
  scene.updateMatrixWorld(true);
  const visBefore = visibleSkinnedCount(patientGroup) + visibleSkinnedCount(nurseGroup);
  const wristPR0 = worldOf(boneIn(patientGroup, "wrist.R")).clone();
  const wristPL0 = worldOf(boneIn(patientGroup, "wrist.L")).clone();
  const wristNR0 = worldOf(boneIn(nurseGroup, "wrist.R")).clone();

  // User holds the floor addressing the patient: capturing locks the turn.
  const capState = { voiceStage: "capturing", voiceActor: "patient" };
  const capQuats = [];
  for (let i = 0; i < 100; i++) {
    idleFrame(capState);
    if (i % 1 === 0) capQuats.push(headQuat(patientGroup));
  }
  scene.updateMatrixWorld(true);
  const capFinal = capQuats[capQuats.length - 1];
  let peakToFinal = 0;
  for (let i = 0; i < 40; i++) peakToFinal = Math.max(peakToFinal, capQuats[i].angleTo(capFinal));
  // Single subtle acknowledgement inside the first ~0.6s window: some motion,
  // but far below a nod-loop/twitch.
  assert.ok(peakToFinal > 0.003, `ack pulse missing, peak=${peakToFinal}`);
  assert.ok(peakToFinal < 0.35, `ack too large/twitch, peak=${peakToFinal}`);
  // Settles: last 20 frames near the final pose (no oscillation growth).
  let settleMax = 0;
  for (let i = capQuats.length - 20; i < capQuats.length; i++) {
    settleMax = Math.max(settleMax, capQuats[i].angleTo(capFinal));
  }
  assert.ok(settleMax < 0.08, `listening must settle, settle=${settleMax}`);

  // Prolonged capture: sample every 10 frames, no repeated nod loops.
  const longSamples = [];
  for (let i = 0; i < 300; i++) {
    idleFrame(capState);
    if (i % 10 === 0) longSamples.push(headQuat(patientGroup));
  }
  scene.updateMatrixWorld(true);
  const longFinal = headQuat(patientGroup);
  let longMax = 0;
  for (const q of longSamples) longMax = Math.max(longMax, q.angleTo(longFinal));
  assert.ok(longMax < 0.15, `nod loop/twitch during capture, max=${longMax}`);
  for (const b of allBones(patientGroup)) assertUnitQuat(b.quaternion, "patient/capture");
  for (const b of allBones(nurseGroup)) assertUnitQuat(b.quaternion, "nurse/capture");

  // Listening stillness: hands stay on lap, lips stay shut.
  const wristPR1 = worldOf(boneIn(patientGroup, "wrist.R"));
  const wristPL1 = worldOf(boneIn(patientGroup, "wrist.L"));
  const wristNR1 = worldOf(boneIn(nurseGroup, "wrist.R"));
  assert.ok(wristPR1.distanceTo(wristPR0) < 0.09, `patient R wrist must stay, moved=${wristPR1.distanceTo(wristPR0)}`);
  assert.ok(wristPL1.distanceTo(wristPL0) < 0.09, `patient L wrist must stay, moved=${wristPL1.distanceTo(wristPL0)}`);
  assert.ok(wristNR1.distanceTo(wristNR0) < 0.09, `nurse wrist must stay, moved=${wristNR1.distanceTo(wristNR0)}`);
  const meshCap = widestMorph(patientGroup);
  assert.ok(Math.abs(morphVal(meshCap, "viseme_aa")) < 0.04, "aa must stay shut while listening");
  assert.ok(Math.abs(morphVal(meshCap, "mouth-open")) < 0.04, "mouth must stay shut while listening");

  // Blink continues while listening (deterministic lid schedule).
  let maxLid = 0, minLid = 1;
  for (let i = 0; i < 600; i++) {
    idleFrame(capState);
    if (i % 2 === 0) {
      const v = morphVal(widestMorph(patientGroup), "eye-left-closure");
      if (Number.isFinite(v)) {
        if (v > maxLid) maxLid = v;
        if (v < minLid) minLid = v;
      }
    }
  }
  assert.ok(maxLid > 0.5, `lids must blink while listening, max=${maxLid}`);
  assert.ok(minLid < 0.15, `lids must reopen while listening, min=${minLid}`);

  // Thinking: one subtle glance away then return before speaking.
  const thinkState = { voiceStage: "thinking", voiceActor: "patient" };
  const preThink = headQuat(patientGroup);
  const thinkQuats = [];
  for (let i = 0; i < 120; i++) {
    idleFrame(thinkState);
    thinkQuats.push(headQuat(patientGroup));
  }
  scene.updateMatrixWorld(true);
  const thinkFinal = thinkQuats[thinkQuats.length - 1];
  let thinkPeak = 0;
  for (let i = 0; i < 80; i++) thinkPeak = Math.max(thinkPeak, thinkQuats[i].angleTo(preThink));
  assert.ok(thinkPeak > 0.002, `thought glance missing, peak=${thinkPeak}`);
  assert.ok(thinkPeak < 0.35, `thought glance too large, peak=${thinkPeak}`);
  let thinkSettle = 0;
  for (let i = thinkQuats.length - 20; i < thinkQuats.length; i++) {
    thinkSettle = Math.max(thinkSettle, thinkQuats[i].angleTo(thinkFinal));
  }
  assert.ok(thinkSettle < 0.1, `thought glance must return, settle=${thinkSettle}`);

  // Speech lip/gaze behavior preserved after listening.
  for (let i = 0; i < 60; i++) {
    t += DT;
    update({ time: t, dt: DT, head: [0, 1.6, 0], activeActor: "patient", speaking: true, viseme: "aa", amplitude: 0.9, anim: "idle", state: { voiceStage: "speaking", voiceActor: "patient" } });
  }
  scene.updateMatrixWorld(true);
  const meshAA = widestMorph(patientGroup);
  assert.ok(morphVal(meshAA, "viseme_aa") > 0.4, "speech aa must still open after listening");
  assert.equal(visibleSkinnedCount(patientGroup) + visibleSkinnedCount(nurseGroup), visBefore, "listening must not change visibility");
});

test("(actor-anim5) attentive lean eases in and releases without drift", { skip: MISSING }, async () => {
  const { scene, update, heads, patientGroup, nurseGroup } = await createCast();
  let t = 0;
  const DT = 0.016;
  const frame = (state, active = "", speaking = false) => {
    t += DT;
    update({ time: t, dt: DT, head: [0, 1.6, 0], activeActor: active, speaking, viseme: speaking ? "aa" : "sil", amplitude: speaking ? 0.6 : 0, anim: "idle", state: state || null });
  };
  const headPos = (group) => worldOf(boneIn(group, "head")).clone();
  const spineQuat = (group) => boneIn(group, "spine04").quaternion.clone();
  for (let i = 0; i < 60; i++) frame(null);
  scene.updateMatrixWorld(true);
  const pSpineIdle = spineQuat(patientGroup);
  const nSpineIdle = spineQuat(nurseGroup);

  // Re-baseline with averages (still idle).
  let pIdleSum = 0, nIdleSum = 0;
  for (let i = 0; i < 30; i++) {
    frame(null);
    scene.updateMatrixWorld(true);
    pIdleSum += worldOf(boneIn(patientGroup, "head")).z;
    nIdleSum += worldOf(boneIn(nurseGroup, "head")).z;
  }
  const pIdle = pIdleSum / 30;
  const nIdle = nIdleSum / 30;

  // Directly addressed: user holds the floor on the patient.
  const capState = { voiceStage: "capturing", voiceActor: "patient" };
  for (let i = 0; i < 6; i++) frame(capState);
  scene.updateMatrixWorld(true);
  let pEarlySum = 0;
  for (let i = 0; i < 5; i++) {
    frame(capState);
    scene.updateMatrixWorld(true);
    pEarlySum += worldOf(boneIn(patientGroup, "head")).z;
  }
  const pEarly = pEarlySum / 5;
  // Settle well past the ~0.5 s ease (≈90 more frames).
  for (let i = 0; i < 90; i++) frame(capState);
  scene.updateMatrixWorld(true);
  const pSpineAttend = spineQuat(patientGroup);
  const nSpineAttend = spineQuat(nurseGroup);
  let pAttendSum = 0, nAttendSum = 0;
  for (let i = 0; i < 30; i++) {
    frame(capState);
    scene.updateMatrixWorld(true);
    pAttendSum += worldOf(boneIn(patientGroup, "head")).z;
    nAttendSum += worldOf(boneIn(nurseGroup, "head")).z;
  }
  const pAttend = pAttendSum / 30;
  const nAttend = nAttendSum / 30;

  // Attentive posture: addressed head moves toward the examiner (+Z).
  const pLean = pAttend - pIdle;
  assert.ok(pLean > 0.004, `patient must lean toward examiner, dz=${pLean}`);
  assert.ok(pLean < 0.08, `lean must stay small, dz=${pLean}`);
  // Eases over ~0.5 s, not a snap: early frames sit between idle and settled.
  assert.ok(pEarly - pIdle > 0.0005, `lean must start promptly, early dz=${pEarly - pIdle}`);
  assert.ok(pAttend - pEarly > 0.0005, `lean must keep easing, late dz=${pAttend - pEarly}`);
  // Upper-spine local pitch carries the lean (gaze never touches spine04).
  const pSpineAngle = pSpineIdle.angleTo(pSpineAttend);
  assert.ok(pSpineAngle > 0.01, `patient spine04 must pitch forward, angle=${pSpineAngle}`);
  assert.ok(pSpineAngle < 0.25, `spine lean must stay bounded, angle=${pSpineAngle}`);
  // Other actor gets no lean: nurse spine04 (breathing only) barely moves.
  const nSpineAngle = nSpineIdle.angleTo(nSpineAttend);
  assert.ok(nSpineAngle < 0.08, `nurse spine must stay stable, angle=${nSpineAngle}`);
  assert.ok(Math.abs(nAttend - nIdle) < 0.04, `nurse head must not lurch, dz=${nAttend - nIdle}`);
  for (const g of [patientGroup, nurseGroup]) {
    for (const b of allBones(g)) assertUnitQuat(b.quaternion, "attend");
  }
  assertFiniteVec(headPos(patientGroup), "attend head");
  assertFiniteVec(heads.patient, "heads.patient attend");

  // Speech begins: lean naturally releases back toward baseline.
  const speakState = { voiceStage: "speaking", voiceActor: "patient" };
  for (let i = 0; i < 90; i++) frame(speakState, "patient", true);
  scene.updateMatrixWorld(true);
  const pSpineSpeak = spineQuat(patientGroup);
  let pSpeakSum = 0;
  for (let i = 0; i < 30; i++) {
    frame(speakState, "patient", true);
    scene.updateMatrixWorld(true);
    pSpeakSum += worldOf(boneIn(patientGroup, "head")).z;
  }
  const pSpeak = pSpeakSum / 30;
  assert.ok(Math.abs(pSpeak - pIdle) < 0.02, `lean must release on speech, dz=${pSpeak - pIdle}`);
  assert.ok(pSpineIdle.angleTo(pSpineSpeak) < 0.05, "spine04 must recover after speech");
  assert.ok(pAttend - pSpeak > 0.002, "release must be detectable");

  // No cumulative drift: prolonged neutral run stays bounded and settles.
  for (let i = 0; i < 120; i++) frame(null);
  scene.updateMatrixWorld(true);
  const pSpineSettled = spineQuat(patientGroup);
  assert.ok(pSpineIdle.angleTo(pSpineSettled) < 0.08, "neutral run must not drift");
  for (const g of [patientGroup, nurseGroup]) {
    for (const b of allBones(g)) assertUnitQuat(b.quaternion, "post-release");
    for (const m of morphSetsIn(g)) {
      for (const v of m.morphTargetInfluences) {
        assert.ok(Number.isFinite(v) && v > -0.01 && v < 1.01, "morph finite");
      }
    }
  }
});

function shoulderBone(group) {
  return boneIn(group, "shoulder01.L") || boneIn(group, "clavicle.L") || boneIn(group, "upperarm01.L");
}

function shoulderBoneR(group) {
  return boneIn(group, "shoulder01.R") || boneIn(group, "clavicle.R") || boneIn(group, "upperarm01.R");
}

test("(actor-anim6) nurse answers with subtle asymmetric life, feet planted, deterministic", { skip: MISSING }, async () => {
  const runSpeech = async () => {
    const { scene, update, nurseGroup } = await createCast();
    let t = 0;
    const DT = 0.016;
    for (let i = 0; i < 60; i++) {
      t += DT;
      update({ time: t, dt: DT, head: [0, 1.6, 0], activeActor: "", speaking: false, viseme: "sil", amplitude: 0, anim: "idle" });
    }
    scene.updateMatrixWorld(true);
    const wrist0 = worldOf(boneIn(nurseGroup, "wrist.R")).clone();
    const foot0 = worldOf(boneIn(nurseGroup, "foot.L")).clone();
    const shL0 = (shoulderBone(nurseGroup) || boneIn(nurseGroup, "upperarm01.L")).quaternion.clone();
    const shR0 = (shoulderBoneR(nurseGroup) || boneIn(nurseGroup, "upperarm01.R")).quaternion.clone();
    const wrists = [];
    const asym = [];
    let footMax = 0;
    for (let i = 0; i < 180; i++) {
      t += DT;
      update({ time: t, dt: DT, head: [0, 1.6, 0], activeActor: "nurse", speaking: true, viseme: "aa", amplitude: 0.7, anim: "idle" });
      if (i % 6 === 0) {
        scene.updateMatrixWorld(true);
        wrists.push(worldOf(boneIn(nurseGroup, "wrist.R")).clone());
        const l = (shoulderBone(nurseGroup) || boneIn(nurseGroup, "upperarm01.L")).quaternion.clone();
        const r = (shoulderBoneR(nurseGroup) || boneIn(nurseGroup, "upperarm01.R")).quaternion.clone();
        asym.push(Math.abs(l.angleTo(shL0) - r.angleTo(shR0)));
        footMax = Math.max(footMax, worldOf(boneIn(nurseGroup, "foot.L")).distanceTo(foot0));
      }
    }
    scene.updateMatrixWorld(true);
    return { scene, update, nurseGroup, wrist0, foot0, shL0, shR0, wrists, asym, footMax, t };
  };
  const a = await runSpeech();
  // Not frozen: wrist travels a little from the rest pose ...
  const travel = a.wrists[a.wrists.length - 1].distanceTo(a.wrist0);
  assert.ok(travel > 0.004, `nurse wrist must breathe during answers, travel=${travel}`);
  // ... but hand contacts are protected: wrist range stays small.
  let range = 0;
  for (const w of a.wrists) range = Math.max(range, w.distanceTo(a.wrist0));
  let span = 0;
  for (let i = 0; i < a.wrists.length; i++) {
    for (let j = i + 1; j < a.wrists.length; j++) {
      span = Math.max(span, a.wrists[i].distanceTo(a.wrists[j]));
    }
  }
  assert.ok(span > 0.002, `nurse arms must stay alive, span=${span}`);
  // Right hand raises to a bounded waist/lower-chest speaking gesture (<35 cm).
  assert.ok(range < 0.35, `nurse speaking wrist out of bounds, range=${range}`);
  // Asymmetric shoulders: L/R lift differs at some point, both bounded.
  const peakAsym = Math.max(...a.asym);
  assert.ok(peakAsym > 0.0015, `shoulders must move asymmetrically, peak=${peakAsym}`);
  const shL1 = (shoulderBone(a.nurseGroup) || boneIn(a.nurseGroup, "upperarm01.L")).quaternion.clone();
  const shR1 = (shoulderBoneR(a.nurseGroup) || boneIn(a.nurseGroup, "upperarm01.R")).quaternion.clone();
  assert.ok(shL1.angleTo(a.shL0) < 0.12, "shoulder L must stay subtle");
  assert.ok(shR1.angleTo(a.shR0) < 0.12, "shoulder R must stay subtle");
  // Feet planted.
  assert.ok(a.footMax < 0.02, `nurse feet must stay planted, drift=${a.footMax}`);
  const footY = worldOf(boneIn(a.nurseGroup, "foot.L")).y;
  assert.ok(footY > -0.05 && footY < 0.2, `nurse foot y=${footY}`);
  // Speech still reads: viseme + jaw.
  const mesh = widestMorph(a.nurseGroup);
  assert.ok(morphVal(mesh, "viseme_aa") > 0.3, "nurse aa must read during answers");
  for (const b of allBones(a.nurseGroup)) assertUnitQuat(b.quaternion, "nurse/answer");
  // Deterministic: identical frame sequence on a fresh cast replays exactly.
  const b = await runSpeech();
  const wa = a.wrists[a.wrists.length - 1];
  const wb = b.wrists[b.wrists.length - 1];
  assert.ok(wa.distanceTo(wb) < 1e-6, `answer must be deterministic, d=${wa.distanceTo(wb)}`);
});

test("(actor-anim7) nurse listens with ease, patient holds restrained pain", { skip: MISSING }, async () => {
  const { scene, update, patientGroup, nurseGroup } = await createCast();
  let t = 0;
  const DT = 0.016;
  const frame = (opts) => {
    t += DT;
    update({ time: t, dt: DT, head: [0, 1.6, 0], activeActor: "", speaking: false, viseme: "sil", amplitude: 0, anim: "idle", ...opts });
  };
  for (let i = 0; i < 60; i++) frame({});
  scene.updateMatrixWorld(true);
  const nWrist0 = worldOf(boneIn(nurseGroup, "wrist.R")).clone();
  const nFoot0 = worldOf(boneIn(nurseGroup, "foot.L")).clone();
  const pFoot0 = worldOf(boneIn(patientGroup, "foot.L")).clone();
  const nShL0 = (shoulderBone(nurseGroup) || boneIn(nurseGroup, "upperarm01.L")).quaternion.clone();

  // Patient answers while the nurse listens.
  const nSamples = [];
  let nFootMax = 0, pFootMax = 0;
  for (let i = 0; i < 150; i++) {
    t += DT;
    update({ time: t, dt: DT, head: [0, 1.6, 0], activeActor: "patient", speaking: true, viseme: "aa", amplitude: 0.6, anim: "idle", state: { voiceStage: "speaking", voiceActor: "patient" } });
    if (i % 5 === 0) {
      scene.updateMatrixWorld(true);
      nSamples.push(worldOf(boneIn(nurseGroup, "wrist.R")).clone());
      nFootMax = Math.max(nFootMax, worldOf(boneIn(nurseGroup, "foot.L")).distanceTo(nFoot0));
      pFootMax = Math.max(pFootMax, worldOf(boneIn(patientGroup, "foot.L")).distanceTo(pFoot0));
    }
  }
  let nRange = 0, nSpan = 0;
  for (const w of nSamples) nRange = Math.max(nRange, w.distanceTo(nWrist0));
  for (let i = 0; i < nSamples.length; i++) {
    for (let j = i + 1; j < nSamples.length; j++) nSpan = Math.max(nSpan, nSamples[i].distanceTo(nSamples[j]));
  }
  assert.ok(nSpan > 0.001, `listening nurse must not freeze, span=${nSpan}`);
  assert.ok(nRange < 0.09, `listening nurse protects contacts, range=${nRange}`);
  assert.ok(nFootMax < 0.02, `nurse feet planted while listening, drift=${nFootMax}`);
  assert.ok(pFootMax < 0.02, `patient feet planted while speaking, drift=${pFootMax}`);
  const nSh1 = (shoulderBone(nurseGroup) || boneIn(nurseGroup, "upperarm01.L")).quaternion.clone();
  assert.ok(nSh1.angleTo(nShL0) < 0.12, "listening shoulder stays subtle");
  for (const g of [patientGroup, nurseGroup]) {
    for (const bq of allBones(g)) assertUnitQuat(bq.quaternion, "listen-ease");
  }

  // The case keeps the patient in pain, so the guarded face holds steady.
  const pain = { patientAffect: "pain", patientAffectLevel: 0.6 };
  for (let i = 0; i < 120; i++) frame({ state: pain });
  const mesh = widestMorph(patientGroup);
  const hasBrow = Number.isInteger(mesh.morphTargetDictionary["eyebrows-left-down"]);
  const browVals = [];
  const lidVals = [];
  const slitVals = [];
  for (let i = 0; i < 420; i++) {
    t += DT;
    update({ time: t, dt: DT, head: [0, 1.6, 0], activeActor: "", speaking: false, viseme: "sil", amplitude: 0, anim: "idle", state: { voiceStage: "capturing", voiceActor: "patient", ...pain } });
    if (i % 4 === 0) {
      const m = widestMorph(patientGroup);
      if (hasBrow) browVals.push(morphVal(m, "eyebrows-left-down"));
      lidVals.push(morphVal(m, "eye-left-closure"));
      slitVals.push(morphVal(m, "eye-left-slit"));
    }
  }
  if (hasBrow) {
    const mean = browVals.reduce((s, v) => s + v, 0) / browVals.length;
    const mx = Math.max(...browVals), mn = Math.min(...browVals);
    assert.ok(mean > 0.15, `patient brow guard must hold, mean=${mean}`);
    assert.ok(mx - mn < 0.01, `no loop may move a steady pain face, range=${mx - mn}`);
    for (const v of browVals) assert.ok(v >= -0.01 && v <= 1.01, "brow finite");
  }
  const lidMax = Math.max(...lidVals), lidMin = Math.min(...lidVals);
  const slitMean = slitVals.reduce((s, v) => s + v, 0) / slitVals.length;
  assert.ok(lidMax > 0.5, `blink must persist with pain, max=${lidMax}`);
  assert.ok(lidMin < 0.15, `lids must reopen with pain, min=${lidMin}`);
  assert.ok(slitMean > 0.02, `pain squint keeps lids from slack, mean=${slitMean}`);
  // Mouth stays shut while listening despite pain morphs.
  const mCap = widestMorph(patientGroup);
  assert.ok(Math.abs(morphVal(mCap, "viseme_aa")) < 0.04, "aa shut while listening");
  assert.ok(Math.abs(morphVal(mCap, "mouth-open")) < 0.04, "mouth shut while listening");
});
