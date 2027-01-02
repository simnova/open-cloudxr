// Facial affect from the case file and the spoken reply to morph weights.
// Uses the pinned GLBs in assets/, so nothing here skips on a clean checkout.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { affectForReply, loadCaseAffect } from "../case-affect.mjs";
import { DEFAULT_SCRIPT } from "../responder.mjs";
import {
  applyActorReply, applyAdvance, applySpeak, applyUtterance, createExamHolder, resetEncounter,
} from "../server.mjs";
import { makeToneWav } from "../voice-bridge.mjs";
import { AFFECT_MORPH_NAMES } from "../public/actor-affect.mjs";

globalThis.self ??= globalThis;
globalThis.ProgressEvent ??= class {
  constructor(type, init = {}) { Object.assign(this, { type, loaded: 0, total: 0 }, init); }
};
globalThis.location ??= new URL("http://test/?hair=cards");
const THREE = await import("three");
const { GLTFLoader } = await import("three/addons/loaders/GLTFLoader.js");
const { createActors } = await import("../public/clinical-cast.mjs");

const GLB = { patient: "mpfb-gown-ed-robert-hayes", nurse: "mpfb-clinical-nurse-adult" };
const readPinned = (role) => readFileSync(new URL(`../assets/actors/${GLB[role]}.glb`, import.meta.url));
const loadAsync = GLTFLoader.prototype.loadAsync;
GLTFLoader.prototype.loadAsync = function (url) {
  const role = /(patient|nurse)\.glb/.exec(String(url))?.[1];
  if (!role) return loadAsync.call(this, url);
  const buf = readPinned(role);
  return new Promise((resolve, reject) => new GLTFLoader().parse(
    buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), "", resolve, reject));
};

const SEVERITY = DEFAULT_SCRIPT.history.pain.text;
const NEUTRAL = DEFAULT_SCRIPT.history.meds.text;
const DT = 1 / 60;
const WAV = makeToneWav("short").toString("base64");
const CASE = loadCaseAffect(DEFAULT_SCRIPT.affect);
const affectOf = (state, actor) => ({ cue: state[`${actor}Affect`], intensity: state[`${actor}AffectLevel`] });
const baselineOf = (actor) => DEFAULT_SCRIPT.affect[actor].baseline;
const cueFor = (actor, text) => {
  const { cue, intensity } = affectForReply(CASE, actor, text);
  return { cue, intensity };
};

// The live timer would outlast the test, so each holder is reset at the end.
function exam(t) {
  const holder = createExamHolder();
  t.after(() => resetEncounter(holder));
  return holder;
}
const speak = (holder, text, actor = "patient") => applySpeak(holder, { actor, text, wavBase64: WAV });

async function createCast() {
  const scene = new THREE.Group();
  const { update } = await createActors(scene);
  const face = {};
  for (const role of ["patient", "nurse"]) {
    scene.getObjectByName(role).traverse((o) => {
      if (o.visible && "viseme_PP" in (o.morphTargetDictionary ?? {}) && "mouth-open" in o.morphTargetDictionary) face[role] ??= o;
    });
  }
  let time = 0;
  return {
    step(params = {}) {
      time += DT;
      update({ time, dt: DT, head: [0, 1.6, 0], activeActor: "", speaking: false, viseme: "sil", amplitude: 0, anim: "idle", ...params });
    },
    weight: (role, name) => face[role].morphTargetInfluences[face[role].morphTargetDictionary[name]],
    weights(role) {
      return Object.fromEntries(AFFECT_MORPH_NAMES.map((name) => [name, this.weight(role, name)]));
    },
  };
}
const gap = (a, b) => Math.max(...Object.keys(a).filter((n) => !n.endsWith("-slit")).map((n) => Math.abs(a[n] - b[n])));

test("every mapped morph exists in both pinned GLBs", () => {
  for (const role of ["patient", "nurse"]) {
    const buf = readPinned(role);
    const gltf = JSON.parse(buf.toString("utf8", 20, 20 + buf.readUInt32LE(12)));
    const body = gltf.meshes.find((m) => m.extras?.targetNames?.includes("mouth-open"));
    for (const name of AFFECT_MORPH_NAMES) assert.ok(body.extras.targetNames.includes(name), `${role} GLB has no morph ${name}`);
  }
});

test("no expression morph parts the lips", async () => {
  for (const role of ["patient", "nurse"]) {
    const buf = readPinned(role);
    const gltf = await new Promise((resolve, reject) => new GLTFLoader().parse(
      buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), "", resolve, reject));
    // Vertices of the two lips that touch at rest and that mouth-open parts.
    const lips = [];
    gltf.scene.traverse((o) => {
      const dict = o.morphTargetDictionary;
      if (!dict || !("mouth-open" in dict) || o.material.name.startsWith("openclinxr_hidden_")) return;
      const { position } = o.geometry.attributes, morphs = o.geometry.morphAttributes.position;
      const seen = new Set();
      for (let i = 0; i < position.count; i++) {
        const x = position.getX(i), y = position.getY(i), z = position.getZ(i);
        const key = `${x},${y},${z}`;
        if (Math.abs(x) > 0.006 || z < 0.05 || y < 1.4 || seen.has(key)) continue;
        seen.add(key);
        lips.push({ x, y, z, dy: (name) => morphs[dict[name]].getY(i) });
      }
    });
    const pairs = lips.flatMap((a) => lips.filter((b) => a.y >= b.y &&
      Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) < 0.004 &&
      a.dy("mouth-open") - b.dy("mouth-open") > 0.006).map((b) => [a, b]));
    assert.ok(pairs.length > 10, `${role}: found ${pairs.length} lip pairs`);
    const opening = (name) => pairs.reduce((sum, [a, b]) => sum + a.dy(name) - b.dy(name), 0) / pairs.length;
    assert.ok(opening("mouth-depression-retraction") > 0.005, "the measure must see a morph that opens the mouth");
    for (const name of AFFECT_MORPH_NAMES) {
      assert.ok(opening(name) < 0.0005, `${role} ${name} parts the lips by ${(opening(name) * 1000).toFixed(1)} mm`);
    }
  }
});

test("the case file is checked on load", () => {
  const broken = (edit) => {
    const raw = structuredClone(DEFAULT_SCRIPT.affect);
    edit(raw);
    return () => loadCaseAffect(raw);
  };
  assert.throws(broken((a) => { a.patient.baseline.cue = "anger"; }), /affect\.patient\.baseline\.cue "anger" is unknown/);
  assert.throws(broken((a) => { a.nurse.cues[0].cue = "smile"; }), /affect\.nurse\.cues\[0\]\.cue "smile"/);
  for (const bad of [1.1, -0.1, NaN, "0.5", undefined]) {
    assert.throws(broken((a) => { a.patient.cues[0].intensity = bad; }), /cues\[0\]\.intensity must be a number from 0 to 1/);
  }
  assert.throws(broken((a) => { a.doctor = a.nurse; }), /unknown field "doctor"/);
  assert.throws(broken((a) => { delete a.nurse; }), /affect\.nurse must be an object/);
  assert.throws(broken((a) => { a.patient.cues[0].says = []; }), /says must be a list of phrases/);
  assert.throws(() => loadCaseAffect(undefined), /affect must be an object/);
});

test("only the actor's own affirmed words pick a cue", () => {
  assert.deepEqual(cueFor("patient", SEVERITY), { cue: "pain", intensity: 0.6 });
  for (const [cue, text] of [
    ["pain", "I'd say it's about a six out of ten and it doesn't go away."],
    ["pain", "No arm pain, just the chest pressure."],
    ["pain", "It goes to my left jaw."],
    ["pain", "The chest pressure is not going away."],
    ["pain", "I would say six out of ten with no sweating."],
    ["pain", "It's a 6 out of 10 and not radiating."],
    ["breathlessness", DEFAULT_SCRIPT.history.breath.text],
    ["breathlessness", "I get short of breath, worse when I walk."],
  ]) assert.equal(cueFor("patient", text).cue, cue, text);
  assert.equal(cueFor("patient", "Yes, I've been sweaty with this pressure.").intensity, 0.5);
  for (const text of [
    NEUTRAL, "", "I do not have that information.", "I take lisinopril for my blood pressure.",
    "No pain in my arm.", "No, I haven't been sweating.", "No, I haven’t been sweating.", "Sweating, no.",
    "Jaw pain? No, nothing like that.", "Is it my jaw you mean?", "My jaw, I don't have that.",
    "I don't have jaw pain, sweating, or trouble breathing.", "No, the pain doesn't go to my jaw.",
    "My jaw feels fine.", "You asked about my left jaw, but it's fine.", "Sweating, it's normal.",
    "Shortness of breath. No, I haven't had that.", "Chest pain. No.", "Chest pain?!", "Jaw pain?No.",
    "I would be short of breath if I ran.", "My chest feels fine, no pain.", "I did a 6 minute walk.",
    "It hasn't gone to my jaw.", "I doubt I was sweating.", "Any sweating was hours ago.",
    "I'm not sure whether I was sweating.", "If it hurts I'll tell you.", "It was 16 of 10 or 6 of 100.",
  ]) assert.deepEqual(cueFor("patient", text), baselineOf("patient"), text);
  // One actor's words never use the other actor's cues.
  assert.equal(cueFor("nurse", "He has had chest pressure since yesterday.").cue, "concern");
  assert.equal(cueFor("nurse", "I'm well aware he has chest pressure.").cue, "concern");
  assert.deepEqual(cueFor("nurse", "He has no chest pressure."), baselineOf("nurse"));
});

test("a question alone never shows a finding", async (t) => {
  const holder = exam(t);
  const pending = applyUtterance(holder, "examinee", "Do you get headaches with the sweating?", { gazeActor: "patient", thinkingDelayMs: 30 });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(holder.state.patientState, "thinking");
  assert.deepEqual(affectOf(holder.state, "patient"), baselineOf("patient"));
  const { reply } = await pending;
  assert.equal(reply.text, "I do not have that information.");
  assert.equal(holder.state.patientState, "speaking");
  assert.deepEqual(affectOf(holder.state, "patient"), baselineOf("patient"));
});

test("the cue starts with the reply and ends with the line, the next question or a reset", async (t) => {
  const holder = exam(t), { state } = holder;
  for (const actor of ["patient", "nurse"]) assert.deepEqual(affectOf(state, actor), baselineOf(actor));

  await applyActorReply(holder, "How bad is the pain?", { thinkingDelayMs: 0 });
  assert.equal(state.patientAffect, "pain");
  // The next question ends the last line early, and with it the cue.
  const next = applyActorReply(holder, "Do you take any medicines?", { thinkingDelayMs: 20 });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(affectOf(state, "patient"), baselineOf("patient"));
  await next;

  speak(holder, SEVERITY);
  assert.equal(state.patientAffect, "pain");
  speak(holder, "He has chest pressure.", "nurse");
  assert.deepEqual(affectOf(state, "patient"), baselineOf("patient"), "the nurse took over");
  assert.equal(state.nurseAffect, "concern");

  speak(holder, SEVERITY);
  resetEncounter(holder);
  for (const actor of ["patient", "nurse"]) assert.deepEqual(affectOf(state, actor), baselineOf(actor));
});

test("the cue ends on time even if the phase advances while another actor is active", async (t) => {
  const holder = exam(t), { state } = holder;
  const { durationMs } = speak(holder, SEVERITY);
  await applyUtterance(holder, "nurse", "Let me check the monitor.");
  applyAdvance(holder);
  assert.equal(state.patientAffect, "pain");
  await new Promise((r) => setTimeout(r, durationMs + 50));
  assert.equal(state.patientState, "idle");
  assert.deepEqual(affectOf(state, "patient"), baselineOf("patient"));
});

test("severity and neutral replies give different faces at the same moment", async (t) => {
  const hurt = await createCast(), calm = await createCast();
  const a = exam(t), b = exam(t);
  speak(a, SEVERITY);
  speak(b, NEUTRAL);
  for (let i = 0; i < 90; i++) { hurt.step({ state: a.state }); calm.step({ state: b.state }); }
  const pain = hurt.weights("patient"), rest = calm.weights("patient");
  for (const name of ["eyebrows-left-down", "eyebrows-right-down", "mouth-eversion", "neck-platysma"]) {
    assert.ok(pain[name] > rest[name] + 0.1, `${name}: pain ${pain[name]} neutral ${rest[name]}`);
  }
  assert.ok(calm.weight("nurse", "mouth-corner-puller") > 0.1, "the nurse's resting warmth must reach her mouth");
});

test("expressions ease in and out and settle back", async (t) => {
  const cast = await createCast(), holder = exam(t);
  const run = (frames) => {
    const steps = [];
    let before = cast.weights("patient");
    for (let i = 0; i < frames; i++) {
      cast.step({ state: holder.state });
      const now = cast.weights("patient");
      steps.push(gap(now, before));
      before = now;
    }
    return { steps, last: before };
  };
  const { last: rest } = run(180);
  speak(holder, SEVERITY);
  const start = run(120);
  resetEncounter(holder);
  const end = run(180);
  for (const [what, { steps }] of [["start", start], ["end", end]]) {
    assert.ok(Math.max(...steps) > 0.005, `${what}: the face must move`);
    assert.ok(Math.max(...steps) < 0.04, `${what}: jumped ${Math.max(...steps)} in one frame`);
    assert.ok(steps[0] < 0.008, `${what}: first frame moved ${steps[0]}`);
  }
  assert.ok(gap(end.last, rest) < 0.005, "the resting expression must return");
});

test("a pained speaker still closes the lips, opens vowels and blinks", async () => {
  const pained = await createCast(), plain = await createCast();
  const state = { patientAffect: "pain", patientAffectLevel: 1 };
  const say = (viseme) => {
    for (let i = 0; i < 90; i++) {
      for (const [cast, s] of [[pained, state], [plain, null]]) {
        cast.step({ activeActor: "patient", speaking: true, viseme, amplitude: 0.9, state: s });
      }
    }
  };
  for (const [viseme, morph] of [["PP", "viseme_PP"], ["FF", "viseme_FF"], ["aa", "viseme_aa"]]) {
    say(viseme);
    assert.ok(pained.weight("patient", morph) > 0.2, morph);
    for (const name of [morph, "mouth-open"]) {
      assert.equal(pained.weight("patient", name), plain.weight("patient", name), `${name} during ${viseme}`);
    }
  }
  let lids = 0, squintWhenShut = 1;
  for (let i = 0; i < 400; i++) {
    pained.step({ state });
    const lid = pained.weight("patient", "eye-left-closure");
    if (lid > lids) { lids = lid; squintWhenShut = pained.weight("patient", "eye-left-slit"); }
  }
  assert.ok(lids > 0.9, `blink reached ${lids}`);
  assert.ok(lids + squintWhenShut < 1.05, "squint and blink must not close the lids twice");
});
