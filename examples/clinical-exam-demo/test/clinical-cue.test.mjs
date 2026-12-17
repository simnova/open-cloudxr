// Tests for public/clinical-cue.mjs: restrained peripheral gaze confirmation.
// Headless: resolveCue semantics + source-contract checks, no renderer,
// no DOM, no network. Run with: node --test test/clinical-cue.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCue, createCue } from "../public/clinical-cue.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, "..", "public", "clinical-cue.mjs");
const src = readFileSync(SRC, "utf8");

test("(cue0) speaking pins to the active actor", () => {
  const r = resolveCue({
    speaking: true,
    activeActor: "nurse",
    gazeActor: "patient",
    state: { voiceStage: "speaking", voiceActor: "patient" },
  });
  assert.equal(r.target, "nurse");
  assert.equal(r.mode, "speaking");
});

test("(cue1) locked turn holds the locked actor through gaze-away", () => {
  for (const stage of ["capturing", "transcribing", "thinking", "synthesizing", "speaking"]) {
    const r = resolveCue({
      speaking: false,
      gazeActor: "",
      state: { voiceStage: stage, voiceActor: "patient" },
    });
    assert.equal(r.target, "patient", `stage ${stage} must hold the lock`);
    assert.notEqual(r.mode, "hidden", `stage ${stage} must stay visible`);
  }
});

test("(cue2) idle follows gaze, hides on gaze-away", () => {
  const on = resolveCue({ gazeActor: "nurse", state: { voiceStage: "idle" } });
  assert.equal(on.target, "nurse");
  const off = resolveCue({ gazeActor: "", state: { voiceStage: "idle" } });
  assert.deepEqual(off, { target: "", mode: "hidden", label: "" });
});

test("(cue3) listening / thinking / offline / idle modes keep label semantics", () => {
  assert.deepEqual(resolveCue({ gazeActor: "patient", state: { voiceStage: "listening" } }),
    { target: "patient", mode: "listening", label: "Robert · Listening" });
  assert.deepEqual(resolveCue({ gazeActor: "nurse", state: { voiceStage: "thinking", voiceActor: "nurse" } }),
    { target: "nurse", mode: "thinking", label: "Maria · Thinking…" });
  assert.deepEqual(resolveCue({ gazeActor: "patient", state: { voiceStage: "offline" } }),
    { target: "patient", mode: "offline", label: "Robert · Mic off" });
  assert.deepEqual(resolveCue({ gazeActor: "nurse", state: { voiceStage: "idle" } }),
    { target: "nurse", mode: "idle", label: "Maria" });
});

test("(cue4) no text panel on the body: no canvas badge, no fillText", () => {
  for (const banned of ["fillText", "CanvasTexture", "createElement(\"canvas\")", "createElement('canvas')", "measureText", "roundCapsule"]) {
    assert.ok(!src.includes(banned), `text-panel residue banned: ${banned}`);
  }
  assert.ok(!src.includes("PlaneGeometry"), "text plane badge must go");
  assert.match(src, /export function resolveCue/, "must keep resolveCue");
  assert.match(src, /export function createCue/, "must keep createCue");
  assert.match(src, /export default createCue/, "must keep default export");
});

test("(cue5) restrained peripheral marker near the outer shoulder", () => {
  assert.match(src, /OUTER_SIGN|SHOULDER_OUT/, "must anchor at the outer shoulder");
  assert.match(src, /SHOULDER_DROP/, "must drop to shoulder height");
  assert.match(src, /DOT_R|HALO_R/, "must use a small dot+halo marker");
  const m = src.match(/const DOT_R\s*=\s*([0-9.]+)/);
  assert.ok(m, "DOT_R must be defined");
  assert.ok(+m[1] < 0.05, `dot must stay small (got ${m[1]} m)`);
  assert.ok(!src.includes("0.245"), "old 0.245 m chest badge must go");
});

test("(cue6) fades, never obstructs, single active marker with dispose", () => {
  assert.match(src, /FADE_K|opacity/, "must fade show/hide");
  assert.match(src, /depthWrite:\s*false/, "must not write depth / block the body");
  assert.match(src, /transparent:\s*true/, "must stay transparent");
  assert.match(src, /function dispose/, "must export dispose");
  assert.match(src, /RingGeometry|SphereGeometry|CircleGeometry/, "halo/dot geometry expected");
  assert.match(src, /listening.*5eead4|5eead4.*listening/s, "listening state must stay teal");
});

test("(cue7) shoulder dot floats 0.10 m toward viewer to avoid occlusion", () => {
  const m = src.match(/const SHOULDER_PUSH\s*=\s*([0-9.]+)/);
  assert.ok(m, "SHOULDER_PUSH must be defined");
  assert.ok(Math.abs(+m[1] - 0.1) < 1e-9, `push must be 0.10 m (got ${m[1]})`);
  assert.match(src, /addScaledVector\(_dir,\s*SHOULDER_PUSH\)/, "must push toward viewer");
});

function makeCue() {
  const scene = { added: null, add(g) { this.added = g; }, remove() {} };
  const cue = createCue(scene);
  const group = scene.added;
  assert.ok(group, "cue must add its group to the scene");
  const dot = group.children[0];
  const halo = group.children[1];
  return { cue, scene, group, dot, halo };
}

const EYE_P = { x: 0, y: 1.6, z: -1 };
const EYE_N = { x: 1, y: 1.6, z: -1 };
const HEAD = { x: 0.2, y: 1.6, z: 0.8 };

function run(cue, n, frame, heads) {
  for (let i = 0; i < n; i++) {
    cue.update({ dt: 0.016, time: i * 0.016, ...frame }, heads);
  }
}

test("(cue8) fades when target lost, snaps only on target change", () => {
  // Snap condition must key on the target, not the mode.
  assert.match(src, /targetChanged/, "must snap on target change");
  assert.ok(!src.includes("wasTarget"), "old changed/wasTarget residue must go");
  const { cue, group } = makeCue();
  const heads = { patient: { ...EYE_P }, nurse: { ...EYE_N } };
  const showP = { gazeActor: "patient", state: { voiceStage: "idle" }, head: { ...HEAD } };
  cue.update({ dt: 0.016, time: 0, ...showP }, heads);
  run(cue, 80, showP, heads);
  assert.equal(group.visible, true, "steady target must be visible");
  const settled = group.position.clone();

  // Same target, new eye 1 m away + mode flip: must lerp, not snap.
  heads.patient = { x: 1, y: 1.6, z: -1 };
  const modeFlip = { gazeActor: "patient", state: { voiceStage: "listening" }, head: { ...HEAD } };
  cue.update({ dt: 0.016, time: 2, ...modeFlip }, heads);
  const moved = group.position.distanceTo(settled);
  assert.ok(moved > 0.01 && moved < 0.5, `mode flip must lerp, not snap (moved ${moved})`);

  // New target: must snap, so the next identical frame barely moves.
  const showN = { gazeActor: "nurse", state: { voiceStage: "idle" }, head: { ...HEAD } };
  cue.update({ dt: 0.016, time: 3, ...showN }, heads);
  const afterSnap = group.position.clone();
  assert.ok(afterSnap.distanceTo(settled) > 0.3, "target change must jump to the new shoulder");
  cue.update({ dt: 0.016, time: 3.016, ...showN }, heads);
  assert.ok(group.position.distanceTo(afterSnap) < 0.05, "snap lands on desired; follow-up barely moves");

  // Losing the target fades out instead of popping.
  const hidden = { gazeActor: "", state: { voiceStage: "idle" }, head: { ...HEAD } };
  cue.update({ dt: 0.016, time: 4, ...hidden }, heads);
  assert.equal(group.visible, true, "hide must start from visible and fade");
  run(cue, 80, hidden, heads);
  assert.equal(group.visible, false, "lost target must fade to hidden");
  assert.equal(group.children[0].material.opacity, 0, "hidden dot opacity must reach 0");
  cue.dispose();
});

test("(cue9) invalid head, invalid eye, or unknown target hides with no staleness", () => {
  assert.deepEqual(
    resolveCue({ gazeActor: "doctor", state: { voiceStage: "idle" } }),
    { target: "", mode: "hidden", label: "" },
    "unknown actor must hide",
  );
  const { cue, group, dot } = makeCue();
  const heads = { patient: { ...EYE_P }, nurse: { ...EYE_N } };
  const showP = { gazeActor: "patient", state: { voiceStage: "idle" }, head: { ...HEAD } };
  run(cue, 80, showP, heads);
  assert.equal(group.visible, true, "setup must be visible");

  // Invalid examiner head hides (and fades, never freezes bright).
  run(cue, 80, { ...showP, head: { x: NaN, y: 1.6, z: 0.8 } }, heads);
  assert.equal(group.visible, false, "invalid head must hide");
  assert.equal(dot.material.opacity, 0, "invalid head must fade dot to 0");

  // Recover, then poison the eye anchor: must hide too.
  run(cue, 80, showP, heads);
  assert.equal(group.visible, true, "recovery must re-show");
  run(cue, 80, showP, { patient: { x: NaN, y: NaN, z: NaN }, nurse: { ...EYE_N } });
  assert.equal(group.visible, false, "invalid eye must hide");
  assert.equal(dot.material.opacity, 0, "invalid eye must fade dot to 0");

  // Unknown gaze target hides.
  run(cue, 80, { gazeActor: "doctor", state: { voiceStage: "idle" }, head: { ...HEAD } }, heads);
  assert.equal(group.visible, false, "unknown target must hide");
  cue.dispose();
});
