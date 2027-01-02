// Regression tests: a pending revert-to-idle timer from an actor's previous
// line must never drop that actor (or actorState) to "idle" after the actor
// has entered "thinking" for a newer turn, and entering thinking must clear
// the stuck speaking animation back to the actor's idle animation.
// Run: node --test test/thinking-revert.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyAdvance,
  resetEncounter,
  createExamHolder,
  createExamServer,
  applySpeak,
  applyPatientReply,
  applyUtterance,
} from "../server.mjs";

// Idle animations mirrored from server.mjs ACTOR_IDLE_ANIM.
const IDLE_ANIM = { patient: "breathe", nurse: "idle" };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, label, timeoutMs = 8000) {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out: ${label}`);
    await sleep(10);
  }
}

function makeTestWavBase64(seconds = 0.5, sampleRate = 22050, freq = 330) {
  const n = Math.round(seconds * sampleRate);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * 10000), 44 + i * 2);
  }
  return buf.toString("base64");
}

function withoutLlmEnv() {
  const key = "OPENCLINXR_LOCAL_LLAMA_BASE_URL";
  const saved = process.env[key];
  delete process.env[key];
  return () => {
    if (saved !== undefined) process.env[key] = saved;
  };
}

test("(t1) patient: previous line's timer firing mid-thinking keeps patient thinking", async () => {
  const restore = withoutLlmEnv();
  const holder = createExamHolder();
  const { state } = holder;
  try {
    // Previous patient line: ~500 ms speaking animation + revert timer.
    applySpeak(holder, {
      actor: "patient",
      text: "It hurts here.",
      anim: "nod",
      wavBase64: makeTestWavBase64(0.5),
    });
    assert.equal(state.patientState, "speaking");
    assert.equal(state.patientAnim, "nod");
    assert.equal(state.actorState, "speaking");

    // New question to the same actor, with a long thinking delay so the
    // previous line's 500 ms revert timer expires mid-generation.
    const replyPromise = applyPatientReply(holder, "where is the pain?", {
      thinkingDelayMs: 1600,
    });

    await waitFor(
      () => state.patientState === "thinking" && state.actorState === "thinking",
      "patient thinking",
    );
    // Entering thinking clears the stuck speaking animation.
    assert.equal(state.activeActor, "patient");
    assert.equal(state.patientAnim, IDLE_ANIM.patient);
    assert.equal(state.currentAnim, IDLE_ANIM.patient);

    // Past the previous line's timer, well before the new reply starts.
    await sleep(750);
    assert.equal(state.patientState, "thinking", "stale revert must not idle the patient mid-reply");
    assert.equal(state.actorState, "thinking", "stale revert must not idle actorState mid-reply");
    assert.equal(state.patientAnim, IDLE_ANIM.patient);
    assert.equal(state.currentAnim, IDLE_ANIM.patient);

    const reply = await replyPromise;
    assert.equal(reply.actor ?? "patient", "patient");
    assert.equal(state.patientState, "speaking");
    assert.equal(state.actorState, "speaking");

    // After the new reply is spoken, the normal revert to idle still happens.
    await waitFor(() => state.patientState === "idle", "patient final idle");
    assert.equal(state.actorState, "idle");
    assert.equal(state.patientAnim, IDLE_ANIM.patient);
    assert.equal(state.currentAnim, IDLE_ANIM.patient);
    assert.equal(holder.timer, null);
  } finally {
    restore();
  }
});

test("(t2) nurse: previous line's timer firing mid-thinking keeps nurse thinking", async () => {
  const restore = withoutLlmEnv();
  const holder = createExamHolder();
  const { state } = holder;
  try {
    applySpeak(holder, {
      actor: "nurse",
      text: "Blood pressure is stable.",
      anim: "point_chest",
      wavBase64: makeTestWavBase64(0.5),
    });
    assert.equal(state.nurseState, "speaking");
    assert.equal(state.nurseAnim, "point_chest");
    assert.equal(state.actorState, "speaking");

    const replyPromise = applyUtterance(holder, "examinee", "nurse, what is the blood pressure?", {
      thinkingDelayMs: 1600,
    });

    await waitFor(() => state.nurseState === "thinking" && state.actorState === "thinking", "nurse thinking");
    assert.equal(state.activeActor, "nurse");
    assert.equal(state.nurseAnim, IDLE_ANIM.nurse);
    assert.equal(state.currentAnim, IDLE_ANIM.nurse);

    await sleep(750);
    assert.equal(state.nurseState, "thinking", "stale revert must not idle the nurse mid-reply");
    assert.equal(state.actorState, "thinking", "stale revert must not idle actorState mid-reply");
    assert.equal(state.nurseAnim, IDLE_ANIM.nurse);
    assert.equal(state.currentAnim, IDLE_ANIM.nurse);

    const { reply } = await replyPromise;
    assert.equal(reply.actor, "nurse");
    assert.equal(state.nurseState, "speaking");
    assert.equal(state.actorState, "speaking");

    await waitFor(() => state.nurseState === "idle", "nurse final idle");
    assert.equal(state.actorState, "idle");
    assert.equal(state.nurseAnim, IDLE_ANIM.nurse);
    assert.equal(state.currentAnim, IDLE_ANIM.nurse);
    assert.equal(holder.timer, null);
  } finally {
    restore();
  }
});

test("(t3) cross-actor: patient's revert still fires on time while nurse is thinking", async () => {
  const restore = withoutLlmEnv();
  const holder = createExamHolder();
  const { state } = holder;
  try {
    // Patient is speaking (~800 ms line + revert timer).
    applySpeak(holder, {
      actor: "patient",
      text: "It hurts here.",
      anim: "nod",
      wavBase64: makeTestWavBase64(0.8),
    });
    assert.equal(state.patientState, "speaking");
    assert.equal(state.patientAnim, "nod");

    // Nurse starts thinking for a new turn before the patient's timer ends.
    const replyPromise = applyUtterance(holder, "examinee", "nurse, what is the blood pressure?", {
      thinkingDelayMs: 2000,
    });

    await waitFor(() => state.nurseState === "thinking" && state.actorState === "thinking", "nurse thinking");
    assert.equal(state.activeActor, "nurse");
    assert.equal(state.nurseAnim, IDLE_ANIM.nurse);
    assert.equal(state.currentAnim, IDLE_ANIM.nurse);
    // The patient's own line is untouched by the nurse entering thinking.
    assert.equal(state.patientState, "speaking");
    assert.equal(state.patientAnim, "nod");

    // Past the patient's timer, still inside the nurse's thinking delay.
    await sleep(1000);
    assert.equal(state.patientState, "idle", "patient's own revert must still happen on time");
    assert.equal(state.patientAnim, IDLE_ANIM.patient);
    assert.equal(state.nurseState, "thinking", "patient's revert must not idle the nurse");
    assert.equal(state.actorState, "thinking", "patient's revert must not idle actorState");
    assert.equal(state.nurseAnim, IDLE_ANIM.nurse);
    assert.equal(state.currentAnim, IDLE_ANIM.nurse);

    const { reply } = await replyPromise;
    assert.equal(reply.actor, "nurse");
    assert.equal(state.nurseState, "speaking");
    assert.equal(state.actorState, "speaking");

    await waitFor(() => state.nurseState === "idle", "nurse final idle");
    assert.equal(state.actorState, "idle");
    assert.equal(state.nurseAnim, IDLE_ANIM.nurse);
    assert.equal(holder.timer, null);
  } finally {
    restore();
  }
});

test("(t4) server close() leaves no revert timer running", async () => {
  const app = createExamServer();
  await app.listen(0);
  try {
    applySpeak(app.holder, {
      actor: "patient",
      text: "It hurts here.",
      anim: "nod",
      wavBase64: makeTestWavBase64(2),
    });
    assert.ok(app.holder.timer, "expected a pending revert timer after speak");
    assert.equal(app.holder.timerActor, "patient");
  } finally {
    await app.close();
  }
  assert.equal(app.holder.timer, null);
  assert.equal(app.holder.timerActor, null);
});


for (const actor of ["patient", "nurse"]) {
  test(`advance gesture returns ${actor} to idle and preserves busy turns`, (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const holder = createExamHolder();
    const { state } = holder;
    state.activeActor = actor;
    const phase = state.examPhase;
    applyAdvance(holder);
    assert.notEqual(state.examPhase, phase);
    assert.notEqual(state.currentAnim, IDLE_ANIM[actor]);
    t.mock.timers.tick(1999);
    assert.notEqual(state[actor + "Anim"], IDLE_ANIM[actor]);
    t.mock.timers.tick(1);
    assert.equal(state[actor + "Anim"], IDLE_ANIM[actor]);
    assert.equal(state.currentAnim, IDLE_ANIM[actor]);

    applySpeak(holder, { actor, anim: "nod", wavBase64: makeTestWavBase64(4) });
    const timer = holder.timer;
    applyAdvance(holder);
    assert.equal(holder.timer, timer);
    assert.equal(state.currentAnim, "nod");
    t.mock.timers.tick(2100);
    assert.equal(state[actor + "State"], "speaking");
    state[actor + "State"] = "thinking";
    applyAdvance(holder);
    assert.equal(holder.timer, timer);
    assert.equal(state.currentAnim, "nod");
    resetEncounter(holder);
  });

  test(`new speech and reset cancel ${actor} phase gesture revert`, (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const holder = createExamHolder();
    holder.state.activeActor = actor;
    applyAdvance(holder);
    applySpeak(holder, { actor, anim: "nod", wavBase64: makeTestWavBase64(4) });
    t.mock.timers.tick(2100);
    assert.equal(holder.state[actor + "State"], "speaking");
    assert.equal(holder.state.currentAnim, "nod");
    resetEncounter(holder);
    holder.state.activeActor = actor;
    applyAdvance(holder);
    resetEncounter(holder);
    assert.equal(holder.timer, null);
    const anim = holder.state.currentAnim;
    t.mock.timers.tick(2100);
    assert.equal(holder.state.currentAnim, anim);
  });
}
