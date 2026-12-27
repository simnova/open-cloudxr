#!/usr/bin/env node
// Opt-in manual synthetic speech E2E for the clinical-exam demo.
// NOT a *.test.mjs file: `npm test` never picks this up. Run manually:
//
//   node test/speech-roundtrip.mjs
//
// What it does (all loopback, all ephemeral ports, no device access):
//   1. Starts an isolated exam server in-process (createExamServer, 127.0.0.1:0).
//   2. Starts isolated mocks ONLY for unconfigured pieces: a mock STT HTTP
//      service and a mock OpenAI-compatible LLM SSE service (both 127.0.0.1:0).
//      Anything configured via env is used live and probed; a configured-but-
//      unreachable endpoint is an explicit failure, never silently mocked.
//   3. Builds a synthetic mic fixture: macOS `say` WAV resampled to mono
//      PCM16LE 16 kHz (sine-burst fallback), served by a synthetic mic HTTP
//      server (127.0.0.1:0, `/api/mic/stream?rate=16000`) in small timed
//      chunks so VAD onset/offset behaves like a real speaker.
//   4. Spawns the real voice-bridge.mjs as a child process in mic mode,
//      pointed at the synthetic mic + isolated exam server.
//   5. Joins the exam room with the real Colyseus client and sends immersive
//      gaze (patient -> nurse), snapshots at speech onset, then looks away
//      ('' -> patient) mid-utterance to prove the reply stays locked to the
//      onset gaze target.
//   6. Asserts /health, routed speech role, live LLM reply source,
//      /tts/visemes.json validity, and a new non-empty WAV at /tts/current.wav.
//   7. Prints a timing/isolation JSON summary (and writes it to $ROUNDTRIP_OUT
//      when set). Never logs transcript text or secrets: only chars/words,
//      stages, ports, and timings.
//
// Env (read, never printed):
//   STT_BASE_URL, OPENCLINXR_LOCAL_LLAMA_BASE_URL,
//   OPENCLINXR_LOCAL_LLAMA_MODEL (or LOCAL_LLM_MODEL), SPEECH_LOCAL_URL,
//   optional ROUNDTRIP_OUT (timing JSON path), ROUNDTRIP_TIMEOUT_MS,
//   ROUNDTRIP_ONSET_TIMEOUT_MS (per-stage wait, default 60000).
//
// Failure policy: configured-but-unreachable STT/LLM endpoints fail fast
// with an explicit message; a stalled pipeline fails with staged bridge
// diagnosis (transcribed? reply?) instead of silent fallback.
//
import { createServer as createHttpServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@colyseus/sdk";
import { createExamServer } from "../server.mjs";
import { OVR_VISEMES } from "../visemes.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEMO_ROOT = path.join(HERE, "..");
const SAY_BIN = "/usr/bin/say";

const CANNED_QUESTION_CHARS = "how long has that been going on?"; // ambiguous: gaze routes it
const OVERALL_TIMEOUT_MS = Number(process.env.ROUNDTRIP_TIMEOUT_MS) || 120000;

const t0 = Date.now();
const timing = {
  startedAt: new Date(t0).toISOString(),
  env: {},
  ports: {},
  events: {},
  results: {},
  warnings: [],
};
const stamp = (k) => { timing.events[k] = Date.now() - t0; };
const fail = (msg, hint = "") => {
  throw new Error(`[speech-roundtrip] FAIL: ${msg}${hint ? ` (${hint})` : ""}`);
};

// ------------------------------------------------------------------ helpers

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeoutMs = 30000, intervalMs = 150, label = "condition" } = {}) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) {
      const err = new Error(`timed out waiting for ${label}`);
      err.code = "ROUNDTRIP_TIMEOUT";
      throw err;
    }
    await sleep(intervalMs);
  }
}

async function getJson(url, timeoutMs = 5000) {
  const resp = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!resp.ok) fail(`GET ${url.split("?")[0]} -> HTTP ${resp.status}`);
  return resp.json();
}

async function getBytes(url, timeoutMs = 10000) {
  const resp = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!resp.ok) fail(`GET ${url.split("?")[0]} -> HTTP ${resp.status}`);
  return { contentType: resp.headers.get("content-type") || "", bytes: Buffer.from(await resp.arrayBuffer()) };
}

// Any HTTP response (even 404/405) proves the endpoint is reachable;
// only connection failures/timeouts count as unreachable.
async function isReachable(base, timeoutMs = 5000) {
  try {
    await fetch(String(base).replace(/\/+$/, ""), { signal: AbortSignal.timeout(timeoutMs) });
    return true;
  } catch (err) {
    if (String(err?.name) === "TimeoutError" || String(err?.cause?.code) === "ECONNREFUSED") return false;
    return true; // e.g. 4xx/5xx responses still prove reachability
  }
}

// Minimal WAV probe (chunk-walking, handles say-style fmt chunks > 16 bytes).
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
  // Assume 16-bit PCM (say LEI16 + our fixtures always are).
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

// macOS say fixture ("where is the chest pain" routes to patient; here we
// only need loud intelligible-shaped audio because the mock STT returns the
// canned ambiguous question). Falls back to a loud sine burst.
function buildFixturePcm16() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "roundtrip-fixture-"));
  try {
    if (process.platform === "darwin" && existsSync(SAY_BIN)) {
      const out = path.join(dir, "say.wav");
      const r = spawnSync(SAY_BIN, ["-o", out, "--data-format=LEI16@22050", "How long has that been going on?"], { timeout: 30000 });
      if (r.status === 0 && existsSync(out)) {
        const raw = readFileSync(out);
        const pcm = wavPcm16Mono(raw);
        if (pcm && pcm.samples.length > pcm.sampleRate) return resample16k(pcm.samples, pcm.sampleRate);
        timing.warnings.push("say fixture unusable; using sine fallback");
      } else {
        timing.warnings.push("say fixture failed; using sine fallback");
      }
    } else {
      timing.warnings.push("say unavailable; using sine fallback");
    }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  const rate = 16000;
  const n = Math.floor(rate * 1.4);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const env = Math.min(1, i / (rate * 0.05), (n - i) / (rate * 0.05));
    out[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 14000 * Math.max(0, env));
  }
  return out;
}

// ------------------------------------------------------------ mock services

// Mock STT: accepts the bridge's multipart POST, returns the canned
// ambiguous question after a short delay (gives the test a window to look
// away mid-transcription, proving onset-gaze lock).
function startMockStt(cannedText, delayMs = 250) {
  const server = createHttpServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    const url = new URL(req.url || "/", "http://localhost");
    if (req.method === "POST" && url.pathname.endsWith("/audio/transcriptions")) {
      await sleep(delayMs);
      const body = JSON.stringify({ text: cannedText });
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": body.length });
      res.end(body);
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  return listenLoopback(server);
}

// Mock OpenAI-compatible LLM SSE: streams a nurse-voiced reply in chunks so
// TTFT/tok-per-sec are measurable and reply.source === 'llm'.
function startMockLlm(replyText) {
  const seen = { requests: 0, lastModel: "" };
  const server = createHttpServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url || "/", "http://localhost");
    if (req.method === "POST" && url.pathname.endsWith("/chat/completions")) {
      seen.requests++;
      try { seen.lastModel = JSON.parse(body)?.model || ""; } catch { /* keep */ }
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
  return listenLoopback(server).then((h) => ({ ...h, seen }));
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

// Synthetic mic: serves the fixture as paced PCM16LE 16 kHz chunks over time
// (leading/trailing silence so VAD opens and closes one utterance), then
// silence until closed. Handles bridge reconnects by replaying silence only.
function startSyntheticMic(fixture16k) {
  const silence = Buffer.alloc(640, 0);
  let servedSpeech = false;
  const sockets = new Set();
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    if (req.method !== "GET" || !url.pathname.startsWith("/api/mic/stream")) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "audio/L16", "Cache-Control": "no-store" });
    const speechThisConn = !servedSpeech;
    servedSpeech = true;
    const lead = Buffer.alloc(16000 * 2 * 0.6, 0); // 0.6 s silence (VAD pre-roll warmup)
    const speech = Buffer.alloc(fixture16k.length * 2);
    for (let i = 0; i < fixture16k.length; i++) speech.writeInt16LE(fixture16k[i], i * 2);
    const tail = Buffer.alloc(16000 * 2 * 1.2, 0); // 1.2 s silence (VAD hang close)
    const payload = speechThisConn ? Buffer.concat([lead, speech, tail]) : Buffer.alloc(0);
    let off = 0;
    const timer = setInterval(() => {
      if (res.destroyed) { clearInterval(timer); return; }
      if (off < payload.length) {
        const end = Math.min(off + 640, payload.length);
        res.write(payload.subarray(off, end));
        off = end;
      } else {
        res.write(silence); // hold the stream open with silence
      }
    }, 25);
    timer.unref?.();
    req.socket.on("close", () => clearInterval(timer));
    sockets.add(res);
    res.on("close", () => { clearInterval(timer); sockets.delete(res); });
  });
  return listenLoopback(server).then((h) => ({
    ...h,
    async close() {
      for (const res of sockets) { try { res.destroy(); } catch { /* gone */ } }
      await h.close();
    },
  }));
}

// --------------------------------------------------------------------- main

async function main() {
  const savedEnv = { ...process.env };
  let exam = null; let mic = null; let mockStt = null; let mockLlm = null;
  let bridge = null; let client = null; let room = null;
  let bridgeStderr = "";
  const diagnoseBridgeStall = () => {
    const notes = [];
    if (/readInt16LE is not a function/.test(bridgeStderr)) {
      notes.push("voice-bridge.mjs streamMicOnce feeds undici-fetch Uint8Array chunks into vad.mjs pcmBytesToInt16, which calls Buffer-only buf.readInt16LE: mic streaming crashes on the first chunk and reconnect-loops (file outside this script's ownership; needs a Buffer.from coercion in pcmBytesToInt16 or streamMicOnce)");
    }
    if (/no STT configured/.test(bridgeStderr)) notes.push("bridge reports no STT configured: STT_BASE_URL (or binary) missing/unreachable");
    if (/401/.test(bridgeStderr)) notes.push("bridge mic stream got HTTP 401: unexpected for the synthetic loopback mic server");
    if (!/connected to mic stream/.test(bridgeStderr)) notes.push("bridge never connected to the synthetic mic stream: check OPENCLOUDXR_BASE_URL wiring/ports");
    else if (!/transcribed/.test(bridgeStderr)) notes.push("bridge connected to mic but never transcribed: VAD/STT stage stalled (see first note)");
    return notes;
  };
  const onsetTimeoutMs = Number(process.env.ROUNDTRIP_ONSET_TIMEOUT_MS) || 60000;
  try {
    // ---- env intake (values never printed)
    const cfgStt = (process.env.STT_BASE_URL || "").trim();
    const cfgLlmBase = (process.env.OPENCLINXR_LOCAL_LLAMA_BASE_URL || "").trim();
    const cfgLlmModel = process.env.OPENCLINXR_LOCAL_LLAMA_MODEL || process.env.LOCAL_LLM_MODEL || "qwen3-8b";
    const cfgTts = (process.env.SPEECH_LOCAL_URL || "").trim();
    timing.env = {
      stt: cfgStt ? "configured" : "mock",
      llm: cfgLlmBase ? "configured" : "mock",
      llmModel: cfgLlmModel,
      tts: cfgTts ? "configured" : "fallback-chain",
    };

    // ---- probe configured endpoints; configured-but-dead is explicit failure
    if (cfgStt && !(await isReachable(cfgStt))) {
      fail("STT_BASE_URL is configured but unreachable", "start stt-local.py or unset STT_BASE_URL for the isolated mock");
    }
    if (cfgLlmBase && !(await isReachable(cfgLlmBase))) {
      fail("OPENCLINXR_LOCAL_LLAMA_BASE_URL is configured but unreachable", "start llama-server/mlx-lm or unset for the isolated mock");
    }
    if (cfgTts && !(await isReachable(`${cfgTts.replace(/\/+$/, "")}/health`))) {
      timing.warnings.push("SPEECH_LOCAL_URL configured but /health unreachable; continuing with say/tone fallback");
    }

    // ---- isolated mocks for unconfigured pieces
    let sttBase = cfgStt;
    if (!sttBase) {
      mockStt = await startMockStt(CANNED_QUESTION_CHARS);
      sttBase = `${mockStt.base}/v1`;
      timing.ports.mockStt = mockStt.port;
    }
    let llmBase = cfgLlmBase;
    if (!llmBase) {
      mockLlm = await startMockLlm("He has been uncomfortable since yesterday afternoon, and we are watching him closely. [anim:nod]");
      llmBase = mockLlm.base;
      timing.ports.mockLlm = mockLlm.port;
      process.env.OPENCLINXR_LOCAL_LLAMA_BASE_URL = mockLlm.base; // in-process server reads process.env
      if (!process.env.OPENCLINXR_LOCAL_LLAMA_MODEL && !process.env.LOCAL_LLM_MODEL) {
        process.env.OPENCLINXR_LOCAL_LLAMA_MODEL = "qwen3-8b";
      }
    }

    // ---- isolated exam server (in-process, ephemeral loopback port)
    exam = createExamServer();
    const examPort = await exam.listen(0, "127.0.0.1");
    const examBase = `http://127.0.0.1:${examPort}`;
    timing.ports.exam = examPort;
    for (const reserved of [2567, 8080, 8081, 8766, 18792]) {
      if (examPort === reserved) fail(`exam server bound reserved port ${examPort}`, "ephemeral isolation violated");
    }

    // ---- synthetic mic fixture + server
    const fixture16k = buildFixturePcm16();
    timing.results.fixtureSamples = fixture16k.length;
    mic = await startSyntheticMic(fixture16k);
    timing.ports.mic = mic.port;
    if (mic.port === 8080) fail("mic server bound reserved port 8080", "ephemeral isolation violated");

    // ---- spawn the real voice bridge as a child (mic mode)
    const bridgeEnv = {
      ...process.env,
      OPENCLOUDXR_BASE_URL: mic.base,
      EXAM_DEMO_URL: examBase,
      STT_BASE_URL: sttBase,
      OPENCLINXR_LOCAL_LLAMA_BASE_URL: llmBase,
      OPENCLINXR_LOCAL_LLAMA_MODEL: cfgLlmModel,
      BRIDGE_ECHO_TAIL_MS: "250",
    };
    if (!cfgTts) delete bridgeEnv.SPEECH_LOCAL_URL;
    bridge = spawn(process.execPath, ["voice-bridge.mjs"], { cwd: DEMO_ROOT, env: bridgeEnv, stdio: ["ignore", "ignore", "pipe"] });
    timing.ports.bridgePid = bridge.pid;
    bridge.stderr.on("data", (d) => { bridgeStderr += d.toString("utf8"); });
    bridge.on("error", () => {});
    stamp("bridgeSpawned");

    // ---- baseline health (no TTS yet)
    const health0 = await getJson(`${examBase}/health`);
    if (!health0.ok || health0.phase === undefined) fail("baseline /health not ok");
    const ttsBefore = health0.ttsVersion || 0;
    const transcriptBefore = health0.transcriptLength || 0;
    let wavBefore = null;
    try { wavBefore = await getBytes(`${examBase}/tts/current.wav`); } catch { wavBefore = null; }
    try { await getJson(`${examBase}/tts/visemes.json`); fail("visemes exist before any speech", "expected 404"); }
    catch (err) { if (!String(err?.message).includes("404")) throw err; }

    // ---- real Colyseus client, immersive gaze patient -> nurse
    client = new Client(`ws://127.0.0.1:${examPort}`);
    room = await client.joinOrCreate("exam");
    stamp("roomJoined");
    room.send("gaze", { gazeActor: "patient", immersive: true });
    stamp("gazePatient");
    await waitFor(async () => (await getJson(`${examBase}/health`)).gazeActor === "patient", { label: "live gaze patient" });
    room.send("gaze", { gazeActor: "nurse", immersive: true });
    stamp("gazeNurse");
    await waitFor(async () => (await getJson(`${examBase}/health`)).gazeActor === "nurse", { label: "live gaze nurse" });

    // ---- speech is now streaming; wait for onset handling, then look away
    // (onset snapshot is taken at VAD speech start, so mid-transcription gaze
    // changes must NOT re-route the reply).
    let onsetHealth;
    try {
      onsetHealth = await waitFor(async () => {
        const h = await getJson(`${examBase}/health`);
        return h.voiceStage === "capturing" || h.voiceStage === "transcribing" || h.voiceStage === "thinking" || transcriptBefore !== h.transcriptLength
          ? h : null;
      }, { timeoutMs: onsetTimeoutMs, label: "speech onset (voice pipeline active)" });
    } catch (err) {
      if (err?.code === "ROUNDTRIP_TIMEOUT") {
        const notes = diagnoseBridgeStall();
        timing.results.diagnosis = notes;
        fail(`timed out waiting for speech onset (voice pipeline active). ${notes.join(" | ") || "no bridge diagnosis"}`, "see bridge stderr tail + timing JSON");
      }
      throw err;
    }
    void onsetHealth;
    stamp("onsetSeen");
    room.send("gaze", { gazeActor: "", immersive: true }); // look away after speech began
    stamp("lookAway");
    await sleep(300);
    room.send("gaze", { gazeActor: "patient", immersive: true }); // switch target mid-flight
    stamp("gazeSwitchedMidFlight");

    // ---- wait for the spoken reply
    const healthSpoken = await waitFor(async () => {
      const h = await getJson(`${examBase}/health`);
      return (h.voiceStage === "speaking" || (h.ttsVersion || 0) > ttsBefore) && h.activeActor ? h : null;
    }, { timeoutMs: 60000, label: "spoken reply (voiceStage speaking / ttsVersion bump)" });
    stamp("replySpoken");

    // ---- assertions: role lock + live LLM source
    if (healthSpoken.activeActor !== "nurse") {
      fail(`reply actor is '${healthSpoken.activeActor}', expected 'nurse' (onset gaze lock broken)`,
        `mid-flight gaze switch leaked: ${JSON.stringify({ voiceActor: healthSpoken.voiceActor })}`);
    }
    timing.results.actor = healthSpoken.activeActor;
    if (healthSpoken.replySource !== "llm") {
      const sttOk = /transcribed/.test(bridgeStderr);
      const cause = !sttOk ? "STT produced no transcript (STT_BASE_URL dead or fixture silent)"
        : "LLM endpoint unreachable or unconfigured (reply fell back to scripted)";
      fail(`replySource is '${healthSpoken.replySource || ""}', expected live 'llm'. ${cause}.`,
        "check STT_BASE_URL / OPENCLINXR_LOCAL_LLAMA_BASE_URL");
    }
    timing.results.replySource = healthSpoken.replySource;
    timing.results.llmStats = healthSpoken.lastLlmStats || null;
    if ((healthSpoken.transcriptLength || 0) <= transcriptBefore) fail("transcript did not grow");
    const expectedModel = cfgLlmModel;
    if (healthSpoken.lastLlmStats && healthSpoken.lastLlmStats.model !== expectedModel) {
      fail(`llmStats.model is '${healthSpoken.lastLlmStats.model}', expected '${expectedModel}'`);
    }

    // ---- assertions: visemes + new non-empty WAV
    const track = await getJson(`${examBase}/tts/visemes.json`);
    if (track.ttsVersion !== healthSpoken.ttsVersion) fail("viseme ttsVersion mismatch");
    if (track.actor !== "nurse") fail(`viseme actor is '${track.actor}', expected 'nurse'`);
    if (!Array.isArray(track.visemes) || track.visemes.length === 0) fail("viseme track empty");
    let prevT = -Infinity;
    for (const kf of track.visemes) {
      if (!OVR_VISEMES.includes(kf.v)) fail(`invalid viseme code '${kf.v}'`);
      if (!(kf.t >= prevT && kf.t >= 0 && kf.t <= track.durationSec + 1e-9)) fail("viseme timestamps not monotonic/in-range");
      prevT = kf.t;
    }
    timing.results.visemeCount = track.visemes.length;
    const wav = await getBytes(`${examBase}/tts/current.wav`);
    if (!/audio\/wav/.test(wav.contentType)) fail(`unexpected WAV content-type '${wav.contentType}'`);
    if (wav.bytes.toString("ascii", 0, 4) !== "RIFF" || wav.bytes.toString("ascii", 8, 12) !== "WAVE") {
      fail("current.wav is not a WAV file");
    }
    const winfo = parseWavInfo(wav.bytes);
    if (!(winfo.dataLength > 0) || wav.bytes.length <= 44) fail("current.wav has no audio data");
    if (wavBefore && wav.bytes.equals(wavBefore.bytes)) fail("current.wav unchanged after reply");
    timing.results.wavBytes = wav.bytes.length;
    timing.results.ttsVersion = healthSpoken.ttsVersion;
    stamp("mediaVerified");

    // ---- lock evidence ordering: onset gaze preceded onset; switch followed it
    const e = timing.events;
    if (!(e.gazeNurse < e.onsetSeen && e.onsetSeen <= e.lookAway && e.lookAway <= e.gazeSwitchedMidFlight && e.gazeSwitchedMidFlight < e.replySpoken)) {
      fail("event ordering violated (gaze-nurse < onset <= look-away <= switch < reply)");
    }
    timing.results.lockHolds = true;
    timing.results.lookAwaySent = true;
    stamp("done");
    return 0;
  } catch (err) {
    timing.results.error = String(err?.message || err);
    stamp("done");
    throw err;
  } finally {
    try { await room?.leave?.(); } catch { /* gone */ }
    try { client?.close?.(); } catch { /* gone */ }
    if (bridge && bridge.exitCode === null) {
      try { bridge.kill("SIGTERM"); } catch { /* gone */ }
      await Promise.race([new Promise((r) => bridge.on("exit", r)), sleep(3000)]);
      if (bridge.exitCode === null) { try { bridge.kill("SIGKILL"); } catch { /* gone */ } }
    }
    timing.results.bridgeSawTranscription = /transcribed/.test(bridgeStderr);
    timing.results.bridgeSpokeReply = / reply /.test(` ${bridgeStderr} `) || /browser utterance spoken|reply /.test(bridgeStderr);
    if (timing.results.error) {
      const tail = bridgeStderr.trim().split("\n").slice(-40).join("\n");
      console.error(`[speech-roundtrip] bridge stderr tail:\n${tail}`);
    }
    await mic?.close().catch(() => {});
    await mockStt?.close().catch(() => {});
    await mockLlm?.close().catch(() => {});
    await exam?.close().catch(() => {});
    for (const k of ["OPENCLINXR_LOCAL_LLAMA_BASE_URL", "OPENCLINXR_LOCAL_LLAMA_MODEL"]) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    const out = process.env.ROUNDTRIP_OUT;
    if (out) {
      try { writeFileSync(out, JSON.stringify(timing, null, 2)); } catch { /* stdout still carries it */ }
    }
    console.log(`[speech-roundtrip] timing ${JSON.stringify(timing)}`);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const guard = setTimeout(() => {
    console.error("[speech-roundtrip] FAIL: overall timeout exceeded");
    process.exit(1);
  }, OVERALL_TIMEOUT_MS + 15000);
  guard.unref?.();
  try {
    await main();
    console.log("[speech-roundtrip] PASS");
  } catch (err) {
    console.error(String(err?.message || err));
    process.exitCode = 1;
  } finally {
    clearTimeout(guard);
  }
}
