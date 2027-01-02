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
// Hot-mic pipeline (low latency, no self echo):
//   - CLINIC_LOW_LATENCY=1 (opt-in): speculation starts after >120 ms of
//     trailing silence (vs >200 ms for CLINIC_EARLY_STT=1) and may end the
//     utterance at >=260 ms of silence ONLY when that speculation has
//     settled, is gaze-authorized, current-epoch, sample-exact against
//     the live voiced prefix, and reads as a well-formed complete
//     question; anything else waits for the unchanged 400 ms
//     VAD hang. Recognition also starts without awaiting the transcribing
//     status POST, and a settled-then-invalidated speculation may renew
//     (max 3/utterance) after resumed speech. Default mode is unchanged.
//   - VAD (vad.mjs) carries ~160 ms of pre-roll so onset plosives are not
//     clipped, and force-closes utterances at 30 s so buffers stay bounded.
//   - At speech ONSET (first loud frame) the bridge snapshots gaze via
//     GET <exam>/health immediately -- it never waits for STT to finish,
//     so a gaze change mid-utterance cannot re-route the reply.
//   - Utterance handling is serialized: the turn lock is claimed
//     synchronously (before any await) while one utterance is being
//     transcribed / answered / spoken, incoming mic audio is drained
//     (VAD reset, completed utterances dropped, never buffered), queued
//     browser replies wait while VAD capture is open, and mic input stays
//     inhibited for the whole reply sound plus a short tail so the bridge
//     never transcribes its own TTS echo.
//   - The mic reconnect loop backs off quietly; empty streams that yield
//     zero bytes reconnect without per-attempt log spam.
//
// Pluggable pieces (all optional, everything degrades gracefully):
//   STT: $SPEECH_CPP_BIN or $MULTIMODAL_CPP_BIN or `whisper-cli` on PATH,
//        spawned as [bin, -f, utt.wav] (override args with $STT_ARGS_JSON,
//        an array template using "{wav}"). 8 s timeout for clips up to 10 s, scaled for longer clips. Or an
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
//        /hook/utterance) queue pending-TTS jobs on the server; the
//        bridge polls GET /hook/pending-tts, synthesizes speech, and posts
//        /hook/speak so the correct humanoid lip-syncs.
//   TTS: $SPEECH_TTS_BIN as [bin, -o, out.wav, text] (or $SPEECH_CPP_BIN /
//        $MULTIMODAL_CPP_BIN when $TTS_ENABLED=1, args from $TTS_ARGS_JSON
//        with "{wav}"/"{text}" placeholders); else the sibling
//        speech-output.mjs synthesizeSpeech({ actor, text }) when present
//        (returns { wav, visemes, engine }); else macOS /usr/bin/say with
//        a distinct voice per actor (-v Samantha nurse, -v Daniel patient,
//        overridable via $OPENCLINXR_NURSE_VOICE / $OPENCLINXR_PATIENT_VOICE,
//        falling back to the default voice if a named voice is missing);
//        else a generated tone WAV so the lip-sync pipeline still runs.
//
// Exam server target: $EXAM_DEMO_URL (default http://127.0.0.1:$PORT|2567).
//
// Voice status: after every pipeline transition the bridge POSTs
//   /hook/voice-status { stage, actor, engine? } with stage one of
//   listening|capturing|transcribing|thinking|synthesizing|speaking|offline
//   (transitions only; 404s / refused connections are swallowed because the
//   endpoint is added separately). Logs carry timing, source, actor, engine
//   and sizes -- never raw speech text and never secrets.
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
import { VadSegmenter, pcmBytesToInt16, FRAME_MS } from "./vad.mjs";
import { replyWithFallback, EXAM_POST_TIMEOUT_MS } from "./llm-actor.mjs";
import { trimEndChars } from "./trim-chars.mjs";

// Re-exported so the bridge window and the LLM budget below it are one
// shared constant (see llm-actor.mjs), not two copied numbers.
export { EXAM_POST_TIMEOUT_MS };

// Mic base resolved per call so tests can point the streamer at an
// ephemeral fake mic server via process.env.OPENCLOUDXR_BASE_URL.
export function micBase() {
  return trimEndChars(process.env.OPENCLOUDXR_BASE_URL || "http://127.0.0.1:8080", "/");
}
const LLAMA_CLI = "/opt/homebrew/bin/llama-cli";
const SAY_BIN = "/usr/bin/say";

// Exam base is resolved per call (not once at import) so tests can point
// the bridge at an ephemeral fake server via process.env.EXAM_DEMO_URL.
export function examBase() {
  return trimEndChars(
    process.env.EXAM_DEMO_URL || `http://127.0.0.1:${process.env.PORT || 2567}`,
    "/",
  );
}

// Extra mic mute after a reply finishes playing, so trailing speaker
// energy / room reverb is not picked up as a new utterance.
export function echoTailMs() {
  const raw = Number(process.env.BRIDGE_ECHO_TAIL_MS);
  if (Number.isFinite(raw) && raw >= 0 && raw <= 5000) return Math.round(raw);
  return 750;
}

// Idle after which a live-but-quiet mic stream is marked offline once
// (default 6 s). Env override is for fast localhost tests only.
export function offlineAfterMs() {
  const raw = Number(process.env.BRIDGE_OFFLINE_MS);
  if (Number.isFinite(raw) && raw >= 50 && raw <= 120000) return Math.round(raw);
  return 6000;
}

// Stall after which a stream that already yielded bytes reconnects
// (default 45 s). Dormant connections (zero bytes: headset never
// attached, Go hub reuses the subscriber on reconnect) never trigger.
export function stallReconnectAfterMs() {
  const raw = Number(process.env.BRIDGE_STALL_MS);
  if (Number.isFinite(raw) && raw >= 50 && raw <= 300000) return Math.round(raw);
  return 45000;
}

// Opt-in fast path for genuine live speech (CLINIC_LOW_LATENCY=1). Off by
// default: every behavior above/below is the stock pipeline. The budget is
// measured from utterance closure (the audio segment handed to STT, hang
// silence already stripped) to transcript-ready; per-turn telemetry fences
// it as closeToTranscriptMs plus the stripped hangMs, so the live
// last-voiced-to-transcript time is hangMs + closeToTranscriptMs.
export function lowLatencyEnabled() {
  return process.env.CLINIC_LOW_LATENCY === "1";
}
export const LOW_LATENCY_STT_BUDGET_MS = 300;
// Trailing silence that must accumulate before speculating (strictly over).
export const LOW_LATENCY_EARLY_SILENCE_MS = 120;
// Earliest silence at which a settled, well-formed complete question may
// close the utterance early (the 400 ms hang still applies otherwise; a
// terminal '.'/'!' is never sufficient evidence of completion).
export const LOW_LATENCY_EARLY_CLOSE_SILENCE_MS = 260;
// Bounded wait for a pending speculation at closure before falling back to
// the authoritative transcribe. Longer than the stock 150 ms because the
// one-slot STT server keeps decoding an aborted request: restarting
// usually queues behind the stale decode and then decodes twice.
export const LOW_LATENCY_CLOSE_WAIT_MS = 300;
// Authoritative HTTP STT attempt bound in fast mode (stock: 15 s).
export const LOW_LATENCY_HTTP_TIMEOUT_MS = 5000;
// A slower HTTP failure never spawns a second decoder in fast mode; a fast
// failure (refused/reset) still may, as a rescue path.
export const LOW_LATENCY_HTTP_FALLBACK_MAX_MS = 400;
// Speculations per utterance in fast mode: the first, plus renewals only
// when a settled speculation was invalidated by resumed speech (its decode
// is finished, so the one-slot server is free). In-flight invalidations
// never renew.
export const LOW_LATENCY_MAX_SPECS_PER_UTTERANCE = 3;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Log helper: structured kv pairs only, never raw speech, never secrets.
const log = (...a) => console.error(...a);
function logKv(msg, kv = {}) {
  const parts = Object.entries(kv)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}=${v}`);
  log(`[bridge] ${msg}${parts.length ? ` ${parts.join(" ")}` : ""}`);
}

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

// Best-effort playback duration of a WAV buffer (ms), for echo inhibition.
export function wavDurationMs(buf) {
  try {
    if (!isWav(buf) || buf.length < 44) return 0;
    const sampleRate = buf.readUInt32LE(24) || 22050;
    const channels = buf.readUInt16LE(22) || 1;
    const dataLen = Math.max(0, buf.length - 44);
    const bytesPerSec = Math.max(1, sampleRate * channels * 2);
    return Math.round((dataLen / bytesPerSec) * 1000);
  } catch {
    return 0;
  }
}

async function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exam-bridge-"));
  try {
    return await fn(dir);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

// ------------------------------------------------------------------ TTS out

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

// speech-output.mjs is owned by a sibling worker and may not exist yet:
// dynamic import, cached, never throws. Expected export:
//   synthesizeSpeech({ actor, text }) -> { wav: Buffer, visemes?, engine? }
let speechOutputFn = null;
let speechOutputProbed = false;
async function loadSpeechOutput() {
  if (speechOutputProbed) return speechOutputFn;
  speechOutputProbed = true;
  if (process.env.BRIDGE_SPEECH_OUTPUT === "0") return null;
  try {
    const mod = await import("./speech-output.mjs");
    if (mod && typeof mod.synthesizeSpeech === "function") {
      speechOutputFn = mod.synthesizeSpeech;
    }
  } catch {
    speechOutputFn = null;
  }
  return speechOutputFn;
}
export function resetSpeechOutputForTests() {
  speechOutputFn = null;
  speechOutputProbed = false;
}

function normalizeSpeechOutputResult(out) {
  if (!out) return null;
  const wav = Buffer.isBuffer(out) ? out : out?.wav;
  if (!isWav(wav) || wav.length <= 44) return null;
  const rawVisemes = Array.isArray(out?.visemes)
    ? out.visemes
    : Array.isArray(out?.phonemes)
      ? out.phonemes
      : null;
  return {
    wav,
    visemes: rawVisemes,
    engine: typeof out?.engine === "string" && out.engine ? out.engine : "speech-output",
  };
}

// Test seam: unit tests inject instant synthesis (no subprocess/audio).
let synthesizeOverride = null;
export function setSynthesizeForTests(fn) {
  synthesizeOverride = typeof fn === "function" ? fn : null;
}

// Unified synthesis: { wav: Buffer, visemes: Array|null, engine: string }.
// Prefers speech-output.mjs, then configured TTS binary, then say, then
// the tone fallback. Never throws; never logs raw text.
export async function synthesizeSpeechWithMeta(text, actor = "patient") {
  if (process.env.BRIDGE_SYNTH_THROW === "1") throw new Error("test synth throw");
  const clean = String(text ?? "");
  const a = actor === "nurse" ? "nurse" : "patient";
  if (synthesizeOverride) {
    try {
      const norm = normalizeSpeechOutputResult(await synthesizeOverride(clean, a));
      if (norm) return norm;
    } catch {
      // fall through to the normal chain
    }
  }
  if (!clean.trim()) return { wav: makeToneWav("...", 22050), visemes: null, engine: "tone-empty" };
  const viaModule = await loadSpeechOutput().catch(() => null);
  if (viaModule) {
    try {
      const out = await viaModule({ actor: a, text: clean });
      const norm = normalizeSpeechOutputResult(out);
      if (norm) return norm;
      logKv("tts module output unusable, falling back", { actor: a });
    } catch (err) {
      logKv("tts module failed, falling back", { actor: a, error: err?.message ?? err });
    }
  }
  const ttsBin =
    process.env.SPEECH_TTS_BIN ||
    (process.env.TTS_ENABLED === "1"
      ? process.env.SPEECH_CPP_BIN || process.env.MULTIMODAL_CPP_BIN || null
      : null);
  if (ttsBin) {
    const wav = await withTempDir(async (dir) => {
      const out = path.join(dir, "tts.wav");
      const template = parseArgsTemplate(process.env.TTS_ARGS_JSON, ["-o", "{wav}", "{text}"]);
      const args = fillTemplate(template, { wav: out, text: clean });
      const r = await run(ttsBin, args, { timeoutMs: 20000 });
      if (r.code !== 0 || !existsSync(out)) return null;
      const data = readFileSync(out);
      return isWav(data) ? data : null;
    });
    if (wav) return { wav, visemes: null, engine: "custom-tts" };
    log("[bridge] configured TTS binary failed; falling back");
  }
  if (process.env.BRIDGE_NO_SAY !== "1" && process.platform === "darwin" && existsSync(SAY_BIN)) {
    const trySay = async (voiceArgs) => withTempDir(async (dir) => {
      const out = path.join(dir, "say.wav");
      const r = await run(
        SAY_BIN,
        [...voiceArgs, "-o", out, "--data-format=LEI16@22050", clean],
        { timeoutMs: 20000 },
      );
      if (r.code !== 0 || !existsSync(out)) return null;
      const data = readFileSync(out);
      return isWav(data) && data.length > 44 ? data : null;
    });
    const voice = sayVoiceForActor(a);
    const wav = voice
      ? (await trySay(["-v", voice])) || (await trySay([]))
      : await trySay([]);
    if (wav) return { wav, visemes: null, engine: "say" };
    log("[bridge] /usr/bin/say output unusable; using tone fallback");
  }
  return { wav: makeToneWav(clean), visemes: null, engine: "tone" };
}

// Backward-compatible: resolves to the WAV Buffer only.
async function synthesizeSpeech(text, actor = "patient") {
  const meta = await synthesizeSpeechWithMeta(text, actor);
  return meta.wav;
}

// ------------------------------------------------------------------ voice status

export const VOICE_STAGES = [
  "listening",
  "capturing",
  "transcribing",
  "thinking",
  "synthesizing",
  "speaking",
  "offline",
];

let lastVoiceStatusKey = "";
let lastVoiceStatusAt = 0;
// Serializes status POSTs so the exam server observes call order (a slow
// "capturing" fetch can otherwise land after "transcribing"). The dedupe
// key is reserved synchronously to collapse concurrent duplicates, and
// rolled back when the fetch fails so the next transition retries.
let voiceStatusChain = Promise.resolve();
export function resetVoiceStatusForTests() {
  lastVoiceStatusKey = "";
  lastVoiceStatusAt = 0;
  voiceStatusChain = Promise.resolve();
}

// POST /hook/voice-status on transitions only (server endpoint is added
// separately: refused connections / non-2xx are swallowed but NOT marked
// as sent, so the next transition retries). Returns true only on HTTP 2xx.
// Stages of a learner's turn pass its encounterId so the server can refuse
// them after a reset; microphone stages (listening, offline) omit it.
export async function postVoiceStatus(stage, actor = "", engine, encounterId) {
  if (!VOICE_STAGES.includes(stage)) return false;
  const a = actor === "patient" || actor === "nurse" ? actor : "";
  const key = `${stage}|${a}|${engine || ""}`;
  const now = Date.now();
  if (key === lastVoiceStatusKey && now - lastVoiceStatusAt < 5000) return false;
  const prevKey = lastVoiceStatusKey;
  const prevAt = lastVoiceStatusAt;
  lastVoiceStatusKey = key;
  lastVoiceStatusAt = now;
  const task = voiceStatusChain.then(async () => {
    try {
      const resp = await fetch(`${examBase()}/hook/voice-status`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          stage,
          actor: a,
          ...(engine ? { engine } : {}),
          ...(encounterId ? { encounterId } : {}),
        }),
        signal: AbortSignal.timeout(3000),
      });
      if (!resp.ok) throw new Error(`voice-status -> HTTP ${resp.status}`);
      return true;
    } catch {
      // status is best-effort telemetry; roll back the reservation so a
      // later transition with the same key retries instead of deduping.
      if (lastVoiceStatusKey === key) {
        lastVoiceStatusKey = prevKey;
        lastVoiceStatusAt = prevAt;
      }
      return false;
    }
  });
  voiceStatusChain = task.catch(() => {});
  return task;
}

export function lastVoiceStatus() {
  return { key: lastVoiceStatusKey, at: lastVoiceStatusAt };
}

// ------------------------------------------------- serialization + echo guard

// Shared mic-pipeline state: `busy` serializes utterance handling (one
// utterance at a time; newcomers drain instead of buffering), `capturing`
// marks an open VAD capture with an unhanded onset snapshot (so a queued
// browser reply waits instead of speaking into the open mic), and
// `suppressUntil` inhibits the mic for the whole reply sound + tail so the
// bridge never transcribes its own TTS echo.
export const bridgeState = {
  busy: false,
  capturing: false,
  suppressUntil: 0,
  drainedWhileBusy: 0,
  drainedWhileSuppressed: 0,
};

// Encounter ids from the exam server (absent on older servers). Each turn keeps
// the id it started under and sends it with every call, so the server refuses
// (HTTP 409) work that an operator reset has overtaken.
let knownEncounterId;
let spokenEncounterId; // encounter of the reply now holding the echo guard
let lastResetCheckAt = 0;
function noteEncounter(id) {
  if (typeof id === "string" && id) knownEncounterId = id;
}

// A reset stops the reply in the page, so stop muting the microphone for the
// rest of it. Called by the pending poller, which otherwise idles while muted.
export async function releaseEchoGuardAfterReset() {
  const spoken = spokenEncounterId;
  if (!spoken || bridgeState.busy || !isSuppressed()) return;
  if (Date.now() - lastResetCheckAt < 500) return;
  lastResetCheckAt = Date.now();
  const { encounterId } = await examGetHealth();
  if (!encounterId || encounterId === spoken || spokenEncounterId !== spoken) return;
  spokenEncounterId = undefined;
  bridgeState.suppressUntil = Math.min(bridgeState.suppressUntil, Date.now() + echoTailMs());
}

// Last completed mic turn's timing telemetry (numbers/enums only, never
// transcript text or secrets). Recorded by handleMicUtterance at every
// exit; peekLastTurnTiming() returns a copy or null.
let lastTurnTiming = null;
export function peekLastTurnTiming() {
  return lastTurnTiming ? { ...lastTurnTiming } : null;
}
export function resetLastTurnTimingForTests() {
  lastTurnTiming = null;
}

export function isSuppressed(now = Date.now()) {
  return now < bridgeState.suppressUntil;
}

// Mark the mic inhibited for a reply playback of durationMs plus tail.
export function noteReplyAudio(durationMs, { tailMs, encounterId } = {}) {
  spokenEncounterId = encounterId;
  const tail = tailMs !== undefined ? tailMs : echoTailMs();
  const dur = Number.isFinite(Number(durationMs)) && Number(durationMs) > 0
    ? Number(durationMs)
    : 1500;
  bridgeState.suppressUntil = Date.now() + dur + tail;
  return bridgeState.suppressUntil;
}

// True when afresh mic utterance must be dropped rather than handled.
export function shouldDrainMic(now = Date.now()) {
  if (bridgeState.busy) return "busy";
  if (now < bridgeState.suppressUntil) return "suppressed";
  return null;
}

export function resetBridgeStateForTests() {
  bridgeState.busy = false;
  bridgeState.capturing = false;
  bridgeState.suppressUntil = 0;
  bridgeState.drainedWhileBusy = 0;
  bridgeState.drainedWhileSuppressed = 0;
  lastTurnTiming = null;
  knownEncounterId = spokenEncounterId = undefined;
  lastResetCheckAt = 0;
}

// Shared speaking -> listening fallback. Timers can fire slightly early;
// an early fire must never stick on "speaking" forever. When the timer
// fires while still echo-suppressed it re-arms for the remainder (plus a
// small slack) instead of dropping. A busy turn owns the cue, so it is
// never overwritten. Only a still-current speaking status transitions.
export const SPEAKING_FALLBACK_SLACK_MS = 60;
export function scheduleSpeakingFallback() {
  const delay = Math.max(0, bridgeState.suppressUntil - Date.now()) + SPEAKING_FALLBACK_SLACK_MS;
  const timer = setTimeout(function recheck() {
    const now = Date.now();
    const drain = shouldDrainMic(now);
    if (drain === "suppressed") {
      const remain = bridgeState.suppressUntil - now;
      if (remain > 0) {
        const t = setTimeout(recheck, remain + SPEAKING_FALLBACK_SLACK_MS);
        t.unref?.();
      }
      return;
    }
    if (drain) return; // busy: a newer turn owns the cue
    if (lastVoiceStatusKey.startsWith("speaking|")) void postVoiceStatus("listening");
  }, delay);
  timer.unref?.();
  return timer;
}

// ------------------------------------------------------- gaze snapshot (onset)

// Latest gaze snapshot taken at speech ONSET (first loud VAD frame), not
// after STT completes: { gazeActor, phase, at, gen }. The mic path
// snapshots here; stdin/browser paths fall back to a live /health read.
// gen is the per-utterance onset generation: the slot is cleared
// synchronously at each onset and stale /health completions are dropped,
// so a previous turn (or a slower older fetch) can never authorize or
// route the current turn.
let onsetGaze = { gazeActor: undefined, phase: undefined, at: 0, gen: 0 };
let onsetGeneration = 0;
export function resetOnsetGazeForTests() {
  onsetGaze = { gazeActor: undefined, phase: undefined, at: 0, gen: 0 };
  onsetGeneration = 0;
}

// Test-only seam to establish a valid onset snapshot without network.
export function setOnsetGazeForTests(snap) {
  if (!snap) {
    onsetGaze = { gazeActor: undefined, phase: undefined, at: 0, gen: onsetGeneration };
    return;
  }
  onsetGaze = {
    gazeActor: snap.gazeActor,
    phase: snap.phase,
    at: snap.at || Date.now(),
    gen: onsetGeneration,
  };
}

export function peekOnsetGaze(maxAgeMs = 20000) {
  if (!onsetGaze.at) return null;
  if (Date.now() - onsetGaze.at > maxAgeMs) return null;
  return { ...onsetGaze };
}

// Fire-and-forget from the VAD onset callback; resolves fast and never
// blocks audio capture. Returns the snapshot (or null on failure).
// On failure the stored snapshot is cleared so a later utterance can
// never reuse a stale gaze from an earlier turn. Each onset's own promise
// always resolves with its own snapshot even when a newer onset has since
// cleared the slot; only the shared onsetGaze slot write is guarded by
// generation, so two onsets in one buffer can never share or swap
// snapshots via the global.
export async function snapshotGazeAtOnset() {
  const gen = onsetGeneration;
  // The id known when speech began wins over the /health answer: a reset may
  // land in between, and that speech belongs to the old encounter.
  const startedIn = knownEncounterId;
  try {
    const health = await examGetHealth();
    const gazeActor =
      health.gazeActor === "patient" || health.gazeActor === "nurse"
        ? health.gazeActor
        : undefined;
    const snap = { gazeActor, phase: health.phase, encounterId: startedIn ?? health.encounterId, at: Date.now(), gen };
    if (gen === onsetGeneration) onsetGaze = snap;
    return { ...snap };
  } catch {
    if (gen === onsetGeneration) {
      onsetGaze = { gazeActor: undefined, phase: undefined, at: 0, gen };
    }
    return null;
  }
}

// Synchronously begin a new onset generation: clears the gaze slot so
// early-STT gating and routing cannot observe the previous turn until
// this turn's own /health resolves. Shared by the VAD speech-start path
// and the test seam so both clear the slot identically. Called at VAD
// speech start before the async snapshotGazeAtOnset() fetch.
export function beginOnsetGaze() {
  onsetGeneration++;
  onsetGaze = { gazeActor: undefined, phase: undefined, at: 0, gen: onsetGeneration };
  return onsetGeneration;
}

export function beginOnsetGazeForTests() {
  return beginOnsetGaze();
}

// CLINIC_REQUIRE_GAZE=1 (set by the coordinator/supervisor): the mic path
// must have a real patient/nurse onset snapshot. "Away" ("") and fetch
// failures both snapshot as gazeActor undefined and gate the turn.
export function clinicRequireGaze() {
  return process.env.CLINIC_REQUIRE_GAZE === "1";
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

// Test seam: unit tests inject a fake transcriber instead of STT binaries.
let transcribeOverride = null;
export function setTranscribeForTests(fn) {
  transcribeOverride = typeof fn === "function" ? fn : null;
}

// OpenAI-compatible HTTP STT: POST <base>/v1/audio/transcriptions.
// Local http: loopback only, redirects rejected (never followed).
// Detailed variant reports outcome + attempt ms (never text beyond the
// transcript result itself) so callers can skip redundant second decoders:
//   ok          -> HTTP 2xx from the server (text may still be empty when
//                  the server decoded the audio and heard nothing)
//   http-error  -> non-2xx response
//   unreachable -> transport failure before any response
//   timeout     -> the attempt bound fired
//   aborted     -> the caller's signal fired
//   not-loopback/unconfigured -> no request was issued
// Preserve short-turn budgets; allow proportional decoding time for longer audio.
function sttTimeoutMs(baseMs, samples) {
  return Math.ceil(baseMs * Math.max(1, samples.length / (16000 * 10)));
}

async function transcribeViaHttpDetailed(samples, { signal } = {}) {
  const startedAt = Date.now();
  const done = (text, outcome) => ({ text, outcome, ms: Date.now() - startedAt });
  if (!sttBaseIsLoopback()) return done(null, "not-loopback");
  const base = trimEndChars(String(process.env.STT_BASE_URL || ""), "/");
  if (!base) return done(null, "unconfigured");
  const url = base.endsWith("/v1") ? `${base}/audio/transcriptions` : `${base}/v1/audio/transcriptions`;
  const form = new FormData();
  form.append("file", new Blob([encodeWavPcm16(samples, 16000)], { type: "audio/wav" }), "utt.wav");
  if (process.env.STT_MODEL) form.append("model", process.env.STT_MODEL);
  const timeout = AbortSignal.timeout(
    sttTimeoutMs(lowLatencyEnabled() ? LOW_LATENCY_HTTP_TIMEOUT_MS : 15000, samples),
  );
  let combined = timeout;
  let unlink = null;
  if (signal) {
    if (signal.aborted) return done(null, "aborted");
    if (typeof AbortSignal.any === "function") {
      combined = AbortSignal.any([signal, timeout]);
    } else {
      // No AbortSignal.any: link external abort to a local controller.
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort(signal.reason ?? new Error("aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      timeout.addEventListener?.("abort", () => ctrl.abort(timeout.reason ?? new Error("timeout")), { once: true });
      unlink = () => { try { signal.removeEventListener?.("abort", onAbort); } catch { /* ignore */ } };
      combined = ctrl.signal;
    }
  }
  try {
    const resp = await fetch(url, {
      method: "POST",
      body: form,
      signal: combined,
      redirect: "error",
    });
    unlink?.();
    if (!resp.ok) return done(null, "http-error");
    const json = await resp.json().catch(() => null);
    const text = String(json?.text ?? "").trim();
    return done(text.length > 0 ? text : null, "ok");
  } catch {
    unlink?.();
    if (signal?.aborted) return done(null, "aborted");
    if (timeout.aborted) return done(null, "timeout");
    return done(null, "unreachable");
  }
}

async function transcribeViaHttp(samples, opts = {}) {
  const detailed = await transcribeViaHttpDetailed(samples, opts).catch(() => null);
  return detailed?.text ?? null;
}

// Pure parser for binary-STT stdout (e.g. whisper-cli). Strips a leading
// "[HH:MM:SS.mmm --> HH:MM:SS.mmm]" timestamp prefix per line, then applies
// the stock filters (empty, entirely bracketed, whisper_ log lines) to what
// remains, and joins segments with single spaces. Returns null when nothing
// spoken remains. Never logs transcript text.
export function parseSttBinaryOutput(stdout) {
  const lines = String(stdout ?? "")
    .split("\n")
    .map((l) =>
      l
        .trim()
        .replace(
          /^\[\d+:\d{2}:\d{2}(?:\.\d+)?\s+-->\s+\d+:\d{2}:\d{2}(?:\.\d+)?\]\s*/,
          "",
        )
        .trim(),
    )
    .filter((l) => l.length > 0 && !/^\[.*\]$/.test(l) && !l.startsWith("whisper_"));
  const text = lines.join(" ").trim();
  return text.length > 0 ? text : null;
}

async function transcribeUtterance(samples, opts = {}) {
  if (transcribeOverride) return transcribeOverride(samples);
  if (process.env.STT_BASE_URL) {
    const det = await transcribeViaHttpDetailed(samples).catch(() => null);
    try { opts.onAttempt?.(det); } catch { /* telemetry never breaks STT */ }
    if (det?.text) return det.text;
    if (lowLatencyEnabled() && det) {
      // Fast mode redundancy cut: an HTTP 2xx means the server already
      // decoded this exact audio (empty text = heard nothing), and a slow
      // failure means a second spawn starts seconds late and still blows
      // the budget. Either way return null now instead of decoding twice.
      // Blank stays blank here: a binary decode of silence can hallucinate
      // words, while stock mode (below, unchanged) still rescues via binary.
      // Fast failures (refused/reset/http-error/not-loopback) fall through
      // to the binary rescue below, unchanged.
      if (det.outcome === "ok") return null;
      if (det.ms > LOW_LATENCY_HTTP_FALLBACK_MAX_MS) return null;
    }
  }
  const bin = resolveSttBin();
  if (!bin) return null;
  return withTempDir(async (dir) => {
    const wavPath = path.join(dir, "utt.wav");
    writeFileSync(wavPath, encodeWavPcm16(samples, 16000));
    const template = parseArgsTemplate(process.env.STT_ARGS_JSON, ["-f", "{wav}"]);
    const args = fillTemplate(template, { wav: wavPath });
    const r = await run(bin, args, { timeoutMs: sttTimeoutMs(8000, samples) });
    if (r.code !== 0) return null;
    return parseSttBinaryOutput(r.stdout);
  });
}

// ------------------------------------------------- early STT (opt-in spec.)

// Optional CLINIC_EARLY_STT=1: overlap recognition with the 400 ms VAD
// hang silence by speculatively transcribing the voiced portion once
// >~200 ms of trailing silence has accumulated. Local loopback HTTP
// Whisper only (never spawned binaries, never non-loopback hosts,
// http: only, redirects rejected), one speculation per utterance,
// cached text only. The reply/LLM pipeline still runs exclusively at
// utterance closure in handleMicUtterance, which reuses the cached text
// only on exact Int16Array value identity. Stale/resumed/mismatched
// speculations are aborted; a pending speculation is only awaited up to
// EARLY_STT_CLOSE_WAIT_MS at closure, then the authoritative transcribe
// runs instead. Coalesced input that closes in the same read safely
// misses (no invalid reuse). Gaze is per-utterance: the onset slot is
// cleared synchronously at speech start and stale /health completions
// are dropped, so a previous turn can never authorize this turn.
export function earlySttEnabled() {
  // CLINIC_LOW_LATENCY=1 includes the (tuned) early-STT speculation.
  return process.env.CLINIC_EARLY_STT === "1" || lowLatencyEnabled();
}

// Silence that must accumulate before speculating (strictly over ~200 ms).
export const EARLY_STT_SILENCE_MS = 200;
// Bounded wait for a pending speculation at utterance closure before
// falling back to the authoritative transcribe (avoids a 15 s stall on
// a one-slot local Whisper behind an abandoned request).
export const EARLY_STT_CLOSE_WAIT_MS = 150;

export function sttBaseIsLoopback() {
  const raw = String(process.env.STT_BASE_URL || "").trim();
  if (!raw) return false;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:") return false;
    const h = (u.hostname || "").toLowerCase();
    if (h === "localhost" || h === "::1" || h === "::ffff:127.0.0.1") return true;
    return /^127\.\d+\.\d+\.\d+$/.test(h);
  } catch {
    return false;
  }
}

export function earlySamplesEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

let earlyTranscribeOverride = null;
export function setEarlySttTranscribeForTests(fn) {
  earlyTranscribeOverride = typeof fn === "function" ? fn : null;
}

let earlySpec = null; // { epoch, samples, speechFrames, promise, text, settled, controller, startedAt, ms }
let earlyEpoch = 0;
let earlyLaunched = false; // one speculation per utterance, even if it stales
let earlyLaunchCount = 0; // launches this utterance (fast-mode renewal cap)
let lastEarlyTake = null; // { hit, waitedMs, overlapMs, specMs } of the last takeEarlyStt
export function resetEarlySttForTests() {
  try { earlySpec?.controller?.abort(new Error("reset")); } catch { /* ignore */ }
  earlySpec = null;
  earlyEpoch++;
  earlyLaunched = false;
  earlyLaunchCount = 0;
  lastEarlyTake = null;
}

function earlyGazeOk() {
  const s = peekOnsetGaze();
  return s?.gazeActor === "patient" || s?.gazeActor === "nurse";
}

function abortEarlySpec(reason) {
  const spec = earlySpec;
  if (!spec) return;
  try { spec.controller?.abort(reason ?? new Error("aborted")); } catch { /* ignore */ }
}

// Abort the in-flight speculation (if any) and free the slot. Safe to
// lose the overlap: the authoritative transcribe at closure still runs.
function invalidateEarlyStt() {
  abortEarlySpec(new Error("invalidate"));
  earlySpec = null;
  earlyEpoch++;
  earlyLaunched = false;
  earlyLaunchCount = 0;
}
export function invalidateEarlySttForTests() {
  invalidateEarlyStt();
}

// Fire-and-forget speculation hook called per mic chunk while VAD is
// still capturing. Returns the speculation promise or null. Never throws,
// never logs, never touches busy/capturing/suppress locks.
export function maybeStartEarlyStt(vad) {
  if (!earlySttEnabled()) return null;
  if (!vad || !vad.inSpeech) return null;
  if (earlySpec) {
    // Resumed speech after speculation: the voiced prefix grew, so the
    // cached run is stale and can never exact-match the final close.
    // Abort it (frees a one-slot local server) and spend the one-shot:
    // no second speculation this utterance. Fast-mode exception: when
    // the invalidated speculation had already SETTLED, its decode is
    // finished and the one-slot server is idle, so one renewal may be
    // spent later this utterance (capped). An in-flight speculation
    // never renews: the server may still be decoding it.
    if (vad.speechFrames !== earlySpec.speechFrames) {
      const wasSettled = earlySpec.settled === true;
      abortEarlySpec(new Error("resume"));
      earlySpec = null;
      earlyEpoch++; // superseded entry can never match the current epoch
      if (
        wasSettled &&
        lowLatencyEnabled() &&
        earlyLaunchCount < LOW_LATENCY_MAX_SPECS_PER_UTTERANCE
      ) {
        earlyLaunched = false;
      }
    } else return earlySpec.promise;
  }
  if (earlyLaunched) return null; // bound to one speculation per utterance
  if (shouldDrainMic()) return null;
  if (!sttBaseIsLoopback()) return null;
  const silenceNeededMs = lowLatencyEnabled()
    ? LOW_LATENCY_EARLY_SILENCE_MS
    : EARLY_STT_SILENCE_MS;
  if (!(vad.silenceRun * FRAME_MS > silenceNeededMs)) return null;
  if (!(vad.speechFrames >= vad.minFrames)) return null;
  if (!earlyGazeOk()) return null;
  const snapshot = typeof vad.snapshotVoiced === "function" ? vad.snapshotVoiced() : null;
  if (!snapshot || snapshot.length === 0) return null;
  const epoch = earlyEpoch;
  const speechFrames = vad.speechFrames;
  const samplesCopy = Int16Array.from(snapshot);
  const transcribeFn = earlyTranscribeOverride || transcribeViaHttp;
  const controller = new AbortController();
  const startedAt = Date.now();
  const p = (async () => {
    try {
      return await transcribeFn(Int16Array.from(samplesCopy), { signal: controller.signal });
    } catch {
      return null;
    }
  })();
  const entry = { epoch, samples: samplesCopy, speechFrames, promise: p, text: null, settled: false, controller, startedAt, ms: null };
  earlySpec = entry;
  earlyLaunched = true;
  earlyLaunchCount++;
  p.then(
    (text) => {
      if (earlySpec === entry && entry.epoch === earlyEpoch) {
        entry.text = text;
        entry.settled = true;
        entry.ms = Date.now() - startedAt;
      }
    },
    () => {
      if (earlySpec === entry && entry.epoch === earlyEpoch) entry.settled = true;
    },
  );
  return p;
}

// Consume a speculation at utterance closure. Returns trimmed text on
// exact sample value identity, else null (caller runs the normal
// authoritative transcribe). Single use. A still-pending speculation is
// only awaited up to EARLY_STT_CLOSE_WAIT_MS, then aborted and ignored
// so the authoritative call never queues behind it. Mismatches abort.
export async function takeEarlyStt(samples, opts = {}) {
  const takeStartedAt = Date.now();
  const record = (hit, waitedMs, overlapMs, specMs) => {
    lastEarlyTake = { hit, waitedMs, overlapMs, specMs };
  };
  if (!earlySttEnabled()) {
    record(0, 0, null, null);
    return null;
  }
  const spec = earlySpec;
  if (!spec || !spec.promise) {
    record(0, 0, null, null);
    return null;
  }
  if (!earlySamplesEqual(spec.samples, samples)) {
    if (earlySpec === spec) {
      abortEarlySpec(new Error("mismatch"));
      earlySpec = null;
    }
    record(0, Date.now() - takeStartedAt, null, spec.ms ?? null);
    return null;
  }
  const overlapMs =
    Number.isFinite(opts.closedAt) && spec.startedAt
      ? Math.max(0, Math.round(opts.closedAt - spec.startedAt))
      : null;
  let text = spec.settled ? spec.text : null;
  let waitedMs = 0;
  if (!spec.settled) {
    const waitMs = lowLatencyEnabled()
      ? LOW_LATENCY_CLOSE_WAIT_MS
      : EARLY_STT_CLOSE_WAIT_MS;
    try {
      const raced = await Promise.race([
        spec.promise.then((v) => ({ v })),
        new Promise((res) => setTimeout(() => res({ timeout: true }), waitMs)),
      ]);
      waitedMs = Date.now() - takeStartedAt;
      if (raced?.timeout) {
        if (earlySpec === spec) {
          abortEarlySpec(new Error("close-timeout"));
          earlySpec = null;
        }
        record(0, waitedMs, overlapMs, spec.ms ?? null);
        return null;
      }
      text = raced.v;
    } catch {
      waitedMs = Date.now() - takeStartedAt;
      text = null;
    }
  }
  if (earlySpec !== spec) {
    record(0, waitedMs, overlapMs, spec.ms ?? null);
    return null;
  }
  earlySpec = null;
  const clean = String(text ?? "").trim();
  record(clean ? 1 : 0, waitedMs, overlapMs, spec.ms ?? null);
  return clean ? clean : null;
}

// ------------------------------------------- low-latency early close

// Conservative completeness guard for fast-mode early closure. This only
// decides whether to stop waiting out the 400 ms hang; a "false" simply
// takes the stock path (400 ms hang, then the same settled speculation is
// reused on exact sample match), so it can never drop words by itself.
// Only a well-formed complete question may pass: interrogative start
// (wh-word or auxiliary inversion), >=3 words, no unreliable/garbled
// markers, and no trailing fragment word (conjunction, preposition,
// article, possessive, auxiliary, subject/object pronoun such as
// "am"/"me"/"him"/"them"/"us"). A terminal '.'/'!' (or ellipsis) is NOT
// proof of completion -- Whisper emits '.' at mid-sentence pauses -- so
// only '?' or an unpunctuated interrogative can pass; anything else,
// including statements and imperatives, waits for the 400 ms hang.
const LOW_LATENCY_INCOMPLETE_TRAILING_WORDS = new Set([
  "and", "or", "but", "so", "if", "when", "while", "because", "as", "than",
  "then", "with", "for", "to", "of", "in", "on", "at", "from", "by",
  "about", "into", "over", "under", "after", "before", "through", "during",
  "between", "among", "against", "within", "without", "upon", "per", "via",
  "the", "a", "an", "his", "her", "their", "your", "my", "its", "our",
  "it", "this", "that", "he", "she", "they", "we", "you", "i",
  "me", "him", "them", "us", "just", "not", "very", "much", "many", "more",
  "is", "am", "are", "was", "were", "be", "been", "being", "does", "do", "did",
  "can", "could", "will", "would", "shall", "should", "may", "might",
  "must", "has", "have", "had",
]);
const LOW_LATENCY_QUESTION_START_WORDS = new Set([
  "what", "where", "when", "why", "who", "whom", "which", "how",
  "is", "are", "was", "were", "do", "does", "did", "can", "could",
  "will", "would", "shall", "should", "may", "might", "must",
  "has", "have", "had",
]);
export function lowLatencyEarlyCloseSafe(text) {
  const clean = String(text ?? "").trim();
  if (!clean) return false;
  if (isUnreliableTranscript(clean).unreliable) return false;
  // '.'/'!'/ellipsis/dangling punctuation (incl. a spaced dash) blocks:
  // only a trailing '?' may act as terminal-punctuation evidence.
  if (!clean.endsWith("?") && /[-.!…]\s*$/.test(clean)) return false;
  if (/[,;:]\s*[.!?]*$/.test(clean) || /[-—–]\s*[.!?]*$/.test(clean)) return false;
  const unmarked = trimEndChars(clean, ".!?");
  if (clean.slice(unmarked.length).includes("...") || unmarked.trimEnd().endsWith("...")) return false;
  const words = clean.toLowerCase().match(/[a-z0-9']+/g) || [];
  if (words.length < 3) return false;
  if (!LOW_LATENCY_QUESTION_START_WORDS.has(words[0])) return false;
  if (LOW_LATENCY_INCOMPLETE_TRAILING_WORDS.has(words[words.length - 1])) return false;
  return true;
}

// Fast-mode early closure, checked per mic chunk while VAD is capturing.
// Returns { samples, closedAt, trailingSilenceMs } when the segment may
// close now, else null (capture continues to the stock 400 ms hang).
// Every safeguard is rechecked at close time, BEFORE any flush: opt-in
// on, not busy or echo-suppressed, a SETTLED speculation in the current
// epoch whose samples exactly match the live voiced prefix (frame-count
// equality alone is not enough -- a leftover spec from a drained turn
// must never authorize closing a different utterance), >=
// LOW_LATENCY_EARLY_CLOSE_SILENCE_MS of trailing silence, min speech
// satisfied, a current patient/nurse onset gaze (never a stale one),
// and a transcript that reads as a well-formed complete question.
// Resumed speech invalidates the speculation before this runs (frame
// count mismatch), so a mid-sentence pause that resumes in time can
// never be clipped by this path; the text is reused later only on exact
// sample identity by takeEarlyStt.
export function maybeEarlyCloseLowLatency(vad, { now = Date.now() } = {}) {
  if (!lowLatencyEnabled()) return null;
  if (!vad || !vad.inSpeech) return null;
  if (shouldDrainMic()) return null;
  const spec = earlySpec;
  if (!spec?.settled || !spec.text) return null;
  if (spec.epoch !== earlyEpoch) return null;
  if (spec.speechFrames !== vad.speechFrames) return null;
  if (!(vad.silenceRun * FRAME_MS >= LOW_LATENCY_EARLY_CLOSE_SILENCE_MS)) return null;
  if (!(vad.speechFrames >= vad.minFrames)) return null;
  if (!earlyGazeOk()) return null;
  if (!lowLatencyEarlyCloseSafe(spec.text)) return null;
  const live = typeof vad.snapshotVoiced === "function" ? vad.snapshotVoiced() : null;
  if (!live || !earlySamplesEqual(spec.samples, live)) return null;
  const trailingSilenceMs = vad.silenceRun * FRAME_MS;
  const samples = typeof vad.flush === "function" ? vad.flush() : null;
  if (!samples) return null;
  return { samples, closedAt: now, trailingSilenceMs };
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
  const resp = await fetch(`${examBase()}${pathname}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(EXAM_POST_TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`${pathname} -> HTTP ${resp.status}`);
  return resp.json().catch(() => ({}));
}

async function examGetHealth() {
  const resp = await fetch(`${examBase()}/health`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!resp.ok) throw new Error(`/health -> HTTP ${resp.status}`);
  const health = await resp.json();
  noteEncounter(health?.encounterId);
  return health;
}

// POST /hook/utterance without duplicating server-side work on uncertain
// responses. The server appends the transcript + generates the reply
// inside its own turn chain, so:
//   ok          -> server processed; use its reply (null reply = no local
//                  fallback, e.g. explicit patient/nurse role).
//   uncertain   -> server was reached (HTTP error / timeout / abort) but
//                  may already have processed; NEVER retry the POST and
//                  NEVER run a local fallback generation.
//   unreachable -> connection refused / DNS before any response; the exam
//                  server is down, so the local fallback may speak.
async function postUtteranceToExam(clean, gazeActor, encounterId) {
  try {
    const posted = await examPost("/hook/utterance", {
      role: "examinee",
      text: clean,
      source: "voice-bridge",
      gazeActor,
      encounterId,
    });
    return { status: "ok", reply: posted?.reply || null, encounterId: posted?.encounterId };
  } catch (err) {
    const msg = String(err?.message ?? err);
    if (
      /HTTP \d+/.test(msg) ||
      /abort|aborted|timeout|timed out/i.test(msg)
    ) {
      return { status: "uncertain", error: err };
    }
    return { status: "unreachable", error: err };
  }
}

// Classify a /hook/speak POST failure for echo-guard purposes:
//   uncertain   -> the WAV may already be playing server-side
//                  (abort/timeout after send, HTTP 5xx).
//   unreachable -> the server never got it (refused/DNS/reset, no HTTP
//                  response at all). Safe to retry later.
//   rejected    -> the server refused it (HTTP 4xx). Retrying is futile.
// Only "uncertain" arms the echo guard; only "unreachable" requeues.
function classifySpeakFailure(err) {
  const text = `${String(err?.name ?? "")} ${String(err?.message ?? err ?? "")}`;
  if (/abort|timeout|timed out/i.test(text)) return "uncertain";
  const m = text.match(/HTTP (\d+)/);
  if (m) return Number(m[1]) >= 500 ? "uncertain" : "rejected";
  return "unreachable";
}

// Unified examinee-speech flow (mic STT, stdin, or browser-originated
// text drained from the server queue): the exam server is the reply
// authority when reachable (it appends the transcript and runs the
// routed local-llama/scripted reply via llm-actor); when unreachable the
// bridge computes the same reply locally. Either way speech is
// synthesized with the routed actor's voice and posted to /hook/speak so
// only that humanoid lip-syncs.
//
// Serialized: returns { drained: 'busy' } instead of queueing when another
// utterance is already in flight. Gaze comes from the speech-ONSET
// snapshot when available (never re-read after STT).
async function handleExamineeText(text, opts = {}) {
  const clean = String(text).trim();
  if (!clean) return null;
  if (bridgeState.busy) {
    bridgeState.drainedWhileBusy++;
    logKv("drain utterance while busy", { chars: clean.length });
    return { drained: "busy" };
  }
  const routeOpts = typeof opts === "string" ? { gazeActor: opts } : (opts || {});
  bridgeState.busy = true;
  try {
    return await examineePipeline(clean, routeOpts);
  } finally {
    bridgeState.busy = false;
  }
}

// Core reply pipeline; the caller holds bridgeState.busy for the whole
// utterance so newcomers drain instead of queueing behind it.
async function examineePipeline(clean, routeOpts = {}) {
  const t0 = Date.now();
  const source = routeOpts.source || "mic";
  const chars = clean.length;
  const words = clean.split(/\s+/).filter(Boolean).length;
  // Prefer the per-utterance onset snapshot; fall back to a live read for
  // paths without VAD onset (stdin, direct calls). Health/gaze come only
  // from a live exam response -- never from a stale cache.
  let gazeActor = routeOpts.gazeActor === "patient" || routeOpts.gazeActor === "nurse"
    ? routeOpts.gazeActor
    : undefined;
  let phase = "history";
  const snap = routeOpts.onset ? await routeOpts.onset : (source === "mic" ? peekOnsetGaze() : null);
  if (!gazeActor && snap?.gazeActor) gazeActor = snap.gazeActor;
  if (snap?.phase) phase = snap.phase;
  let encounterId = snap?.encounterId ?? routeOpts.encounterId;
  try {
    const health = (!snap || Date.now() - snap.at > 5000)
      ? await examGetHealth()
      : null;
    if (health) {
      phase = health.phase || phase;
      // Never relabel speech that started under an earlier encounter.
      encounterId ??= health.encounterId;
      // Head-gaze target last reported by the headset client (ExamState
      // is mirrored into /health): ambiguous follow-ups route to the
      // gazed-at actor even for mic/stdin speech with no onset snapshot.
      // Only a live /health read may supply this; a failed read leaves
      // gaze unset rather than reusing anything stale.
      if (!gazeActor && (health.gazeActor === "patient" || health.gazeActor === "nurse")) {
        gazeActor = health.gazeActor;
      }
    }
  } catch {
    // exam server unreachable yet; local reply below still applies only
    // when the utterance POST later proves unreachable (not uncertain)
  }
  // First thinking reflects the real onset actor once known (no extra
  // gaze network: only the already-resolved snapshot / live health above).
  // A failed post returns false and rolls back dedupe so the next
  // transition retries; an empty actor still posts with "".
  await postVoiceStatus("thinking", gazeActor === "patient" || gazeActor === "nurse" ? gazeActor : "", undefined, encounterId).catch(() => {});
  const tThink0 = Date.now();
  const posted = await postUtteranceToExam(clean, gazeActor, encounterId);
  encounterId ??= posted.encounterId;
  if (posted.status === "uncertain") {
    logKv("exam utterance uncertain, skipping local fallback", { source });
    await postVoiceStatus("listening", "").catch(() => {});
    return null;
  }
  let reply = posted.status === "ok" ? posted.reply : null;
  if (!reply && posted.status === "ok") {
    // Server processed the turn but returned no reply (explicit
    // patient/nurse role path): do not generate a second reply locally.
    await postVoiceStatus("listening", "").catch(() => {});
    return null;
  }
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
  if (!reply) {
    await postVoiceStatus("listening", "").catch(() => {});
    return null;
  }
  const replyText = reply.text;
  const actor = reply.actor === "nurse" ? "nurse" : "patient";
  await postVoiceStatus("thinking", actor, undefined, encounterId);
  const tSynth0 = Date.now();
  await postVoiceStatus("synthesizing", actor, undefined, encounterId);
  let tts;
  try {
    tts = await synthesizeSpeechWithMeta(replyText, actor);
  } catch (err) {
    logKv("synthesis failed", { actor, error: err?.message ?? err });
    await postVoiceStatus("listening", "").catch(() => {});
    return null;
  }
  const synthMs = Date.now() - tSynth0;
  const playMs = Math.max(400, wavDurationMs(tts.wav));
  try {
    await examPost("/hook/speak", {
      encounterId,
      actor,
      text: replyText,
      anim: reply.anim,
      wavBase64: tts.wav.toString("base64"),
      ttftMs: reply.llmStats?.ttftMs,
      tokPerSec: reply.llmStats?.tokPerSec,
      // External phoneme timestamps from speech-output (or a caller
      // override); omitted -> the server auto-generates visemes from
      // text + WAV RMS (/tts/visemes.json).
      ...((Array.isArray(routeOpts.visemes) && routeOpts.visemes.length > 0)
        ? { visemes: routeOpts.visemes }
        : (Array.isArray(tts.visemes) && tts.visemes.length > 0
          ? { visemes: tts.visemes }
          : {})),
    });
  } catch (err) {
    // Uncertain delivery (timeout/abort/5xx after the WAV left): the
    // server may already be playing, so arm the echo guard and keep the
    // speaking cue with the shared guarded fallback instead of posting
    // listening immediately. Unreachable/rejected failures arm nothing.
    if (classifySpeakFailure(err) === "uncertain") {
      noteReplyAudio(playMs, { encounterId });
      logKv("hook/speak uncertain, echo guard armed", { actor, error: err?.message ?? err });
      await postVoiceStatus("speaking", actor, tts.engine, encounterId).catch(() => {});
      scheduleSpeakingFallback();
    } else {
      logKv("hook/speak failed", { actor, error: err?.message ?? err });
      await postVoiceStatus("listening", "").catch(() => {});
    }
    return null;
  }
  noteReplyAudio(playMs, { encounterId });
  await postVoiceStatus("speaking", actor, tts.engine, encounterId);
  logKv("reply", {
    source,
    actor,
    replySource: reply.source || "scripted",
    engine: tts.engine,
    chars,
    words,
    replyChars: String(replyText).length,
    thinkMs: tSynth0 - tThink0,
    synthMs,
    totalMs: Date.now() - t0,
    sttMs: routeOpts.sttMs,
    closeToTranscriptMs: routeOpts.closeToTranscriptMs,
    hangMs: routeOpts.hangMs,
    gaze: gazeActor || "-",
  });
  // Keep "speaking" visible briefly, then fall back to listening (the
  // transition poster dedups, so a repeated listening post is free).
  // Guard: never overwrite a later offline/disconnect with a stale timer.
  scheduleSpeakingFallback();
  return { reply, engine: tts.engine, visemes: tts.visemes || null };
}

// Backward-compatible alias (older name for the same flow).
const handleClinicianText = handleExamineeText;

// Drain browser/headset-originated actor replies queued by the exam
// server (GET /hook/pending-tts) and speak them with per-actor voices.
// The pending-tts GET is a peek: it never holds the mic turn lock, so a
// slow or stalled endpoint cannot mute or clip live capture. A dedicated
// poll lock (invisible to shouldDrainMic) only coalesces overlapping
// ticks. After the fetch the mic is rechecked (busy, capturing,
// suppressed); a blocked job stays cached for the next tick (no synth
// yet, so nothing is lost or duplicated). The turn lock is claimed
// synchronously right after the recheck, so a mic completion in the same
// tick drains instead of speaking over this job.
let pendingJob = null;
let pendingPollActive = false;
export function resetPendingPollForTests() {
  pendingJob = null;
  pendingPollActive = false;
}
async function drainPendingTts() {
  // Coalesce overlapping ticks (the 160 ms poller can re-fire while a
  // slow GET is still in flight). This lock is NOT bridgeState.busy: the
  // mic path never observes it, so awaiting the GET clips no audio.
  if (pendingPollActive) return 0;
  pendingPollActive = true;
  try {
    // Skip the tick while the mic pipeline is busy, capturing, or
    // inhibited so a browser reply can never overlap (and echo into)
    // live capture. A cached job (if any) stays queued for the next
    // tick; with no cached job no fetch is issued at all.
    if (bridgeState.busy || bridgeState.capturing || isSuppressed()) return 0;
    if (!pendingJob) {
      // Peek with no turn lock held: awaiting this GET must never set
      // busy, or every poll would drain live mic PCM (VAD reset plus a
      // dropped chunk) and a stalled endpoint would hard-mute the mic.
      let resp;
      try {
        resp = await fetch(`${examBase()}/hook/pending-tts?limit=1`, {
          signal: AbortSignal.timeout(5000),
        });
      } catch {
        return 0;
      }
      if (!resp.ok) return 0;
      const body = await resp.json().catch(() => ({}));
      // Even an empty answer names the encounter. Without it, the first speech
      // after a reset would carry the old id and be refused.
      noteEncounter(body?.encounterId);
      const fetched = body?.jobs?.[0];
      if (!fetched) return 0;
      pendingJob = { ...fetched, encounterId: body.encounterId };
      // The fetch above awaited: recheck the mic before claiming the
      // turn. Capture or suppression that started mid-fetch keeps its
      // turn; the job stays cached for the next tick (no loss: nothing
      // was synthesized yet, so there is nothing to replay twice).
      if (bridgeState.busy || bridgeState.capturing || isSuppressed()) return 0;
    }
    // Claim the turn synchronously: no await runs between the recheck
    // above and this claim, so a mic completion starting in the same tick
    // observes busy and drains instead of speaking over this job, and a
    // second poll tick observes busy via its own recheck.
    const job = pendingJob;
    const { encounterId } = job;
    pendingJob = null;
    bridgeState.busy = true;
    try {
      const actor = job.actor === "nurse" ? "nurse" : "patient";
      const jobChars = String(job.text ?? "").length;
      await postVoiceStatus("synthesizing", actor, undefined, encounterId);
      logKv("browser utterance queued", { actor, chars: jobChars });
      let tts;
      try {
        tts = await synthesizeSpeechWithMeta(job.text, actor);
      } catch (err) {
        logKv("synthesis failed", { actor, error: err?.message ?? err });
        await postVoiceStatus("listening", "").catch(() => {});
        return 0;
      }
      const playMs = Math.max(400, wavDurationMs(tts.wav));
      try {
        await examPost("/hook/speak", {
          encounterId,
          actor,
          text: job.text,
          anim: job.anim,
          wavBase64: tts.wav.toString("base64"),
          ttftMs: job.llmStats?.ttftMs,
          tokPerSec: job.llmStats?.tokPerSec,
          ...((Array.isArray(tts.visemes) && tts.visemes.length > 0) ? { visemes: tts.visemes } : {}),
        });
      } catch (err) {
        const outcome = classifySpeakFailure(err);
        if (outcome === "uncertain") {
          // The server may already be playing the WAV (timeout/5xx after
          // receipt): arm the echo guard and keep the speaking cue with
          // the shared guarded fallback instead of posting listening
          // immediately. The job is dropped either way: replaying it
          // could speak twice.
          noteReplyAudio(playMs, { encounterId });
          logKv("pending-tts speak uncertain, echo guard armed", { actor, error: err?.message ?? err });
          await postVoiceStatus("speaking", actor, tts.engine, encounterId).catch(() => {});
          scheduleSpeakingFallback();
        } else if (outcome === "unreachable") {
          // The server never got the WAV (refused/DNS/reset before any
          // response): keep the job for the next tick and arm nothing.
          // Tradeoff: the next tick re-synthesizes; a WAV the server
          // silently swallowed would then speak twice. Connection-level
          // failures make that unlikely, and dropping the line is worse.
          if (!pendingJob) pendingJob = job;
          logKv("pending-tts speak unreachable, job kept", { actor, error: err?.message ?? err });
          await postVoiceStatus("listening", "").catch(() => {});
        } else {
          // Rejected (HTTP 4xx): the server will never play this job.
          // Drop it without arming the guard; retrying would fail again.
          logKv("pending-tts speak rejected, job dropped", { actor, error: err?.message ?? err });
          await postVoiceStatus("listening", "").catch(() => {});
        }
        return 0;
      }
      noteReplyAudio(playMs, { encounterId });
      await postVoiceStatus("speaking", actor, tts.engine, encounterId);
      logKv("browser utterance spoken", {
        actor,
        engine: tts.engine,
        chars: jobChars,
        playMs,
      });
      scheduleSpeakingFallback();
      return 1;
    } finally {
      bridgeState.busy = false;
    }
  } finally {
    pendingPollActive = false;
  }
}

let pollTimer = null;
let polling = false;
function startPendingPoller(intervalMs = 160) {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    if (polling) return;
    polling = true;
    try {
      await releaseEchoGuardAfterReset();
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
  await postVoiceStatus("listening", "").catch(() => {});
  log(`[bridge] demo-stdin mode: type examinee lines, Ctrl-C to stop (exam server: ${examBase()})`);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const text = line.trim();
    if (!text) continue;
    try {
      await handleExamineeText(text, { source: "stdin" });
    } catch (err) {
      logKv("error handling line", { error: err?.message ?? err });
    }
  }
}

let sttWarned = false;

// --------------------------------------- transcript reliability (mic-only)

// Conservative mic-only guard against observed local-STT failure modes.
// Runs in handleMicUtterance AFTER transcription but BEFORE any
// /hook/utterance POST, LLM call, or local fallback generation. Stdin and
// browser text never pass through here, so they are unaffected.
//
// Rejected (unreliable) transcripts:
//   - STT prompt echo: exactly "Clinical interview." (case-insensitive,
//     optional trailing period) -- the MLX initial_prompt from stt-mlx.py
//     leaking back as the transcript.
//   - Vocabulary-only lists: ONLY a narrow recognizably echoed
//     near-verbatim multi-item hint list from the generic
//     STT_CLINICAL_VOCAB prompt in stt-mlx.py (no case facts, no personal
//     info). Require the distinctive repeated "vital signs, vitals"
//     phrase so a list of requested readings is still accepted.
//     Case and punctuation are normalized before matching.
//   - Empty or unusable fragments: no text, punctuation-only, or fewer than
//     2 alphanumeric characters.
//   - Narrowly bounded garbled requests: "latest" plus a non-clinical noun
//     from the observed hallucination ("titles"/"pal"), e.g. "What are the
//     latest titles in PAL?"; OR a clearly garbled combined
//     location+severity ask ("Where does it hurt and how does the pressure
//     right now?": where/hurt + "how does" + pressure/pain with no severity
//     word). Legitimate vitals asks ("What are the latest vitals and pulse?")
//     and legitimate combined asks ("... how bad is the pressure?") contain
//     neither pattern and always pass. Garbled turns get a brief scripted
//     clarification, never a guessed answer.
//
// Anything else -- including short natural asks ("Where is the pain?",
// "How bad is it?", "What is his pulse?") -- passes to the normal reply
// pipeline unchanged. No guessed facts are ever substituted.
export function isUnreliableTranscript(text) {
  const norm = String(text ?? "").trim();
  if (!norm) return { unreliable: true, reason: "empty" };
  const alnum = (norm.match(/[a-z0-9]/gi) || []).length;
  if (alnum < 2) return { unreliable: true, reason: "unusable-fragment" };
  const lower = norm.toLowerCase().replace(/\s+/g, " ").trim();
  // Normalize trailing punctuation so "Clinical interview.", "clinical
  // interview!!", etc. all match the STT initial-prompt echo.
  if (/^clinical interview[.!?]*$/.test(lower)) return { unreliable: true, reason: "prompt-echo" };
  const words = (lower.match(/[a-z]+/g) || []).join(" ");
  if (!/\d/.test(norm) && /^(?:clinical interview )?vital signs vitals pulse blood pressure(?: oxygen saturation)?(?: temperature)?(?: symptoms)?(?: allergies)?(?: medications)?$/.test(words)) {
    return { unreliable: true, reason: "vocab-list" };
  }
  if (/\blatest\b/i.test(norm) && /\btitles?\s+in\s+pals?\b/i.test(norm)) {
    return { unreliable: true, reason: "garbled-request" };
  }
  // Missing verb in the second clause. Preserve real follow-ups such as
  // "Where does it hurt and how does the pressure feel right now?"
  if (/\bwhere\b.*\b(?:hurt|hurts|pain|pressure)\b.*\b(?:how does|(?:now|how) that is) (?:the )?(?:pressure|pain)(?: right now)?[.?!]*$/i.test(lower)) {
    return { unreliable: true, reason: "garbled-request" };
  }
  return { unreliable: false, reason: "" };
}

// Brief role-appropriate clarification for unreliable mic transcripts.
// Plain words only: no symptoms, numbers, tests, diagnosis, or model
// mentions. Spoken via synthesizeSpeechWithMeta with honest scripted
// provenance (source "scripted"), never through the LLM.
export function clarificationForActor(actor) {
  if (actor === "nurse") return "Sorry, I did not catch that. Could you repeat that for him?";
  return "Sorry, I did not catch that. Could you say it again?";
}

export async function handleMicUtterance(samples, opts = {}) {
  const drain = shouldDrainMic();
  if (drain) {
    if (drain === "busy") bridgeState.drainedWhileBusy++;
    else bridgeState.drainedWhileSuppressed++;
    return { drained: drain };
  }
  // Claim the turn synchronously, before any await: a second completion
  // from the same chunk (or a waiter on the gaze onset below) must drain
  // instead of starting a duplicate STT/reply pipeline. The finally
  // releases, so gaze/no-STT skips below still free the lock.
  bridgeState.busy = true;
  const turnStartedAt = Date.now();
  const closedAt = Number.isFinite(opts.closedAt) ? opts.closedAt : turnStartedAt;
  // Per-turn timing telemetry (numbers/enums only, never text): closure ->
  // transcript is the latency budget fence; hangMs is the trailing silence
  // already stripped from the segment (only the mic stream knows it).
  const timing = {
    lowLatency: lowLatencyEnabled() ? 1 : 0,
    audioMs: Math.round(samples.length / 16),
    hangMs: Number.isFinite(opts.trailingSilenceMs) ? Math.round(opts.trailingSilenceMs) : undefined,
    closeToTranscriptMs: undefined,
    sttMs: 0,
    earlyHit: 0,
    earlyWaitMs: 0,
    specOverlapMs: undefined,
    specMs: undefined,
    httpMs: undefined,
    httpOutcome: undefined,
    sttPath: undefined,
    gaze: undefined,
    outcome: undefined,
  };
  const recordTiming = (outcome) => {
    timing.outcome = outcome;
    const snapshot = {};
    for (const [k, v] of Object.entries(timing)) {
      if (v !== undefined && v !== null) snapshot[k] = v;
    }
    lastTurnTiming = snapshot;
    return snapshot;
  };
  let onsetActor = "";
  let gazeSnap = null;
  // Fixed before any await: speech from before a reset must stay labelled
  // with its own encounter. The onset snapshot, when present, is more exact.
  let encounterId = knownEncounterId;
  try {
    // Gaze-gated mic (CLINIC_REQUIRE_GAZE=1): without a real patient/nurse
    // onset snapshot the frame is skipped before STT. Stdin/text never
    // passes through here so it is undisturbed.
    if (clinicRequireGaze()) {
      let snap = null;
      try {
        const o = opts.onset;
        if (o && typeof o.then === "function") snap = await o;
        else if (o && typeof o === "object" && ("gazeActor" in o || "at" in o)) snap = o;
        else snap = peekOnsetGaze();
      } catch {
        snap = null;
      }
      if (snap?.gazeActor !== "patient" && snap?.gazeActor !== "nurse") {
        await postVoiceStatus("listening", "").catch(() => {});
        return { skipped: "no-gaze", timing: recordTiming("no-gaze") };
      }
      gazeSnap = snap;
      encounterId = snap.encounterId ?? encounterId;
      onsetActor = snap.gazeActor;
      opts = { ...opts, onset: Promise.resolve(snap) };
    }
    if (!hasStt() && !transcribeOverride) {
      if (!sttWarned) {
        sttWarned = true;
        log(
          "[bridge] no STT configured (SPEECH_CPP_BIN / MULTIMODAL_CPP_BIN / whisper-cli / STT_BASE_URL); " +
            "ignoring raw mic audio. --demo-stdin, the browser Talk (Mic) button, and the web UI still work.",
        );
      }
      return { skipped: "no-stt", timing: recordTiming("no-stt") };
    }
    const tStt0 = Date.now();
    let clean = "";
    let sttMs = 0;
    const applyTakeTelemetry = () => {
      const take = lastEarlyTake;
      if (take) {
        timing.earlyWaitMs = take.waitedMs ?? 0;
        if (take.specOverlapMs != null) timing.specOverlapMs = take.specOverlapMs;
        if (take.specMs != null) timing.specMs = take.specMs;
      }
    };
    if (lowLatencyEnabled()) {
      // Fast path: start recognition FIRST. The onset snapshot was already
      // fetched at speech onset (and, when CLINIC_REQUIRE_GAZE=1, awaited
      // above before any STT), so awaiting it here only overlaps a still-
      // pending /health with decoding; the gaze still gates routing, which
      // happens after STT in the pipeline. The transcribing status POST is
      // fired without awaiting it: postVoiceStatus serializes fetches on
      // its internal chain, so stage order is preserved while STT no
      // longer waits behind a slow status RTT (up to its 3 s timeout).
      const sttPromise = (async () => {
        const earlyText = await takeEarlyStt(samples, { closedAt }).catch(() => null);
        applyTakeTelemetry();
        if (earlyText) {
          timing.earlyHit = 1;
          return { text: earlyText, path: "early" };
        }
        const text = await transcribeUtterance(samples, {
          onAttempt: (det) => {
            if (det) {
              timing.httpMs = det.ms;
              timing.httpOutcome = det.outcome;
            }
          },
        }).catch(() => null);
        return { text: String(text ?? "").trim(), path: "full" };
      })();
      if (!gazeSnap) {
        try {
          const o = opts.onset;
          if (o && typeof o.then === "function") {
            const snap = await o;
            encounterId = snap?.encounterId ?? encounterId;
            if (snap?.gazeActor === "patient" || snap?.gazeActor === "nurse") onsetActor = snap.gazeActor;
            // Keep the resolved snapshot for the pipeline (no re-fetch).
            opts = { ...opts, onset: Promise.resolve(snap) };
          } else if (o && typeof o === "object") {
            encounterId = o.encounterId ?? encounterId;
            if (o.gazeActor === "patient" || o.gazeActor === "nurse") onsetActor = o.gazeActor;
          } else {
            const cached = peekOnsetGaze();
            encounterId = cached?.encounterId ?? encounterId;
            if (cached?.gazeActor === "patient" || cached?.gazeActor === "nurse") onsetActor = cached.gazeActor;
          }
        } catch {
          // onset failure leaves actor "" (failed snapshot already cleared)
        }
      }
      if (!bridgeState.capturing) void postVoiceStatus("transcribing", onsetActor, undefined, encounterId).catch(() => {});
      const sttResult = await sttPromise;
      clean = sttResult.text;
      timing.sttPath = sttResult.path;
      sttMs = Date.now() - tStt0;
      timing.closeToTranscriptMs = Math.max(0, Date.now() - closedAt);
    } else {
      // Transcribing reflects the real onset actor once known (no extra
      // gaze network: only the already-queued onset promise / cache).
      // Empty actor still posts with ""; a failed post rolls back dedupe.
      if (!gazeSnap) {
        try {
          const o = opts.onset;
          if (o && typeof o.then === "function") {
            const snap = await o;
            encounterId = snap?.encounterId ?? encounterId;
            if (snap?.gazeActor === "patient" || snap?.gazeActor === "nurse") onsetActor = snap.gazeActor;
            // Keep the resolved snapshot for the pipeline (no re-fetch).
            opts = { ...opts, onset: Promise.resolve(snap) };
          } else if (o && typeof o === "object") {
            encounterId = o.encounterId ?? encounterId;
            if (o.gazeActor === "patient" || o.gazeActor === "nurse") onsetActor = o.gazeActor;
          } else {
            const cached = peekOnsetGaze();
            encounterId = cached?.encounterId ?? encounterId;
            if (cached?.gazeActor === "patient" || cached?.gazeActor === "nurse") onsetActor = cached.gazeActor;
          }
        } catch {
          // onset failure leaves actor "" (failed snapshot already cleared)
        }
      }
      if (!bridgeState.capturing) await postVoiceStatus("transcribing", onsetActor, undefined, encounterId).catch(() => {});
      const earlyText = await takeEarlyStt(samples, { closedAt }).catch(() => null);
      applyTakeTelemetry();
      if (earlyText) {
        timing.earlyHit = 1;
        timing.sttPath = "early";
        clean = earlyText;
        sttMs = Date.now() - tStt0;
      } else {
        const text = await transcribeUtterance(samples, {
          onAttempt: (det) => {
            if (det) {
              timing.httpMs = det.ms;
              timing.httpOutcome = det.outcome;
            }
          },
        }).catch(() => null);
        timing.sttPath = "full";
        sttMs = Date.now() - tStt0;
        clean = String(text ?? "").trim();
      }
      timing.closeToTranscriptMs = Math.max(0, Date.now() - closedAt);
    }
    timing.sttMs = sttMs;
    if (onsetActor) timing.gaze = onsetActor;
    if (!clean) {
      if (!bridgeState.capturing) await postVoiceStatus("listening", "").catch(() => {});
      return { skipped: "empty-transcript", sttMs, timing: recordTiming("empty-transcript") };
    }
    // Mic-only reliability guard: unreliable STT never reaches the exam
    // server (/hook/utterance), the local LLM, or the scripted fallback, so
    // no model, chart, or history mutation can occur. With a valid onset
    // actor the bridge speaks a brief scripted clarification (existing
    // synthesis + visemes) and arms the echo guard; without one it stays
    // silent. Stdin/browser text never passes through here.
    const reliability = isUnreliableTranscript(clean);
    if (reliability.unreliable) {
      const reason = reliability.reason || "unreliable-transcript";
      if (onsetActor !== "patient" && onsetActor !== "nurse") {
        if (!bridgeState.capturing) await postVoiceStatus("listening", "").catch(() => {});
        logKv("unreliable transcript skipped, no onset actor", { reason, chars: clean.length });
        return { skipped: "unreliable-transcript", reason, sttMs, timing: recordTiming("unreliable-transcript") };
      }
      logKv("unreliable transcript, asking for clarification", { reason, actor: onsetActor, chars: clean.length });
      await postVoiceStatus("thinking", onsetActor, undefined, encounterId).catch(() => {});
      await postVoiceStatus("synthesizing", onsetActor, undefined, encounterId).catch(() => {});
      const clarification = clarificationForActor(onsetActor);
      let tts;
      try {
        tts = await synthesizeSpeechWithMeta(clarification, onsetActor);
      } catch (err) {
        logKv("clarification synthesis failed", { actor: onsetActor, error: err?.message ?? err });
        await postVoiceStatus("listening", "").catch(() => {});
        return { skipped: "unreliable-transcript", reason, actor: onsetActor, sttMs, timing: recordTiming("unreliable-transcript") };
      }
      const playMs = Math.max(400, wavDurationMs(tts.wav));
      try {
        await examPost("/hook/speak", {
          encounterId,
          actor: onsetActor,
          text: clarification,
          anim: "nod",
          wavBase64: tts.wav.toString("base64"),
          // Explicit scripted provenance: the clarification is generated
          // locally, never from the LLM, so the server must not leave a
          // previous LLM replySource in place.
          replySource: "scripted",
          ...((Array.isArray(tts.visemes) && tts.visemes.length > 0) ? { visemes: tts.visemes } : {}),
        });
      } catch (err) {
        if (classifySpeakFailure(err) === "uncertain") {
          // Uncertain delivery (timeout/abort/5xx): the WAV may already be
          // playing, so keep the guard and the speaking cue with the
          // shared guarded fallback instead of posting listening too early.
          noteReplyAudio(playMs, { encounterId });
          logKv("clarification speak uncertain, echo guard armed", { actor: onsetActor, error: err?.message ?? err });
          await postVoiceStatus("speaking", onsetActor, tts.engine, encounterId).catch(() => {});
          scheduleSpeakingFallback();
        } else {
          logKv("clarification speak failed", { actor: onsetActor, error: err?.message ?? err });
          await postVoiceStatus("listening", "").catch(() => {});
        }
        return { skipped: "unreliable-transcript", reason, actor: onsetActor, sttMs, timing: recordTiming("unreliable-transcript") };
      }
      noteReplyAudio(playMs, { encounterId });
      await postVoiceStatus("speaking", onsetActor, tts.engine, encounterId);
      logKv("clarification reply", { actor: onsetActor, reason, engine: tts.engine, replyChars: clarification.length });
      scheduleSpeakingFallback();
      return {
        skipped: "unreliable-transcript",
        reason,
        actor: onsetActor,
        clarification: true,
        reply: { actor: onsetActor, text: clarification, anim: "nod", source: "scripted", llmStats: null },
        engine: tts.engine,
        visemes: tts.visemes || null,
        sttMs,
        timing: recordTiming("unreliable-transcript"),
      };
    }
    logKv("transcribed", {
      source: "mic",
      chars: clean.length,
      words: clean.split(/\s+/).filter(Boolean).length,
      sttMs,
      audioMs: timing.audioMs,
      earlyHit: timing.earlyHit,
      lowLatency: timing.lowLatency,
      sttPath: timing.sttPath,
      closeToTranscriptMs: timing.closeToTranscriptMs,
      hangMs: timing.hangMs,
      earlyWaitMs: timing.earlyWaitMs,
      specOverlapMs: timing.specOverlapMs,
      specMs: timing.specMs,
      httpMs: timing.httpMs,
      httpOutcome: timing.httpOutcome,
      budgetMs: LOW_LATENCY_STT_BUDGET_MS,
      gaze: onsetActor || "-",
    });
    const pipelineResult = await examineePipeline(clean, {
      ...opts,
      encounterId,
      source: "mic",
      sttMs,
      closeToTranscriptMs: timing.closeToTranscriptMs,
      hangMs: timing.hangMs,
    });
    const turnTiming = recordTiming(pipelineResult ? "reply" : "no-reply");
    return pipelineResult ? { ...pipelineResult, timing: turnTiming } : pipelineResult;
  } finally {
    bridgeState.busy = false;
  }
}

export async function streamMicOnce(signal, hooks = {}) {
  const url = `${micBase()}/api/mic/stream?rate=16000`;
  const headers = { Accept: "audio/L16" };
  if (process.env.OPENCLOUDXR_TOKEN) {
    headers.Authorization = `Bearer ${process.env.OPENCLOUDXR_TOKEN}`;
  }
  let resp;
  try {
    resp = await fetch(url, { headers, signal });
  } catch (err) {
    // External shutdown/abort while connecting: report, never throw.
    if (signal?.aborted) return { bytes: 0, utterances: 0, aborted: true, stalled: false };
    throw err;
  }
  if (!resp.ok || !resp.body) {
    throw new Error(`mic stream ${url} -> HTTP ${resp.status}`);
  }
  if (process.connected && process.send) process.send("mic-subscribed");
  // HTTP headers alone do not imply the wearer granted mic access.
  // Per-utterance onset queue: each VAD speech start pushes its own gaze
  // snapshot promise; each completed utterance (or false-start discard)
  // shifts exactly one entry so large HTTP chunks with several utterances
  // can never share or swap snapshots.
  const onsetQueue = [];
  // Closure metadata per completed utterance (samples identity -> timing
  // anchors for handleMicUtterance telemetry).
  const uttMeta = new Map();
  let inFlight = null;
  // A fresh capture session: drop any stale open-capture mark left by an
  // aborted attempt (its onset queue is gone with it).
  bridgeState.capturing = false;
  const vad = new VadSegmenter({
    tailFrames: 5, // 100 ms: quiet final sounds ("worse") are below the threshold
    onSpeechStart: () => {
      // A new utterance invalidates any prior speculation slot (aborts
      // the stale fetch so a one-slot server is freed).
      invalidateEarlyStt();
      // New onset generation via the shared helper (same clearing the
      // test seam uses) so early-STT gating cannot observe the previous
      // turn until this turn's own /health resolves.
      beginOnsetGaze();
      // Snapshot gaze NOW (fire-and-forget): by STT time it is stale.
      // Mark open capture first so a pending-TTS tick in the same window
      // waits instead of speaking into the open mic.
      bridgeState.capturing = true;
      // Never downgrade an in-flight transcribing/thinking turn: only
      // announce capturing from an idle (listening) state.
      if (!shouldDrainMic()) void postVoiceStatus("capturing", "").catch(() => {});
      const p = snapshotGazeAtOnset();
      onsetQueue.push(p);
      // Reflect the real onset actor once known (no extra gaze network:
      // only this already-queued snapshot). Guard: only correct while the
      // pipeline is still capturing with an empty actor AND this snapshot
      // is still the current generation, so a late stale snapshot can
      // never land after transcribing/thinking or overwrite a newer onset.
      // A failed post rolls back dedupe; an empty/failed snapshot posts nothing.
      p.then((snap) => {
        if (!snap || snap.gen !== onsetGeneration) return; // stale onset: never correct current status
        const a = snap?.gazeActor === "patient" || snap?.gazeActor === "nurse" ? snap.gazeActor : "";
        if (!a) return;
        if (lastVoiceStatusKey === "capturing||") {
          void postVoiceStatus("capturing", a).catch(() => {});
        }
      }).catch(() => {});
      try { hooks.onSpeechStart?.(); } catch { /* never break capture */ }
    },
    onSpeechDiscard: () => {
      // A discarded utterance (busy/suppressed reset or too-short
      // false start) can never reuse a speculation.
      invalidateEarlyStt();
      // The discarded segment is the newest onset. Older completed
      // segments in this same PCM chunk still need their own snapshots.
      onsetQueue.pop();
      if (onsetQueue.length === 0) bridgeState.capturing = false;
      try { hooks.onSpeechDiscard?.(); } catch { /* never break capture */ }
    },
  });
  const reader = resp.body.getReader();
  let pending = null;
  let bytes = 0;
  let utterances = 0;
  // Idle tracking (no per-packet timers): one occasional watchdog marks
  // offline once after offlineAfterMs() without PCM and reconnects a
  // stalled-but-live stream after stallReconnectAfterMs(). Dormant
  // connections (zero bytes: headset left, Go hub reuses the subscriber
  // on reconnect) are never aborted.
  let lastFrameAt = Date.now();
  let offlinePosted = false;
  let stalled = false;
  const offlineMs = offlineAfterMs();
  const stallMs = stallReconnectAfterMs();
  const cancelReader = () => {
    Promise.resolve().then(() => reader.cancel()).catch(() => {});
  };
  const onAbort = () => cancelReader();
  if (signal) {
    if (signal.aborted) {
      try { await reader.cancel(); } catch { /* closing */ }
      return { bytes: 0, utterances: 0, aborted: true, stalled: false };
    }
    try { signal.addEventListener("abort", onAbort, { once: true }); } catch { /* ignore */ }
  }
  const tickMs = Math.min(1000, Math.max(50, Math.floor(offlineMs / 3)));
  const watchdog = setInterval(() => {
    if (signal?.aborted || stalled) return;
    const idle = Date.now() - lastFrameAt;
    if (!offlinePosted && idle >= offlineMs) {
      offlinePosted = true;
      void postVoiceStatus("offline", "").catch(() => {});
    }
    if (!stalled && bytes > 0 && idle >= stallMs) {
      stalled = true;
      cancelReader();
    }
  }, tickMs);
  if (watchdog.unref) watchdog.unref();
  try {
    for (;;) {
      if (signal?.aborted) break;
      let read;
      try {
        read = await reader.read();
      } catch {
        // Cancelled by watchdog/abort, or transport error: end the loop.
        break;
      }
      const { done, value } = read;
      if (done) break;
      if (signal?.aborted) break;
      if (!value || value.byteLength === 0) continue;
      if (!bytes) log("[bridge] receiving mic PCM");
      bytes += value.byteLength;
      // Recovery: frames resumed after an offline mark. Post listening
      // immediately, then process this chunk normally (never dropped).
      lastFrameAt = Date.now();
      if (offlinePosted) {
        offlinePosted = false;
        void postVoiceStatus("listening").catch(() => {});
      }
    // Decode first so the trailing odd byte survives even when this chunk
    // is dropped: PCM byte alignment is preserved across busy/suppressed
    // chunks including odd boundaries.
    const decoded = pcmBytesToInt16(value, pending);
    pending = decoded.pending;
    if (shouldDrainMic()) {
      // Busy or echo-inhibited: drop live audio AND reset the VAD so no
      // buffered frames (e.g. our own reply) survive into the next turn.
      // The reset fires onSpeechDiscard, dropping the in-progress onset;
      // clear any remainder so nothing leaks into the next turn.
      vad.reset();
      onsetQueue.length = 0;
      bridgeState.capturing = false;
      continue;
    }
    if (!vad.inSpeech) {
      const lk = lastVoiceStatusKey;
      if (!lk || !lk.startsWith("listening|") || bytes === value.byteLength || Date.now() - lastVoiceStatusAt > 5000) {
        void postVoiceStatus("listening");
      }
    }
    const utterancesReady = vad.pushSamples(decoded.samples);
    for (const utt of utterancesReady) {
      uttMeta.set(utt, { closedAt: Date.now(), trailingSilenceMs: undefined });
    }
    // Optional overlap: speculate on the voiced portion while hang
    // silence accumulates. Fire-and-forget; never awaited here, never
    // blocks capture, never triggers a reply (reuse happens at closure).
    if (!utterancesReady.length) {
      try { maybeStartEarlyStt(vad); } catch { /* speculation never breaks capture */ }
      // Fast mode only: a settled, gaze-authorized, complete-looking
      // speculation may close the utterance before the 400 ms hang (all
      // safeguards rechecked inside); otherwise capture continues.
      try {
        const earlyClose = maybeEarlyCloseLowLatency(vad);
        if (earlyClose?.samples) {
          utterancesReady.push(earlyClose.samples);
          uttMeta.set(earlyClose.samples, {
            closedAt: earlyClose.closedAt,
            trailingSilenceMs: earlyClose.trailingSilenceMs,
          });
        }
      } catch { /* early close must never break capture */ }
    }
    if (!vad.inSpeech && !utterancesReady.length && lastVoiceStatusKey?.startsWith("capturing|")) {
      void postVoiceStatus("listening");
    }
    for (const utt of utterancesReady) {
      utterances++;
      const onsetForUtt = onsetQueue.length > 0 ? onsetQueue.shift() : null;
      const metaForUtt = uttMeta.get(utt);
      uttMeta.delete(utt);
      // Handed off: only onsets still awaiting a completion keep the
      // capture mark. The turn below claims busy synchronously, in the
      // same tick, so no poller can slip between this clear and the claim.
      bridgeState.capturing = onsetQueue.length > 0;
      const drain = shouldDrainMic();
      if (drain) {
        if (drain === "busy") bridgeState.drainedWhileBusy++;
        else bridgeState.drainedWhileSuppressed++;
        logKv("drain completed utterance", { reason: drain });
        continue;
      }
      // Continue reading while STT, generation and TTS run. Waiting here
      // would buffer the speaker echo in the HTTP client. Chain (never
      // overwrite) so end-of-stream awaits every started turn.
      const turn = handleMicUtterance(utt, { onset: onsetForUtt, ...(metaForUtt || {}) }).catch(err => {
        logKv("utterance handling failed", { error: err?.message ?? err });
      });
      if (inFlight === null) {
        inFlight = turn;
      } else {
        inFlight = inFlight.then(() => turn);
      }
    }
    }
  } finally {
    clearInterval(watchdog);
    bridgeState.capturing = false;
    try { signal?.removeEventListener?.("abort", onAbort); } catch { /* ignore */ }
  }
  // External shutdown/abort: never process the tail; return promptly.
  if (signal?.aborted) return { bytes, utterances, aborted: true, stalled };
  await inFlight;
  // A watchdog-driven reconnect (stalled) ends here too: the tail would
  // belong to a truncated turn, so only flush on a clean end.
  if (stalled) return { bytes, utterances, stalled, aborted: false };
  const tailTrailingSilenceMs = vad.silenceRun * FRAME_MS;
  const tail = vad.flush();
  if (tail && !shouldDrainMic()) {
    utterances++;
    const tailOnset = onsetQueue.length > 0 ? onsetQueue.shift() : null;
    onsetQueue.length = 0;
    try {
      await handleMicUtterance(tail, {
        onset: tailOnset,
        closedAt: Date.now(),
        trailingSilenceMs: tailTrailingSilenceMs,
      });
    } catch {
      // stream is ending anyway
    }
  } else {
    onsetQueue.length = 0;
  }
  return { bytes, utterances, stalled, aborted: false };
}

async function micMode() {
  startPendingPoller();
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  let warned = false;
  let emptyEnds = 0;
  while (!controller.signal.aborted) {
    try {
      const stats = await streamMicOnce(controller.signal);
      if (controller.signal.aborted) break;
      // Stream ended cleanly (server restart?): reconnect quietly. Empty
      // streams (zero bytes) back off longer and stay silent to avoid
      // reconnect log spam.
      if (stats && stats.bytes === 0) {
        emptyEnds++;
        await postVoiceStatus("offline", "").catch(() => {});
        await sleep(Math.min(15000, 2000 * Math.max(1, emptyEnds)));
      } else {
        emptyEnds = 0;
        await sleep(2000);
      }
    } catch (err) {
      if (controller.signal.aborted) break;
      await postVoiceStatus("offline", "").catch(() => {});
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
