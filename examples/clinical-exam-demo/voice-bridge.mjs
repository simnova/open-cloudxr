#!/usr/bin/env node
// Voice bridge between the OpenCloudXR mic stream / stdin and the exam
// demo server (server.mjs).
//
// Modes:
//   node voice-bridge.mjs                  mic mode (default): streams
//     GET ${OPENCLOUDXR_BASE_URL:-http://127.0.0.1:8080}/api/mic/stream?rate=16000
//     (Authorization: Bearer $OPENCLOUDXR_TOKEN when set), VAD-segments the
//     PCM16 audio, transcribes utterances with a local STT binary when one
//     is configured, and speaks replies through the demo server. On 401 /
//     connection refused it logs once and keeps running (retrying quietly).
//   node voice-bridge.mjs --demo-stdin     reads clinician lines from stdin.
//
// Pluggable pieces (all optional, everything degrades gracefully):
//   STT: $SPEECH_CPP_BIN or $MULTIMODAL_CPP_BIN or `whisper-cli` on PATH,
//        spawned as [bin, -f, utt.wav] (override args with $STT_ARGS_JSON,
//        an array template using "{wav}"). 8 s timeout. Or an
//        OpenAI-compatible HTTP STT: $STT_BASE_URL -> POST
//        <base>/v1/audio/transcriptions. Without either, raw mic audio is
//        ignored (demo-stdin and the web UI still work).
//   LLM: OpenAI-compatible local-llama / mlx-lm endpoint via llm-actor.mjs
//        when $OPENCLINXR_LOCAL_LLAMA_BASE_URL is set (model
//        $OPENCLINXR_LOCAL_LLAMA_MODEL / $LOCAL_LLM_MODEL, default
//        qwen3-8b; thinking strictly off). The exam server runs the same
//        llm-actor reply for browser-originated utterances; any failure
//        falls back seamlessly to clips/clinical-script.json. Legacy
//        $LLAMA_MODEL + llama-cli one-shot is still tried when the HTTP
//        endpoint is unconfigured and the server is unreachable.
//   Browser ingress: utterances spoken in the Quest/desktop page (Web
//        Speech API -> Colyseus 'examinee_utterance' or POST
//        /hook/utterance) queue pending-TTS jobs on the server; the bridge
//        polls GET /hook/pending-tts, synthesizes speech, and posts
//        /hook/speak so the correct humanoid lip-syncs.
//   TTS: $SPEECH_TTS_BIN as [bin, -o, out.wav, text] (or $SPEECH_CPP_BIN /
//        $MULTIMODAL_CPP_BIN when $TTS_ENABLED=1, args from $TTS_ARGS_JSON
//        with "{wav}"/"{text}" placeholders); else macOS /usr/bin/say with
//        a distinct voice per actor (-v Samantha nurse, -v Daniel patient,
//        overridable via $OPENCLINXR_NURSE_VOICE / $OPENCLINXR_PATIENT_VOICE,
//        falling back to the default voice if a named voice is missing);
//        else a generated tone WAV so the lip-sync pipeline still runs.
//
// Exam server target: $EXAM_DEMO_URL (default http://127.0.0.1:$PORT|2567).
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { VadSegmenter, pcmBytesToInt16 } from "./vad.mjs";
import { replyWithFallback } from "./llm-actor.mjs";

const MIC_BASE = (process.env.OPENCLOUDXR_BASE_URL || "http://127.0.0.1:8080").replace(/\/+$/, "");
const EXAM_URL = (
  process.env.EXAM_DEMO_URL || `http://127.0.0.1:${process.env.PORT || 2567}`
).replace(/\/+$/, "");
const LLAMA_CLI = "/opt/homebrew/bin/llama-cli";
const SAY_BIN = "/usr/bin/say";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.error(...a);

// ------------------------------------------------------------- subprocess

function run(cmd, args, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ code: -1, stdout: "", stderr: String(err) });
      return;
    }
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    }, timeoutMs);
    child.stdout?.on("data", (d) => { stdout += d; });
    child.stderr?.on("data", (d) => { stderr += d; });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: String(err) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

function findOnPath(name) {
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (existsSync(candidate)) return candidate;
    } catch { /* keep looking */ }
  }
  return null;
}

function parseArgsTemplate(envValue, fallback) {
  if (!envValue) return fallback;
  try {
    const parsed = JSON.parse(envValue);
    if (Array.isArray(parsed) && parsed.every((v) => typeof v === "string")) return parsed;
  } catch { /* fall through */ }
  return fallback;
}

function fillTemplate(args, vars) {
  return args.map((a) => {
    let out = a;
    for (const [k, v] of Object.entries(vars)) out = out.split(`{${k}}`).join(v);
    return out;
  });
}

// ------------------------------------------------------------------ WAV io

export function encodeWavPcm16(samples, sampleRate = 16000) {
  const n = samples.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(samples[i] | 0, 44 + i * 2);
  return buf;
}

// Fallback voice: a soft 220 Hz tone whose length follows the text, so the
// lip-sync/jaw pipeline still animates when no TTS engine is available.
export function makeToneWav(text, sampleRate = 22050) {
  const seconds = Math.min(6, Math.max(0.8, 0.6 + String(text).length * 0.045));
  const n = Math.round(seconds * sampleRate);
  const samples = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const env = Math.min(1, i / (sampleRate * 0.08), (n - i) / (sampleRate * 0.08));
    samples[i] = Math.round(Math.sin(2 * Math.PI * 220 * t) * 9000 * Math.max(0, env));
  }
  return encodeWavPcm16(samples, sampleRate);
}

function isWav(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length > 44 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WAVE"
  );
}

async function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exam-bridge-"));
  try {
    return await fn(dir);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

// --------------------------------------------------------------------- TTS

// Distinct macOS say voices per actor (nurse Samantha, patient Daniel by
// default). Empty env override = default voice. A named voice that is not
// installed makes say fail, in which case we retry with no -v flag.
export function sayVoiceForActor(actor) {
  if (actor === "nurse") {
    return process.env.OPENCLINXR_NURSE_VOICE !== undefined
      ? process.env.OPENCLINXR_NURSE_VOICE
      : "Samantha";
  }
  return process.env.OPENCLINXR_PATIENT_VOICE !== undefined
    ? process.env.OPENCLINXR_PATIENT_VOICE
    : "Daniel";
}

async function synthesizeSpeech(text, actor = "patient") {
  const ttsBin =
    process.env.SPEECH_TTS_BIN ||
    (process.env.TTS_ENABLED === "1"
      ? process.env.SPEECH_CPP_BIN || process.env.MULTIMODAL_CPP_BIN || null
      : null);
  if (ttsBin) {
    const wav = await withTempDir(async (dir) => {
      const out = path.join(dir, "tts.wav");
      const template = parseArgsTemplate(process.env.TTS_ARGS_JSON, ["-o", "{wav}", "{text}"]);
      const args = fillTemplate(template, { wav: out, text });
      const r = await run(ttsBin, args, { timeoutMs: 20000 });
      if (r.code !== 0 || !existsSync(out)) return null;
      const data = readFileSync(out);
      return isWav(data) ? data : null;
    });
    if (wav) return wav;
    log("[bridge] configured TTS binary failed; falling back");
  }
  if (process.platform === "darwin" && existsSync(SAY_BIN)) {
    const trySay = async (voiceArgs) => withTempDir(async (dir) => {
      const out = path.join(dir, "say.wav");
      const r = await run(
        SAY_BIN,
        [...voiceArgs, "-o", out, "--data-format=LEI16@22050", String(text)],
        { timeoutMs: 20000 },
      );
      if (r.code !== 0 || !existsSync(out)) return null;
      const data = readFileSync(out);
      return isWav(data) && data.length > 44 ? data : null;
    });
    const voice = sayVoiceForActor(actor);
    const wav = voice
      ? (await trySay(["-v", voice])) || (await trySay([]))
      : await trySay([]);
    if (wav) return wav;
    log("[bridge] /usr/bin/say output unusable; using tone fallback");
  }
  return makeToneWav(text);
}

// --------------------------------------------------------------------- STT

function resolveSttBin() {
  if (process.env.SPEECH_CPP_BIN) return process.env.SPEECH_CPP_BIN;
  if (process.env.MULTIMODAL_CPP_BIN) return process.env.MULTIMODAL_CPP_BIN;
  return findOnPath("whisper-cli");
}

export function hasStt() {
  return Boolean(resolveSttBin() || process.env.STT_BASE_URL);
}

// OpenAI-compatible HTTP STT: POST <base>/v1/audio/transcriptions.
async function transcribeViaHttp(samples) {
  const base = String(process.env.STT_BASE_URL || "").replace(/\/+$/, "");
  if (!base) return null;
  const url = base.endsWith("/v1") ? `${base}/audio/transcriptions` : `${base}/v1/audio/transcriptions`;
  const form = new FormData();
  form.append("file", new Blob([encodeWavPcm16(samples, 16000)], { type: "audio/wav" }), "utt.wav");
  if (process.env.STT_MODEL) form.append("model", process.env.STT_MODEL);
  const resp = await fetch(url, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) return null;
  const json = await resp.json().catch(() => null);
  const text = String(json?.text ?? "").trim();
  return text.length > 0 ? text : null;
}

async function transcribeUtterance(samples) {
  if (process.env.STT_BASE_URL) {
    const httpText = await transcribeViaHttp(samples).catch(() => null);
    if (httpText) return httpText;
  }
  const bin = resolveSttBin();
  if (!bin) return null;
  return withTempDir(async (dir) => {
    const wavPath = path.join(dir, "utt.wav");
    writeFileSync(wavPath, encodeWavPcm16(samples, 16000));
    const template = parseArgsTemplate(process.env.STT_ARGS_JSON, ["-f", "{wav}"]);
    const args = fillTemplate(template, { wav: wavPath });
    const r = await run(bin, args, { timeoutMs: 8000 });
    if (r.code !== 0) return null;
    const lines = r.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !/^\[.*\]$/.test(l) && !l.startsWith("whisper_"));
    const text = lines.join(" ").trim();
    return text.length > 0 ? text : null;
  });
}

// --------------------------------------------------------------------- LLM

async function llmReply(text, phase) {
  const model = process.env.LLAMA_MODEL;
  if (!model || !existsSync(LLAMA_CLI)) return null;
  const prompt =
    `You are a patient in a short clinical exam demo. Exam phase: ${phase}. ` +
    `Reply with one short spoken sentence (under 20 words).\n` +
    `Clinician: ${text}\nPatient:`;
  const r = await run(
    LLAMA_CLI,
    ["-m", model, "-p", prompt, "-n", "48", "--temp", "0.2"],
    { timeoutMs: 20000 },
  );
  if (r.code !== 0) return null;
  let out = r.stdout || "";
  const marker = out.lastIndexOf("Patient:");
  if (marker >= 0) out = out.slice(marker + "Patient:".length);
  const cleaned = out
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith(">"))
    .join(" ")
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 240) : null;
}

// --------------------------------------------------------------- exam calls

async function examPost(pathname, body) {
  const resp = await fetch(`${EXAM_URL}${pathname}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) throw new Error(`${pathname} -> HTTP ${resp.status}`);
  return resp.json().catch(() => ({}));
}

async function examGetHealth() {
  const resp = await fetch(`${EXAM_URL}/health`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!resp.ok) throw new Error(`/health -> HTTP ${resp.status}`);
  return resp.json();
}

// Unified examinee-speech flow (mic STT, stdin, or browser-originated
// text drained from the server queue): the exam server is the reply
// authority when reachable (it appends the transcript and runs the
// routed local-llama/scripted reply via llm-actor); when unreachable the
// bridge computes the same reply locally. Either way speech is
// synthesized with the routed actor's voice and posted to /hook/speak so
// only that humanoid lip-syncs.
async function handleExamineeText(text, opts = {}) {
  const clean = String(text).trim();
  if (!clean) return;
  const routeOpts = typeof opts === "string" ? { gazeActor: opts } : (opts || {});
  let phase = "history";
  let gazeActor = routeOpts.gazeActor === "patient" || routeOpts.gazeActor === "nurse"
    ? routeOpts.gazeActor
    : undefined;
  let serverReply = null;
  try {
    const health = await examGetHealth();
    phase = health.phase || phase;
    // Head-gaze target last reported by the headset client (ExamState is
    // mirrored into /health): ambiguous follow-ups route to the gazed-at
    // actor even for mic/stdin speech that carries no gaze of its own.
    if (!gazeActor && (health.gazeActor === "patient" || health.gazeActor === "nurse")) {
      gazeActor = health.gazeActor;
    }
  } catch {
    // exam server unreachable yet; local reply below still applies
  }
  try {
    const posted = await examPost("/hook/utterance", {
      role: "examinee",
      text: clean,
      source: "voice-bridge",
      gazeActor,
    });
    serverReply = posted?.reply || null;
  } catch {
    serverReply = null;
  }
  let reply = serverReply;
  if (!reply) {
    reply = await replyWithFallback({
      text: clean,
      phase,
      gazeActor,
      lastActor: routeOpts.lastActor,
    }).catch(() => null);
    if (!reply) {
      const legacy = await llmReply(clean, phase).catch(() => null);
      if (legacy) reply = { actor: "patient", text: legacy, anim: "nod", source: "llm", llmStats: null };
    }
  }
  if (!reply) return;
  const replyText = reply.text;
  const actor = reply.actor === "nurse" ? "nurse" : "patient";
  log(`[bridge] examinee: ${clean}`);
  log(`[bridge] ${actor} (${reply.source || "scripted"}): ${replyText}`);
  const wav = await synthesizeSpeech(replyText, actor);
  try {
    await examPost("/hook/speak", {
      actor,
      text: replyText,
      anim: reply.anim,
      wavBase64: wav.toString("base64"),
      ttftMs: reply.llmStats?.ttftMs,
      tokPerSec: reply.llmStats?.tokPerSec,
      // External phoneme timestamps from a speech.cpp/Rhubarb/Piper TTS
      // engine, when the caller supplies them; omitted -> the server
      // auto-generates visemes from text + WAV RMS (/tts/visemes.json).
      ...(Array.isArray(routeOpts.visemes) ? { visemes: routeOpts.visemes } : {}),
    });
  } catch (err) {
    log(`[bridge] /hook/speak failed: ${err?.message ?? err}`);
  }
}

// Backward-compatible alias (older name for the same flow).
const handleClinicianText = handleExamineeText;

// Drain browser/headset-originated actor replies queued by the exam
// server (GET /hook/pending-tts) and speak them with per-actor voices.
async function drainPendingTts() {
  let resp;
  try {
    resp = await fetch(`${EXAM_URL}/hook/pending-tts`, {
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    return 0;
  }
  if (!resp.ok) return 0;
  const body = await resp.json().catch(() => ({}));
  const jobs = Array.isArray(body?.jobs) ? body.jobs : [];
  for (const job of jobs) {
    const actor = job.actor === "nurse" ? "nurse" : "patient";
    try {
      log(`[bridge] browser utterance -> ${actor}: ${job.text}`);
      const wav = await synthesizeSpeech(job.text, actor);
      await examPost("/hook/speak", {
        actor,
        text: job.text,
        anim: job.anim,
        wavBase64: wav.toString("base64"),
        ttftMs: job.llmStats?.ttftMs,
        tokPerSec: job.llmStats?.tokPerSec,
      });
    } catch (err) {
      log(`[bridge] pending-tts job failed: ${err?.message ?? err}`);
    }
  }
  return jobs.length;
}

let pollTimer = null;
let polling = false;
function startPendingPoller(intervalMs = 700) {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    if (polling) return;
    polling = true;
    try {
      await drainPendingTts();
    } catch {
      // exam server not up yet; keep polling quietly
    } finally {
      polling = false;
    }
  }, intervalMs);
  pollTimer.unref?.();
}

// ------------------------------------------------------------------- modes

async function demoStdinMode() {
  startPendingPoller();
  log(`[bridge] demo-stdin mode: type examinee lines, Ctrl-C to stop (exam server: ${EXAM_URL})`);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const text = line.trim();
    if (!text) continue;
    try {
      await handleClinicianText(text);
    } catch (err) {
      log(`[bridge] error handling line: ${err?.message ?? err}`);
    }
  }
}

let sttWarned = false;

async function handleMicUtterance(samples) {
  if (!hasStt()) {
    if (!sttWarned) {
      sttWarned = true;
      log(
        "[bridge] no STT configured (SPEECH_CPP_BIN / MULTIMODAL_CPP_BIN / whisper-cli / STT_BASE_URL); " +
          "ignoring raw mic audio. --demo-stdin, the browser Talk (Mic) button, and the web UI still work.",
      );
    }
    return;
  }
  const text = await transcribeUtterance(samples).catch(() => null);
  if (!text) return;
  await handleExamineeText(text);
}

async function streamMicOnce(signal) {
  const url = `${MIC_BASE}/api/mic/stream?rate=16000`;
  const headers = { Accept: "audio/L16" };
  if (process.env.OPENCLOUDXR_TOKEN) {
    headers.Authorization = `Bearer ${process.env.OPENCLOUDXR_TOKEN}`;
  }
  const resp = await fetch(url, { headers, signal });
  if (!resp.ok || !resp.body) {
    throw new Error(`mic stream ${url} -> HTTP ${resp.status}`);
  }
  log(`[bridge] connected to mic stream ${url}`);
  const vad = new VadSegmenter();
  const reader = resp.body.getReader();
  let pending = null;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    const decoded = pcmBytesToInt16(value, pending);
    pending = decoded.pending;
    for (const utt of vad.pushSamples(decoded.samples)) {
      try {
        await handleMicUtterance(utt);
      } catch (err) {
        log(`[bridge] utterance handling failed: ${err?.message ?? err}`);
      }
    }
  }
  const tail = vad.flush();
  if (tail) {
    try {
      await handleMicUtterance(tail);
    } catch {
      // stream is ending anyway
    }
  }
}

async function micMode() {
  startPendingPoller();
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  let warned = false;
  while (!controller.signal.aborted) {
    try {
      await streamMicOnce(controller.signal);
      if (controller.signal.aborted) break;
      // Stream ended cleanly (server restart?): reconnect quietly.
      await sleep(2000);
    } catch (err) {
      if (controller.signal.aborted) break;
      if (!warned) {
        warned = true;
        log(
          `[bridge] mic stream unavailable (${err?.message ?? err}); ` +
            "keeping running and retrying every 5 s. " +
            "Start OpenCloudXR with a session token or use --demo-stdin.",
        );
      }
      await sleep(5000);
    }
  }
  log("[bridge] stopped");
}

// -------------------------------------------------------------------- main

export {
  synthesizeSpeech,
  handleExamineeText,
  handleClinicianText,
  drainPendingTts,
  startPendingPoller,
  transcribeUtterance,
  llmReply,
};

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const args = process.argv.slice(2);
  if (args.includes("--demo-stdin")) {
    await demoStdinMode();
  } else if (args.includes("--help") || args.includes("-h")) {
    log("usage: node voice-bridge.mjs [--demo-stdin]");
    log("  default: stream mic from OPENCLOUDXR_BASE_URL (default http://127.0.0.1:8080)");
  } else {
    await micMode();
  }
}
