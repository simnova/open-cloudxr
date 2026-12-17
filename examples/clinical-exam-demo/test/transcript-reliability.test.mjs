// Transcript-reliability guard: conservative mic-only rejection of observed
// local-STT failure modes BEFORE any LLM / exam mutation.
// Covers the STT prompt echo ("Clinical interview.", case/punctuation
// normalized), narrow near-verbatim multi-item hint lists from stt-mlx.py,
// empty/unusable fragments, and narrowly bounded garbles ("What are the
// latest titles in PAL?", "Where does it hurt and how does the pressure
// right now?").
// The real mic path (handleMicUtterance through STT HTTP transport) is
// exercised: rejected turns post no /hook/utterance, speak a brief scripted
// clarification with visemes, carry honest scripted provenance (replySource
// "scripted" via real applySpeak, no history/chart mutation), require a
// valid onset actor, and arm echo suppression. Short natural clinical asks
// still pass; stdin text is never guarded. No user transcript is logged.
// Run: node --test test/transcript-reliability.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import {
  handleExamineeText,
  handleMicUtterance,
  isUnreliableTranscript,
  clarificationForActor,
  bridgeState,
  resetBridgeStateForTests,
  resetOnsetGazeForTests,
  setOnsetGazeForTests,
  resetVoiceStatusForTests,
  resetSpeechOutputForTests,
  setTranscribeForTests,
  setSynthesizeForTests,
  shouldDrainMic,
  makeToneWav,
  scheduleSpeakingFallback,
  lastVoiceStatus,
  postVoiceStatus,
  SPEAKING_FALLBACK_SLACK_MS,
} from "../voice-bridge.mjs";
import {
  createExamHolder,
  applySpeak,
  setReplySource,
  getHistory,
} from "../server.mjs";

const RATE = 16000;
function loudSamples(n, freq = 440, amp = 12000) {
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = Math.round(Math.sin((2 * Math.PI * freq * i) / RATE) * amp);
  }
  return out;
}

// Fake exam server: records utterance/speak posts, programmable gaze.
function startFakeExam({ gazeActor = "patient" } = {}) {
  const recorded = { voiceStatus: [], speaks: [], utterances: [] };
  let gaze = gazeActor;
  const server = createHttpServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = body ? JSON.parse(body) : {};
    const url = new URL(req.url, "http://localhost");
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (req.method === "GET" && url.pathname === "/health") {
      send(200, { ok: true, phase: "history", gazeActor: gaze });
      return;
    }
    if (req.method === "POST" && url.pathname === "/hook/utterance") {
      recorded.utterances.push(json);
      send(200, {
        ok: true,
        reply: { actor: "patient", text: "Canned reply.", anim: "nod", source: "scripted", llmStats: null },
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/hook/speak") {
      recorded.speaks.push(json);
      send(200, { ok: true, ttsVersion: recorded.speaks.length });
      return;
    }
    if (req.method === "POST" && url.pathname === "/hook/voice-status") {
      recorded.voiceStatus.push(json);
      send(200, { ok: true });
      return;
    }
    if (req.method === "GET" && url.pathname === "/hook/pending-tts") {
      send(200, { ok: true, jobs: [] });
      return;
    }
    send(404, { ok: false });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}`,
        recorded,
        setGaze: (g) => { gaze = g; },
        async close() {
          server.closeAllConnections?.();
          await new Promise((r) => server.close(r));
        },
      });
    });
  });
}

// Fake STT HTTP transport (OpenAI-compatible subset): answers {"text"} per
// queued transcript, records that the bridge really posted multipart audio.
function startFakeStt(texts) {
  const recorded = { calls: 0, sawFilePart: false, sawWavBytes: false };
  const queue = [...texts];
  const server = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const latin = body.toString("latin1");
      recorded.calls++;
      if (latin.includes('name="file"')) recorded.sawFilePart = true;
      if (body.includes(Buffer.from("data"))) recorded.sawWavBytes = true;
      const text = queue.length > 0 ? queue.shift() : "";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}`,
        recorded,
        async close() {
          server.closeAllConnections?.();
          await new Promise((r) => server.close(r));
        },
      });
    });
  });
}

async function withReliabilityEnv({ examBase, sttBase, gaze = "patient" } = {}, fn) {
  const prevExam = process.env.EXAM_DEMO_URL;
  const prevStt = process.env.STT_BASE_URL;
  const prevGate = process.env.CLINIC_REQUIRE_GAZE;
  const prevTail = process.env.BRIDGE_ECHO_TAIL_MS;
  process.env.EXAM_DEMO_URL = examBase;
  process.env.STT_BASE_URL = sttBase;
  delete process.env.CLINIC_REQUIRE_GAZE;
  process.env.BRIDGE_ECHO_TAIL_MS = "60";
  resetVoiceStatusForTests();
  resetOnsetGazeForTests();
  resetBridgeStateForTests();
  setTranscribeForTests(null);
  setSynthesizeForTests(async (text, actor) => ({
    wav: makeToneWav(`clarify ${actor}`),
    visemes: [{ t: 0, v: "A", open: 0.5, wide: 0.2, round: 0.1 }],
    engine: "test-tts",
  }));
  setOnsetGazeForTests({ gazeActor: gaze, phase: "history", at: Date.now() });
  try {
    return await fn();
  } finally {
    if (prevExam === undefined) delete process.env.EXAM_DEMO_URL;
    else process.env.EXAM_DEMO_URL = prevExam;
    if (prevStt === undefined) delete process.env.STT_BASE_URL;
    else process.env.STT_BASE_URL = prevStt;
    if (prevGate === undefined) delete process.env.CLINIC_REQUIRE_GAZE;
    else process.env.CLINIC_REQUIRE_GAZE = prevGate;
    if (prevTail === undefined) delete process.env.BRIDGE_ECHO_TAIL_MS;
    else process.env.BRIDGE_ECHO_TAIL_MS = prevTail;
    resetVoiceStatusForTests();
    resetOnsetGazeForTests();
    resetBridgeStateForTests();
    setTranscribeForTests(null);
    setSynthesizeForTests(null);
    resetSpeechOutputForTests();
  }
}

test("(r1) unit: observed failure modes rejected, natural asks pass", () => {
  assert.equal(isUnreliableTranscript("Clinical interview.").unreliable, true);
  assert.equal(isUnreliableTranscript("Clinical interview.").reason, "prompt-echo");
  assert.equal(isUnreliableTranscript("clinical interview").unreliable, true);
  assert.equal(isUnreliableTranscript("CLINICAL INTERVIEW!!").unreliable, true);
  assert.equal(isUnreliableTranscript("Clinical interview!!").reason, "prompt-echo");
  assert.equal(
    isUnreliableTranscript("Vital signs, vitals, pulse, blood pressure, oxygen saturation.").unreliable,
    true,
  );
  assert.equal(
    isUnreliableTranscript("Vital signs, vitals, pulse, blood pressure, oxygen saturation.").reason,
    "vocab-list",
  );
  // Case + punctuation normalized: same hint list in upper case still echoes.
  assert.equal(
    isUnreliableTranscript("VITAL SIGNS, VITALS, PULSE, BLOOD PRESSURE, OXYGEN SATURATION").reason,
    "vocab-list",
  );
  assert.equal(isUnreliableTranscript("").unreliable, true);
  assert.equal(isUnreliableTranscript("...").reason, "unusable-fragment");
  assert.equal(isUnreliableTranscript("?").reason, "unusable-fragment");
  assert.equal(isUnreliableTranscript("What are the latest titles in PAL?").unreliable, true);
  assert.equal(isUnreliableTranscript("What are the latest titles in PAL?").reason, "garbled-request");
  assert.equal(
    isUnreliableTranscript("Where does it hurt and how does the pressure right now?").unreliable,
    true,
  );
  assert.equal(
    isUnreliableTranscript("Where does it hurt and how does the pressure right now?").reason,
    "garbled-request",
  );
  assert.equal(isUnreliableTranscript("Where does it hurt now that is the pressure right now?").reason, "garbled-request");
  // Short natural clinical asks must never be rejected.
  for (const ok of [
    "Where does it hurt and how does the pressure feel right now?",
    "Pulse, blood pressure, oxygen saturation?",
    "Blood pressure 120/80, pulse 72",
    "Where is the pain?",
    "How bad is it?",
    "What is his pulse?",
    "Chest pressure?",
    "What are the latest vitals and pulse?",
    "What are his vital signs?",
    "Tell me about the pain.",
    "Pulse?",
    "blood pressure?",
    "oxygen saturation",
    "vital signs",
    "vitals and pulse?",
    "medication allergies",
    "What is his blood pressure?",
    "What is her oxygen saturation?",
    "Where does it hurt and how bad is the pressure?",
  ]) {
    assert.equal(isUnreliableTranscript(ok).unreliable, false, ok);
  }
});

test("(r2) unit: clarification is brief, role-appropriate, fact-free", () => {
  const p = clarificationForActor("patient");
  const n = clarificationForActor("nurse");
  assert.ok(p.length > 0 && p.length <= 120);
  assert.ok(n.length > 0 && n.length <= 120);
  for (const t of [p, n]) {
    assert.doesNotMatch(t, /138|86|92|97|36|blood pressure|heart rate|oxygen|temperature|diagnos|model|prompt/i);
  }
  assert.match(p, /say it again/i);
  assert.match(n, /repeat/i);
});

test("(r3) real STT transport: prompt echo rejected, no utterance hook, clarification spoken", async () => {
  const exam = await startFakeExam({ gazeActor: "patient" });
  const stt = await startFakeStt(["Clinical interview."]);
  try {
    await withReliabilityEnv({ examBase: exam.base, sttBase: stt.base, gaze: "patient" }, async () => {
      const r = await handleMicUtterance(loudSamples(320 * 30));
      assert.equal(stt.recorded.calls, 1);
      assert.equal(stt.recorded.sawFilePart, true);
      assert.equal(stt.recorded.sawWavBytes, true);
      assert.equal(r?.skipped, "unreliable-transcript");
      assert.equal(r?.reason, "prompt-echo");
      assert.equal(r?.clarification, true);
      assert.equal(r?.reply?.source, "scripted");
      assert.equal(r?.reply?.actor, "patient");
      // No model/chart/history mutation: the exam never saw an utterance.
      assert.equal(exam.recorded.utterances.length, 0);
      // Clarification was spoken through the existing synthesis + visemes path.
      assert.equal(exam.recorded.speaks.length, 1);
      assert.equal(exam.recorded.speaks[0].actor, "patient");
      assert.equal(exam.recorded.speaks[0].text, r.reply.text);
      assert.ok(Array.isArray(exam.recorded.speaks[0].visemes));
      assert.equal(exam.recorded.speaks[0].visemes.length, 1);
      // Echo suppression is armed so the reply cannot loop back as a turn.
      assert.ok(bridgeState.suppressUntil > Date.now());
      assert.equal(shouldDrainMic(), "suppressed");
    });
  } finally {
    await stt.close();
    await exam.close();
  }
});

test("(r4) real STT transport: garbled latest-titles rejected, valid vitals ask passes", async () => {
  const exam = await startFakeExam({ gazeActor: "nurse" });
  const stt = await startFakeStt(["What are the latest titles in PAL?"]);
  try {
    await withReliabilityEnv({ examBase: exam.base, sttBase: stt.base, gaze: "nurse" }, async () => {
      const r = await handleMicUtterance(loudSamples(320 * 30));
      assert.equal(r?.skipped, "unreliable-transcript");
      assert.equal(r?.reason, "garbled-request");
      assert.equal(exam.recorded.utterances.length, 0);
      assert.equal(exam.recorded.speaks.length, 1);
      assert.equal(exam.recorded.speaks[0].actor, "nurse");
      assert.doesNotMatch(exam.recorded.speaks[0].text, /138|over|92|titles|PAL/i);
    });
  } finally {
    await stt.close();
    await exam.close();
  }
  // The legitimate full-set vitals ask is not garbled and still routes.
  const exam2 = await startFakeExam({ gazeActor: "nurse" });
  const stt2 = await startFakeStt(["What are the latest vitals and pulse?"]);
  try {
    await withReliabilityEnv({ examBase: exam2.base, sttBase: stt2.base, gaze: "nurse" }, async () => {
      const r = await handleMicUtterance(loudSamples(320 * 30));
      assert.ok(r?.reply, `valid ask must still reply, got ${JSON.stringify(r)}`);
      assert.equal(exam2.recorded.utterances.length, 1);
      assert.equal(exam2.recorded.utterances[0].text, "What are the latest vitals and pulse?");
    });
  } finally {
    await stt2.close();
    await exam2.close();
  }
});

test("(r5) guard is mic-only: stdin garbled text still reaches the exam", async () => {
  const exam = await startFakeExam({ gazeActor: "patient" });
  const stt = await startFakeStt(["unused"]);
  try {
    await withReliabilityEnv({ examBase: exam.base, sttBase: stt.base, gaze: "patient" }, async () => {
      const r = await handleExamineeText("What are the latest titles in PAL?", { source: "stdin" });
      assert.ok(r?.reply, "stdin must not be reliability-gated");
      assert.equal(exam.recorded.utterances.length, 1);
      assert.equal(stt.recorded.calls, 0);
    });
  } finally {
    await stt.close();
    await exam.close();
  }
});

test("(r6) unreliable transcript without a valid onset actor stays silent", async () => {
  const exam = await startFakeExam({ gazeActor: "" });
  const stt = await startFakeStt(["Clinical interview."]);
  try {
    const prevExam = process.env.EXAM_DEMO_URL;
    const prevStt = process.env.STT_BASE_URL;
    const prevTail = process.env.BRIDGE_ECHO_TAIL_MS;
    process.env.EXAM_DEMO_URL = exam.base;
    process.env.STT_BASE_URL = stt.base;
    process.env.BRIDGE_ECHO_TAIL_MS = "60";
    resetVoiceStatusForTests();
    resetOnsetGazeForTests();
    resetBridgeStateForTests();
    setTranscribeForTests(null);
    setSynthesizeForTests(async () => ({ wav: makeToneWav("x"), visemes: null, engine: "test-tts" }));
    try {
      // No onset snapshot at all: no valid actor to voice a clarification.
      const r = await handleMicUtterance(loudSamples(320 * 30));
      assert.equal(r?.skipped, "unreliable-transcript");
      assert.equal(exam.recorded.utterances.length, 0);
      assert.equal(exam.recorded.speaks.length, 0);
    } finally {
      if (prevExam === undefined) delete process.env.EXAM_DEMO_URL;
      else process.env.EXAM_DEMO_URL = prevExam;
      if (prevStt === undefined) delete process.env.STT_BASE_URL;
      else process.env.STT_BASE_URL = prevStt;
      if (prevTail === undefined) delete process.env.BRIDGE_ECHO_TAIL_MS;
      else process.env.BRIDGE_ECHO_TAIL_MS = prevTail;
      resetVoiceStatusForTests();
      resetOnsetGazeForTests();
      resetBridgeStateForTests();
      setTranscribeForTests(null);
      setSynthesizeForTests(null);
      resetSpeechOutputForTests();
    }
  } finally {
    await stt.close();
    await exam.close();
  }
});

test("(r7) garbled location+severity asks clarification with scripted provenance", async () => {
  const exam = await startFakeExam({ gazeActor: "patient" });
  const stt = await startFakeStt(["Where does it hurt and how does the pressure right now?"]);
  try {
    await withReliabilityEnv({ examBase: exam.base, sttBase: stt.base, gaze: "patient" }, async () => {
      const r = await handleMicUtterance(loudSamples(320 * 30));
      assert.equal(r?.skipped, "unreliable-transcript");
      assert.equal(r?.reason, "garbled-request");
      assert.equal(r?.clarification, true);
      assert.equal(r?.reply?.source, "scripted");
      // Never guessed: no exam utterance, no LLM/scripted answer mutation.
      assert.equal(exam.recorded.utterances.length, 0);
      assert.equal(exam.recorded.speaks.length, 1);
      // Clarification carries no chart facts and explicit scripted provenance.
      assert.doesNotMatch(exam.recorded.speaks[0].text, /138|over|92|97|pressure \d|jaw|rash|lisinopril/i);
      assert.equal(exam.recorded.speaks[0].replySource, "scripted");
      assert.ok(bridgeState.suppressUntil > Date.now());
    });
  } finally {
    await stt.close();
    await exam.close();
  }
  // The legitimate combined ask still routes instead of clarifying.
  const exam2 = await startFakeExam({ gazeActor: "patient" });
  const stt2 = await startFakeStt(["Where does it hurt and how bad is the pressure?"]);
  try {
    await withReliabilityEnv({ examBase: exam2.base, sttBase: stt2.base, gaze: "patient" }, async () => {
      const r = await handleMicUtterance(loudSamples(320 * 30));
      assert.ok(r?.reply, `legitimate combined ask must reply, got ${JSON.stringify(r)}`);
      assert.equal(exam2.recorded.utterances.length, 1);
    });
  } finally {
    await stt2.close();
    await exam2.close();
  }
});

test("(r8) real applySpeak sets explicit scripted provenance, no history/chart", async () => {
  const holder = createExamHolder();
  const histBefore = getHistory(holder).length;
  const findingsBefore = holder.findings.size;
  const transcriptBefore = holder.state.transcript.length;
  // Simulate a prior LLM turn whose provenance must not persist.
  setReplySource(holder, "llm");
  assert.equal(holder.state.replySource, "llm");
  const wavBase64 = makeToneWav("Sorry, I did not catch that. Could you say it again?").toString("base64");
  const result = applySpeak(holder, {
    actor: "patient",
    text: "Sorry, I did not catch that. Could you say it again?",
    anim: "nod",
    wavBase64,
    replySource: "scripted",
  });
  assert.ok(result.ttsVersion >= 1);
  assert.equal(holder.state.replySource, "scripted");
  // Clarification mutates speaking state only: no transcript, history, or chart.
  assert.equal(getHistory(holder).length, histBefore);
  assert.equal(holder.findings.size, findingsBefore);
  assert.equal(holder.state.transcript.length, transcriptBefore);
  assert.equal(holder.state.chartVitals, "");
  assert.equal(holder.state.ecgRequested, false);
  // A normal speak with no explicit source leaves provenance untouched.
  setReplySource(holder, "llm");
  const wav2 = makeToneWav("normal reply").toString("base64");
  applySpeak(holder, { actor: "nurse", text: "normal reply", anim: "nod", wavBase64: wav2 });
  assert.equal(holder.state.replySource, "llm");
});

test("(r9) uncertain clarification speak keeps echo guard, stays speaking", async () => {
  // /hook/speak -> 500 is "uncertain" (may already be playing): the guard
  // must stay armed and the cue must stay speaking, never flip to
  // listening immediately.
  const recorded = { voiceStatus: [], speaks: [], utterances: [] };
  const server = createHttpServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, "http://localhost");
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (req.method === "GET" && url.pathname === "/health") {
      send(200, { ok: true, phase: "history", gazeActor: "patient" });
      return;
    }
    if (req.method === "POST" && url.pathname === "/hook/utterance") {
      recorded.utterances.push(JSON.parse(body || "{}"));
      send(200, { ok: true, reply: { actor: "patient", text: "Canned.", anim: "nod", source: "scripted" } });
      return;
    }
    if (req.method === "POST" && url.pathname === "/hook/speak") {
      recorded.speaks.push(JSON.parse(body || "{}"));
      send(500, { ok: false, error: "boom" });
      return;
    }
    if (req.method === "POST" && url.pathname === "/hook/voice-status") {
      recorded.voiceStatus.push(JSON.parse(body || "{}"));
      send(200, { ok: true });
      return;
    }
    send(404, { ok: false });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const examBase = `http://127.0.0.1:${server.address().port}`;
  const stt = await startFakeStt(["Clinical interview."]);
  try {
    await withReliabilityEnv({ examBase, sttBase: stt.base, gaze: "patient" }, async () => {
      const r = await handleMicUtterance(loudSamples(320 * 30));
      assert.equal(r?.skipped, "unreliable-transcript");
      assert.equal(r?.reason, "prompt-echo");
      assert.equal(r?.clarification, undefined);
      assert.equal(recorded.utterances.length, 0);
      // Guard stays armed even though delivery was uncertain.
      assert.ok(bridgeState.suppressUntil > Date.now());
      assert.equal(shouldDrainMic(), "suppressed");
      // Cue stays speaking (with the shared fallback), never listening.
      const stages = recorded.voiceStatus.map((s) => s.stage);
      assert.ok(stages.includes("speaking"), `expected speaking cue, got ${stages}`);
      assert.equal(recorded.voiceStatus[recorded.voiceStatus.length - 1].stage, "speaking");
      assert.equal(recorded.voiceStatus[recorded.voiceStatus.length - 1].actor, "patient");
    });
  } finally {
    await stt.close();
    await new Promise((r) => server.close(r));
  }
});

test("(r10) thrown synthesis returns to listening, never sticks on synthesizing", async () => {
  const exam = await startFakeExam({ gazeActor: "patient" });
  const stt = await startFakeStt(["Where is the pain?"]);
  const prevThrow = process.env.BRIDGE_SYNTH_THROW;
  process.env.BRIDGE_SYNTH_THROW = "1";
  try {
    await withReliabilityEnv({ examBase: exam.base, sttBase: stt.base, gaze: "patient" }, async () => {
      const r = await handleMicUtterance(loudSamples(320 * 30));
      assert.equal(r, null);
      assert.equal(exam.recorded.speaks.length, 0);
      assert.equal(shouldDrainMic(), null);
      const stages = exam.recorded.voiceStatus.map((s) => s.stage);
      assert.ok(stages.includes("synthesizing"), `expected synthesizing, got ${stages}`);
      assert.equal(exam.recorded.voiceStatus[exam.recorded.voiceStatus.length - 1].stage, "listening");
    });
  } finally {
    if (prevThrow === undefined) delete process.env.BRIDGE_SYNTH_THROW;
    else process.env.BRIDGE_SYNTH_THROW = prevThrow;
    await stt.close();
    await exam.close();
  }
  // Clarification synthesis throw also returns to listening silently.
  const exam2 = await startFakeExam({ gazeActor: "patient" });
  const stt2 = await startFakeStt(["Clinical interview."]);
  const prevThrow2 = process.env.BRIDGE_SYNTH_THROW;
  process.env.BRIDGE_SYNTH_THROW = "1";
  try {
    await withReliabilityEnv({ examBase: exam2.base, sttBase: stt2.base, gaze: "patient" }, async () => {
      const r = await handleMicUtterance(loudSamples(320 * 30));
      assert.equal(r?.skipped, "unreliable-transcript");
      assert.equal(exam2.recorded.speaks.length, 0);
      assert.equal(shouldDrainMic(), null);
      const stages = exam2.recorded.voiceStatus.map((s) => s.stage);
      assert.ok(stages.includes("synthesizing"));
      assert.equal(exam2.recorded.voiceStatus[exam2.recorded.voiceStatus.length - 1].stage, "listening");
    });
  } finally {
    if (prevThrow2 === undefined) delete process.env.BRIDGE_SYNTH_THROW;
    else process.env.BRIDGE_SYNTH_THROW = prevThrow2;
    await stt2.close();
    await exam2.close();
  }
});

test("(r11) shared speaking fallback re-arms on early fire, preserves mic gates", async () => {
  const exam = await startFakeExam({ gazeActor: "patient" });
  const prevExam = process.env.EXAM_DEMO_URL;
  process.env.EXAM_DEMO_URL = exam.base;
  try {
    resetVoiceStatusForTests();
    resetBridgeStateForTests();
    // Idle speaking status with a guard window in the future.
    bridgeState.suppressUntil = Date.now() + 200;
    await postVoiceStatus("speaking", "patient", "test-tts");
    assert.ok(lastVoiceStatus().key.startsWith("speaking|"));
    scheduleSpeakingFallback();
    // Still suppressed shortly after: no premature listening.
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(shouldDrainMic(), "suppressed");
    // Extend the guard to simulate an early-firing timer: the shared
    // fallback must re-arm for the remainder instead of sticking.
    bridgeState.suppressUntil = Date.now() + 300;
    // Busy turn owns the cue: fallback must never overwrite it.
    // (Covered by the helper's busy check; assert the gate directly.)
    bridgeState.busy = true;
    assert.equal(shouldDrainMic(), "busy");
    bridgeState.busy = false;
    // After the extended window plus slack, the fallback posts listening.
    await new Promise((r) => setTimeout(r, 700));
    const stages = exam.recorded.voiceStatus.map((s) => s.stage);
    assert.ok(stages.includes("speaking"));
    assert.ok(stages.includes("listening"), `expected eventual listening, got ${stages}`);
    assert.ok(SPEAKING_FALLBACK_SLACK_MS >= 0);
  } finally {
    if (prevExam === undefined) delete process.env.EXAM_DEMO_URL;
    else process.env.EXAM_DEMO_URL = prevExam;
    resetVoiceStatusForTests();
    resetBridgeStateForTests();
    await exam.close();
  }
});
