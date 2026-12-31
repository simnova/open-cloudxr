// Offline tests for the clinical exam demo: zero GPU, zero whisper,
// zero headset. Run with: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { segmentUtterances } from "../vad.mjs";
import { respond } from "../responder.mjs";
import { createExamServer } from "../server.mjs";
import {
  chatWithActor,
  replyWithFallback,
  routeActor,
  buildSystemPrompt,
  getLlmConfig,
  normalizeBaseUrl,
} from "../llm-actor.mjs";
import { computeGazeActor } from "../gaze.mjs";
import {
  OVR_VISEMES,
  VISEME_SHAPES,
  textToVisemes,
  normalizeExternalVisemes,
} from "../visemes.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");

const EXPECTED_VITALS = "About 138 over 86, pulse around 92.";
const EXPECTED_PAIN = "Pressure, 6 of 10, worse on exertion.";
const EXPECTED_BONES = [
  "hips", "spine", "chest", "neck", "head", "jaw",
  "shoulderL", "upperArmL", "lowerArmL",
  "shoulderR", "upperArmR", "lowerArmR",
];
const ANIM_NAMES = ["idle", "breathe", "nod", "cough", "point_chest", "wave"];

test("(1) VAD splits silent-loud-silent PCM16 into exactly 1 utterance", () => {
  const rate = 16000;
  const samples = new Int16Array(rate * 2); // 2 s total, starts silent
  const loudStart = Math.floor(rate * 0.5);
  const loudEnd = loudStart + rate; // 1 s of loud sine
  for (let i = loudStart; i < loudEnd; i++) {
    samples[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 12000);
  }
  const utterances = segmentUtterances(samples);
  assert.equal(utterances.length, 1, `expected 1 utterance, got ${utterances.length}`);
  // 300 ms minimum duration must hold, and the burst is ~1 s long.
  assert.ok(utterances[0].length >= rate * 0.3, "utterance shorter than 300 ms");
  assert.ok(utterances[0].length <= rate * 1.2, "utterance implausibly long");
});

test("(2) responder maps vitals and pain questions to scripted lines", () => {
  const vitals = respond("what is the blood pressure?", "history");
  assert.equal(vitals.text, EXPECTED_VITALS);
  assert.equal(vitals.anim, "point_chest");

  const pain = respond("where is the pain?", "history");
  assert.equal(pain.text, EXPECTED_PAIN);
  assert.equal(pain.anim, "nod");
});

test("(3) every anim clip has 12 bones and unit quaternions", () => {
  for (const name of ANIM_NAMES) {
    const clip = JSON.parse(readFileSync(path.join(ROOT, "public", "anims", `${name}.json`), "utf8"));
    assert.deepEqual(clip.bones, EXPECTED_BONES, `${name}: bone list mismatch`);
    assert.equal(clip.fps, 30, `${name}: fps must be 30`);
    assert.ok(Array.isArray(clip.frames) && clip.frames.length >= 2, `${name}: needs frames`);
    for (const frame of clip.frames) {
      assert.equal(frame.q.length, 12, `${name}: frame must hold 12 quats`);
      for (const q of frame.q) {
        assert.equal(q.length, 4, `${name}: quat must be [x,y,z,w]`);
        const len = Math.hypot(q[0], q[1], q[2], q[3]);
        assert.ok(Math.abs(len - 1) < 1e-3, `${name}: non-unit quat |${len} - 1| >= 1e-3`);
      }
    }
  }
});

test("(4) index.html has zero external references", () => {
  const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8").toLowerCase();
  for (const banned of ["cdn", "unpkg", "jsdelivr", "https://"]) {
    assert.ok(!html.includes(banned), `index.html must not contain "${banned}"`);
  }
});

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

async function waitFor(fn, timeoutMs = 3000) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("(5) ephemeral server: health, utterance flow, speak + TTS wav", async (t) => {
  // This test asserts the exact scripted line and animation, even when the
  // developer has a local model configured for the separate live replay.
  const key = "OPENCLINXR_LOCAL_LLAMA_BASE_URL";
  const saved = process.env[key];
  delete process.env[key];
  t.after(() => {
    if (saved !== undefined) process.env[key] = saved;
  });
  const app = createExamServer();
  const port = await app.listen(0);
  assert.ok(port > 0, "ephemeral port must be assigned");
  const base = `http://127.0.0.1:${port}`;
  try {
    // GET /health
    let resp = await fetch(`${base}/health`);
    assert.equal(resp.status, 200);
    let health = await resp.json();
    assert.equal(health.ok, true);
    assert.equal(health.phase, "intro");
    const transcriptBefore = health.transcriptLength;

    // POST /hook/utterance -> transcript grows, patient nods the pain line
    resp = await fetch(`${base}/hook/utterance`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "clinician", text: "where is the pain" }),
    });
    assert.equal(resp.status, 200);
    const utter = await resp.json();
    assert.equal(utter.ok, true);

    resp = await fetch(`${base}/health`);
    health = await resp.json();
    assert.ok(
      health.transcriptLength > transcriptBefore,
      `transcript should grow (${transcriptBefore} -> ${health.transcriptLength})`,
    );
    // 'thinking' lasts 200 ms server-side; poll briefly for the speaking line.
    await waitFor(async () => {
      const h = await (await fetch(`${base}/health`)).json();
      return h.currentAnim === "nod" && h.actorState === "speaking" ? h : null;
    });
    health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.currentAnim, "nod");
    assert.equal(health.activeLine, EXPECTED_PAIN);

    // POST /hook/speak with a synthetic WAV -> non-empty lip envelope
    resp = await fetch(`${base}/hook/speak`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: EXPECTED_PAIN,
        anim: "nod",
        wavBase64: makeTestWavBase64(),
      }),
    });
    assert.equal(resp.status, 200);
    const spoken = await resp.json();
    assert.equal(spoken.ok, true);
    assert.ok(spoken.lipAmps > 0, "lipAmps must be non-empty");
    assert.ok(spoken.ttsVersion >= 1, "ttsVersion must increment");

    // GET /tts/current.wav serves the stored audio
    resp = await fetch(`${base}/tts/current.wav`);
    assert.equal(resp.status, 200);
    assert.match(resp.headers.get("content-type") || "", /audio\/wav/);
    const wavBytes = Buffer.from(await resp.arrayBuffer());
    assert.equal(wavBytes.toString("ascii", 0, 4), "RIFF");

    // Static page + vendored client are served from the same port
    resp = await fetch(`${base}/`);
    assert.equal(resp.status, 200);
    assert.match(resp.headers.get("content-type") || "", /text\/html/);
  } finally {
    await app.close();
  }
});

// ------------------------------------------------------- llm-actor (offline)

const LLM_REPLY =
  "<think>hidden reasoning: possible NSTEMI, never say this out loud</think>" +
  "Pressure 6 of 10, worse on exertion, and it radiates to my jaw. [anim:point_chest]";

// Mock OpenAI-compatible SSE server: captures the request, then streams
// the reply in small chunks with delays so TTFT/tok-per-sec are measurable.
async function startMockLlmServer(chunks, { chunkDelayMs = 25 } = {}) {
  const captured = { requests: [] };
  const server = createHttpServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    captured.requests.push({ url: req.url, body: body ? JSON.parse(body) : null });
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    for (const piece of chunks) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      await new Promise((r) => setTimeout(r, chunkDelayMs));
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    captured,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const LLM_CHUNKS = [
  "<think>hidden reasoning: possible NSTEMI, ",
  "never say this out loud</think>Pressure 6 of 10, ",
  "worse on exertion, and it radiates ",
  "to my jaw. [anim:point_chest]",
];

test("(6) llm-actor payload: thinking off in body + hidden-truth guardrail prompt", async () => {
  const mock = await startMockLlmServer(LLM_CHUNKS);
  try {
    const env = {
      OPENCLINXR_LOCAL_LLAMA_BASE_URL: mock.base, // no /v1 suffix: must normalize
      OPENCLINXR_LOCAL_LLAMA_MODEL: "qwen3-8b",
    };
    const result = await chatWithActor({
      text: "does the chest pain radiate?",
      phase: "history",
      env,
    });
    assert.ok(result, "chatWithActor should succeed against the mock SSE server");
    assert.equal(mock.captured.requests.length, 1);
    const { url, body } = mock.captured.requests[0];
    assert.equal(url, "/v1/chat/completions");
    assert.equal(body.model, "qwen3-8b");
    assert.equal(body.stream, true);
    assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
    const system = body.messages.find((m) => m.role === "system")?.content || "";
    assert.match(system, /NEVER reveal/);
    assert.match(system, /HIDDEN GROUND TRUTH/);
    assert.match(system, /possible NSTEMI/);
    const user = body.messages.find((m) => m.role === "user")?.content || "";
    assert.match(user, /\/no_think/);

    // Nurse prompt carries chart vitals + asks-only guardrail.
    await chatWithActor({ text: "nurse, what is the blood pressure and ECG?", phase: "history", env });
    const nurseSystem =
      mock.captured.requests[1].body.messages.find((m) => m.role === "system")?.content || "";
    assert.match(nurseSystem, /138\/86/);
    assert.match(nurseSystem, /ECG/);
    assert.match(nurseSystem, /NEVER reveal/);
    assert.match(buildSystemPrompt("patient"), /penicillin/);
  } finally {
    await mock.close();
  }
});

test("(7) llm-actor strips <think> blocks and computes TTFT + tok/s", async () => {
  const mock = await startMockLlmServer(LLM_CHUNKS, { chunkDelayMs: 30 });
  try {
    const result = await chatWithActor({
      text: "does the chest pain radiate?",
      phase: "history",
      env: {
        OPENCLINXR_LOCAL_LLAMA_BASE_URL: `${mock.base}/v1`,
        OPENCLINXR_LOCAL_LLAMA_MODEL: "qwen3-8b",
      },
    });
    assert.ok(result);
    assert.equal(result.actor, "patient");
    assert.ok(!result.text.includes("<think>"), "think tags must be stripped");
    assert.ok(!result.text.includes("hidden reasoning"), "think content must be stripped");
    assert.ok(!result.text.includes("NSTEMI"), "hidden diagnosis must not leak into speech");
    assert.equal(result.text, "Pressure 6 of 10, worse on exertion, and it radiates to my jaw.");
    assert.equal(result.anim, "point_chest");
    assert.equal(result.provider, "local-llama");
    assert.equal(result.model, "qwen3-8b");
    assert.ok(Number.isFinite(result.ttftMs) && result.ttftMs >= 0, `ttftMs=${result.ttftMs}`);
    assert.ok(result.completionTokens >= LLM_CHUNKS.length, `tokens=${result.completionTokens}`);
    // 4 chunks at 30 ms spacing => decode tok/s roughly 4 / 0.09s ~ 44 tok/s.
    assert.ok(result.tokPerSec > 1 && result.tokPerSec < 1000, `tokPerSec=${result.tokPerSec}`);
  } finally {
    await mock.close();
  }
});

test("(8) routeActor: nurse for vitals/ECG, patient for symptoms", () => {
  assert.equal(routeActor("nurse, what is the blood pressure and ECG?", "history"), "nurse");
  assert.equal(routeActor("does the chest pain radiate?", "history"), "patient");
  assert.equal(routeActor("what are the vitals?", "intro"), "nurse");
  assert.equal(routeActor("what medication do you take?", "history"), "patient");
});

test("(9) multi-humanoid ExamRoom: activeActor, per-actor state/anim, lastLlmStats", async () => {
  const savedBase = process.env.OPENCLINXR_LOCAL_LLAMA_BASE_URL;
  const savedModel = process.env.OPENCLINXR_LOCAL_LLAMA_MODEL;
  delete process.env.OPENCLINXR_LOCAL_LLAMA_BASE_URL;
  delete process.env.OPENCLINXR_LOCAL_LLAMA_MODEL;
  const app = createExamServer();
  const port = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    // Nurse speaks via /hook/speak with LLM latency stats.
    let resp = await fetch(`${base}/hook/speak`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        actor: "nurse",
        text: "Blood pressure 138 over 86.",
        anim: "point_chest",
        wavBase64: makeTestWavBase64(2),
        ttftMs: 123,
        tokPerSec: 42.5,
      }),
    });
    assert.equal(resp.status, 200);
    const spoken = await resp.json();
    assert.equal(spoken.actor, "nurse");
    assert.equal(spoken.activeActor, "nurse");

    let health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.activeActor, "nurse");
    assert.equal(health.nurseState, "speaking");
    assert.equal(health.nurseAnim, "point_chest");
    assert.equal(health.patientState, "idle");
    assert.equal(health.lastLlmStats.ttftMs, 123);
    assert.equal(health.lastLlmStats.tokPerSec, 42.5);
    assert.equal(health.lastLlmStats.provider, "local-llama");
    // Colyseus ExamState mirrors the same fields.
    assert.equal(app.state.activeActor, "nurse");
    assert.equal(app.state.nurseAnim, "point_chest");
    assert.equal(app.state.lastLlmStats.ttftMs, 123);
    assert.equal(app.state.lastLlmStats.tokPerSec, 42.5);

    // Examinee-speaks ingress: pain question routes back to the patient.
    resp = await fetch(`${base}/hook/utterance`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "examinee", text: "does the chest pain radiate?" }),
    });
    assert.equal(resp.status, 200);
    const utter = await resp.json();
    assert.equal(utter.reply.actor, "patient");
    assert.equal(utter.reply.text, "It goes to my left jaw.");
    await waitFor(async () => {
      const h = await (await fetch(`${base}/health`)).json();
      return h.activeActor === "patient" && h.patientState === "speaking" ? h : null;
    });
    health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.activeActor, "patient");
    assert.equal(health.patientAnim, "nod");
    assert.equal(health.currentAnim, "nod");
    assert.equal(health.activeLine, "It goes to my left jaw.");

    // Browser-originated utterance queued a pending-TTS job for the bridge.
    resp = await fetch(`${base}/hook/pending-tts`);
    const pending = await resp.json();
    assert.equal(pending.jobs.length, 1);
    assert.equal(pending.jobs[0].actor, "patient");
  } finally {
    await app.close();
    if (savedBase !== undefined) process.env.OPENCLINXR_LOCAL_LLAMA_BASE_URL = savedBase;
    if (savedModel !== undefined) process.env.OPENCLINXR_LOCAL_LLAMA_MODEL = savedModel;
  }
});

test("(10) llm-actor falls back to scripted responder when endpoint unreachable", async () => {
  assert.equal(getLlmConfig({}).configured, false);
  assert.equal(getLlmConfig({}).url, "");
  assert.equal(
    normalizeBaseUrl("http://127.0.0.1:8081"),
    "http://127.0.0.1:8081/v1/chat/completions",
  );
  assert.equal(
    normalizeBaseUrl("http://127.0.0.1:8081/v1"),
    "http://127.0.0.1:8081/v1/chat/completions",
  );
  assert.equal(
    normalizeBaseUrl("http://127.0.0.1:8081/v1/chat/completions"),
    "http://127.0.0.1:8081/v1/chat/completions",
  );

  const reply = await replyWithFallback({
    text: "where is the pain?",
    phase: "history",
    env: {
      // Port 1 refuses instantly: unreachable local-llama endpoint.
      OPENCLINXR_LOCAL_LLAMA_BASE_URL: "http://127.0.0.1:1",
      OPENCLINXR_LOCAL_LLAMA_MODEL: "qwen3-8b",
    },
    timeoutMs: 3000,
  });
  assert.equal(reply.source, "scripted");
  assert.equal(reply.actor, "patient");
  assert.equal(reply.text, EXPECTED_PAIN);
  assert.equal(reply.llmStats, null);

  // Unconfigured (no base URL) also falls back cleanly, routed to nurse.
  const nurseReply = await replyWithFallback({
    text: "nurse, what is the blood pressure?",
    phase: "history",
    env: {},
  });
  assert.equal(nurseReply.source, "scripted");
  assert.equal(nurseReply.actor, "nurse");
  assert.match(nurseReply.text, /138 over 86/);
});

test("(11) computeGazeActor: patient / nurse / away", () => {
  const headPos = [0, 1.6, 2];
  const patient = [-0.45, 1.45, -0.5];
  const nurse = [0.85, 1.6, -0.5];
  const dirTo = (to) => {
    const d = [to[0] - headPos[0], to[1] - headPos[1], to[2] - headPos[2]];
    const l = Math.hypot(...d);
    return d.map((v) => v / l);
  };
  const actors = { patient, nurse };
  assert.equal(computeGazeActor(headPos, dirTo(patient), actors), "patient");
  assert.equal(computeGazeActor(headPos, dirTo(nurse), actors), "nurse");
  // Looking away (backwards): neither actor is inside the cone.
  assert.equal(computeGazeActor(headPos, [0, 0, 1], actors), null);
  // {x,y,z} object positions and an un-normalized forward also work.
  assert.equal(
    computeGazeActor(headPos, [0, 0, -5], {
      patient: { x: patient[0], y: patient[1], z: patient[2] },
      nurse: { x: nurse[0], y: nurse[1], z: nurse[2] },
    }),
    "patient",
  );
  // A tighter cone can exclude a merely-nearby actor.
  assert.equal(computeGazeActor(headPos, dirTo(patient), actors, { minDot: 1.1 }), null);
});

test("(12) routeActor with gazeActor resolves ambiguous follow-ups", () => {
  const ambiguous = "how long has that been going on?";
  assert.equal(routeActor(ambiguous, "history", { gazeActor: "nurse" }), "nurse");
  assert.equal(routeActor(ambiguous, "history", { gazeActor: "patient" }), "patient");
  assert.equal(routeActor("can you check that?", "history", { gazeActor: "nurse" }), "nurse");
  // Explicit name still overrides gaze.
  assert.equal(routeActor("nurse, how long has that been going on?", "history", { gazeActor: "patient" }), "nurse");
  assert.equal(routeActor("patient, how long has that been going on?", "history", { gazeActor: "nurse" }), "patient");
  // Strong clinical domain still overrides gaze.
  assert.equal(routeActor("what is the blood pressure?", "history", { gazeActor: "patient" }), "nurse");
  assert.equal(routeActor("where is the chest pain?", "history", { gazeActor: "nurse" }), "patient");
  // Last-actor stickiness, then the vitals-phase default.
  assert.equal(routeActor("can you check that?", "history", { lastActor: "nurse" }), "nurse");
  assert.equal(routeActor("can you check that?", "vitals", {}), "nurse");
  assert.equal(routeActor("can you check that?", "history", {}), "patient");
});

test("(13) textToVisemes: timing, codes, silent-RMS snap, external normalize", () => {
  for (const code of OVR_VISEMES) {
    const s = VISEME_SHAPES[code];
    assert.ok(s, `missing shape for ${code}`);
    for (const k of ["open", "wide", "round"]) {
      assert.ok(s[k] >= 0 && s[k] <= 1, `${code}.${k} out of range`);
    }
  }
  assert.equal(VISEME_SHAPES.sil.open, 0);

  const DUR = 2;
  const track = textToVisemes("She thinks the fish swam past the baby.", DUR);
  assert.ok(track.length > 10, "expected a non-trivial track");
  assert.equal(track[0].t, 0);
  let prev = -Infinity;
  for (const kf of track) {
    assert.ok(kf.t >= prev, `timestamps must be monotonic (${kf.t} after ${prev})`);
    assert.ok(kf.t >= 0 && kf.t <= DUR, `t=${kf.t} outside [0, ${DUR}]`);
    assert.ok(OVR_VISEMES.includes(kf.v), `invalid viseme code ${kf.v}`);
    assert.ok(kf.open >= 0 && kf.open <= 1 && kf.wide >= 0 && kf.wide <= 1 && kf.round >= 0 && kf.round <= 1);
    prev = kf.t;
  }
  const codes = track.map((k) => k.v);
  assert.ok(codes.includes("TH"), "th digraph should map to TH");
  assert.ok(codes.includes("CH"), "sh digraph should map to CH");
  assert.ok(codes.includes("PP"), "b/p/m letters should map to PP");

  // Silent RMS envelope: every keyframe snaps to sil with open 0.
  const silent = textToVisemes("hello world", 1.5, Array(45).fill(0));
  assert.ok(silent.length > 0);
  assert.ok(silent.every((k) => k.v === "sil" && k.open === 0), "silent regions must snap to sil");

  // Mixed envelope: early (silent) region is sil, loud region opens fully.
  const mixedAmps = [...Array(15).fill(0), ...Array(45).fill(1)];
  const mixed = textToVisemes("aa aa aa aa aa aa", 2, mixedAmps);
  assert.equal(mixed[0].v, "sil");
  const loud = mixed.find((k) => k.v === "aa");
  assert.ok(loud, "loud region should keep its vowel viseme");
  assert.equal(loud.open, VISEME_SHAPES.aa.open);

  // External phonemes (speech.cpp/Rhubarb/Piper style) validate/clamp.
  const ext = normalizeExternalVisemes([
    { t: 0.4, v: "aa" },
    { t: 0.1, v: "p", open: 2, wide: -0.5, round: 0.3 },
    { t: -1, v: "sil" },
    { t: "bad", v: "aa" },
    null,
  ]);
  assert.equal(ext.length, 3);
  assert.deepEqual(ext[0], { t: 0, v: "sil", open: 0, wide: 0, round: 0 });
  assert.deepEqual(ext[1], { t: 0.1, v: "PP", open: 1, wide: 0, round: 0.3 });
  assert.equal(ext[2].v, "aa");
  assert.equal(ext[2].open, VISEME_SHAPES.aa.open);
  assert.deepEqual(normalizeExternalVisemes("nope"), []);
});

test("(14) Server E2E: /tts/visemes.json auto + explicit, gaze utterance routing", async () => {
  const savedBase = process.env.OPENCLINXR_LOCAL_LLAMA_BASE_URL;
  const savedModel = process.env.OPENCLINXR_LOCAL_LLAMA_MODEL;
  delete process.env.OPENCLINXR_LOCAL_LLAMA_BASE_URL;
  delete process.env.OPENCLINXR_LOCAL_LLAMA_MODEL;
  const app = createExamServer();
  const port = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    // No speak yet -> no viseme track.
    let resp = await fetch(`${base}/tts/visemes.json`);
    assert.equal(resp.status, 404);

    // Auto-generated from text + WAV RMS when visemes are omitted.
    resp = await fetch(`${base}/hook/speak`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: "Pressure, six of ten, worse on exertion.",
        anim: "nod",
        wavBase64: makeTestWavBase64(1),
      }),
    });
    assert.equal(resp.status, 200);
    const spoken = await resp.json();
    assert.ok(spoken.ttsVersion >= 1);

    resp = await fetch(`${base}/tts/visemes.json?v=${spoken.ttsVersion}`);
    assert.equal(resp.status, 200);
    assert.match(resp.headers.get("cache-control") || "", /no-store/);
    let track = await resp.json();
    assert.equal(track.ttsVersion, spoken.ttsVersion);
    assert.equal(track.actor, "patient");
    assert.ok(track.durationSec > 0.9 && track.durationSec < 1.1, `durationSec=${track.durationSec}`);
    assert.ok(Array.isArray(track.visemes) && track.visemes.length > 0, "auto visemes must be non-empty");
    for (const kf of track.visemes) {
      assert.ok(OVR_VISEMES.includes(kf.v), `invalid auto viseme ${kf.v}`);
      assert.ok(kf.t >= 0 && kf.t <= track.durationSec + 1e-9);
    }

    // Explicit external visemes are preserved verbatim.
    const explicit = [
      { t: 0, v: "aa", open: 0.9, wide: 0.2, round: 0.1 },
      { t: 0.25, v: "PP", open: 0.05, wide: 0.3, round: 0 },
    ];
    resp = await fetch(`${base}/hook/speak`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        actor: "nurse",
        text: "His blood pressure is about 138 over 86.",
        anim: "point_chest",
        wavBase64: makeTestWavBase64(1),
        visemes: explicit,
      }),
    });
    assert.equal(resp.status, 200);
    const spoken2 = await resp.json();
    resp = await fetch(`${base}/tts/visemes.json?v=${spoken2.ttsVersion}`);
    assert.equal(resp.status, 200);
    track = await resp.json();
    assert.equal(track.ttsVersion, spoken2.ttsVersion);
    assert.equal(track.actor, "nurse");
    assert.deepEqual(track.visemes, explicit);

    // Ambiguous follow-up + gazeActor routes to the gazed-at actor.
    resp = await fetch(`${base}/hook/utterance`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "examinee",
        text: "how long has that been going on?",
        gazeActor: "nurse",
      }),
    });
    assert.equal(resp.status, 200);
    const utter = await resp.json();
    assert.equal(utter.reply.actor, "nurse");
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.gazeActor, "nurse");
  } finally {
    await app.close();
    if (savedBase !== undefined) process.env.OPENCLINXR_LOCAL_LLAMA_BASE_URL = savedBase;
    if (savedModel !== undefined) process.env.OPENCLINXR_LOCAL_LLAMA_MODEL = savedModel;
  }
});
