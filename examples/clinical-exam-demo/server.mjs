// Clinical exam demo server: Colyseus (ws) + plain HTTP hooks + static
// hosting for public/, all on one port (default 2567).
//
// Colyseus 0.16 notes (verified against the installed packages):
//   - Server/Room come from @colyseus/core, transport from
//     @colyseus/ws-transport, schema types from @colyseus/schema 3.x.
//   - Passing an existing http.Server to WebSocketTransport and then
//     new Server({ transport }) preserves our request listeners for
//     non-matchmaking routes (attachMatchMakingRoutes chains them).
//   - @colyseus/schema 3.x type() decorators are applied manually here
//     because this is plain ESM Node with no TypeScript/decorator syntax.
//
// Run: npm start            (PORT env overrides the default 2567)
// Test: createExamServer() + listen(0) binds an ephemeral port.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Server, Room } from "@colyseus/core";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { Schema, type, ArraySchema } from "@colyseus/schema";
import { respond } from "./responder.mjs";
import { replyWithFallback, routeActor } from "./llm-actor.mjs";
import { normalizeGazeActor } from "./gaze.mjs";
import { textToVisemes, normalizeExternalVisemes } from "./visemes.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, "public");

export const PHASES = ["intro", "history", "vitals", "summary"];
export const PHASE_ANIMS = {
  intro: "wave",
  history: "nod",
  vitals: "point_chest",
  summary: "nod",
};
export const ANIM_NAMES = ["idle", "breathe", "nod", "cough", "point_chest", "wave"];
const MAX_TRANSCRIPT = 200;
const THINKING_MS = 200;

// ---------------------------------------------------------------- schema

export class TranscriptLine extends Schema {}
type("string")(TranscriptLine.prototype, "role");
type("string")(TranscriptLine.prototype, "text");
type("number")(TranscriptLine.prototype, "t");

// Live local-llama latency stats for the most recent LLM reply (mirrored
// into GET /health as lastLlmStats so the HUD can display TTFT / tok/s).
export class LlmStats extends Schema {
  constructor() {
    super();
    this.provider = "";
    this.model = "";
    this.ttftMs = 0;
    this.tokPerSec = 0;
  }
}
type("string")(LlmStats.prototype, "provider");
type("string")(LlmStats.prototype, "model");
type("number")(LlmStats.prototype, "ttftMs");
type("number")(LlmStats.prototype, "tokPerSec");

export class ExamState extends Schema {
  constructor() {
    super();
    this.examPhase = "intro";
    this.actorState = "idle";
    this.currentAnim = "wave";
    this.activeLine = "";
    this.ttsVersion = 0;
    this.activeActor = "patient";
    this.patientAnim = "wave";
    this.patientState = "idle";
    this.nurseAnim = "idle";
    this.nurseState = "idle";
    this.gazeActor = "";
    this.lastLlmStats = new LlmStats();
  }
}
type("string")(ExamState.prototype, "examPhase");
type("string")(ExamState.prototype, "actorState");
type("string")(ExamState.prototype, "currentAnim");
type([TranscriptLine])(ExamState.prototype, "transcript");
type("string")(ExamState.prototype, "activeLine");
type(["float32"])(ExamState.prototype, "lipAmps");
type("number")(ExamState.prototype, "ttsVersion");
// Multi-humanoid fields: actorState/currentAnim above mirror whichever
// per-actor fields belong to activeActor (backward compatible).
type("string")(ExamState.prototype, "activeActor");
type("string")(ExamState.prototype, "patientAnim");
type("string")(ExamState.prototype, "patientState");
type("string")(ExamState.prototype, "nurseAnim");
type("string")(ExamState.prototype, "nurseState");
// Head-gaze target reported by the client ('patient' | 'nurse' | '');
// resolves ambiguous examinee follow-ups to the gazed-at actor.
type("string")(ExamState.prototype, "gazeActor");
type(LlmStats)(ExamState.prototype, "lastLlmStats");

// ---------------------------------------------------------------- WAV utils

// Parse a WAV (or assume raw PCM16LE mono @22050 fallback).
// Returns { sampleRate, channels, bitsPerSample, dataOffset, dataLength }.
export function parseWav(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const fallback = {
    sampleRate: 22050,
    channels: 1,
    bitsPerSample: 16,
    dataOffset: 0,
    dataLength: buf.length,
  };
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF") return fallback;
  if (buf.toString("ascii", 8, 12) !== "WAVE") return fallback;
  let sampleRate = 22050;
  let channels = 1;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataLength = 0;
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === "fmt " && body + 16 <= buf.length) {
      channels = buf.readUInt16LE(body + 2) || 1;
      sampleRate = buf.readUInt32LE(body + 4) || 22050;
      bitsPerSample = buf.readUInt16LE(body + 14) || 16;
    } else if (id === "data") {
      dataOffset = body;
      dataLength = Math.min(size, buf.length - body);
      break;
    }
    off = body + size + (size % 2);
  }
  if (dataOffset < 0) return fallback;
  return { sampleRate, channels, bitsPerSample, dataOffset, dataLength };
}

export function wavDurationMs(buffer) {
  const w = parseWav(buffer);
  const bytesPerSec =
    w.sampleRate * w.channels * Math.max(1, w.bitsPerSample / 8);
  if (bytesPerSec <= 0) return 0;
  return Math.round((w.dataLength / bytesPerSec) * 1000);
}

// 30 Hz RMS envelope (0..1) from a PCM16 WAV payload, peak-normalized so
// quiet recordings still drive visible jaw motion; silence stays at 0.
export function computeLipAmps(buffer, fps = 30) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const w = parseWav(buf);
  const bytesPerSample = Math.max(1, w.bitsPerSample / 8);
  const frameBytes = Math.max(
    bytesPerSample * w.channels,
    Math.round((w.sampleRate / fps) * bytesPerSample * w.channels),
  );
  const rmsValues = [];
  let peak = 0;
  for (
    let start = w.dataOffset;
    start < w.dataOffset + w.dataLength;
    start += frameBytes
  ) {
    const end = Math.min(start + frameBytes, w.dataOffset + w.dataLength);
    let sumSq = 0;
    let n = 0;
    if (w.bitsPerSample === 16) {
      for (let p = start; p + 1 < end; p += 2) {
        const v = buf.readInt16LE(p) / 32768;
        sumSq += v * v;
        n++;
      }
    }
    const rms = n > 0 ? Math.sqrt(sumSq / n) : 0;
    rmsValues.push(rms);
    if (rms > peak) peak = rms;
  }
  return rmsValues.map((rms) =>
    peak > 1e-6 ? Math.min(1, Math.max(0, rms / peak)) : 0,
  );
}

// ------------------------------------------------------------ state holder

export function createExamHolder() {
  const state = new ExamState();
  state.transcript = new ArraySchema();
  state.lipAmps = new ArraySchema();
  if (!state.lastLlmStats) state.lastLlmStats = new LlmStats();
  return {
    state,
    rooms: new Set(),
    wav: null,
    // Current viseme track alongside the WAV: null until first
    // /hook/speak, then { ttsVersion, actor, durationSec, visemes }.
    visemeTrack: null,
    timer: null,
    // Actor replies awaiting TTS synthesis by voice-bridge.mjs (drained via
    // GET /hook/pending-tts). Bridge-originated utterances are synthesized
    // directly by the bridge from the /hook/utterance response instead.
    pendingTts: [],
    utteranceSeq: 0,
  };
}

export function plainLlmStats(state) {
  const s = state?.lastLlmStats;
  return {
    provider: s?.provider || "",
    model: s?.model || "",
    ttftMs: Number(s?.ttftMs) || 0,
    tokPerSec: Number(s?.tokPerSec) || 0,
  };
}

function setLastLlmStats(state, stats) {
  if (!stats) return;
  if (!state.lastLlmStats) state.lastLlmStats = new LlmStats();
  if (stats.provider !== undefined) state.lastLlmStats.provider = String(stats.provider ?? "");
  if (stats.model !== undefined) state.lastLlmStats.model = String(stats.model ?? "");
  if (stats.ttftMs !== undefined) state.lastLlmStats.ttftMs = Number(stats.ttftMs) || 0;
  if (stats.tokPerSec !== undefined) state.lastLlmStats.tokPerSec = Number(stats.tokPerSec) || 0;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function appendTranscript(holder, role, text) {
  const { state } = holder;
  const line = new TranscriptLine();
  line.role = role;
  line.text = text;
  line.t = Date.now() / 1000;
  state.transcript.push(line);
  while (state.transcript.length > MAX_TRANSCRIPT) state.transcript.shift();
  return line;
}

const ACTOR_IDLE_ANIM = { patient: "breathe", nurse: "idle" };

function normalizeActor(actor) {
  return actor === "nurse" ? "nurse" : "patient";
}

function setActorThinking(holder, actor) {
  const { state } = holder;
  const a = normalizeActor(actor);
  state.activeActor = a;
  state.actorState = "thinking";
  if (a === "patient") state.patientState = "thinking";
  else state.nurseState = "thinking";
}

function scheduleRevert(holder, durationMs, actor = "patient") {
  const { state } = holder;
  const a = normalizeActor(actor);
  if (holder.timer) clearTimeout(holder.timer);
  holder.timer = setTimeout(() => {
    holder.timer = null;
    if (a === "patient") {
      state.patientState = "idle";
      state.patientAnim = ACTOR_IDLE_ANIM.patient;
    } else {
      state.nurseState = "idle";
      state.nurseAnim = ACTOR_IDLE_ANIM.nurse;
    }
    if (state.activeActor === a) {
      state.actorState = "idle";
      state.currentAnim = ACTOR_IDLE_ANIM[a];
    }
  }, Math.max(50, durationMs));
  holder.timer.unref?.();
}

function estimateSpeechMs(text) {
  return Math.min(6000, Math.max(1600, String(text).length * 85));
}

function speakLine(holder, text, anim, durationMs, actor = "patient") {
  const { state } = holder;
  const a = normalizeActor(actor);
  const cleanAnim = ANIM_NAMES.includes(anim) ? anim : "nod";
  state.activeActor = a;
  state.actorState = "speaking";
  state.activeLine = text;
  state.currentAnim = cleanAnim;
  if (a === "patient") {
    state.patientState = "speaking";
    state.patientAnim = cleanAnim;
    state.nurseState = "idle";
    state.nurseAnim = ACTOR_IDLE_ANIM.nurse;
  } else {
    state.nurseState = "speaking";
    state.nurseAnim = cleanAnim;
    state.patientState = "idle";
    state.patientAnim = ACTOR_IDLE_ANIM.patient;
  }
  scheduleRevert(holder, durationMs, a);
}

// Patient replies to a clinician prompt for the current phase (scripted).
// Sets 'thinking' first, waits briefly, then speaks the scripted line.
export async function applyPatientReply(holder, clinicianText, { thinkingDelayMs = THINKING_MS } = {}) {
  const { state } = holder;
  setActorThinking(holder, "patient");
  if (thinkingDelayMs > 0) await sleep(thinkingDelayMs);
  const reply = respond(clinicianText, state.examPhase);
  appendTranscript(holder, "patient", reply.text);
  speakLine(holder, reply.text, reply.anim, estimateSpeechMs(reply.text), "patient");
  return reply;
}

// Routed actor reply to an examinee utterance: local-llama / mlx-lm when
// OPENCLINXR_LOCAL_LLAMA_BASE_URL is configured, scripted responder
// otherwise (llm-actor.replyWithFallback never throws).
export async function applyActorReply(holder, examineeText, { thinkingDelayMs = THINKING_MS, gazeActor, lastActor } = {}) {
  const { state } = holder;
  // Explicit per-utterance gaze wins; otherwise fall back to the latest
  // client-reported gaze target held in ExamState.gazeActor.
  const resolvedGaze = normalizeGazeActor(gazeActor) || normalizeGazeActor(state.gazeActor) || undefined;
  const actor = routeActor(examineeText, state.examPhase, {
    gazeActor: resolvedGaze,
    lastActor,
  });
  setActorThinking(holder, actor);
  const reply = await replyWithFallback({
    text: examineeText,
    phase: state.examPhase,
    actor,
    gazeActor: resolvedGaze,
    lastActor,
  });
  if (reply.source !== "llm" && thinkingDelayMs > 0) await sleep(thinkingDelayMs);
  appendTranscript(holder, reply.actor, reply.text);
  if (reply.llmStats) setLastLlmStats(state, reply.llmStats);
  speakLine(holder, reply.text, reply.anim, estimateSpeechMs(reply.text), reply.actor);
  return reply;
}

// Full utterance flow shared by the ws messages, /hook/utterance and tests.
// Roles 'examinee' and 'clinician' are identical (the headset wearer
// speaking) and trigger a routed patient/nurse reply; roles 'patient' and
// 'nurse' append that actor's own line and mark it active. Browser/ws
// originated examinee utterances queue a pending-TTS job for voice-bridge
// (unless opts.source === 'voice-bridge', where the bridge synthesizes
// speech itself from the returned reply).
export async function applyUtterance(holder, role, text, opts = {}) {
  const cleanText = String(text ?? "").slice(0, 2000);
  const { state } = holder;
  const gaze = normalizeGazeActor(opts?.gazeActor ?? opts?.gaze);
  if (gaze) state.gazeActor = gaze;
  if (role === "patient" || role === "nurse") {
    appendTranscript(holder, role, cleanText);
    state.activeActor = role;
    return { reply: null };
  }
  const storedRole = role === "examinee" ? "examinee" : "clinician";
  appendTranscript(holder, storedRole, cleanText);
  const reply = await applyActorReply(holder, cleanText, {
    gazeActor: gaze || undefined,
    lastActor: opts?.lastActor === "patient" || opts?.lastActor === "nurse" ? opts.lastActor : undefined,
  });
  if (opts?.source !== "voice-bridge") {
    holder.pendingTts = holder.pendingTts || [];
    holder.pendingTts.push({
      id: ++holder.utteranceSeq,
      actor: reply.actor,
      text: reply.text,
      anim: reply.anim,
      llmStats: reply.llmStats || null,
    });
    while (holder.pendingTts.length > 20) holder.pendingTts.shift();
  }
  return { reply };
}

export function applyAdvance(holder) {
  const { state } = holder;
  const idx = PHASES.indexOf(state.examPhase);
  const next = PHASES[(idx + 1 + PHASES.length) % PHASES.length];
  state.examPhase = next;
  state.currentAnim = PHASE_ANIMS[next];
  if (state.activeActor === "nurse") state.nurseAnim = PHASE_ANIMS[next];
  else state.patientAnim = PHASE_ANIMS[next];
  return next;
}

// Store a WAV, bump ttsVersion and compute the 30 Hz lip envelope.
// Optional actor ('patient' | 'nurse') selects which humanoid speaks /
// lip-syncs; optional ttftMs/tokPerSec update lastLlmStats for the HUD.
export function applySpeak(holder, { actor = "patient", text = "", anim = "nod", wavBase64, ttftMs, tokPerSec, visemes } = {}) {
  if (!wavBase64 || typeof wavBase64 !== "string") {
    throw new Error("wavBase64 is required");
  }
  const wav = Buffer.from(wavBase64, "base64");
  if (wav.length === 0) throw new Error("wavBase64 decoded to an empty buffer");
  const { state } = holder;
  const a = normalizeActor(actor);
  holder.wav = wav;
  state.ttsVersion += 1;
  const amps = computeLipAmps(wav, 30);
  state.lipAmps.clear();
  for (const loopAmp of amps) state.lipAmps.push(loopAmp);
  const durationMs = Math.max(400, wavDurationMs(wav));
  const durationSec = Math.max(0.001, wavDurationMs(wav) / 1000);
  // External phoneme timestamps (speech.cpp / Rhubarb / Piper) win when
  // supplied; otherwise auto-align visemes from text + the WAV RMS lip
  // envelope. Either way the track is stored next to the WAV.
  const external = Array.isArray(visemes) ? normalizeExternalVisemes(visemes) : [];
  const track = external.length > 0
    ? external
    : textToVisemes(String(text ?? ""), durationSec, amps);
  holder.visemeTrack = {
    ttsVersion: state.ttsVersion,
    actor: a,
    durationSec,
    visemes: track,
  };
  speakLine(holder, String(text).slice(0, 2000), anim, durationMs, a);
  if (ttftMs !== undefined || tokPerSec !== undefined) {
    setLastLlmStats(state, {
      provider: plainLlmStats(state).provider || "local-llama",
      ttftMs,
      tokPerSec,
    });
  }
  return {
    ttsVersion: state.ttsVersion,
    lipAmps: amps.length,
    durationMs,
    durationSec,
    visemeCount: track.length,
    actor: a,
    activeActor: state.activeActor,
  };
}

// ------------------------------------------------------------------- room

function broadcastExaminee(holder, payload, result) {
  const message = {
    role: "examinee",
    text: String(payload?.text ?? ""),
    gazeActor: normalizeGazeActor(payload?.gazeActor ?? payload?.gaze) || normalizeGazeActor(holder.state.gazeActor),
    reply: result?.reply ?? null,
  };
  for (const room of holder.rooms) {
    try {
      room.broadcast?.("examinee_utterance", message);
    } catch {
      // a disconnecting client must never break the utterance flow
    }
  }
}

export function createExamRoomClass(holder) {
  return class ExamRoom extends Room {
    onCreate() {
      this.autoDispose = false;
      this.setState(holder.state);
      holder.rooms.add(this);
      this.onMessage("prompt", async (_client, payload = {}) => {
        const text = typeof payload === "string" ? payload : payload?.text;
        if (text && String(text).trim()) {
          // VR-trigger prompt (urlbridge host has no mic): treat the
          // cycled clinical question as an examinee utterance so the
          // reply routes by content/gaze to patient or nurse with
          // speaking state, TTS job and viseme lip-sync attached.
          const gazeActor = typeof payload === "string" ? undefined : (payload?.gazeActor ?? payload?.gaze);
          const result = await applyUtterance(holder, "examinee", String(text), { gazeActor });
          broadcastExaminee(holder, { text: String(text), gazeActor }, result);
          return;
        }
        appendTranscript(holder, "clinician", "(prompt)");
        await applyPatientReply(holder, "", {});
      });
      this.onMessage("advance", () => {
        applyAdvance(holder);
      });
      // Head-gaze target from the client (throttled ~5 Hz, sent on
      // change): '' when neither actor is inside the gaze cone.
      this.onMessage("gaze", (_client, payload = {}) => {
        holder.state.gazeActor = normalizeGazeActor(payload);
      });
      this.onMessage("utterance", async (_client, payload = {}) => {
        const result = await applyUtterance(holder, payload?.role, payload?.text, {
          gazeActor: payload?.gazeActor ?? payload?.gaze,
          lastActor: payload?.lastActor,
        });
        broadcastExaminee(holder, payload, result);
      });
      // Headset browser Web Speech API path: the examinee (Quest wearer)
      // speaks in the page; the room runs the routed LLM/scripted reply and
      // broadcasts it to all clients (voice-bridge also drains the reply
      // via GET /hook/pending-tts for WAV synthesis + lip-sync).
      this.onMessage("examinee_utterance", async (_client, payload = {}) => {
        const text = typeof payload === "string" ? payload : payload?.text;
        const gazeActor = typeof payload === "string"
          ? undefined
          : (payload?.gazeActor ?? payload?.gaze);
        const result = await applyUtterance(holder, "examinee", text, {
          gazeActor,
          lastActor: typeof payload === "string" ? undefined : payload?.lastActor,
        });
        broadcastExaminee(holder, { text, gazeActor }, result);
      });
    }
    onDispose() {
      holder.rooms.delete(this);
    }
  };
}

// Default shared instance (used by the exported ExamRoom class).
export const defaultExamHolder = createExamHolder();
export const ExamRoom = createExamRoomClass(defaultExamHolder);

// ------------------------------------------------------------------- http

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req, limit = 8 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("request body too large");
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const STATIC_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wav": "audio/wav",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

async function serveStatic(req, res, pathname) {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    sendJson(res, 403, { ok: false, error: "forbidden" });
    return;
  }
  try {
    const data = await readFile(filePath);
    const type = STATIC_TYPES[path.extname(filePath)] ?? "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": type,
      "Content-Length": data.length,
      "Cache-Control": "no-store",
    });
    res.end(req.method === "HEAD" ? undefined : data);
  } catch {
    sendJson(res, 404, { ok: false, error: "not found" });
  }
}

export function createRequestHandler(holder) {
  return async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://localhost");
      const pathname = decodeURIComponent(url.pathname);
      const { state } = holder;

      if (req.method === "GET" && pathname === "/health") {
        sendJson(res, 200, {
          ok: true,
          phase: state.examPhase,
          actorState: state.actorState,
          currentAnim: state.currentAnim,
          activeLine: state.activeLine,
          ttsVersion: state.ttsVersion,
          transcriptLength: state.transcript.length,
          activeActor: state.activeActor,
          gazeActor: state.gazeActor || "",
          patientAnim: state.patientAnim,
          patientState: state.patientState,
          nurseAnim: state.nurseAnim,
          nurseState: state.nurseState,
          lastLlmStats: plainLlmStats(state),
        });
        return;
      }

      if (req.method === "POST" && pathname === "/hook/utterance") {
        const body = await readJsonBody(req);
        const { reply } = await applyUtterance(holder, body?.role, body?.text, {
          source: body?.source,
          gazeActor: body?.gazeActor ?? body?.gaze,
          lastActor: body?.lastActor,
        });
        sendJson(res, 200, { ok: true, reply });
        return;
      }

      // Pending actor replies for voice-bridge TTS synthesis (browser /
      // headset-originated utterances). Drains the queue.
      if (req.method === "GET" && pathname === "/hook/pending-tts") {
        const jobs = (holder.pendingTts || []).splice(0);
        sendJson(res, 200, { ok: true, jobs });
        return;
      }

      if (req.method === "POST" && pathname === "/hook/advance") {
        await readJsonBody(req).catch(() => ({}));
        const phase = applyAdvance(holder);
        sendJson(res, 200, { ok: true, phase, currentAnim: state.currentAnim });
        return;
      }

      if (req.method === "POST" && pathname === "/hook/speak") {
        const body = await readJsonBody(req);
        const result = applySpeak(holder, body ?? {});
        sendJson(res, 200, {
          ok: true,
          ...result,
          anim: state.currentAnim,
          activeActor: state.activeActor,
        });
        return;
      }

      if (req.method === "GET" && pathname === "/tts/current.wav") {
        if (!holder.wav) {
          sendJson(res, 404, { ok: false, error: "no TTS audio stored yet" });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "audio/wav",
          "Content-Length": holder.wav.length,
          "Cache-Control": "no-store",
        });
        res.end(holder.wav);
        return;
      }

      // Current phoneme/viseme track for lip-sync: { ttsVersion, actor,
      // durationSec, visemes: [{ t, v, open, wide, round }] }. External
      // engines (speech.cpp / Rhubarb / Piper) supply timestamps via
      // POST /hook/speak { visemes: [...] }; omitted -> auto-generated
      // from text + WAV RMS by applySpeak. 404 until the first speak.
      if (req.method === "GET" && pathname === "/tts/visemes.json") {
        if (!holder.visemeTrack) {
          sendJson(res, 404, { ok: false, error: "no viseme track stored yet" });
          return;
        }
        sendJson(res, 200, {
          ttsVersion: holder.visemeTrack.ttsVersion,
          actor: holder.visemeTrack.actor,
          durationSec: holder.visemeTrack.durationSec,
          visemes: holder.visemeTrack.visemes,
        });
        return;
      }

      if (req.method === "GET" || req.method === "HEAD") {
        await serveStatic(req, res, pathname);
        return;
      }

      sendJson(res, 404, { ok: false, error: "not found" });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
      } else {
        res.end();
      }
    }
  };
}

// ----------------------------------------------------------------- factory

export function createExamServer({ holder = createExamHolder(), greet = false } = {}) {
  const httpServer = createServer(createRequestHandler(holder));
  const transport = new WebSocketTransport({ server: httpServer });
  const server = new Server({ transport, greet, gracefullyShutdown: false });
  server.define("exam", createExamRoomClass(holder));

  let port = null;
  return {
    server,
    transport,
    httpServer,
    holder,
    state: holder.state,
    get port() {
      return port;
    },
    async listen(p = 2567) {
      await server.listen(p);
      const addr = httpServer.address();
      port = addr && typeof addr === "object" ? addr.port : p;
      return port;
    },
    async close() {
      if (holder.timer) {
        clearTimeout(holder.timer);
        holder.timer = null;
      }
      // Prefer Colyseus' own teardown (clears the Stats persist interval,
      // presence/driver) with a timeout so close() can never hang a test.
      try {
        await Promise.race([server.gracefullyShutdown(false), sleep(3000)]);
      } catch {
        // fall through to the manual teardown below
      }
      try {
        transport.shutdown();
      } catch {
        // already closed
      }
      try {
        clearInterval(transport.pingInterval);
      } catch {
        // no ping interval was started
      }
      try {
        httpServer.closeAllConnections?.();
      } catch {
        // older Node / already closed
      }
      await Promise.race([
        new Promise((resolve) => {
          try {
            httpServer.close(() => resolve());
          } catch {
            resolve();
          }
        }),
        sleep(2000),
      ]);
      // @colyseus/core Stats lazily loads @pm2/io metrics; its intervals
      // pin the event loop forever, so destroy the instance if present
      // (it registers itself as globalThis[Symbol.for("@pm2/io")]).
      try {
        globalThis[Symbol.for("@pm2/io")]?.destroy?.();
      } catch {
        // pm2 io not loaded in this process
      }
      port = null;
    },
  };
}

// -------------------------------------------------------------------- main

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const port =
    process.env.PORT !== undefined ? Number(process.env.PORT) : 2567;
  const app = createExamServer({ greet: true });
  await app.listen(port);
  console.log(
    `[clinical-exam-demo] listening on http://127.0.0.1:${app.port}/ ` +
      `(health: /health, tts: /tts/current.wav)`,
  );
  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
