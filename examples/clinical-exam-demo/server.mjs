// Clinical exam demo server: Colyseus (ws) + plain HTTP hooks + static
// hosting for public/, all on one port (default 2567).
//
// Colyseus 0.18 notes (verified against the installed packages):
//   - Server/Room come from @colyseus/core, transport from
//     @colyseus/ws-transport, schema types from @colyseus/schema 5.x.
//   - Passing an existing http.Server to WebSocketTransport and then
//     new Server({ transport }) preserves our request listeners for
//     non-matchmaking routes (attachMatchMakingRoutes chains them).
//   - @colyseus/schema 5.x type() decorators are applied manually here
//     because this is plain ESM Node with no TypeScript/decorator syntax.
//
// Run: npm start            (PORT env overrides the default 2567)
// Test: createExamServer() + listen(0) binds an ephemeral port.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Server, Room } from "@colyseus/core";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { Schema, type, ArraySchema } from "@colyseus/schema";
import { caseProgress } from "./case-progress.mjs";
import { affectForReply, loadCaseAffect } from "./case-affect.mjs";
import { DEFAULT_SCRIPT, respond } from "./responder.mjs";
import { replyWithFallback, routeActor } from "./llm-actor.mjs";
import { normalizeGazeActor } from "./gaze.mjs";
import { textToVisemes, normalizeExternalVisemes } from "./visemes.mjs";
import { trimEndChars } from "./trim-chars.mjs";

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
// A mistake in the case file stops the server here, not during an encounter.
const CASE_AFFECT = loadCaseAffect(DEFAULT_SCRIPT.affect);

// Bounded per-holder conversation history passed into replyWithFallback as
// history: [{ actor, question, answer }]. Role-safe (actor is always
// 'patient' | 'nurse') and length/char capped so prompts cannot grow
// without bound. Turns are serialized through holder.turnChain so
// concurrent utterances cannot interleave snapshot/push races.
export const MAX_HISTORY_TURNS = 10;
export const HISTORY_TURN_CHARS = 200;

// Voice pipeline stages reported by the bridge/desktop client via
// POST /hook/voice-status. 'offline' persists until replaced; every other
// stage expires after VOICE_TTL_MS and falls back to ''.
export const VOICE_STAGES = [
  "listening",
  "capturing",
  "transcribing",
  "thinking",
  "synthesizing",
  "speaking",
  "offline",
];
export const VOICE_TTL_MS = 15000;

// Per-client gaze entries expire when the client disconnects (onLeave) or
// goes quiet; desktop (non-immersive) entries never override an active
// immersive (XR) client.
export const GAZE_TTL_MS = 15000;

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
    this.chartVitals = "";
    this.ecgRequested = false;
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
    this.voiceStage = "";
    this.voiceActor = "";
    this.voiceEngine = "";
    this.replySource = "";
    this.motionVersion = 0;
    this.motionActor = "";
    this.encounterId = "";
    setAffect(this, "patient", CASE_AFFECT.patient.baseline);
    setAffect(this, "nurse", CASE_AFFECT.nurse.baseline);
  }
}
type("string")(ExamState.prototype, "examPhase");
type("string")(ExamState.prototype, "chartVitals");
type("boolean")(ExamState.prototype, "ecgRequested");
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
// Voice pipeline mirror (POST /hook/voice-status): stage/actor/engine
// plus the last reply origin ('llm' | 'replay' | 'scripted' | '').
type("string")(ExamState.prototype, "voiceStage");
type("string")(ExamState.prototype, "voiceActor");
type("string")(ExamState.prototype, "voiceEngine");
type("string")(ExamState.prototype, "replySource");
// Live Kimodo-MLX on-demand motion clip mirror (GET /motion/current.json).
type("number")(ExamState.prototype, "motionVersion");
type("string")(ExamState.prototype, "motionActor");
// Changes only on an operator reset, so a page can stop the old playback.
type("string")(ExamState.prototype, "encounterId");
// Facial cue per actor: the case's baseline, or the cue for the line being
// spoken. Names and 0..1 levels come from public/actor-affect.mjs.
type("string")(ExamState.prototype, "patientAffect");
type("number")(ExamState.prototype, "patientAffectLevel");
type("string")(ExamState.prototype, "nurseAffect");
type("number")(ExamState.prototype, "nurseAffectLevel");

function setAffect(state, actor, { cue, intensity }) {
  state[`${actor}Affect`] = cue;
  state[`${actor}AffectLevel`] = intensity;
}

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
  if (!(w.sampleRate > 0) || !(fps > 0)) return [];
  const bytesPerSample = Math.max(1, w.bitsPerSample / 8);
  const frameBytes = Math.max(1, bytesPerSample * w.channels);
  const totalFrames = Math.floor(w.dataLength / frameBytes);
  const rmsValues = [];
  let peak = 0;
  // Window boundaries in whole sample frames, derived from the window
  // index so rounding cannot drift from the client's floor(t * fps)
  // lookup (rounding the window to whole bytes starts every second
  // window mid-sample at e.g. 16 kHz, where 16000/30 is not integral).
  for (let i = 0; ; i++) {
    const startFrame = Math.round((i * w.sampleRate) / fps);
    if (startFrame >= totalFrames) break;
    const endFrame = Math.min(
      Math.round(((i + 1) * w.sampleRate) / fps),
      totalFrames,
    );
    const start = w.dataOffset + startFrame * frameBytes;
    const end = w.dataOffset + endFrame * frameBytes;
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

// One learner's encounter. Work captures the object when it starts; a reset
// aborts the signal, and aborted work must not touch the holder again. The id
// is random so it also differs after a server restart.
function newEncounter() {
  const controller = new AbortController();
  return { id: randomUUID(), controller, signal: controller.signal };
}

export function createExamHolder() {
  const state = new ExamState();
  const encounter = newEncounter();
  state.encounterId = encounter.id;
  state.transcript = new ArraySchema();
  state.lipAmps = new ArraySchema();
  if (!state.lastLlmStats) state.lastLlmStats = new LlmStats();
  return {
    state,
    encounter,
    rooms: new Set(),
    wav: null,
    // Current viseme track alongside the WAV: null until first
    // /hook/speak, then { ttsVersion, actor, durationSec, visemes }.
    visemeTrack: null,
    timer: null,
    // Actor ('patient' | 'nurse') owning the pending revert timer, or null.
    // setActorThinking cancels the timer only when it belongs to the actor
    // entering thinking, so the other actor's revert still fires on time.
    timerActor: null,
    // Actor replies awaiting TTS synthesis by voice-bridge.mjs (drained via
    // GET /hook/pending-tts). Bridge-originated utterances are synthesized
    // directly by the bridge from the /hook/utterance response instead.
    pendingTts: [],
    utteranceSeq: 0,
    // Bounded role-safe conversation history for replyWithFallback:
    // [{ actor: 'patient'|'nurse', question, answer }].
    history: [],
    findings: new Map(),
    transcriptTotal: 0,
    // Serializes whole utterance turns so concurrent calls cannot
    // interleave history snapshot/push or transcript/reply races.
    turnChain: Promise.resolve(),
    // Last reply origin ('llm' | 'replay' | 'scripted' | '') mirrored to state.
    replySource: "",
    // Voice pipeline status from POST /hook/voice-status:
    // { stage, actor, engine, updatedAt }.
    voice: { stage: "", actor: "", engine: "", updatedAt: 0 },
    // Per-client gaze reports keyed by Colyseus sessionId:
    // Map<sessionId, { gaze: ''|'patient'|'nurse', immersive: bool, t: ms }>.
    gazeClients: new Map(),
    // Latest live Kimodo-MLX motion clip: { motionVersion, actor, prompt, duration, frames, tracks }.
    motionClip: null,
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

// ------------------------------------------------------- turn serialization

// Enqueue fn behind holder.turnChain so concurrent utterance turns run one
// at a time (snapshot history -> reply -> push history -> transcript). The
// chain never rejects; each caller still receives its own result/error.
// A reset resolves the turn to null at once, queued or running, so callers
// (and the bridge's turn lock) do not wait on the old learner's model call.
export function runTurn(holder, fn) {
  const { signal } = holder.encounter;
  const step = () => (signal.aborted ? null : fn());
  const run = holder.turnChain.then(step, step);
  holder.turnChain = run.catch(() => {});
  return new Promise((resolve, reject) => {
    const onReset = () => resolve(null);
    signal.addEventListener("abort", onReset, { once: true });
    run.then(resolve, reject).finally(() => signal.removeEventListener("abort", onReset));
  });
}

// Start a clean encounter for the next learner. Only an explicit operator
// action calls this: joins and leaves also happen on network drops. State is
// changed in place so connected rooms see it. ttsVersion, motionVersion and
// utteranceSeq keep counting because clients compare them.
export function resetEncounter(holder) {
  const { state } = holder;
  holder.encounter.controller.abort();
  holder.encounter = newEncounter();
  holder.turnChain = Promise.resolve();
  clearTimeout(holder.timer);
  holder.timer = null;
  holder.timerActor = null;
  holder.wav = null;
  holder.visemeTrack = null;
  holder.motionClip = null;
  holder.pendingTts = [];
  holder.history = [];
  holder.findings.clear();
  holder.transcriptTotal = 0;

  state.transcript.clear();
  state.lipAmps.clear();
  const fresh = new ExamState();
  for (const key of [
    "examPhase", "chartVitals", "ecgRequested", "activeLine", "activeActor",
    "actorState", "currentAnim", "patientState", "patientAnim", "nurseState",
    "nurseAnim", "motionActor", "patientAffect", "patientAffectLevel",
    "nurseAffect", "nurseAffectLevel",
  ]) state[key] = fresh[key];
  setReplySource(holder, "");
  setLastLlmStats(state, { provider: "", model: "", ttftMs: 0, tokPerSec: 0 });
  // "listening" and "offline" describe the microphone; other stages belong
  // to the old learner's turn.
  const { stage, engine } = holder.voice;
  if (stage === "listening" || stage === "offline") {
    setVoiceStatus(holder, { stage, engine });
  } else {
    holder.voice = { stage: "", actor: "", engine: "", updatedAt: 0 };
    state.voiceStage = state.voiceActor = state.voiceEngine = "";
  }
  // Connected headsets keep reporting gaze; anything else is cleared.
  recomputeGaze(holder);
  state.encounterId = holder.encounter.id;
  return holder.encounter.id;
}

// ------------------------------------------------------------- history store

function normalizeHistoryActor(actor) {
  return actor === "nurse" ? "nurse" : "patient";
}

export function normalizeHistoryTurn(entry) {
  if (!entry || typeof entry !== "object") return null;
  const question = String(entry.question ?? "").slice(0, HISTORY_TURN_CHARS);
  const answer = String(entry.answer ?? "").slice(0, HISTORY_TURN_CHARS);
  if (!question && !answer) return null;
  return { actor: normalizeHistoryActor(entry.actor), question, answer };
}

// Onset specificity, least to most detailed. caseProgress guards later
// "today" answers within one call, but pushHistory charts one turn at a
// time, so this rank is what stops a follow-up downgrading the onset.
const ONSET_SPECIFICITY = { Today: 1, Yesterday: 2, "Yesterday afternoon": 3 };

function parseChest(value) {
  const text = String(value ?? "");
  const type = text.match(/\b(Tightness|Pressure)\b/i);
  const severity = /(?<!\d)\d+\s*\/\s*10/.exec(text);
  return {
    type: type ? type[1][0].toUpperCase() + type[1].slice(1).toLowerCase() : "",
    severity: severity ? severity[0].replace(/\s+/g, "") : "",
    exertional: /\bexertional\b/i.test(text),
  };
}

const NEGATION_CUES = new Set(["no", "not", "never", "without", "none", "nothing", "deny", "denies", "denied"]);

// True when a negation cue sits just before the phrase in the answer
// ("didn't start yesterday", "no rash", "not when walking").
function negatesPhrase(answer, phrase) {
  const text = String(answer ?? "").toLowerCase();
  const needle = String(phrase ?? "").toLowerCase().trim();
  if (!text || !needle) return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const match of text.matchAll(new RegExp(`\\b${escaped}\\b`, "g"))) {
    const before = text.slice(0, match.index).match(/[a-z0-9’']+/g) ?? [];
    if (before.slice(-4).some((w) => NEGATION_CUES.has(w) || w.endsWith("n't") || w.endsWith("n’t"))) return true;
  }
  return false;
}

// Wording that makes the held value more detailed than the new one: the
// held phrase itself plus the words only it carries.
function priorDetailPhrases(label, prior, next) {
  const phrases = [prior.toLowerCase()];
  const nextWords = new Set(next.toLowerCase().split(/[^a-z0-9/]+/).filter(Boolean));
  for (const word of prior.toLowerCase().split(/[^a-z0-9/]+/).filter(Boolean)) {
    if (!nextWords.has(word)) phrases.push(word);
  }
  if (label === "Chest") {
    if (/\bexertional\b/.test(prior) && !/\bexertional\b/.test(next)) phrases.push("exertion", "worse when");
    if (/\d\/10/.test(prior) && !/\d\/10/.test(next)) phrases.push("6 of 10", "6 out of 10");
  }
  return phrases;
}

// Merge a newly charted value into the one already held: a finding never
// loses detail once obtained, whatever order the details were reported in.
// The one exception is an explicit correction: when the new answer negates
// the held detail ("didn't start yesterday, it was today"), the corrected
// value replaces it, as a single caseProgress call would chart it.
// Pure: (label, prior, next, answer?) -> merged string.
export function mergeFindingValue(label, prior, next, answer = "") {
  if (!prior) return next;
  if (!next || prior === next) return prior;
  if (label === "Vitals") {
    return [...new Set([...prior.split(", "), ...next.split(", ")])].join(", ");
  }
  if (answer && priorDetailPhrases(label, prior, next).some((p) => negatesPhrase(answer, p))) return next;
  if (label === "Onset") {
    const rank = (v) => ONSET_SPECIFICITY[v] ?? 0;
    return rank(next) > rank(prior) ? next : prior;
  }
  if (label === "Chest") {
    // Keep the union of details (severity, exertional) across turns.
    // caseProgress calls every non-tightness chest hit "Pressure" (the
    // default), while "Tightness" appears only when the answer says so, so
    // an explicit Tightness is never diluted by a default Pressure.
    const p = parseChest(prior);
    const n = parseChest(next);
    const merged = [
      p.type === "Tightness" || n.type === "Tightness" ? "Tightness" : p.type || n.type,
      n.severity || p.severity,
      p.exertional || n.exertional ? "exertional" : "",
    ].filter(Boolean).join(" ");
    return merged || (next.length >= prior.length ? next : prior);
  }
  // Radiation ("Left jaw" over "Jaw"), Allergy ("Penicillin (rash)" over
  // "Penicillin") and Breathing ("... walking" over the plain value): the
  // more detailed wording is the longer one.
  return next.length > prior.length ? next : prior;
}

// Append a completed turn; keeps only the last MAX_HISTORY_TURNS entries.
export function pushHistory(holder, actor, question, answer) {
  const turn = normalizeHistoryTurn({ actor, question, answer });
  if (!turn) return holder.history;
  holder.history = holder.history || [];
  holder.history.push(turn);
  // Keep only the case's bounded set of disclosed findings after old dialogue
  // rolls off the model context. A manual phase change cannot reveal a value.
  const chart = holder.findings ??= new Map();
  for (const { label, value } of caseProgress([{ actor: turn.actor, question, answer }]).timeline) {
    chart.set(label, mergeFindingValue(label, chart.get(label), value, answer));
  }
  if (holder.state) {
    const { state } = holder;
    state.chartVitals = chart.get("Vitals") ?? "";
    state.ecgRequested = chart.has("ECG");
    const history = [...chart.keys()].some(k => k !== "Vitals" && k !== "ECG");
    const phase = state.chartVitals ? (history ? "summary" : "vitals") : (history ? "history" : "intro");
    if (PHASES.indexOf(phase) > PHASES.indexOf(state.examPhase)) state.examPhase = phase;
  }
  while (holder.history.length > MAX_HISTORY_TURNS) holder.history.shift();
  return holder.history;
}

// Copy for passing into replyWithFallback (callers must not mutate holder).
export function getHistory(holder) {
  return (holder.history || []).map((t) => ({ ...t }));
}

// ---------------------------------------------------------------- gaze store

function normalizeImmersive(value) {
  if (value === true) return true;
  if (value === false) return false;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (v === "true" || v === "1" || v === "xr" || v === "immersive") return true;
    if (v === "false" || v === "0" || v === "" || v === "desktop") return false;
  }
  if (typeof value === "number") return value !== 0;
  return false;
}

// Accept the gaze payload shapes sent by old + new clients:
//   'patient' | { gazeActor } | { gaze } | { actor } | { id } with optional
//   { immersive: boolean }. Returns { gaze, immersive }.
export function parseGazePayload(payload) {
  const obj = payload && typeof payload === "object" ? payload : null;
  const gaze = normalizeGazeActor(obj ?? payload);
  const immersive = normalizeImmersive(
    obj?.immersive ?? obj?.isImmersive ?? obj?.xr ?? false,
  );
  return { gaze, immersive };
}

function pruneGazeClients(holder, now = Date.now()) {
  if (!holder.gazeClients) holder.gazeClients = new Map();
  for (const [id, entry] of holder.gazeClients) {
    if (!entry || now - (entry.t || 0) > GAZE_TTL_MS) holder.gazeClients.delete(id);
  }
}

// Effective live gaze: when at least one immersive (XR) client is active,
// desktop reports are ignored entirely so a stale desktop gaze can never
// override XR; the most recent immersive report wins ('' included, i.e.
// looking away clears). With no immersive client present, the most recent
// desktop report wins. Prunes entries older than GAZE_TTL_MS.
export function recomputeGaze(holder, now = Date.now()) {
  pruneGazeClients(holder, now);
  const entries = [...(holder.gazeClients?.values() ?? [])];
  const immersive = entries.filter((e) => e && e.immersive);
  const pool = immersive.length > 0
    ? immersive
    : entries.filter((e) => e && !e.immersive);
  let best = null;
  for (const e of pool) {
    if (!best || (e.t || 0) >= (best.t || 0)) best = e;
  }
  const gaze = best ? normalizeGazeActor(best.gaze) : "";
  holder.state.gazeActor = gaze;
  return gaze;
}

export function setClientGaze(holder, sessionId, payload, now = Date.now()) {
  if (!holder.gazeClients) holder.gazeClients = new Map();
  const { gaze, immersive } = parseGazePayload(payload);
  const id = String(sessionId ?? "anon");
  holder.gazeClients.set(id, { gaze, immersive, t: now });
  return recomputeGaze(holder, now);
}

export function removeClientGaze(holder, sessionId, now = Date.now()) {
  holder.gazeClients?.delete(String(sessionId ?? "anon"));
  return recomputeGaze(holder, now);
}

// ------------------------------------------------------------ voice status

export function normalizeVoiceActor(actor) {
  return actor === "patient" || actor === "nurse" ? actor : "";
}

export function isVoiceStage(stage) {
  return VOICE_STAGES.includes(stage);
}

// Record a voice pipeline status (POST /hook/voice-status) and mirror it
// into schema state. Throws on unknown stage / bad shape.
export function setVoiceStatus(holder, { stage, actor = "", engine = "" } = {}, now = Date.now()) {
  if (!isVoiceStage(stage)) {
    throw new Error(`unknown voice stage: ${String(stage ?? "")}`);
  }
  const a = normalizeVoiceActor(actor);
  const e = String(engine ?? "").slice(0, 120);
  holder.voice = { stage, actor: a, engine: e, updatedAt: now };
  holder.state.voiceStage = stage;
  holder.state.voiceActor = a;
  holder.state.voiceEngine = e;
  return { ...holder.voice };
}

// Expire stale non-offline stages back to ''. 'offline' persists until
// replaced. Called on /health and before broadcasting state.
export function refreshVoiceStatus(holder, now = Date.now()) {
  const v = holder.voice || { stage: "", actor: "", engine: "", updatedAt: 0 };
  if (v.stage && v.stage !== "offline" && now - (v.updatedAt || 0) > VOICE_TTL_MS) {
    holder.voice = { stage: "", actor: "", engine: "", updatedAt: 0 };
    holder.state.voiceStage = "";
    holder.state.voiceActor = "";
    holder.state.voiceEngine = "";
  }
  return { ...holder.voice };
}

export function setReplySource(holder, source) {
  const s = source === "llm" || source === "scripted" || source === "replay" ? source : "";
  holder.replySource = s;
  holder.state.replySource = s;
  return s;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function appendTranscript(holder, role, text) {
  const { state } = holder;
  const line = new TranscriptLine();
  line.role = role;
  line.text = text;
  line.t = Date.now() / 1000;
  state.transcript.push(line);
  holder.transcriptTotal++;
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
  // A pending revert for this same actor must never fire mid-reply and drop
  // it back to idle while the new turn is still being generated. Cancel it
  // (and, defensively, the timer callback re-checks the state). A revert
  // belonging to the *other* actor is left alone so that actor still
  // returns to idle on time while this one stays thinking.
  if (holder.timer && holder.timerActor === a) {
    clearTimeout(holder.timer);
    holder.timer = null;
    holder.timerActor = null;
  }
  state.activeActor = a;
  state.actorState = "thinking";
  setAffect(state, a, CASE_AFFECT[a].baseline);
  // The previous speaking animation must not stay stuck while thinking.
  state.currentAnim = ACTOR_IDLE_ANIM[a];
  if (a === "patient") {
    state.patientState = "thinking";
    state.patientAnim = ACTOR_IDLE_ANIM.patient;
  } else {
    state.nurseState = "thinking";
    state.nurseAnim = ACTOR_IDLE_ANIM.nurse;
  }
}

function scheduleRevert(holder, durationMs, actor = "patient") {
  const { state } = holder;
  const a = normalizeActor(actor);
  if (holder.timer) clearTimeout(holder.timer);
  holder.timerActor = a;
  holder.timer = setTimeout(() => {
    if (holder.timerActor === a) holder.timerActor = null;
    holder.timer = null;
    // Defensive guard: if this actor entered thinking for a newer turn,
    // the stale revert must not change its state or actorState.
    const perActorState = a === "patient" ? state.patientState : state.nurseState;
    if (perActorState === "thinking") return;
    setAffect(state, a, CASE_AFFECT[a].baseline);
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
  for (const who of ["patient", "nurse"]) {
    setAffect(state, who, who === a ? affectForReply(CASE_AFFECT, a, text) : CASE_AFFECT[who].baseline);
  }
  scheduleRevert(holder, durationMs, a);
}

// Patient replies to a clinician prompt for the current phase (scripted).
// Sets 'thinking' first, waits briefly, then speaks the scripted line.
export async function applyPatientReply(holder, clinicianText, { thinkingDelayMs = THINKING_MS } = {}) {
  return runTurn(holder, async () => {
    const { state, encounter } = holder;
    setActorThinking(holder, "patient");
    if (thinkingDelayMs > 0) await sleep(thinkingDelayMs);
    if (encounter.signal.aborted) return null;
    const reply = respond(clinicianText, state.examPhase);
    appendTranscript(holder, "patient", reply.text);
    pushHistory(holder, "patient", clinicianText, reply.text);
    setReplySource(holder, "scripted");
    speakLine(holder, reply.text, reply.anim, estimateSpeechMs(reply.text), "patient");
    return reply;
  });
}

// Routed actor reply to an examinee utterance: local-llama / mlx-lm when
// OPENCLINXR_LOCAL_LLAMA_BASE_URL is configured, scripted responder
// otherwise (llm-actor.replyWithFallback never throws).
export function applyActorReply(holder, examineeText, opts = {}) {
  return runTurn(holder, () => generateReply(holder, examineeText, opts));
}

// Called inside the per-room turn chain. Never enqueue a nested turn.
// Returns null when the encounter was reset while the reply was pending.
async function generateReply(holder, text, opts) {
  const { state, encounter: { signal } } = holder;
  const gazeActor = normalizeGazeActor(opts.gazeActor ?? opts.gaze) ||
    normalizeGazeActor(state.gazeActor) || undefined;
  const lastActor = normalizeGazeActor(opts.lastActor) || undefined;
  const phase = state.examPhase;
  const actor = routeActor(text, phase, {
    preferGaze: opts.source === "voice-bridge" || opts.updateLiveGaze === false,
    gazeActor, lastActor,
  });
  setActorThinking(holder, actor);
  const reply = await replyWithFallback({
    text, phase, actor, gazeActor, lastActor, history: getHistory(holder),
    // A reset also frees the local model for the next learner.
    fetchImpl: (url, init) => fetch(url, {
      ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
    }),
  });
  const delay = opts.thinkingDelayMs ?? THINKING_MS;
  // Scripted lines keep the short thinking beat; live LLM streams already
  // take real time and deterministic replays answer instantly.
  if (reply.source === "scripted" && delay > 0) await sleep(delay);
  if (signal.aborted) return null;
  appendTranscript(holder, reply.actor, reply.text);
  pushHistory(holder, reply.actor, text, reply.text);
  setReplySource(holder, reply.source);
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
//
// Gaze handling: an explicit per-utterance gaze target routes this turn
// only. It is written to live ExamState.gazeActor solely for the HTTP hook
// path (opts.updateLiveGaze !== false with an explicit non-empty target,
// preserving the long-standing hook contract). Colyseus ws utterance
// messages pass updateLiveGaze: false so stale per-message targets can
// never overwrite the immersive-preferring live gaze tracked via the
// 'gaze' channel (see setClientGaze/recomputeGaze).
const MOTION_PATTERNS = [
  { re: /\b(?:raise|lift)\b.*\bboth\s+arms?\b/i, patient: "A seated person raises both arms slowly to shoulder height and lowers them back to their lap.", nurse: "A standing person raises both arms to shoulder height and lowers them gently." },
  { re: /\b(?:raise|lift)\b.*\bright\s+(?:arm|hand)\b/i, patient: "A seated person raises their right arm slowly to shoulder height, holds briefly, and lowers it back to their lap.", nurse: "A standing person raises their right arm smoothly and lowers it back down." },
  { re: /\b(?:raise|lift)\b.*\bleft\s+(?:arm|hand)\b/i, patient: "A seated person raises their left arm slowly to shoulder height, holds briefly, and lowers it back to their lap.", nurse: "A standing person raises their left arm smoothly and lowers it back down." },
  { re: /\b(?:shrug)\b/i, patient: "A seated person shrugs both shoulders upward gently and relaxes them.", nurse: "A standing person shrugs their shoulders lightly and relaxes." },
  { re: /\b(?:lean\s+forward|sit\s+forward|bend\s+forward)\b/i, patient: "A seated person leans forward carefully from the waist, pauses, and eases back upright.", nurse: "A standing person leans forward attentively and returns upright." },
  { re: /\b(?:deep\s+breath|breathe\s+deeply|inhale\s+deeply)\b/i, patient: "A seated person takes a slow deep breath lifting their chest and shoulders, then exhales slowly.", nurse: "A standing person takes a calm deep breath and relaxes their shoulders." },
  { re: /\b(?:turn\s+your\s+head|look\s+left\s+and\s+right|look\s+side\s+to\s+side)\b/i, patient: "A seated person turns their head slowly to the left, then to the right, and returns to center.", nurse: "A standing person turns their head smoothly left, then right, and back to center." },
  { re: /\b(?:wave\b(?!\s+of\b)|say\s+hello\b)/i, patient: "A seated person raises their right hand in a small polite wave and lowers it back.", nurse: "A standing person gives a warm small bedside wave with their right hand." },
  { re: /\b(?:point|show\s+me)\b.*\b(?:monitor|chart|screen)\b/i, patient: "A seated person gestures slightly toward the bedside monitor.", nurse: "A standing nurse gestures with their right hand toward the bedside monitor while explaining." },
];

// A movement counts only when the clause actually directs it: an
// imperative ("Raise both arms", "Please take a deep breath.") or a
// polite request ("Can you raise your right arm?"). History questions,
// subordinate mentions ("when you take a deep breath"), and negated
// instructions ("Do not raise...") leave the motion verb away from the
// clause head, so they never match.
const MOTION_VERB_RE = /^(?:raise|lift|shrug|lean|sit|bend|take|breathe|inhale|turn|look|wave|say|point|show)\b/i;
const MOTION_FILLER_RE = /^(?:let's|let\s+us|go\s+ahead(?:\s+and)?|please|kindly|now|right\s+now|okay|ok|alright|all\s+right|well|then|next|first|finally|just|slowly|gently|carefully|and|so|also|again|try\s+(?:to|and))\b[\s,.:;-]*/i;

function stripMotionFillers(text) {
  let out = String(text ?? "").trim();
  let prev;
  do {
    prev = out;
    out = out.replace(MOTION_FILLER_RE, "").trim();
  } while (out !== prev);
  return out.replace(/^[,.:;-]+/, "").trim();
}

// If clause is a directive, return its main action (starting at the
// motion verb, cut before any subordinate/purpose clause); else "".
function motionDirectiveMainClause(clause) {
  const text = stripMotionFillers(clause);
  if (!text) return "";
  let rest = null;
  // Speech-to-text often drops the comma after a greeting or name ("Okay Mr
  // Jones can you raise your right arm"), so a few words may come first, but
  // not question or subordinating words ("How long can you raise...").
  const lead = String.raw`^(?:(?!(?:how|when|whenever|if|what|why|where|which|who|that|before|after|while|does|did|do|not|never)\b)[\w'.-]+\s+){0,4}?`;
  const polite = text.match(new RegExp(String.raw`${lead}(?:can|could|will|would)\s+you\s+`, "i"));
  const declarative = text.match(
    /^i(?:\s+need|\s+want|\s+like|\s+would\s+like|'d\s+like|(?:'m|\s+am)\s+going\s+to\s+(?:ask|have|get)|'ll\s+(?:ask|have|get))\s+you(?:\s+to)?\s+/i,
  );
  if (polite) {
    // Motion verb must directly follow "you" (modulo fillers), so
    // "Can you tell me when you take a deep breath?" is not a request
    // to move, and "Can you not raise..." is a negated one.
    rest = stripMotionFillers(text.slice(polite[0].length));
  } else if (declarative) {
    rest = stripMotionFillers(text.slice(declarative[0].length));
  } else if (MOTION_VERB_RE.test(text)) {
    rest = text;
  }
  if (!rest || !MOTION_VERB_RE.test(rest)) return "";
  return rest
    .split(/\s(?:when|while|if|since|because|before|after)\b/i)[0]
    .split(/\sso\s+(?:i|we|you)\b/i)[0]
    .trim();
}

export function extractMotionPrompt(actor, text) {
  const s = String(text ?? "").trim().replace(/[’‘]/g, "'");
  if (!s) return "";
  const role = actor === "nurse" ? "nurse" : "patient";
  // Clauses in utterance order, so a request followed by a question
  // ("Take a deep breath. Does that hurt?") still triggers.
  for (const clause of s.split(/[.!?;,:\n]+/)) {
    const main = motionDirectiveMainClause(clause);
    if (!main) continue;
    for (const pat of MOTION_PATTERNS) {
      if (pat.re.test(main)) return pat[role];
    }
  }
  return "";
}

export function applyMotion(holder, payload = {}) {
  const { state } = holder;
  const actor = payload?.actor === "nurse" || payload?.role === "nurse" ? "nurse" : "patient";
  const tracks = payload?.tracks && typeof payload.tracks === "object" ? payload.tracks : null;
  const frames = Number(payload?.frames);
  const duration = Number(payload?.duration);
  if (!tracks || !Number.isInteger(frames) || frames < 2 || !Number.isFinite(duration) || duration <= 0) {
    throw new Error("valid tracks, frames (>=2), and duration (>0) are required");
  }
  state.motionVersion = (state.motionVersion || 0) + 1;
  state.motionActor = actor;
  holder.motionClip = {
    motionVersion: state.motionVersion,
    actor,
    prompt: String(payload?.prompt ?? "").slice(0, 240),
    duration,
    frames,
    elapsedMs: Number.isFinite(Number(payload?.elapsedMs)) ? Number(payload.elapsedMs) : 0,
    cached: Boolean(payload?.cached),
    tracks,
  };
  return {
    motionVersion: state.motionVersion,
    actor,
    duration,
    frames,
    bones: Object.keys(tracks).length,
  };
}

export async function triggerLiveMotion(holder, actor, prompt, opts = {}) {
  const baseUrl = trimEndChars(String(opts.motionUrl ?? process.env.MOTION_LOCAL_URL ?? "").trim(), "/");
  if (!baseUrl || !prompt) return null;
  const url = `${baseUrl}/generate`;
  const { signal } = holder.encounter;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt,
        role: actor === "nurse" ? "nurse" : "patient",
        duration: opts.duration ?? 3.2,
        steps: opts.steps ?? (Number(process.env.MOTION_STEPS) || 8),
      }),
      signal: AbortSignal.any([AbortSignal.timeout(opts.timeoutMs ?? 8000), signal]),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (signal.aborted || !data?.ok || !data?.tracks) return null;
    return applyMotion(holder, { ...data, actor });
  } catch {
    return null;
  }
}

// Resolves to { reply: null, dropped: true } when a reset overtakes the turn.
export async function applyUtterance(holder, role, text, opts = {}) {
  const result = await runTurn(holder, async () => {
    const cleanText = String(text ?? "").slice(0, 2000);
    const { state } = holder;
    const gaze = normalizeGazeActor(opts?.gazeActor ?? opts?.gaze);
    if (opts?.updateLiveGaze !== false && gaze) state.gazeActor = gaze;
    if (role === "patient" || role === "nurse") {
      appendTranscript(holder, role, cleanText);
      state.activeActor = role;
      return { reply: null };
    }
    const storedRole = role === "examinee" ? "examinee" : "clinician";
    appendTranscript(holder, storedRole, cleanText);
    // Start optional resident kimodo-mlx motion generation BEFORE LLM inference
    // using the routed actor so 8-step motion overlaps Qwen + Kokoro latency.
    const hasMotionUrl = Boolean(opts?.motionUrl || process.env.MOTION_LOCAL_URL);
    let preMotionActor = null;
    if (hasMotionUrl) {
      const gazeActor =
        normalizeGazeActor(opts?.gazeActor ?? opts?.gaze) ||
        normalizeGazeActor(state.gazeActor) ||
        undefined;
      const lastActor = normalizeGazeActor(opts?.lastActor) || undefined;
      const predictedActor = routeActor(cleanText, state.examPhase, {
        preferGaze: opts?.source === "voice-bridge" || opts?.updateLiveGaze === false,
        gazeActor,
        lastActor,
      });
      const preMotionPrompt = extractMotionPrompt(predictedActor, cleanText);
      if (preMotionPrompt) {
        preMotionActor = predictedActor;
        void triggerLiveMotion(holder, predictedActor, preMotionPrompt, opts);
      }
    }
    const reply = await generateReply(holder, cleanText, opts);
    if (!reply) return null;
    if (hasMotionUrl && reply.actor !== preMotionActor) {
      const motionPrompt = extractMotionPrompt(reply.actor, cleanText);
      if (motionPrompt) {
        void triggerLiveMotion(holder, reply.actor, motionPrompt, opts);
      }
    }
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
  });
  return result ?? { reply: null, dropped: true };
}

export function applyAdvance(holder) {
  const { state } = holder;
  const idx = PHASES.indexOf(state.examPhase);
  const next = PHASES[(idx + 1 + PHASES.length) % PHASES.length];
  state.examPhase = next;
  const actor = state.activeActor === "nurse" ? "nurse" : "patient";
  if (state[actor + "State"] !== "idle") return next;
  // Nor may the gesture take over the timer that ends the other actor's line.
  if (holder.timer && state[holder.timerActor + "State"] === "speaking") return next;
  state.currentAnim = PHASE_ANIMS[next];
  if (state.activeActor === "nurse") state.nurseAnim = PHASE_ANIMS[next];
  else state.patientAnim = PHASE_ANIMS[next];
  scheduleRevert(holder, 2000, actor);
  return next;
}

// Store a WAV, bump ttsVersion and compute the 30 Hz lip envelope.
// Optional actor ('patient' | 'nurse') selects which humanoid speaks /
// lip-syncs; optional ttftMs/tokPerSec update lastLlmStats for the HUD.
export function applySpeak(holder, { actor = "patient", text = "", anim = "nod", wavBase64, ttftMs, tokPerSec, visemes, replySource, source } = {}) {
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
  // Explicit provenance only when the caller supplies it (bridge
  // clarification speaks send replySource "scripted" so a previous LLM
  // origin does not persist). A normal /hook/speak with no source leaves
  // the last utterance replySource untouched. applySpeak never touches
  // transcript or history/chart findings.
  const explicitSource = replySource ?? source;
  if (explicitSource === "llm" || explicitSource === "scripted" || explicitSource === "replay") {
    setReplySource(holder, explicitSource);
  }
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

// True when the caller labelled its message with an earlier encounter.
// Unlabelled callers (older clients, scripts) act on the current one.
function namesOldEncounter(holder, payload) {
  const id = payload?.encounterId;
  return id != null && id !== holder.encounter.id;
}

function broadcastExaminee(holder, payload, result) {
  if (result?.dropped) return;
  const message = {
    role: "examinee",
    text: String(payload?.text ?? ""),
    // The utterance's own routing target only. Never fall back to live
    // ExamState.gazeActor here: that would broadcast a stale gaze as if it
    // were this utterance's target.
    gazeActor: normalizeGazeActor(payload?.gazeActor ?? payload?.gaze),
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
        if (namesOldEncounter(holder, payload)) return;
        const text = typeof payload === "string" ? payload : payload?.text;
        if (text && String(text).trim()) {
          // VR-trigger prompt (urlbridge host has no mic): treat the
          // cycled clinical question as an examinee utterance so the
          // reply routes by content/gaze to patient or nurse with
          // speaking state, TTS job and viseme lip-sync attached.
          const gazeActor = typeof payload === "string" ? undefined : (payload?.gazeActor ?? payload?.gaze);
          const result = await applyUtterance(holder, "examinee", String(text), {
            gazeActor,
            updateLiveGaze: false,
          });
          broadcastExaminee(holder, { text: String(text), gazeActor }, result);
          return;
        }
        appendTranscript(holder, "clinician", "(prompt)");
        await applyPatientReply(holder, "", {});
      });
      this.onMessage("advance", (_client, payload) => {
        if (namesOldEncounter(holder, payload)) return;
        applyAdvance(holder);
      });
      // Head-gaze target from the client (throttled ~5 Hz, sent on
      // change): '' when neither actor is inside the gaze cone. Newer
      // clients also send { immersive: true } from XR sessions; while any
      // immersive client is active, desktop (non-immersive) reports are
      // ignored so a stale desktop gaze can never override XR.
      this.onMessage("gaze", (client, payload = {}) => {
        setClientGaze(holder, client?.sessionId, payload);
      });
      this.onMessage("utterance", async (_client, payload = {}) => {
        if (namesOldEncounter(holder, payload)) return;
        const result = await applyUtterance(holder, payload?.role, payload?.text, {
          gazeActor: payload?.gazeActor ?? payload?.gaze,
          lastActor: payload?.lastActor,
          updateLiveGaze: false,
        });
        broadcastExaminee(holder, payload, result);
      });
      // Headset browser Web Speech API path: the examinee (Quest wearer)
      // speaks in the page; the room runs the routed LLM/scripted reply and
      // broadcasts it to all clients (voice-bridge also drains the reply
      // via GET /hook/pending-tts for WAV synthesis + lip-sync).
      this.onMessage("examinee_utterance", async (_client, payload = {}) => {
        if (namesOldEncounter(holder, payload)) return;
        const text = typeof payload === "string" ? payload : payload?.text;
        const gazeActor = typeof payload === "string"
          ? undefined
          : (payload?.gazeActor ?? payload?.gaze);
        const result = await applyUtterance(holder, "examinee", text, {
          gazeActor,
          lastActor: typeof payload === "string" ? undefined : payload?.lastActor,
          updateLiveGaze: false,
        });
        broadcastExaminee(holder, { text, gazeActor }, result);
      });
    }
    onJoin(client) {
      // No gaze assumed until the client reports; ensures a newly joined
      // desktop tab cannot inherit (or impose) a stale target.
      void client;
    }
    onLeave(client) {
      // Drop this client's gaze report so a disconnected desktop tab can
      // never pin (or clear) the live gaze of a remaining XR client.
      removeClientGaze(holder, client?.sessionId);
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
    "X-Content-Type-Options": "nosniff",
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
  ".cjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wav": "audio/wav",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".bin": "application/octet-stream",
  ".wasm": "application/wasm",
};

// MIME lookup for static responses (exported for tests): Three.js ships as
// plain .js/.mjs modules (text/javascript); binary XR assets (.glb/.gltf)
// must not be served as application/octet-stream.
export function mimeForExt(ext) {
  return STATIC_TYPES[String(ext ?? "").toLowerCase()] ?? "application/octet-stream";
}

// Walks the public folder one name at a time and builds the path from the names
// found on disk, so a request can only reach files that are really in there.
async function findPublicFile(pathname) {
  const names = pathname === "/" ? ["index.html"] : pathname.split("/").filter(Boolean);
  let found = PUBLIC_DIR;
  for (const name of names) {
    const entry = (await readdir(found)).find((candidate) => candidate === name);
    if (entry === undefined) return null;
    found = path.join(found, entry);
  }
  return found;
}

async function serveStatic(req, res, pathname) {
  if (pathname.split(/[\\/]/).includes("..")) {
    sendJson(res, 403, { ok: false, error: "forbidden" });
    return;
  }
  try {
    const filePath = await findPublicFile(pathname);
    if (filePath === null) {
      sendJson(res, 404, { ok: false, error: "not found" });
      return;
    }
    const data = await readFile(filePath);
    const type = mimeForExt(path.extname(filePath));
    res.writeHead(200, {
      "Content-Type": type,
      "Content-Length": data.length,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    });
    res.end(req.method === "HEAD" ? undefined : data);
  } catch {
    sendJson(res, 404, { ok: false, error: "not found" });
  }
}

// Browser callers must use the loopback authority they loaded the demo from.
function isLocalRequest({ headers }) {
  const host = headers.host;
  if (typeof host !== "string" || !/^(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?$/i.test(host)) return false;
  try {
    const target = new URL(`http://${host}`);
    if (headers.origin === undefined) return true;
    if (typeof headers.origin !== "string") return false;
    const origin = new URL(headers.origin);
    return origin.protocol === "http:" && origin.origin === target.origin &&
      headers.origin === origin.origin;
  } catch {
    return false;
  }
}

export function createRequestHandler(holder) {
  return async (req, res) => {
    if (!isLocalRequest(req)) return sendJson(res, 403, { error: "Forbidden" });
    try {
      const url = new URL(req.url || "/", "http://localhost");
      const pathname = decodeURIComponent(url.pathname);
      const { state, encounter } = holder;
      // Late work for an earlier learner: the caller named another encounter,
      // or a reset arrived while this request was being read or answered.
      // 409 tells the voice bridge to drop the line without retrying.
      const isStale = (body) => encounter.signal.aborted || namesOldEncounter(holder, body);
      const sendStale = () => sendJson(res, 409, { ok: false, error: "encounter was reset" });

      if (req.method === "GET" && pathname === "/health") {
        refreshVoiceStatus(holder);
        if (holder.gazeClients?.size) recomputeGaze(holder);
        sendJson(res, 200, {
          ok: true,
          encounterId: encounter.id,
          phase: state.examPhase,
          findings: Object.fromEntries(holder.findings),
          actorState: state.actorState,
          currentAnim: state.currentAnim,
          activeLine: state.activeLine,
          ttsVersion: state.ttsVersion,
          transcriptLength: state.transcript.length,
          transcriptTotal: holder.transcriptTotal,
          activeActor: state.activeActor,
          gazeActor: state.gazeActor || "",
          patientAnim: state.patientAnim,
          patientState: state.patientState,
          nurseAnim: state.nurseAnim,
          nurseState: state.nurseState,
          lastLlmStats: plainLlmStats(state),
          voiceStage: state.voiceStage || "",
          voiceActor: state.voiceActor || "",
          voiceEngine: state.voiceEngine || "",
          replySource: state.replySource || "",
        });
        return;
      }

      if (req.method === "POST" && pathname === "/hook/utterance") {
        const body = await readJsonBody(req);
        if (isStale(body)) return sendStale();
        const { reply } = await applyUtterance(holder, body?.role, body?.text, {
          source: body?.source,
          updateLiveGaze: body?.source !== "voice-bridge" && !holder.gazeClients?.size,
          gazeActor: body?.gazeActor ?? body?.gaze,
          lastActor: body?.lastActor,
        });
        if (isStale(body)) return sendStale();
        sendJson(res, 200, { ok: true, reply, encounterId: encounter.id });
        return;
      }

      if (req.method === "POST" && pathname === "/hook/voice-status") {
        const body = await readJsonBody(req);
        if (isStale(body)) return sendStale();
        const stage = String(body?.stage ?? "");
        const actor = String(body?.actor ?? "");
        const engine = body?.engine !== undefined ? String(body.engine) : "";
        if (!stage) throw new Error("stage is required");
        if (body?.actor !== undefined && body.actor !== "" && actor !== "patient" && actor !== "nurse") {
          throw new Error(`unknown voice actor: ${actor}`);
        }
        const saved = setVoiceStatus(holder, { stage, actor, engine });
        sendJson(res, 200, {
          ok: true,
          voiceStage: saved.stage,
          voiceActor: saved.actor,
          voiceEngine: saved.engine,
        });
        return;
      }

      // Pending actor replies for voice-bridge TTS synthesis (browser /
      // headset-originated utterances). Drains the queue.
      if (req.method === "GET" && pathname === "/hook/pending-tts") {
        const queue = holder.pendingTts || [];
        const jobs = queue.splice(0, url.searchParams.get("limit") === "1" ? 1 : queue.length);
        sendJson(res, 200, { ok: true, jobs, encounterId: encounter.id });
        return;
      }

      if (req.method === "POST" && pathname === "/hook/advance") {
        const body = await readJsonBody(req).catch(() => ({}));
        if (isStale(body)) return sendStale();
        const phase = applyAdvance(holder);
        sendJson(res, 200, { ok: true, phase, currentAnim: state.currentAnim });
        return;
      }

      // Operator action between learners. Nothing about the old encounter is
      // logged or stored.
      if (req.method === "POST" && pathname === "/hook/reset") {
        resetEncounter(holder);
        sendJson(res, 200, { ok: true, phase: state.examPhase });
        return;
      }

      if (req.method === "POST" && pathname === "/hook/speak") {
        const body = await readJsonBody(req);
        if (isStale(body)) return sendStale();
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

      if (req.method === "GET" && pathname === "/motion/current.json") {
        if (!holder.motionClip) {
          sendJson(res, 404, { ok: false, error: "no live motion clip stored yet" });
          return;
        }
        sendJson(res, 200, holder.motionClip);
        return;
      }

      if (req.method === "POST" && pathname === "/hook/motion") {
        const body = await readJsonBody(req);
        if (isStale(body)) return sendStale();
        if (body?.tracks) {
          const saved = applyMotion(holder, body);
          sendJson(res, 200, { ok: true, ...saved });
          return;
        }
        const actor = body?.actor === "nurse" || body?.role === "nurse" ? "nurse" : "patient";
        const prompt = String(body?.prompt ?? "").trim();
        if (!prompt) throw new Error("tracks or prompt is required");
        const saved = await triggerLiveMotion(holder, actor, prompt, {
          duration: body?.duration,
          steps: body?.steps,
        });
        if (isStale(body)) return sendStale();
        if (!saved) {
          sendJson(res, 503, { ok: false, error: "MOTION_LOCAL_URL unavailable or generation failed" });
          return;
        }
        sendJson(res, 200, { ok: true, ...saved });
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
  const appHandler = createRequestHandler(holder);
  const httpServer = createServer();
  const transport = new WebSocketTransport({
    server: httpServer,
    verifyClient: ({ req }, done) => done(isLocalRequest(req), 403, "Forbidden"),
  });
  const server = new Server({ transport, greet, gracefullyShutdown: false });
  server.define("exam", createExamRoomClass(holder));

  // Colyseus 0.18 attaches @colyseus/better-call directly onto httpServer's
  // "request" event. Route /matchmake/* exclusively to Colyseus and all other
  // HTTP routes to appHandler so neither sends duplicate headers/404s.
  let colyseusListeners = [];
  const installRouter = () => {
    const extra = httpServer.listeners("request").filter((fn) => fn !== router);
    if (extra.length > 0) {
      colyseusListeners = colyseusListeners.concat(extra);
      for (const fn of extra) httpServer.removeListener("request", fn);
    }
    if (!httpServer.listeners("request").includes(router)) {
      httpServer.on("request", router);
    }
  };
  function router(req, res) {
    if (!isLocalRequest(req)) return sendJson(res, 403, { error: "Forbidden" });
    const u = req.url || "";
    if (u.startsWith("/matchmake") && colyseusListeners.length > 0) {
      for (const fn of colyseusListeners) fn.call(httpServer, req, res);
      return;
    }
    return appHandler(req, res);
  }
  installRouter();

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
    async listen(p = 2567, host = "127.0.0.1") {
      await server.listen(p, host);
      installRouter();
      const addr = httpServer.address();
      port = addr && typeof addr === "object" ? addr.port : p;
      return port;
    },
    async close() {
      if (holder.timer) {
        clearTimeout(holder.timer);
        holder.timer = null;
      }
      holder.timerActor = null;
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
