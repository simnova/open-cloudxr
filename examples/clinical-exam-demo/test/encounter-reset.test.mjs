// Operator reset between learners: nothing from the old encounter may reach
// the new one, including work that was in flight when the reset arrived.
// Offline: fake model and motion servers on loopback.
// Run: node --test test/encounter-reset.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Client } from "@colyseus/sdk";
import { createExamServer, applyUtterance, applyPatientReply, resetEncounter, runTurn } from "../server.mjs";
import {
  bridgeState,
  drainPendingTts,
  handleExamineeText,
  handleMicUtterance,
  isSuppressed,
  makeToneWav,
  releaseEchoGuardAfterReset,
  resetBridgeStateForTests,
  resetOnsetGazeForTests,
  resetPendingPollForTests,
  resetVoiceStatusForTests,
  setSynthesizeForTests,
  setTranscribeForTests,
  snapshotGazeAtOnset,
} from "../voice-bridge.mjs";
import { RoomSync } from "../public/room-sync.mjs";
import { ActorVoice } from "../public/bedside-audio.mjs";

const ENV = ["OPENCLINXR_LOCAL_LLAMA_BASE_URL", "MOTION_LOCAL_URL", "EXAM_DEMO_URL", "CLINIC_REQUIRE_GAZE",
  "CLINIC_LOW_LATENCY", "CLINIC_EARLY_STT", "BRIDGE_ECHO_TAIL_MS"];
const WAV = makeToneWav("a reply that lasts for a while").toString("base64");
const CLIP = { duration: 1, frames: 2, tracks: { head: [0, 0, 0, 0, 0, 0] } };
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

function gate() {
  let open;
  const opened = new Promise((r) => { open = r; });
  return { opened, open };
}
async function until(check, what) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await tick();
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function clinic(t) {
  const saved = ENV.map((k) => [k, process.env[k]]);
  for (const k of ENV) delete process.env[k];
  const app = createExamServer();
  const base = `http://127.0.0.1:${await app.listen(0)}`;
  process.env.EXAM_DEMO_URL = base;
  process.env.BRIDGE_ECHO_TAIL_MS = "20";
  const cleanBridge = () => {
    resetBridgeStateForTests();
    resetVoiceStatusForTests();
    resetOnsetGazeForTests();
    resetPendingPollForTests();
    setSynthesizeForTests(null);
    setTranscribeForTests(null);
  };
  cleanBridge();
  const rooms = [];
  t.after(async () => {
    cleanBridge();
    for (const room of rooms) await room.leave().catch(() => {});
    await app.close();
    for (const [k, v] of saved) v === undefined ? delete process.env[k] : process.env[k] = v;
  });
  return {
    ...app, base,
    async join() {
      const room = await new Client(base.replace("http", "ws")).joinOrCreate("exam");
      room.onMessage("examinee_utterance", () => {});
      rooms.push(room);
      await until(() => room.state?.encounterId, "room state");
      return room;
    },
    post: (path, body = {}) => fetch(base + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }),
    reset: async () => assert.equal((await fetch(`${base}/hook/reset`, { method: "POST" })).status, 200),
  };
}

// A loopback server that holds every request until release() is called.
async function heldServer(t, answer) {
  const held = gate();
  const seen = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(body);
    await held.opened;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(answer));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { held.open(); server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, seen, release: held.open };
}

function assertClean(state) {
  assert.equal(state.examPhase, "intro");
  assert.equal(state.chartVitals, "");
  assert.equal(state.ecgRequested, false);
  assert.equal(state.transcript.length, 0);
  assert.equal(state.activeLine, "");
  assert.equal(state.lipAmps.length, 0);
  for (const key of ["actorState", "patientState", "nurseState"]) assert.equal(state[key], "idle", key);
  assert.equal(state.replySource, "");
  assert.equal(state.lastLlmStats.model, "");
}
function assertCleanHolder(holder) {
  assertClean(holder.state);
  assert.deepEqual(holder.history, []);
  assert.equal(holder.findings.size, 0);
  assert.deepEqual(holder.pendingTts, []);
  assert.equal(holder.replySource, "");
  for (const key of ["wav", "visemeTrack", "motionClip", "timer"]) assert.equal(holder[key], null, key);
}

async function learnerA(holder) {
  await applyUtterance(holder, "examinee", "Where does it hurt and how bad is it?", { thinkingDelayMs: 0 });
  await applyUtterance(holder, "examinee", "Nurse, what are his vitals and can we get an ECG?", { thinkingDelayMs: 0 });
}

test("(reset1) connected and new clients see a clean encounter; the next question works", async (t) => {
  const app = await clinic(t);
  const a = await app.join();
  await learnerA(app.holder);
  await app.post("/hook/speak", { actor: "nurse", text: "Vitals.", wavBase64: WAV });
  await app.post("/hook/motion", { actor: "patient", ...CLIP });
  await until(() => a.state.chartVitals && a.state.ttsVersion === 1 && a.state.motionVersion === 1, "learner A state");
  assert.equal(a.state.nurseState, "speaking");
  const old = a.state.encounterId;

  await app.reset();
  await until(() => a.state.encounterId !== old, "reset in the connected room");
  assertClean(a.state);
  assertCleanHolder(app.holder);
  const b = await app.join();
  assertClean(b.state);
  assert.equal(b.state.ttsVersion, 1, "ttsVersion keeps counting");
  assert.equal(b.state.motionVersion, 1, "motionVersion keeps counting");
  for (const path of ["/tts/current.wav", "/tts/visemes.json", "/motion/current.json"]) {
    assert.equal((await fetch(app.base + path)).status, 404, path);
  }

  b.send("examinee_utterance", { text: "Where does it hurt?" });
  await until(() => b.state.transcript.length === 2 && a.state.transcript.length === 2, "learner B turn");
  assert.equal(app.holder.history.length, 1);
  assert.equal(app.holder.pendingTts.length, 1);
  await app.post("/hook/speak", { text: "Here.", wavBase64: WAV });
  await until(() => b.state.ttsVersion === 2, "next speech");
});

test("(reset2) reset is safe when idle and when repeated", async (t) => {
  const app = await clinic(t);
  await app.reset();
  await Promise.all([app.reset(), app.reset()]);
  assertCleanHolder(app.holder);
  const { reply } = await applyUtterance(app.holder, "examinee", "Where is the pain?", { thinkingDelayMs: 0 });
  assert.ok(reply.text);
  assert.equal(app.holder.history.length, 1);
});

test("(reset3) a model reply and queued turns held across a reset change nothing", async (t) => {
  const app = await clinic(t);
  const model = await heldServer(t, { choices: [{ message: { content: "It hurts in my chest." } }] });
  process.env.OPENCLINXR_LOCAL_LLAMA_BASE_URL = model.url;
  const ask = (text) => app.post("/hook/utterance", { role: "examinee", text });
  const running = ask("Where is the pain?");
  await until(() => model.seen.length === 1, "model request");
  const queued = ask("Do you smoke?");
  await tick(30);
  await app.reset();
  // Neither caller waits for the model, which is still held.
  assert.deepEqual((await Promise.all([running, queued])).map((r) => r.status), [409, 409]);
  delete process.env.OPENCLINXR_LOCAL_LLAMA_BASE_URL;
  const next = await (await ask("Any allergies?")).json();
  assert.ok(next.reply.text);
  model.release();
  await tick(50);
  assert.equal(model.seen.length, 1, "the queued turn never ran");
  assert.deepEqual(app.holder.history.map((h) => h.question), ["Any allergies?"]);
  assert.equal(app.state.transcript.length, 2);
  assert.equal(app.holder.pendingTts.length, 1);
});

test("(reset4) turns that finish their work despite the abort still write nothing", async (t) => {
  const app = await clinic(t);
  const scripted = applyUtterance(app.holder, "examinee", "Where is the pain?", { thinkingDelayMs: 40 });
  await tick();
  assert.equal(app.state.patientState, "thinking");
  resetEncounter(app.holder);
  assert.deepEqual(await scripted, { reply: null, dropped: true });
  const prompt = applyPatientReply(app.holder, "", { thinkingDelayMs: 40 });
  await tick();
  resetEncounter(app.holder);
  assert.equal(await prompt, null);
  await tick(80);
  assertCleanHolder(app.holder);
  await assert.rejects(runTurn(app.holder, async () => { throw Error("boom"); }), /boom/);
});

test("(reset5) a motion request held across a reset is discarded", async (t) => {
  const app = await clinic(t);
  const motion = await heldServer(t, { ok: true, ...CLIP });
  process.env.MOTION_LOCAL_URL = motion.url;
  await applyUtterance(app.holder, "examinee", "Please take a deep breath.", { thinkingDelayMs: 0 });
  const direct = app.post("/hook/motion", { actor: "nurse", prompt: "wave" });
  await until(() => motion.seen.length === 2, "motion requests");
  await app.reset();
  motion.release();
  assert.equal((await direct).status, 409);
  await tick(50);
  assert.equal(app.state.motionVersion, 0);
  assertCleanHolder(app.holder);
});

test("(reset6) hooks refuse calls labelled with an earlier encounter", async (t) => {
  const app = await clinic(t);
  const { encounterId } = await (await fetch(`${app.base}/health`)).json();
  assert.ok(encounterId);
  await app.reset();
  for (const [path, body] of [
    ["/hook/speak", { text: "Old.", wavBase64: WAV }],
    ["/hook/utterance", { role: "examinee", text: "Old question?" }],
    ["/hook/voice-status", { stage: "synthesizing", actor: "patient" }],
    ["/hook/motion", { actor: "patient", ...CLIP }],
    ["/hook/advance", {}],
  ]) assert.equal((await app.post(path, { ...body, encounterId })).status, 409, path);
  assertCleanHolder(app.holder);
  assert.equal(app.state.voiceStage, "");
  assert.equal(app.state.ttsVersion, 0);
});

test("(reset6b) room messages labelled with an earlier encounter are ignored", async (t) => {
  const app = await clinic(t);
  const a = await app.join();
  const { encounterId } = a.state;
  await app.reset();
  // Browser speech recognition can finish after the reset.
  for (const kind of ["examinee_utterance", "utterance", "prompt", "advance"]) {
    a.send(kind, { role: "examinee", text: "Old question?", encounterId });
  }
  await until(() => a.state.encounterId !== encounterId, "reset");
  a.send("examinee_utterance", { text: "Any allergies?", encounterId: a.state.encounterId });
  await until(() => app.holder.history.length === 1, "current question");
  assert.deepEqual(app.holder.history.map((h) => h.question), ["Any allergies?"]);
  assert.equal(app.state.transcript.length, 2);
});

for (const path of ["typed", "browser"]) {
  test(`(reset7) ${path} bridge synthesis held across a reset is not spoken`, async (t) => {
    const app = await clinic(t);
    const synth = gate();
    let started = 0;
    setSynthesizeForTests(async () => {
      started++;
      await synth.opened;
      return { wav: Buffer.from(WAV, "base64"), visemes: null, engine: "test" };
    });
    let work;
    if (path === "typed") work = handleExamineeText("Where is the pain?", { source: "stdin" });
    else {
      await applyUtterance(app.holder, "examinee", "Where is the pain?", { thinkingDelayMs: 0 });
      work = drainPendingTts();
    }
    await until(() => started === 1, "synthesis");
    await app.reset();
    synth.open();
    assert.ok(!(await work));
    assertCleanHolder(app.holder);
    assert.equal(app.state.ttsVersion, 0);
    assert.equal(isSuppressed(), false, "the microphone is not muted for a dropped reply");
    assert.equal(await drainPendingTts(), 0, "the job is not retried");
    assert.equal(app.state.ttsVersion, 0);
    // The next question is answered and spoken.
    assert.ok((await handleExamineeText("Any allergies?", { source: "stdin" })).reply);
    assert.equal(app.state.ttsVersion, 1);
  });
}

for (const [name, env, transcript] of [
  ["default", {}, "Where is the pain?"],
  ["low latency", { CLINIC_LOW_LATENCY: "1" }, "Where is the pain?"],
  ["gaze gated", { CLINIC_REQUIRE_GAZE: "1" }, "Where is the pain?"],
  ["clarification", {}, "Clinical interview."],
]) {
  test(`(reset8) speech transcribed across a reset is dropped: ${name}`, async (t) => {
    const app = await clinic(t);
    Object.assign(process.env, env);
    app.state.gazeActor = "patient";
    const stt = gate();
    let started = 0;
    setTranscribeForTests(async () => { started++; await stt.opened; return transcript; });
    setSynthesizeForTests(async () => ({ wav: Buffer.from(WAV, "base64"), visemes: null, engine: "test" }));
    const onset = snapshotGazeAtOnset();
    const work = handleMicUtterance(new Int16Array(4800), { onset });
    await until(() => started === 1, "transcription");
    await app.reset();
    stt.open();
    await work;
    assertCleanHolder(app.holder);
    assert.equal(app.state.ttsVersion, 0);
    assert.equal(app.state.voiceStage, "listening");
  });
}

test("(reset8b) speech that began just before a reset keeps its old label", async (t) => {
  const app = await clinic(t);
  app.state.gazeActor = "patient";
  const { encounterId } = await snapshotGazeAtOnset(); // the bridge knows the encounter
  await app.reset();
  setTranscribeForTests(async () => "Where is the pain?");
  const onset = snapshotGazeAtOnset(); // answered after the reset
  assert.equal((await onset).encounterId, encounterId);
  await handleMicUtterance(new Int16Array(4800), { onset });
  assertCleanHolder(app.holder);
  await drainPendingTts(); // the regular poll learns the new encounter
  assert.notEqual((await snapshotGazeAtOnset()).encounterId, encounterId);
});

test("(reset8c) the first question after a reset is kept", async (t) => {
  const app = await clinic(t);
  app.state.gazeActor = "patient";
  await snapshotGazeAtOnset(); // the bridge knows the old encounter
  await app.reset();
  await drainPendingTts(); // the regular poll, with nothing to speak
  setTranscribeForTests(async () => "Where is the pain?");
  await handleMicUtterance(new Int16Array(4800), { onset: snapshotGazeAtOnset() });
  assert.ok([...app.state.transcript].some((l) => l.text === "Where is the pain?"));
});

test("(reset9) a reset during playback reopens the microphone", async (t) => {
  const app = await clinic(t);
  const wav = Buffer.concat([makeToneWav("x"), Buffer.alloc(22050 * 2 * 5)]);
  wav.writeUInt32LE(wav.length - 44, 40);
  setSynthesizeForTests(async () => ({ wav, visemes: null, engine: "test" }));
  await handleExamineeText("Where is the pain?", { source: "stdin" });
  assert.ok(bridgeState.suppressUntil - Date.now() > 3000);
  await releaseEchoGuardAfterReset();
  assert.ok(isSuppressed(), "still muted without a reset");
  await app.reset();
  await tick(510); // the check runs at most twice a second
  await releaseEchoGuardAfterReset();
  await tick(40);
  assert.equal(isSuppressed(), false);
});

test("(reset10) leaving and rejoining without a reset resumes the encounter", async (t) => {
  const app = await clinic(t);
  const a = await app.join();
  const id = a.state.encounterId;
  await learnerA(app.holder);
  await until(() => a.state.transcript.length === 4, "turns");
  await a.leave();
  const back = await app.join();
  assert.equal(back.state.encounterId, id);
  assert.equal(back.state.transcript.length, 4);
  assert.match(back.state.chartVitals, /138\/86/);
  assert.equal(app.holder.history.length, 2);
});

test("(reset11) a reset logs no dialogue or ids", async (t) => {
  const app = await clinic(t);
  const a = await app.join();
  await learnerA(app.holder);
  const lines = [];
  for (const stream of [process.stdout, process.stderr]) {
    t.mock.method(stream, "write", (chunk) => { lines.push(String(chunk)); return true; });
  }
  const old = app.holder.encounter.id;
  const said = [...app.state.transcript].map((l) => l.text);
  await app.reset();
  await tick(30);
  t.mock.restoreAll();
  for (const secret of [...said, old, app.holder.encounter.id, a.sessionId]) {
    assert.ok(!lines.join("").includes(secret));
  }
});

test("(reset12) page stops old audio and motion, then plays the next reply", async (t) => {
  const calls = [];
  const voice = { reset: () => calls.push("reset"), play: async (v) => { calls.push(v); } };
  const held = gate();
  t.mock.method(globalThis, "fetch", async (url) => {
    const motionVersion = Number(new URL(url, "http://x").searchParams.get("v"));
    if (motionVersion === 2) await held.opened;
    return Response.json({ ...CLIP, actor: "patient", motionVersion });
  });
  const sync = new RoomSync(voice, () => 7);
  const state = { encounterId: "a", ttsVersion: 3, motionVersion: 0, activeActor: "patient" };
  const update = (change) => sync.update(Object.assign(state, change));
  update();
  assert.deepEqual(calls, [], "joining replays nothing");
  update({ ttsVersion: 4, motionVersion: 1 });
  await tick();
  assert.equal(sync.liveMotion.startedAt, 7);
  update({ motionVersion: 2 });
  update({ encounterId: "b" });
  assert.equal(sync.liveMotion, null);
  held.open();
  await tick();
  assert.equal(sync.liveMotion, null, "a clip fetched for the old encounter is dropped");
  assert.deepEqual(calls, [4, "reset"]);
  update({ encounterId: "c", ttsVersion: 5 });
  assert.deepEqual(calls, [4, "reset", "reset", 5], "silence first, then the new reply");
  // A dropped connection cancels a clip that is still loading.
  calls.length = 0;
  update({ motionVersion: 3 });
  sync.left();
  await tick();
  assert.equal(sync.liveMotion, null);
  update();
  assert.deepEqual(calls, ["reset"], "rejoining the same encounter replays nothing");
});

test("(reset13) ActorVoice.reset stops playback and cancels a pending play", async (t) => {
  const sources = [];
  globalThis.window = {};
  globalThis.AudioContext = class {
    state = "running";
    currentTime = 0;
    destination = {};
    createStereoPanner() { return { pan: { value: 0 }, connect() {} }; }
    createBufferSource() {
      const s = { connect() {}, start() {}, stop() { this.stopped = true; } };
      sources.push(s);
      return s;
    }
    async decodeAudioData() { return { duration: 2 }; }
  };
  t.after(() => { delete globalThis.window; delete globalThis.AudioContext; });
  let held = null;
  t.mock.method(globalThis, "fetch", async (url) => {
    await held?.opened;
    return url.startsWith("/tts/visemes")
      ? Response.json({ ttsVersion: Number(url.split("v=")[1]), actor: "patient", visemes: [] })
      : new Response(new Uint8Array(8));
  });
  const voice = new ActorVoice();
  await voice.play(1, "patient", 0);
  assert.equal(sources.length, 1);
  voice.reset();
  assert.ok(sources[0].stopped);
  held = gate();
  const pending = voice.play(2, "patient", 0);
  voice.reset();
  held.open();
  await pending;
  assert.equal(sources.length, 1, "the held reply never starts");
  await voice.play(3, "patient", 0);
  assert.equal(sources.length, 2);
});
