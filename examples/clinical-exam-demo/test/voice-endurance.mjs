#!/usr/bin/env node
// Headless local soak harness for the clinical-exam demo voice path.
// NOT a *.test.mjs file: `npm test` never picks this up. Run manually:
//
//   node test/voice-endurance.mjs --duration-hours 8 --interval-sec 6 \
//     --max-questions 200 --silence-every 5 --retries 2 \
//     --out /tmp/voice-endurance.ndjson
//
// What it does (all loopback, all ephemeral ports, no device access):
//   1. Starts an isolated exam server in-process (createExamServer, 127.0.0.1:0).
//   2. Starts isolated mocks ONLY for unconfigured pieces: an armable mock
//      STT HTTP service (consume-once canned text per trial) and an
//      actor-aware mock OpenAI-compatible LLM SSE service (both 127.0.0.1:0).
//      Anything configured via env is used live and probed; a configured-but-
//      unreachable STT/LLM endpoint is an explicit failure, never silently
//      mocked. TTS falls back through the normal bridge chain (say/tone).
//   3. Pre-records short clinician questions with macOS `say` (sine-burst
//      fallback), resampled to mono PCM16LE 16 kHz.
//   4. Serves them through a scripted synthetic mic HTTP server (127.0.0.1:0,
//      `/api/mic/stream?rate=16000`) as real paced PCM chunks with idle
//      silence between trials and occasional silence/noise-only probes.
//   5. Spawns the real voice-bridge.mjs as a child process in mic mode,
//      pointed at the synthetic mic + isolated exam server.
//   6. Holds ONE Colyseus room for the whole shift. Per speech trial the
//      driver gazes at the expected actor (alternating patient/nurse), pushes
//      the fixture, waits for speech onset, then looks away and switches gaze
//      mid-flight to prove the reply stays locked to the onset target.
//   7. Verifies per trial: exact onset-actor lock (no re-routing), exactly one
//      ttsVersion bump + one examinee/reply transcript turn (no double
//      routing), exactly one LLM request when mocked, replySource llm vs
//      scripted accounting, and /tts/visemes.json validity + a new non-empty
//      WAV. Silence/noise probes must produce zero transcript/TTS/LLM growth.
//   8. Appends exactly ONE NDJSON record per line to --out (config, trial,
//      silence, summary). Never logs transcript text or secrets: only
//      chars/words, stages, ports, and timings.
//
// Bounds: --duration-hours (default 8) and/or --max-questions stop the run;
// --interval-sec idles between trials; --retries bounds onset re-pushes per
// trial (a reply miss after a confirmed onset is recorded, never re-pushed,
// so one question can never double-speak); SIGINT/SIGTERM stops gracefully
// after the current trial and still writes the summary line.
//
// Env (read, never printed):
//   STT_BASE_URL, OPENCLINXR_LOCAL_LLAMA_BASE_URL,
//   OPENCLINXR_LOCAL_LLAMA_MODEL (or LOCAL_LLM_MODEL), SPEECH_LOCAL_URL,
//   VOICE_ENDURANCE_OUT (fallback for --out), BRIDGE_ECHO_TAIL_MS.
import { createServer as createHttpServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@colyseus/sdk";
import { createExamServer } from "../server.mjs";
import { OVR_VISEMES } from "../visemes.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEMO_ROOT = path.join(HERE, "..");
const SAY_BIN = "/usr/bin/say";
const RESERVED_PORTS = new Set([2567, 8080, 8081, 8766, 18792]);

// Short ambiguous questions: gaze alone decides the addressee, which is
// exactly what the onset-lock check needs to prove each trial.
const QUESTIONS = [
  "How long has that been going on?",
  "Can you check that for me?",
  "What brings you in today?",
  "Is it still bothering you?",
];
const SILENCE_PROBE_SEC = 2;
const SILENCE_SETTLE_MS = 5000;
const LEAD_SILENCE_SEC = 0.6;
const TAIL_SILENCE_SEC = 1.2;
const MIC_CHUNK_BYTES = 640; // 20 ms @ 16 kHz mono 16-bit
const MIC_TICK_MS = 20;
const NOISE_RMS_TARGET = 0.005; // well under the VAD 0.02 onset threshold

// ------------------------------------------------------------------ CLI

function parseArgs(argv) {
  const out = {
    durationHours: 8,
    durationSec: null,
    intervalSec: 6,
    maxQuestions: Infinity,
    silenceEvery: 5,
    outPath: process.env.VOICE_ENDURANCE_OUT || "",
    retries: 2,
    onsetTimeoutMs: 60000,
    replyTimeoutMs: 90000,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    const num = (v) => (v === undefined ? NaN : Number(v));
    if (a === "--duration-hours") { out.durationHours = num(next); i++; }
    else if (a === "--duration-sec") { out.durationSec = num(next); i++; }
    else if (a === "--interval-sec") { out.intervalSec = num(next); i++; }
    else if (a === "--max-questions" || a === "--count") {
      out.maxQuestions = next === "inf" ? Infinity : num(next); i++;
    }
    else if (a === "--silence-every") { out.silenceEvery = num(next); i++; }
    else if (a === "--out") { out.outPath = String(next || ""); i++; }
    else if (a === "--retries") { out.retries = Math.max(0, Math.floor(num(next))); i++; }
    else if (a === "--onset-timeout-ms") { out.onsetTimeoutMs = num(next); i++; }
    else if (a === "--reply-timeout-ms") { out.replyTimeoutMs = num(next); i++; }
    else if (a === "--help" || a === "-h") { out.help = true; }
    else throw new Error(`unknown arg: ${a}`);
  }
  if (!out.outPath) {
    out.outPath = path.join(
      os.tmpdir(),
      `voice-endurance-${new Date().toISOString().replace(/[:.]/g, "-")}.ndjson`,
    );
  }
  return out;
}

function usage() {
  return [
    "usage: node test/voice-endurance.mjs [options]",
    "  --duration-hours H   stop after H hours (default 8)",
    "  --duration-sec S     stop after S seconds (overrides hours; for tests)",
    "  --interval-sec S     idle gap between trials (default 6)",
    "  --max-questions N    stop after N speech trials (default: duration only)",
    "  --silence-every N    silence/noise probe every Nth trial (default 5, 0=off)",
    "  --out PATH           single NDJSON output path (or VOICE_ENDURANCE_OUT)",
    "  --retries N          bounded onset re-pushes per trial (default 2)",
    "  --onset-timeout-ms M per-attempt onset wait (default 60000)",
    "  --reply-timeout-ms M reply wait after onset (default 90000)",
  ].join("\n");
}

// ------------------------------------------------------------------ helpers

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class StoppedError extends Error {
  constructor() { super("stopped"); this.code = "STOPPED"; }
}

async function waitFor(fn, { timeoutMs = 30000, intervalMs = 150, label = "condition", stopFlag } = {}) {
  const start = Date.now();
  for (;;) {
    if (stopFlag?.stopped) throw new StoppedError();
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) {
      const err = new Error(`timed out waiting for ${label}`);
      err.code = "WAIT_TIMEOUT";
      throw err;
    }
    await sleep(intervalMs);
  }
}

async function getJson(url, timeoutMs = 5000) {
  const resp = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!resp.ok) {
    const err = new Error(`GET ${url.split("?")[0]} -> HTTP ${resp.status}`);
    err.code = `HTTP_${resp.status}`;
    throw err;
  }
  return resp.json();
}

async function getBytes(url, timeoutMs = 10000) {
  const resp = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!resp.ok) {
    const err = new Error(`GET ${url.split("?")[0]} -> HTTP ${resp.status}`);
    err.code = `HTTP_${resp.status}`;
    throw err;
  }
  return { contentType: resp.headers.get("content-type") || "", bytes: Buffer.from(await resp.arrayBuffer()) };
}

async function isReachable(base, timeoutMs = 5000) {
  try {
    await fetch(String(base).replace(/\/+$/, ""), { signal: AbortSignal.timeout(timeoutMs) });
    return true;
  } catch (err) {
    if (String(err?.name) === "TimeoutError" || String(err?.cause?.code) === "ECONNREFUSED") return false;
    return true;
  }
}

function checkEphemeral(port, label) {
  if (RESERVED_PORTS.has(port)) {
    throw new Error(`[voice-endurance] FAIL: ${label} bound reserved port ${port} (loopback isolation violated)`);
  }
}

function parseWavInfo(buf) {
  const fallback = { sampleRate: 0, channels: 0, dataLength: 0 };
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF") return fallback;
  if (buf.toString("ascii", 8, 12) !== "WAVE") return fallback;
  let sampleRate = 0; let channels = 0; let dataLength = 0; let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === "fmt " && body + 16 <= buf.length) {
      channels = buf.readUInt16LE(body + 2);
      sampleRate = buf.readUInt32LE(body + 4);
    } else if (id === "data") {
      dataLength = Math.min(size, buf.length - body);
      break;
    }
    off = body + size + (size % 2);
  }
  return { sampleRate, channels, dataLength };
}

function wavPcm16Mono(buf) {
  const w = parseWavInfo(buf);
  if (!w.sampleRate || !w.dataLength) return null;
  const frames = Math.floor(w.dataLength / (2 * Math.max(1, w.channels)));
  const mono = new Int16Array(frames);
  const dataOff = buf.length - w.dataLength;
  for (let i = 0; i < frames; i++) {
    if (w.channels === 1) mono[i] = buf.readInt16LE(dataOff + i * 2);
    else mono[i] = Math.round((buf.readInt16LE(dataOff + i * 4) + buf.readInt16LE(dataOff + i * 4 + 2)) / 2);
  }
  return { samples: mono, sampleRate: w.sampleRate };
}

function resample16k(samples, fromRate) {
  if (fromRate === 16000) return Int16Array.from(samples);
  const ratio = fromRate / 16000;
  const n = Math.floor(samples.length / ratio);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const src = i * ratio;
    const i0 = Math.floor(src);
    const frac = src - i0;
    const a = samples[i0] || 0;
    const b = samples[i0 + 1] ?? a;
    out[i] = Math.round(a + (b - a) * frac);
  }
  return out;
}

function sineBurst(seconds = 1.4, freq = 440) {
  const rate = 16000;
  const n = Math.floor(rate * seconds);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const env = Math.min(1, i / (rate * 0.05), (n - i) / (rate * 0.05));
    out[i] = Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 14000 * Math.max(0, env));
  }
  return out;
}

// Pre-recorded `say` fixture per question text (sine fallback per
// question so every trial still streams real PCM through VAD/STT).
function buildFixturePcm16(text, warnings) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "endurance-fixture-"));
  try {
    if (process.platform === "darwin" && existsSync(SAY_BIN)) {
      const out = path.join(dir, "say.wav");
      const r = spawnSync(SAY_BIN, ["-o", out, "--data-format=LEI16@22050", text], { timeout: 30000 });
      if (r.status === 0 && existsSync(out)) {
        const pcm = wavPcm16Mono(readFileSync(out));
        if (pcm && pcm.samples.length > pcm.sampleRate * 0.3) {
          return resample16k(pcm.samples, pcm.sampleRate);
        }
        warnings.push("say fixture unusable; using sine fallback");
      } else {
        warnings.push("say fixture failed; using sine fallback");
      }
    } else {
      warnings.push("say unavailable; using sine fallback");
    }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  return sineBurst();
}

function listenLoopback(server) {
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      resolve({
        port,
        base: `http://127.0.0.1:${port}`,
        async close() {
          server.closeAllConnections?.();
          await new Promise((r) => server.close(r));
        },
      });
    });
  });
}

// ------------------------------------------------------------ mock services

// Armable mock STT: the driver arms one canned question before pushing
// audio; the mock returns it exactly once, then empty transcripts until
// re-armed, so stray VAD segments can never fabricate a second turn.
function startMockStt() {
  const state = { armed: "", delayMs: 250, requests: 0 };
  const server = createHttpServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    const url = new URL(req.url || "/", "http://localhost");
    if (req.method === "POST" && url.pathname.endsWith("/audio/transcriptions")) {
      state.requests++;
      await sleep(state.delayMs);
      const text = state.armed;
      state.armed = "";
      const body = JSON.stringify({ text });
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": body.length });
      res.end(body);
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  return listenLoopback(server).then((h) => ({ ...h, state }));
}

// Actor-aware mock LLM: picks a validation-clean in-character reply from the
// request's system prompt (Maria Alvarez -> nurse, else patient) and streams
// it as SSE so TTFT/tok-per-sec stay measurable. Counts requests per trial.
function startMockLlm() {
  const state = { requests: 0, lastModel: "" };
  const server = createHttpServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url || "/", "http://localhost");
    if (req.method === "POST" && url.pathname.endsWith("/chat/completions")) {
      state.requests++;
      let isNurse = false;
      try {
        const parsed = JSON.parse(body);
        state.lastModel = parsed?.model || "";
        const sys = (parsed?.messages || []).find((m) => m?.role === "system")?.content || "";
        isNurse = /Maria Alvarez/.test(sys);
      } catch { /* keep defaults */ }
      const replyText = isNurse
        ? "He has chest pressure since yesterday afternoon; he can describe the details best. [anim:nod]"
        : "I feel pressure in my chest since yesterday afternoon. [anim:nod]";
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      const mid = Math.floor(replyText.length / 2);
      for (const piece of [replyText.slice(0, mid), replyText.slice(mid)]) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
        await sleep(25);
      }
      res.end("data: [DONE]\n\n");
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  return listenLoopback(server).then((h) => ({ ...h, state }));
}

// Scripted synthetic mic: one long-lived PCM16LE stream; the driver queues
// fixtures / silence / noise and every connection drains the same FIFO in
// small timed chunks, so VAD onset/offset behaves like a real speaker
// across idle gaps and reconnects.
function startScriptedMic() {
  let pending = Buffer.alloc(0);
  const silenceChunk = Buffer.alloc(MIC_CHUNK_BYTES, 0);
  const api = {
    pushBytes(buf) { if (buf?.length) pending = Buffer.concat([pending, buf]); },
    pushSilence(sec) {
      api.pushBytes(Buffer.alloc(Math.max(1, Math.round(16000 * sec)) * 2, 0));
    },
    pushNoise(sec, rms = NOISE_RMS_TARGET) {
      const n = Math.max(1, Math.round(16000 * sec));
      const amp = Math.round(rms * 32768 * Math.SQRT2);
      const buf = Buffer.alloc(n * 2);
      for (let i = 0; i < n; i++) {
        buf.writeInt16LE(Math.round((Math.random() * 2 - 1) * amp), i * 2);
      }
      api.pushBytes(buf);
    },
    pushFixture(fixture16k) {
      const speech = Buffer.alloc(fixture16k.length * 2);
      for (let i = 0; i < fixture16k.length; i++) speech.writeInt16LE(fixture16k[i], i * 2);
      api.pushSilence(LEAD_SILENCE_SEC);
      api.pushBytes(speech);
      api.pushSilence(TAIL_SILENCE_SEC);
    },
  };
  const sockets = new Set();
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    if (req.method !== "GET" || !url.pathname.startsWith("/api/mic/stream")) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "audio/L16", "Cache-Control": "no-store" });
    const timer = setInterval(() => {
      if (res.destroyed) { clearInterval(timer); return; }
      if (pending.length > 0) {
        const end = Math.min(MIC_CHUNK_BYTES, pending.length);
        res.write(pending.subarray(0, end));
        pending = pending.subarray(end);
      } else {
        res.write(silenceChunk);
      }
    }, MIC_TICK_MS);
    timer.unref?.();
    req.socket.on("close", () => clearInterval(timer));
    sockets.add(res);
    res.on("close", () => { clearInterval(timer); sockets.delete(res); });
  });
  return listenLoopback(server).then((h) => ({
    ...h,
    ...api,
    async close() {
      for (const res of sockets) { try { res.destroy(); } catch { /* gone */ } }
      await h.close();
    },
  }));
}

// --------------------------------------------------------------------- main

async function main() {
  const cfg = parseArgs(process.argv.slice(2));
  if (cfg.help) {
    console.log(usage());
    return 0;
  }
  if (!Number.isFinite(cfg.durationHours) && cfg.durationSec === null) {
    throw new Error("[voice-endurance] FAIL: --duration-hours must be a number");
  }
  const durationMs = cfg.durationSec !== null && Number.isFinite(cfg.durationSec)
    ? cfg.durationSec * 1000
    : cfg.durationHours * 3600 * 1000;

  const t0 = Date.now();
  const stopFlag = { stopped: false };
  const onStop = () => { stopFlag.stopped = true; };
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);

  const emit = (obj) => {
    appendFileSync(cfg.outPath, `${JSON.stringify(obj)}\n`);
  };

  const savedEnv = { ...process.env };
  let exam = null; let mic = null; let mockStt = null; let mockLlm = null;
  let bridge = null; let client = null; let room = null;
  let bridgeSawTranscription = false;
  const llmReqAt = () => (mockLlm ? mockLlm.state.requests : null);
  let speechTrials = 0;
  let passed = 0;
  let failed = 0;
  let llmReplies = 0;
  let scriptedReplies = 0;
  let silenceTrials = 0;
  let silencePassed = 0;
  try {
    const cfgStt = (process.env.STT_BASE_URL || "").trim();
    const cfgLlmBase = (process.env.OPENCLINXR_LOCAL_LLAMA_BASE_URL || "").trim();
    const cfgLlmModel = process.env.OPENCLINXR_LOCAL_LLAMA_MODEL || process.env.LOCAL_LLM_MODEL || "qwen3-8b";
    const cfgTts = (process.env.SPEECH_LOCAL_URL || "").trim();
    const warnings = [];

    if (cfgStt && !(await isReachable(cfgStt))) {
      throw new Error("[voice-endurance] FAIL: STT_BASE_URL is configured but unreachable (start stt-local.py or unset for the isolated mock)");
    }
    if (cfgLlmBase && !(await isReachable(cfgLlmBase))) {
      throw new Error("[voice-endurance] FAIL: OPENCLINXR_LOCAL_LLAMA_BASE_URL is configured but unreachable (start llama-server/mlx-lm or unset for the isolated mock)");
    }
    if (cfgTts && !(await isReachable(`${cfgTts.replace(/\/+$/, "")}/health`))) {
      warnings.push("SPEECH_LOCAL_URL configured but /health unreachable; continuing with say/tone fallback");
    }

    let sttBase = cfgStt;
    if (!sttBase) {
      mockStt = await startMockStt();
      checkEphemeral(mockStt.port, "mock STT");
      sttBase = `${mockStt.base}/v1`;
    }
    let llmBase = cfgLlmBase;
    if (!llmBase) {
      mockLlm = await startMockLlm();
      checkEphemeral(mockLlm.port, "mock LLM");
      llmBase = mockLlm.base;
      process.env.OPENCLINXR_LOCAL_LLAMA_BASE_URL = mockLlm.base;
      if (!process.env.OPENCLINXR_LOCAL_LLAMA_MODEL && !process.env.LOCAL_LLM_MODEL) {
        process.env.OPENCLINXR_LOCAL_LLAMA_MODEL = "qwen3-8b";
      }
    }

    exam = createExamServer();
    const examPort = await exam.listen(0, "127.0.0.1");
    const examBase = `http://127.0.0.1:${examPort}`;
    checkEphemeral(examPort, "exam server");

    const fixtures = QUESTIONS.map((q) => ({ text: q, pcm: buildFixturePcm16(q, warnings) }));
    mic = await startScriptedMic();
    checkEphemeral(mic.port, "synthetic mic");

    const bridgeEnv = {
      ...process.env,
      OPENCLOUDXR_BASE_URL: mic.base,
      EXAM_DEMO_URL: examBase,
      STT_BASE_URL: sttBase,
      OPENCLINXR_LOCAL_LLAMA_BASE_URL: llmBase,
      OPENCLINXR_LOCAL_LLAMA_MODEL: cfgLlmModel,
      BRIDGE_ECHO_TAIL_MS: process.env.BRIDGE_ECHO_TAIL_MS || "250",
    };
    if (!cfgTts) delete bridgeEnv.SPEECH_LOCAL_URL;
    bridge = spawn(process.execPath, ["voice-bridge.mjs"], { cwd: DEMO_ROOT, env: bridgeEnv, stdio: ["ignore", "ignore", "pipe"] });
    let bridgeStderrTail = "";
    bridge.stderr.on("data", (d) => {
      const s = d.toString("utf8");
      if (/transcribed/.test(s)) bridgeSawTranscription = true;
      bridgeStderrTail = `${bridgeStderrTail}${s}`.split("\n").slice(-20).join("\n");
    });
    bridge.on("error", () => {});

    emit({
      type: "config",
      startedAt: new Date(t0).toISOString(),
      durationMs,
      intervalSec: cfg.intervalSec,
      maxQuestions: Number.isFinite(cfg.maxQuestions) ? cfg.maxQuestions : null,
      silenceEvery: cfg.silenceEvery,
      retries: cfg.retries,
      onsetTimeoutMs: cfg.onsetTimeoutMs,
      replyTimeoutMs: cfg.replyTimeoutMs,
      env: { stt: cfgStt ? "configured" : "mock", llm: cfgLlmBase ? "configured" : "mock", llmModel: cfgLlmModel, tts: cfgTts ? "configured" : "fallback-chain" },
      ports: {
        exam: examPort,
        mic: mic.port,
        ...(mockStt ? { mockStt: mockStt.port } : {}),
        ...(mockLlm ? { mockLlm: mockLlm.port } : {}),
        bridgePid: bridge.pid,
      },
      fixtureSamples: fixtures.map((f) => f.pcm.length),
      warnings,
    });

    const health0 = await getJson(`${examBase}/health`);
    if (!health0.ok) throw new Error("[voice-endurance] FAIL: baseline /health not ok");
    let lastWavBytes = null;
    try {
      const before = await getBytes(`${examBase}/tts/current.wav`);
      lastWavBytes = before.bytes;
    } catch { lastWavBytes = null; }

    client = new Client(`ws://127.0.0.1:${examPort}`);
    room = await client.joinOrCreate("exam");

    const readHealth = () => getJson(`${examBase}/health`);
    const setGaze = async (gazeActor) => {
      room.send("gaze", { gazeActor, immersive: true });
    };
    const waitGaze = (target) => waitFor(
      async () => ((await readHealth()).gazeActor === target ? true : null),
      { timeoutMs: 10000, label: `live gaze ${target || "(away)"}`, stopFlag },
    );
    const waitListening = async () => {
      try {
        await waitFor(
          async () => {
            const h = await readHealth();
            return h.voiceStage === "" || h.voiceStage === "listening" ? true : null;
          },
          { timeoutMs: 20000, label: "pipeline back to listening", stopFlag },
        );
      } catch (err) {
        if (err?.code !== "STOPPED") warnings.push("pipeline did not return to listening before next trial");
        else throw err;
      }
    };

    let trialSeq = 0;
    const otherActor = (a) => (a === "nurse" ? "patient" : "nurse");

    while (!stopFlag.stopped && Date.now() - t0 < durationMs && speechTrials < cfg.maxQuestions) {
      trialSeq++;
      const isSilenceTurn = cfg.silenceEvery > 0 && trialSeq % cfg.silenceEvery === 0;
      if (isSilenceTurn) {
        const kind = silenceTrials % 2 === 0 ? "silence" : "noise";
        const hBefore = await readHealth();
        const llmBefore = llmReqAt();
        if (kind === "noise") mic.pushNoise(SILENCE_PROBE_SEC);
        else mic.pushSilence(SILENCE_PROBE_SEC);
        const probe0 = Date.now();
        await sleep(SILENCE_SETTLE_MS);
        if (stopFlag.stopped) break;
        const hAfter = await readHealth();
        const transcriptDelta = (hAfter.transcriptTotal || 0) - (hBefore.transcriptTotal || 0);
        const ttsDelta = (hAfter.ttsVersion || 0) - (hBefore.ttsVersion || 0);
        const llmDelta = llmBefore === null ? null : mockLlm.state.requests - llmBefore;
        const ok = transcriptDelta === 0 && ttsDelta === 0 && (llmDelta === null || llmDelta === 0);
        silenceTrials++;
        if (ok) silencePassed++;
        emit({
          type: "silence", i: trialSeq, kind, probeMs: Date.now() - probe0,
          transcriptDelta, ttsDelta, llmReqDelta: llmDelta, ok,
        });
        await sleep(Math.max(0, cfg.intervalSec * 1000));
        continue;
      }

      // ---- speech trial (alternating expected actor, same held room)
      const expected = speechTrials % 2 === 0 ? "patient" : "nurse";
      const fixture = fixtures[speechTrials % fixtures.length];
      const trial0 = Date.now();
      let attempt = 0;
      let onset = false;
      let reply = null;
      let lastError = "";
      const hTrialBefore = await readHealth();
      const llmTrialBefore = llmReqAt();

      while (attempt <= cfg.retries && !onset && !stopFlag.stopped) {
        attempt++;
        if (mockStt) mockStt.state.armed = fixture.text;
        await setGaze(expected);
        await waitGaze(expected);
        mic.pushFixture(fixture.pcm);
        try {
          const h = await waitFor(
            async () => {
              const cur = await readHealth();
              return cur.voiceStage === "capturing" || cur.voiceStage === "transcribing" ||
                cur.voiceStage === "thinking" ||
                (cur.transcriptTotal || 0) > (hTrialBefore.transcriptTotal || 0)
                ? cur : null;
            },
            { timeoutMs: cfg.onsetTimeoutMs, label: `speech onset q${speechTrials + 1} attempt${attempt}`, stopFlag },
          );
          void h;
          onset = true;
        } catch (err) {
          if (err?.code === "STOPPED") throw err;
          lastError = String(err?.message || err);
          await sleep(1000);
        }
      }

      let record;
      if (!onset) {
        failed++;
        record = {
          type: "trial", i: trialSeq, q: speechTrials + 1, expectedActor: expected,
          attempts: attempt, ok: false, error: `no onset after ${attempt} attempt(s): ${lastError}`,
          questionChars: fixture.text.length,
          questionWords: fixture.text.split(/\s+/).filter(Boolean).length,
        };
        emit(record);
      } else {
        const onsetMs = Date.now() - trial0;
        // Mid-speech gaze switch: onset snapshot must win.
        await setGaze("");
        await sleep(300);
        await setGaze(otherActor(expected));
        try {
          reply = await waitFor(
            async () => {
              const cur = await readHealth();
              return (cur.voiceStage === "speaking" && (cur.ttsVersion || 0) > (hTrialBefore.ttsVersion || 0)) && cur.activeActor
                ? cur : null;
            },
            { timeoutMs: cfg.replyTimeoutMs, label: `spoken reply q${speechTrials + 1}`, stopFlag },
          );
        } catch (err) {
          if (err?.code === "STOPPED") throw err;
          lastError = String(err?.message || err);
        }
        if (!reply) {
          failed++;
          record = {
            type: "trial", i: trialSeq, q: speechTrials + 1, expectedActor: expected,
            attempts: attempt, onsetMs, ok: false, error: `no reply after onset: ${lastError}`,
            questionChars: fixture.text.length,
            questionWords: fixture.text.split(/\s+/).filter(Boolean).length,
          };
          emit(record);
        } else {
          const replyMs = Date.now() - trial0;
          const checks = {};
          checks.actorLock = reply.activeActor === expected;
          checks.singleSpeak = (reply.ttsVersion || 0) - (hTrialBefore.ttsVersion || 0) === 1;
          checks.singleTurn = (reply.transcriptTotal || 0) - (hTrialBefore.transcriptTotal || 0) === 2;
          checks.llmSingleReq = llmTrialBefore === null
            ? null
            : (mockLlm.state.requests - llmTrialBefore) === 1;
          if (reply.replySource === "llm") llmReplies++;
          else scriptedReplies++;
          checks.liveSource = reply.replySource === "llm";
          if (cfgTts) checks.localVoice = /^kokoro/.test(reply.voiceEngine || "");
          let visemeCount = 0;
          let wavBytes = 0;
          let wavChanged = false;
          let visemeDetail = "";
          try {
            const track = await getJson(`${examBase}/tts/visemes.json`);
            visemeCount = Array.isArray(track.visemes) ? track.visemes.length : 0;
            // External engines (rhubarb/speech.cpp) timestamp against their own
            // audio length, which can exceed the server's WAV-derived
            // durationSec by sub-frame float dust: allow a 50 ms tolerance
            // (gross overruns still fail).
            const TOL = 0.05;
            let prevT = -Infinity;
            let visOk = track.ttsVersion === reply.ttsVersion && track.actor === expected && visemeCount > 0;
            if (!visOk && visemeCount > 0) {
              visemeDetail = `version ${track.ttsVersion}/${reply.ttsVersion} actor ${track.actor}/${expected}`;
            }
            if (visOk && Array.isArray(track.visemes)) {
              for (let k = 0; k < track.visemes.length; k++) {
                const kf = track.visemes[k];
                if (!OVR_VISEMES.includes(kf.v) || !(kf.t >= prevT && kf.t >= 0 && kf.t <= track.durationSec + TOL)) {
                  visOk = false;
                  visemeDetail = `kf[${k}] t=${kf.t} v=${kf.v} dur=${track.durationSec}`;
                  break;
                }
                prevT = kf.t;
              }
            } else if (visOk) visOk = false;
            checks.visemes = visOk;
          } catch {
            checks.visemes = false;
          }
          try {
            const wav = await getBytes(`${examBase}/tts/current.wav`);
            wavBytes = wav.bytes.length;
            const info = parseWavInfo(wav.bytes);
            checks.wav = /audio\/wav/.test(wav.contentType) &&
              wav.bytes.toString("ascii", 0, 4) === "RIFF" && info.dataLength > 0 &&
              (lastWavBytes === null || !wav.bytes.equals(lastWavBytes));
            wavChanged = lastWavBytes === null || !wav.bytes.equals(lastWavBytes);
            lastWavBytes = wav.bytes;
          } catch {
            checks.wav = false;
          }
          if (reply.lastLlmStats && reply.lastLlmStats.model && reply.lastLlmStats.model !== cfgLlmModel) {
            checks.model = false;
          } else checks.model = true;
          const ok = Object.values(checks).every((v) => v === true || v === null);
          if (ok) passed++; else failed++;
          emit({
            type: "trial", i: trialSeq, q: speechTrials + 1, expectedActor: expected,
            attempts: attempt, onsetMs, replyMs, totalMs: Date.now() - trial0,
            actor: reply.activeActor, replySource: reply.replySource || "",
            llmModel: reply.lastLlmStats?.model || "", ttftMs: reply.lastLlmStats?.ttftMs ?? null,
            tokPerSec: reply.lastLlmStats?.tokPerSec ?? null,
            engine: reply.voiceEngine || "", ttsDelta: (reply.ttsVersion || 0) - (hTrialBefore.ttsVersion || 0),
            transcriptDelta: (reply.transcriptTotal || 0) - (hTrialBefore.transcriptTotal || 0),
            llmReqDelta: llmTrialBefore === null ? null : mockLlm.state.requests - llmTrialBefore,
            visemeCount, wavBytes, wavChanged, visemeDetail, checks, ok,
            questionChars: fixture.text.length,
            questionWords: fixture.text.split(/\s+/).filter(Boolean).length,
          });
        }
      }
      speechTrials++;
      await waitListening();
      if (stopFlag.stopped) break;
      if (Date.now() - t0 < durationMs && speechTrials < cfg.maxQuestions) {
        await sleep(Math.max(0, cfg.intervalSec * 1000));
      }
    }

    const summary = {
      type: "summary",
      elapsedMs: Date.now() - t0,
      stopped: stopFlag.stopped,
      speechTrials,
      passed,
      failed,
      llmReplies,
      scriptedReplies,
      silenceTrials,
      silencePassed,
      bridgeSawTranscription,
      warnings,
    };
    emit(summary);
    console.log(`[voice-endurance] ${JSON.stringify(summary)} -> ${cfg.outPath}`);
    return failed === 0 && silencePassed === silenceTrials ? 0 : 1;
  } catch (err) {
    if (err?.code === "STOPPED") {
      emit({
        type: "summary", elapsedMs: Date.now() - t0, stopped: true, error: "stopped",
        speechTrials: typeof speechTrials === "number" ? speechTrials : 0,
        passed: typeof passed === "number" ? passed : 0,
        failed: typeof failed === "number" ? failed : 0,
        llmReplies: typeof llmReplies === "number" ? llmReplies : 0,
        scriptedReplies: typeof scriptedReplies === "number" ? scriptedReplies : 0,
        silenceTrials: typeof silenceTrials === "number" ? silenceTrials : 0,
        silencePassed: typeof silencePassed === "number" ? silencePassed : 0,
      });
      console.log("[voice-endurance] stopped");
      return 0;
    }
    try { emit({ type: "error", error: String(err?.message || err) }); } catch { /* out unwritable */ }
    console.error(String(err?.message || err));
    return 1;
  } finally {
    try { await room?.leave?.(); } catch { /* gone */ }
    try { client?.close?.(); } catch { /* gone */ }
    if (bridge && bridge.exitCode === null) {
      try { bridge.kill("SIGTERM"); } catch { /* gone */ }
      await Promise.race([new Promise((r) => bridge.on("exit", r)), sleep(3000)]);
      if (bridge.exitCode === null) { try { bridge.kill("SIGKILL"); } catch { /* gone */ } }
    }
    await mic?.close().catch(() => {});
    await mockStt?.close().catch(() => {});
    await mockLlm?.close().catch(() => {});
    await exam?.close().catch(() => {});
    for (const k of ["OPENCLINXR_LOCAL_LLAMA_BASE_URL", "OPENCLINXR_LOCAL_LLAMA_MODEL"]) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    process.off("SIGINT", onStop);
    process.off("SIGTERM", onStop);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const cfg = parseArgs(process.argv.slice(2));
  const hours = cfg.durationSec !== null && Number.isFinite(cfg.durationSec)
    ? cfg.durationSec / 3600
    : cfg.durationHours;
  const guardMs = (Number.isFinite(hours) ? hours * 3600 * 1000 : 8 * 3600 * 1000) + 120000;
  const guard = setTimeout(() => {
    console.error("[voice-endurance] FAIL: overall guard timeout exceeded");
    process.exit(1);
  }, guardMs);
  guard.unref?.();
  try {
    const code = await main();
    clearTimeout(guard);
    process.exitCode = code;
    console.log(code === 0 ? "[voice-endurance] PASS" : "[voice-endurance] FAIL (see NDJSON)");
  } catch (err) {
    clearTimeout(guard);
    console.error(String(err?.message || err));
    process.exitCode = 1;
  }
}
