// test/quest-voice-e2e.mjs — Portable instrumented physical-Quest voice E2E for
// the clinical-exam demo (true mic path only; no HTTP speech shortcuts).
//
// WHAT: drives the TRUE mic path (no POST /hook/utterance, /hook/speak, or
//   /hook/advance) on a physical Quest headset whose Browser tab is exposed
//   to this operator machine over CDP (remote-debugged Browser tab at a
//   loopback-forwarded CDP endpoint): a synthetic MediaStream injected via a
//   getUserMedia override in the Quest test tab (AudioContext.createMediaStreamDestination
//   fed by short English fixtures rendered with `say` into the output
//   dir only) -> Q72M uplink (mulaw) -> host VAD/Whisper -> gaze-routed LLM ->
//   TTS -> real Q72A decoded audio measured in-page before hardware.
//
// This file keeps an instrumented flow (live /api/status hash, host inject,
// synthetic mic, gaze aim, per-turn wait on ttsVersion+speakerRx+tapped peak,
// screenshot, restore via navigation) and hardens it for reproducibility
// (see QUEST-TEST.md).
//
// HOW TO RUN (operator runs this; script starts nothing and stops nothing;
//   do NOT run unless the normal stack is already up):
//   1. Ensure the normal stack is up (host :8080, demo :2567, voice-bridge,
//      STT + TTS + local LLM). This script starts nothing and stops nothing.
//   2. node test/quest-voice-e2e.mjs
//      [--out <dir>] [--pairs smoke|extended|clinical] [--repeat N] [--long]
//      [--idle <seconds>] [--max-response-ms <ms>]  (scenario runs only)
//   3. Read <out>/quest-voice-evidence.json + <out>/quest-voice-turn*.png.
//
// Env (all optional; no machine-specific paths):
//   IWSDK_HARNESS_DIR  dir containing node_modules/iwer/build/iwer.min.js and
//                      iwer_quest_host_inject.js (optional override for the bundled driver).
//   CDP_URL            default http://127.0.0.1:19222/json (loopback only).
//   HOST_BASE          default http://127.0.0.1:8080 (must stay loopback).
//   EXAM_DEMO_URL      default http://127.0.0.1:2567 (must stay loopback).
//   WT_URL | OPENCLINXR_WT_URL | Q72B_URL  override WebTransport host;
//                      default: live /api/status webtransportURL.
//   EVIDENCE_DIR | OUT_DIR  output dir; default <demo>/.evidence/quest-voice-e2e-*
//                      (gitignored; or any dir outside the repo).
//   FIX_VOICE          say voice for fixtures (default system voice).
//   SKIP_FIXTURES=1    reuse existing wavs in the output dir.
//   QUEST_E2E_PAIRS=smoke|extended|clinical, QUEST_E2E_REPEAT=N, QUEST_E2E_LONG=1
//   QUEST_E2E_IDLE_S / --idle  post-run soak seconds (default 0, max 600).
//   QUEST_E2E_SNAPSHOTS=0  omit costly captureSnapshot PNGs (default on).
//   QUEST_E2E_TIMEOUT_MS  global cap, default 240000 (fail-closed, never hang).
//
// Safety / fail-closed rules honored here:
//   - Targets ONLY the single tab at exactly http://127.0.0.1:8080/ with path
//     "/". Zero or 2+ matches abort (never hijack a live user session).
//   - Synthetic mic only: a page-injected getUserMedia override returns the
//     synthetic stream for ALL constraints once armed and throws otherwise;
//     it never calls the native getUserMedia, never touches permissions, ADB,
//     or any physical microphone. Missing override aborts before Start.
//   - finally{} removes injected scripts and restores the native viewer
//     (mic=1) via navigation ONLY (never Start, never permissions).
//   - Never POSTs /hook/* (no speech shortcuts); only GETs /health,
//     /tts/visemes.json, /tts/current.wav.
//   - Every CDP/HTTP wait has a timeout; a global deadline plus SIGINT/SIGTERM
//     handlers record interruption and fail the run; cleanup always runs in
//     finally (no process.exit bypass).
//   - Offline check: node --check test/quest-voice-e2e.mjs
import { createHash } from 'node:crypto';
import { loadScenario, matchesReply, transcriptMatches, parseWavPcm16Frames } from './voice-scenario.mjs';
import { instrumentHost, startCameraOnly, startMovie, panMovie, saveMovie } from './quest-movie.mjs';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
// Single source of truth for scale mapping/resolution (quest-viewer.mjs is
// import-safe: pure helpers + guarded main). Re-exported below so existing
// `mod.layerScaleForRaster` / `mod.resolveClinicRaster` imports keep working.
import {
  CLINIC_LAYER_SCALE_BY_RASTER,
  IWER_EYE_CAP,
  layerScaleForRaster,
  resolveClinicRaster,
  validateLayerScale,
  expectedCalibratedDims,
} from '../quest-viewer.mjs';

export {
  CLINIC_LAYER_SCALE_BY_RASTER,
  IWER_EYE_CAP,
  layerScaleForRaster,
  resolveClinicRaster,
  validateLayerScale,
  expectedCalibratedDims,
};

const execFileP = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEMO_DIR = path.resolve(__dirname, '..');

// ---- portable WebSocket: project 'ws' dep first (no package edit), else
// ---- Node >= 22 built-in WHATWG WebSocket via a minimal adapter.
const requireFromDemo = createRequire(path.join(DEMO_DIR, 'package.json'));

function loadWsImpl() {
  try {
    const Ws = requireFromDemo('ws');
    return { kind: 'ws', Ws };
  } catch {
    const GWs = globalThis.WebSocket;
    if (typeof GWs === 'function') return { kind: 'builtin', Ws: GWs };
    throw new Error(
      "no WebSocket implementation: Node >= 22 built-in WebSocket missing and 'ws' not resolvable from the demo. Run `npm install` in examples/clinical-exam-demo (no package edits by this script).",
    );
  }
}

// ---- loopback-only URL helpers (no hardcoded non-loopback addresses).
function mustBeLoopbackHttp(raw, name) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`${name} is not a valid URL: ${raw}`);
  }
  if (u.protocol !== 'http:') throw new Error(`${name} must be http: (got ${u.protocol})`);
  if (u.hostname !== '127.0.0.1') {
    throw new Error(`${name} must stay on loopback http://127.0.0.1 (got ${raw})`);
  }
  return u.toString().replace(/\/+$/, '');
}

const CDP_LIST_URL = process.env.CDP_URL || 'http://127.0.0.1:19222/json';
const CDP_HOST = (() => {
  const u = new URL(CDP_LIST_URL);
  if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
    throw new Error(`CDP_URL must stay loopback (got ${CDP_LIST_URL})`);
  }
  return u.hostname + ':' + (u.port || '80');
})();
const HOST_BASE = mustBeLoopbackHttp(process.env.HOST_BASE || 'http://127.0.0.1:8080', 'HOST_BASE');
const EXAM_BASE = mustBeLoopbackHttp(process.env.EXAM_DEMO_URL || 'http://127.0.0.1:2567', 'EXAM_DEMO_URL');
// Exact tab origin: only this origin is ever driven.
const EXPECTED_ORIGIN = 'http://127.0.0.1:8080';

// The default driver ships beside the runner. Keep support for custom rigs.
const override = process.env.IWSDK_HARNESS_DIR?.trim();
const HARNESS_DIR = override || DEMO_DIR;
const IWER_BUNDLE = path.join(HARNESS_DIR, 'node_modules/iwer/build/iwer.min.js');
const HOST_INJECT = path.join(override || __dirname, 'iwer_quest_host_inject.js');
export function requireHarnessDir() { return HARNESS_DIR; }

// Sharp-sweep IWER calibration: the host inject carries two `1434 * scale`
// sites (first -> 1680, second -> 1760). Both replacements are required;
// a second pass is a no-op on already-calibrated sources. Pure.
export function calibrateHostInject(source) {
  return String(source ?? '')
    .replace('1434 * scale', '1680 * scale')
    .replace('1434 * scale', '1760 * scale');
}

const HEAD_POS = [0, 1.6, 0];
const PATIENT_TARGET = [-0.38, 1.22, -1.65];
const NURSE_TARGET = [0.68, 1.6, -1.85];

// Core smoke pairs: neutral questions, no actor keywords, no vocative, no
// directive — routing must come from head gaze alone (matches proof1.json).
const SMOKE_FIXTURES = [
  { name: 'patient', text: 'Hello, how are you feeling this morning?', target: 'patient', aim: PATIENT_TARGET },
  { name: 'nurse', text: 'Hello, how are you feeling this morning?', target: 'nurse', aim: NURSE_TARGET },
];
// Extended representative pairs (same neutral style, different wording, so
// gaze stays the router while covering a second clinical phrasing each).
const EXTENDED_FIXTURES = [
  ...SMOKE_FIXTURES,
  { name: 'patient2', text: 'Can you tell me how this morning has been for you?', target: 'patient', aim: PATIENT_TARGET },
  { name: 'nurse2', text: 'And for you, how has this morning been?', target: 'nurse', aim: NURSE_TARGET },
];
// Optional clinical pairs: gaze-routed symptom (patient) + vitals (nurse)
// questions with NO vocatives and NO actor names, so head gaze selects the
// actor. Expected answer fragments are checked per turn (see
// CLINICAL_EXPECTED).
export const CLINICAL_FIXTURES = [
  { name: 'symptom', text: 'Where does it hurt and how bad is the pressure right now?', target: 'patient', aim: PATIENT_TARGET },
  { name: 'vitals', text: 'What are the latest vitals and pulse?', target: 'nurse', aim: NURSE_TARGET },
];
export const CLINICAL_EXPECTED = {
  symptom: [/\b(?:six|6)\s+(?:out of|of)\s+(?:ten|10)\b/i, /pressure/i],
  vitals: [/138/i, /86/i],
};

export function clinicalAnswerOk(fixtureName, line) {
  const res = CLINICAL_EXPECTED[fixtureName];
  if (!res) return null;
  const s = String(line ?? '');
  return res.every((re) => re.test(s));
}

// Evidence fixture entries store the WAV byte LENGTH, never the Buffer, so
// quest-voice-evidence.json stays a small summary (no embedded audio).
export function evidenceFixtureEntry(loaded, wavBase) {
  return { text: loaded.text, bytes: loaded.bytes.length, wav: wavBase };
}

// Assertion thresholds (see QUEST-TEST.md rationale).
export const THRESHOLDS = {
  micPeakMin: 0.05, // fixture energy through the synthetic mic
  playPeakMin: 0.004, // decoded Q72A peak per turn
  analyserMin: 0.001, // post-worklet analyser max DURING response (max over the wait, never a late read)
  wavMinBytes: 8000, // nonzero wav
};

export const OVR_VISEMES = [
  'sil', 'PP', 'FF', 'TH', 'DD', 'kk', 'CH', 'SS',
  'nn', 'RR', 'aa', 'E', 'ih', 'oh', 'ou',
];

// Pure helpers (offline-testable; no browser/services).
// Cumulative underrun counter delta: null unless both ends are finite
// numbers (Number(null) === 0, so Number() coercion is rejected) and the
// counter did not reset (after < before -> null, never a negative delta).
export function underrunsDelta(before, after) {
  if (!Number.isFinite(before) || !Number.isFinite(after)) return null;
  const d = after - before;
  if (!Number.isFinite(d) || d < 0) return null;
  return d;
}

// Quiet-gap transport from --idle samples: longest contiguous run of idle
// samples with an explicitly measured quiet analyser RMS (<= threshold).
// Reports speakerRx packet delta + elapsed over that window, nullable when
// unavailable (no analyser, or no 2-sample quiet run). Pure + offline-testable.
export function quietGapFromIdle(samples, { threshold = THRESHOLDS.analyserMin } = {}) {
  const rows = Array.isArray(samples) ? samples : [];
  const th = Number(threshold) > 0 ? Number(threshold) : THRESHOLDS.analyserMin;
  let best = null;
  let run = [];
  const flush = () => {
    if (run.length >= 2) {
      const first = run[0];
      const last = run[run.length - 1];
      const elapsedMs = (Number.isFinite(last?.at) && Number.isFinite(first?.at))
        ? last.at - first.at : null;
      const rxDelta = (Number.isFinite(last?.rx) && Number.isFinite(first?.rx))
        ? last.rx - first.rx : null;
      let peak = 0;
      for (const r of run) {
        if (Number.isFinite(r?.analyserRms) && r.analyserRms > peak) peak = r.analyserRms;
      }
      const cand = {
        windowSamples: run.length,
        elapsedMs: Number.isFinite(elapsedMs) ? elapsedMs : null,
        rxDelta: (rxDelta != null && rxDelta >= 0) ? rxDelta : null,
        analyserMaxRms: peak,
      };
      if (!best || cand.windowSamples > best.windowSamples) best = cand;
    }
    run = [];
  };
  for (const s of rows) {
    const a = s?.analyserRms;
    if (Number.isFinite(a) && a <= th) run.push(s);
    else flush();
  }
  flush();
  return best;
}

// Costly in-page snapshots (captureSnapshot + PNG write) are on by default;
// QUEST_E2E_SNAPSHOTS=0 omits them while keeping timing comparable.
export function isSnapshotsEnabled(env = process.env) {
  const v = env?.QUEST_E2E_SNAPSHOTS;
  if (v == null || String(v) === '') return true;
  const s = String(v).trim().toLowerCase();
  return !(s === '0' || s === 'false' || s === 'no' || s === 'off');
}

// Nurse must stay in third-person handoff ("His .../He ...") and never speak
// first-person *symptoms* of its own. Benign first-person lines ("I'm Maria",
// "I'm here to help", "I have the chart") pass; symptom self-reports fail.
const NURSE_SYMPTOM_RES = [
  /\bi\s*(am|'m)\s+(feeling|feverish|sick|dizzy|lightheaded|nauseous|nauseated|in\s+pain|okay|ok\b|fine|better|worse)\b/i,
  /\bi\s+feel\b/i,
  /\bmy\s+(chest|pressure|blood\s*pressure|heart|pain|fever|symptom|breathing|breath)\b/i,
  /\bi\s+(have|got|get)\s+(a\s+|an\s+)?(pain|fever|cough|cold|headache|migraine|rash|nausea|dizziness|infection|ache|sore\s+throat|chest\s+tightness|shortness\s+of\s+breath)\b/i,
  /\bi\s+take\s+(medication|medicine|meds?|pills?|tablets?|aspirin|insulin|penicillin|lisinopril|metformin|[a-z]*pril\b|[a-z]*olol\b|[a-z]*statin\b|something\s+for)\b/i,
  /\bi\s+get\s+(dizzy|dizziness|nauseous|nausea|winded|breathless|chest\s+pain|sweaty)\b/i,
];

export function isNurseSelfLine(text) {
  const s = String(text ?? '');
  if (!s) return false;
  return NURSE_SYMPTOM_RES.some((re) => re.test(s));
}

export function validateVisemes(track, { expectedActor, expectedTtsVersion } = {}) {
  const problems = [];
  if (!track || typeof track !== 'object') return ['missing viseme track'];
  const vis = track.visemes;
  if (!Array.isArray(vis) || vis.length === 0) problems.push('empty visemes');
  if (!(Number(track.durationSec) > 0)) problems.push('bad durationSec');
  if (expectedTtsVersion != null && track.ttsVersion !== expectedTtsVersion) {
    problems.push(`stale visemes (track ${track.ttsVersion} != health ${expectedTtsVersion})`);
  }
  if (expectedActor && track.actor !== expectedActor) {
    problems.push(`actor mismatch (track ${track.actor} != ${expectedActor})`);
  }
  if (Array.isArray(vis) && vis.length > 0) {
    let prev = -Infinity;
    for (let i = 0; i < vis.length; i++) {
      const f = vis[i];
      const t = Number(f?.t);
      if (!Number.isFinite(t) || t < 0) { problems.push(`bad t at ${i}`); break; }
      if (t < prev) { problems.push(`non-monotonic t at ${i}`); break; }
      prev = t;
      if (!OVR_VISEMES.includes(f?.v)) { problems.push(`bad viseme code at ${i}: ${f?.v}`); break; }
      for (const k of ['open', 'wide', 'round']) {
        const v = Number(f?.[k]);
        if (!Number.isFinite(v) || v < 0 || v > 1) { problems.push(`bad ${k} at ${i}`); break; }
      }
      if (problems.length > 0) break;
    }
    const dur = Number(track.durationSec);
    if (Number.isFinite(dur) && dur > 0 && prev > dur + 0.5) problems.push('viseme t exceeds durationSec');
  }
  return problems;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shortHash = (h) => (typeof h === 'string' && h.length > 8 ? h.slice(0, 8) + '…' : h);

function withTimeout(promise, ms, label) {
  let t;
  const cap = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error(`timed out after ${ms}ms: ${label}`)), ms);
  });
  return Promise.race([promise, cap]).finally(() => clearTimeout(t));
}

function httpJson(url, { timeoutMs = 5000 } = {}) {
  return withTimeout(new Promise((res, rej) => {
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, (r) => {
      let b = '';
      r.on('data', (c) => { b += c; });
      r.on('end', () => {
        try { res(JSON.parse(b)); } catch (e) { rej(new Error(`bad JSON from ${url}: ${e.message}`)); }
      });
    });
    req.on('error', rej);
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`HTTP timeout: ${url}`)));
  }), timeoutMs + 1000, `GET ${url}`);
}

function httpBytes(url, { timeoutMs = 8000 } = {}) {
  return withTimeout(new Promise((res, rej) => {
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, (r) => {
      if (r.statusCode !== 200) { rej(new Error(`GET ${url} -> HTTP ${r.statusCode}`)); r.resume(); return; }
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => res(Buffer.concat(chunks)));
    });
    req.on('error', rej);
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`HTTP timeout: ${url}`)));
  }), timeoutMs + 1000, `GET ${url}`);
}

class CDP {
  constructor(wsUrl, wsImpl) {
    this.wsUrl = wsUrl;
    this.wsImpl = wsImpl;
    this.id = 0;
    this.p = new Map();
  }

  async connect() {
    const { kind, Ws } = this.wsImpl;
    if (kind === 'ws') {
      this.ws = new Ws(this.wsUrl, { maxPayload: 64 * 1024 * 1024 });
      await withTimeout(new Promise((res, rej) => {
        this.ws.once('open', res);
        this.ws.once('error', rej);
      }), 8000, 'CDP connect');
      this.ws.on('message', (d) => this.onMsg(String(d)));
      this.sendRaw = (s) => this.ws.send(s);
      this.closeRaw = () => { try { this.ws.close(); } catch {} };
    } else {
      // Node >= 22 built-in WHATWG WebSocket adapter.
      this.ws = new Ws(this.wsUrl);
      await withTimeout(new Promise((res, rej) => {
        this.ws.addEventListener('open', () => res(), { once: true });
        this.ws.addEventListener('error', () => rej(new Error('CDP connect failed')), { once: true });
      }), 8000, 'CDP connect');
      this.ws.addEventListener('message', (ev) => this.onMsg(String(ev.data)));
      this.sendRaw = (s) => this.ws.send(s);
      this.closeRaw = () => { try { this.ws.close(); } catch {} };
    }
  }

  onMsg(d) {
    let m;
    try { m = JSON.parse(d); } catch { return; }
    if (m.id && this.p.has(m.id)) {
      const x = this.p.get(m.id); this.p.delete(m.id);
      if (m.error) x.j(new Error(`${m.error.message} (method ${x.method})`));
      else x.r(m.result);
    }
  }

  send(method, params = {}) {
    const id = ++this.id;
    const payload = JSON.stringify({ id, method, params });
    const pending = new Promise((r, j) => {
      this.p.set(id, { r, j, method });
      try { this.sendRaw(payload); } catch (e) { this.p.delete(id); j(e); }
    });
    return withTimeout(pending, 10000, `CDP ${method}`);
  }

  async evalJS(expr, timeoutMs = 15000) {
    const p = this.send('Runtime.evaluate', {
      expression: expr, userGesture: true, awaitPromise: true, returnByValue: true,
    }).then((r) => {
      if (r.exceptionDetails) {
        throw new Error('page eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
      }
      return r.result?.value;
    });
    return withTimeout(p, timeoutMs, 'page eval');
  }

  close() { try { this.closeRaw(); } catch {} }
}

// ---- head-aim quaternion (Node side; mirrored reasoning, verified offline)
// Forward is -Z. yaw about Y then pitch about X: q = qYaw * qPitch.
function quatMul(a, b) {
  const [ax, ay, az, aw] = a; const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}
export function quatForTarget(head, target) {
  const d = [target[0] - head[0], target[1] - head[1], target[2] - head[2]];
  const len = Math.hypot(...d);
  const [fx, fy, fz] = [d[0] / len, d[1] / len, d[2] / len];
  const yaw = Math.atan2(-fx, -fz);
  const pitch = Math.asin(Math.max(-1, Math.min(1, fy)));
  const hy = yaw / 2; const hp = pitch / 2;
  return quatMul([0, Math.sin(hy), 0, Math.cos(hy)], [Math.sin(hp), 0, 0, Math.cos(hp)]);
}

// Rotate vector v by unit quaternion q (proves the written head aim actually
// points at the gaze target when defaultViews is read back in-page).
export function quatRotate(q, v) {
  const [x, y, z, w] = q;
  const [vx, vy, vz] = v;
  const tx = 2 * (y * vz - z * vy);
  const ty = 2 * (z * vx - x * vz);
  const tz = 2 * (x * vy - y * vx);
  return [
    vx + w * tx + (y * tz - z * ty),
    vy + w * ty + (z * tx - x * tz),
    vz + w * tz + (x * ty - y * tx),
  ];
}

// Cosine between the view forward (-Z rotated by q) and the head->target
// direction. The runner requires > 0.98 on the read-back pose.
export function viewDotForTarget(head, target, q) {
  const d = [target[0] - head[0], target[1] - head[1], target[2] - head[2]];
  const len = Math.hypot(...d);
  if (!(len > 0)) return null;
  const f = quatRotate(q, [0, 0, -1]);
  const fl = Math.hypot(...f);
  if (!(fl > 0)) return null;
  return (f[0] * d[0] + f[1] * d[1] + f[2] * d[2]) / (fl * len);
}

// Exact viewer-tab match: type page, origin http://127.0.0.1:8080, path "/"
// (query allowed for hash/wt), with a debugger URL. Returns the single match
// or throws when there are zero or 2+ (never hijack a live user session).
export function findViewerTab(tabs) {
  const matches = (Array.isArray(tabs) ? tabs : []).filter((t) => {
    if (!t || t.type !== 'page' || typeof t.url !== 'string') return false;
    if (typeof t.webSocketDebuggerUrl !== 'string' || !t.webSocketDebuggerUrl) return false;
    let u;
    try { u = new URL(t.url); } catch { return false; }
    return u.origin === EXPECTED_ORIGIN && u.pathname === '/';
  });
  if (matches.length === 0) {
    throw new Error(`no ${EXPECTED_ORIGIN}/ viewer tab (refusing to touch other tabs)`);
  }
  if (matches.length > 1) {
    throw new Error(`${matches.length} ${EXPECTED_ORIGIN}/ viewer tabs (refusing to pick one; close extras)`);
  }
  return matches[0];
}

// ---- opt-in response budget (--max-response-ms, scenario runs only).
// The budget is a positive finite integer number of milliseconds applied
// EXCLUSIVELY to the observed postFixturePlaybackMs value: a sample passes
// only when it is a finite number >= 0 and strictly below the budget.
// Missing, non-finite, negative, or >= budget samples fail the budget
// assertion when (and only when) the operator sets the flag; with no flag
// the summary is diagnostic only and default pass/fail semantics are kept.
export function parseMaxResponseMs(raw) {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw <= 0) {
      throw new Error(`--max-response-ms must be a positive finite integer (got ${String(raw)})`);
    }
    return raw;
  }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new Error(`--max-response-ms must be a positive finite integer (got ${JSON.stringify(raw ?? null)})`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`--max-response-ms must be a positive finite integer (got ${JSON.stringify(raw)})`);
  }
  return n;
}

// Pure summary over every turn (repeated runs included): accepts turn
// objects carrying postFixturePlaybackMs and/or raw millisecond numbers.
// Only finite numbers >= 0 count as samples; everything else is missing.
// Median is the middle value (mean of the two middles for even n), worst
// is the maximum sample, and p95 uses the nearest-rank method
// (ceil(0.95*n)-th smallest). withinBudgetCount counts samples strictly
// below the budget (exclusive cutoff); it, overBudgetCount, and budgetOk
// are null when no budget is set.
export function summarizeResponseTimes(input, maxResponseMs = null) {
  const threshold = (maxResponseMs == null || maxResponseMs === '')
    ? null : parseMaxResponseMs(maxResponseMs);
  const rows = Array.isArray(input) ? input : [];
  const valid = [];
  for (const row of rows) {
    const v = (row != null && typeof row === 'object') ? row.postFixturePlaybackMs : row;
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) valid.push(v);
  }
  valid.sort((a, b) => a - b);
  const samples = valid.length;
  const missing = rows.length - samples;
  let medianMs = null;
  let worstMs = null;
  let p95Ms = null;
  if (samples > 0) {
    worstMs = valid[samples - 1];
    medianMs = samples % 2 === 1
      ? valid[(samples - 1) / 2]
      : (valid[samples / 2 - 1] + valid[samples / 2]) / 2;
    p95Ms = valid[Math.max(0, Math.ceil(0.95 * samples) - 1)];
  }
  const withinBudgetCount = threshold == null ? null
    : valid.filter((v) => v < threshold).length;
  const overBudgetCount = threshold == null ? null : samples - withinBudgetCount;
  const budgetOk = threshold == null ? null
    : (rows.length > 0 && missing === 0 && withinBudgetCount === samples);
  return {
    maxResponseMs: threshold,
    total: rows.length,
    samples,
    missing,
    medianMs,
    worstMs,
    p95Ms,
    withinBudgetCount,
    overBudgetCount,
    budgetOk,
  };
}

export function parseCli(argv) {
  const opts = { out: '', pairs: '', repeat: '', idle: '', raster: '', long: false, help: false, maxResponseMs: null };
  const args = [...argv];
  while (args.length > 0) {
    const a = args.shift();
    if (a === '--out') opts.out = args.shift() || '';
    else if (a === '--scenario' || a === '--pairs') {
      if (!args[0] || args[0].startsWith('-')) throw new Error('missing value for ' + a);
      opts[a.slice(2)] = args.shift();
    }
    else if (a === '--record' || a === '--record-quest') {
      if (opts.record) throw Error('Choose one recording mode');
      opts.record = true;
      opts.questRecorder = a === '--record-quest';
    }
    else if (a === '--check') opts.check = true;
    else if (a === '--repeat') opts.repeat = args.shift() || '';
    else if (a === '--idle') opts.idle = args.shift() || '';
    else if (a === '--raster') opts.raster = args.shift() || '';
    else if (a === '--max-response-ms') {
      if (args.length === 0) {
        throw new Error('missing value for --max-response-ms (want a positive finite integer)');
      }
      opts.maxResponseMs = parseMaxResponseMs(args.shift());
    }
    else if (typeof a === 'string' && a.startsWith('--max-response-ms=')) {
      opts.maxResponseMs = parseMaxResponseMs(a.slice('--max-response-ms='.length));
    }
    else if (a === '--long') opts.long = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown flag: ${a} (see --help)`);
  }
  if (opts.scenario && opts.pairs) throw new Error('choose --scenario or --pairs');
  if (opts.maxResponseMs != null && !opts.scenario) throw new Error('--max-response-ms requires --scenario');
  if ((opts.check || opts.record) && !opts.scenario) throw new Error('--check and --record require --scenario');
  if (opts.check && opts.record) throw new Error('choose --check or --record');
  return opts;
}

export function usage() {
  return [
    'quest-voice-e2e.mjs — portable instrumented physical-Quest voice E2E (true mic path only)',
    '',
    '  node test/quest-voice-e2e.mjs [--out <dir>] [--pairs smoke|extended|clinical] [--repeat N] [--long] [--idle <seconds>] [--raster N] [--max-response-ms <ms>]',
    '',
    '  --out <dir>      evidence dir (default <demo>/.evidence/quest-voice-e2e-*)',
    '  --pairs <mode>   smoke (2 neutral, default) | extended (4 neutral) | clinical (symptom+vitals, gaze-only)',
    '  --scenario <json> ordered gaze + WAV turns instead of --pairs (path relative to cwd)',
    '  --check          prepare and validate scenario audio offline, without a device',
    '  --record         record full-resolution Mac stereo tracks and mixed audio to capture.mp4',
    '  --record-quest   record the Quest-side stereo preview to capture.webm',
    '  --repeat <N>     loop the pair set N times (default 1; --long defaults 3)',
    '  --long           longer no-wearer stability proof (repeat + perf aggregates)',
    '  --idle <seconds> post-run soak idle 0..600 (default 0; env QUEST_E2E_IDLE_S)',
    '  --raster <n>     eye raster px: 1680|1792|2048|2176 (default $CLINIC_RASTER or 1792; drives ?layerScale=; IWER eye cap fixed 2400)',
    '  --max-response-ms <ms> positive finite integer budget, scenario only (exclusive: observed response >= ms fails; unset = no budget assertion)',
  ].join('\n');
}

function resolveOutDir(cliOut) {
  const raw = cliOut || process.env.EVIDENCE_DIR || process.env.OUT_DIR;
  if (!raw) {
    const parent = path.join(DEMO_DIR, '.evidence');
    fs.mkdirSync(parent, { recursive: true });
    return fs.mkdtempSync(path.join(parent, 'quest-voice-e2e-'));
  }
  const abs = path.isAbsolute(raw) ? raw : path.resolve(DEMO_DIR, raw);
  fs.mkdirSync(abs, { recursive: true });
  return abs;
}

export function resolveFixtures(cli) {
  const scenario = cli.scenario && loadScenario(cli.scenario);
  const mode = scenario ? 'scenario' : (cli.pairs || process.env.QUEST_E2E_PAIRS || 'smoke').toLowerCase();
  if (!scenario && mode !== 'smoke' && mode !== 'extended' && mode !== 'clinical') {
    throw new Error(`invalid pairs mode ${JSON.stringify(mode)} (want smoke|extended|clinical)`);
  }
  const base = scenario ? scenario.turns.map(turn => ({
    ...turn, aim: turn.target === 'patient' ? PATIENT_TARGET : NURSE_TARGET,
  })) : mode === 'extended' ? EXTENDED_FIXTURES : mode === 'clinical' ? CLINICAL_FIXTURES : SMOKE_FIXTURES;
  const repeatRaw = cli.repeat || process.env.QUEST_E2E_REPEAT || (cli.long || process.env.QUEST_E2E_LONG === '1' ? '3' : '1');
  const repeat = Number.parseInt(String(repeatRaw), 10);
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 10) {
    throw new Error(`invalid repeat ${JSON.stringify(repeatRaw)} (want 1..10)`);
  }
  const idleRaw = cli.idle || process.env.QUEST_E2E_IDLE_S || '0';
  const idleSec = Number.parseInt(String(idleRaw), 10);
  if (!Number.isInteger(idleSec) || idleSec < 0 || idleSec > 600) {
    throw new Error(`invalid idle ${JSON.stringify(idleRaw)} (want 0..600 seconds)`);
  }
  const maxResponseMs = (cli.maxResponseMs == null || cli.maxResponseMs === '')
    ? null : parseMaxResponseMs(cli.maxResponseMs);
  return { mode, repeat, base, idleSec, title: scenario?.title, maxResponseMs };
}

async function ensureFixtures(fixtures, outDir) {
  const out = Object.create(null);
  for (const f of fixtures) {
    const custom = 'wavPath' in f;
    const folder = custom && !f.wavPath ? fs.mkdtempSync(path.join(outDir, 'speech-')) : outDir;
    const wavPath = f.wavPath || path.join(folder, `fixture_${f.name}.wav`);
    if (!fs.existsSync(wavPath) && (custom ? !f.wavPath : !process.env.SKIP_FIXTURES)) {
      const voice = process.env.FIX_VOICE;
      const args = [];
      if (voice) args.push('-v', voice);
      // 16 kHz LEI16 mono: decodes cleanly in-page, plenty for STT.
      args.push('-o', wavPath, '--data-format=LEI16@16000', '-r', '175', '--', f.text);
      await withTimeout(execFileP('say', args, { timeout: 30000 }), 35000, 'say fixture');
    }
    if (!fs.existsSync(wavPath)) {
      throw new Error(`missing fixture ${wavPath} (say unavailable? set SKIP_FIXTURES=1 with prebuilt wavs in the output dir)`);
    }
    const bytes = fs.readFileSync(wavPath);
    if (custom) parseWavPcm16Frames(bytes, f.name);
    out[f.name] = { path: wavPath, bytes, b64: bytes.toString('base64'), text: f.text };
  }
  return out;
}

// Test-only page prelude: capture AudioContexts, tap q72-playout decoded
// Float32 frames (RMS before hardware), count q72-capture mic chunks,
// override getUserMedia to return a synthetic MediaStreamDestination stream
// for ALL constraints once armed. Fail-closed: the override never calls the
// native getUserMedia and throws while disarmed, so no physical microphone,
// permission prompt, or consent action can ever occur through this path.
const VP_PRELUDE = `(() => {
  if (window.__vpInstalled) return 'reused';
  window.__vpInstalled = true;
  window.__vp = { fixtures: {}, armed: true, play: { packets: 0, peak: 0, sum: 0 }, mic: { chunks: 0, peak: 0 }, ctxs: 0 };
  window.__vpCtxList = [];
  for (const key of ['AudioContext', 'webkitAudioContext']) {
    try {
      const Orig = window[key];
      if (typeof Orig !== 'function' || Orig.__vpWrapped) continue;
      const W = function (...a) { const c = new Orig(...a); window.__vpCtxList.push(c); window.__vp.ctxs++; return c; };
      W.__vpWrapped = true; W.prototype = Orig.prototype;
      window[key] = W;
    } catch {}
  }
  const OrigAWN = window.AudioWorkletNode;
  if (typeof OrigAWN === 'function' && !OrigAWN.__vpWrapped) {
    const W = function (ctx, name, opts) {
      const node = new OrigAWN(ctx, name, opts);
      try {
        if (name === 'q72-playout') {
          window.__vpPlayNodes = window.__vpPlayNodes || [];
          window.__vpPlayNodes.push(node);
          const origPost = node.port.postMessage.bind(node.port);
          node.port.postMessage = (msg, transfer) => {
            try {
              const l = msg && msg.l;
              if (l && l.length) {
                let s = 0; for (let i = 0; i < l.length; i++) s += l[i] * l[i];
                const rms = Math.sqrt(s / l.length);
                const P = window.__vp.play; P.packets++; P.sum += rms; if (rms > P.peak) P.peak = rms;
              }
            } catch {}
            return transfer ? origPost(msg, transfer) : origPost(msg);
          };
          // Parallel analyser tap (graph untouched: extra edge to analyser).
          try {
            const an = ctx.createAnalyser(); an.fftSize = 2048;
            node.connect(an); window.__vpAnalyser = an;
            window.__vpAnalyserBuf = new Float32Array(an.fftSize);
          } catch {}
        }
        if (name === 'q72-capture') {
          node.port.addEventListener('message', ({data:m}) => {
            if (!(m instanceof Float32Array)) return;
            let sum=0;
            for (const x of m) sum+=x*x;
            const M = window.__vp.mic; M.chunks++;
            M.peak = Math.max(M.peak,Math.sqrt(sum/m.length));
          });
        }
      } catch {}
      return node;
    };
    W.__vpWrapped = true; W.prototype = OrigAWN.prototype;
    window.AudioWorkletNode = W;
  }
  try {
    const md = navigator.mediaDevices;
    if (md && md.getUserMedia && !md.__vpWrapped) {
      md.__vpWrapped = true;
      md.getUserMedia = async (constraints) => {
        if (!window.__vp.armed) throw Error('The synthetic stream must be armed first');
        void constraints;
        const AC = window.AudioContext || window.webkitAudioContext;
        const lastLive = [...window.__vpCtxList].reverse().find((c) => c.state === 'running' || c.state === 'suspended');
        const actx = lastLive || new AC({ sampleRate: 48000 });
        if (actx.state !== 'running') { try { await actx.resume(); } catch {} }
        window.__vpMicCtx = actx;
        window.__vpMicDest = window.__vpMicDest && window.__vpMicDest.context === actx
          ? window.__vpMicDest : actx.createMediaStreamDestination();
        window.__vpMicStream = window.__vpMicDest.stream;
        return window.__vpMicDest.stream;
      };
    }
  } catch {}
  window.__vpPlayFixture = async (name, leadMs = 400, tailMs = 1400) => {
    const b64 = window.__vp.fixtures[name];
    if (!b64) throw new Error('no fixture bytes for ' + name);
    const actx = window.__vpMicCtx || new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 });
    window.__vpMicCtx = actx;
    if (actx.state !== 'running') { try { await actx.resume(); } catch {} }
    const dest = window.__vpMicDest || actx.createMediaStreamDestination();
    window.__vpMicDest = dest;
    const raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const buf = await actx.decodeAudioData(raw.buffer.slice(0));
    const src = actx.createBufferSource(); src.buffer = buf;
    const g = actx.createGain(); g.gain.value = 1.0;
    src.connect(g); g.connect(dest);
    const t0 = actx.currentTime + leadMs / 1000; // pre-roll silence for VAD onset
    const movieStart = window.__vpMovie ? window.__vpMovie.time() + leadMs : null;
    src.start(t0);
    const durMs = buf.duration * 1000;
    const schedEndSec = t0 + buf.duration; // scheduled fixture end, mic-clock seconds
    try {
      const myPost = window.__vpPost;
      if (myPost && myPost.tEndAudio == null) {
        setTimeout(() => {
          try { if (window.__vpPost !== myPost) return; window.__vpMarkFixtureEnd(schedEndSec); } catch {}
        }, leadMs + durMs);
      }
    } catch {}
    await new Promise((r) => setTimeout(r, leadMs + durMs + tailMs));
    try { src.disconnect(); g.disconnect(); } catch {}
    return { durMs: Math.round(durMs), movieStart };
  };
  window.__vpAnalyserRms = () => {
    const an = window.__vpAnalyser, b = window.__vpAnalyserBuf;
    if (!an || !b) return 0;
    try { an.getFloatTimeDomainData(b); } catch { return 0; }
    let s = 0; for (let i = 0; i < b.length; i++) s += b[i] * b[i];
    return Math.sqrt(s / b.length);
  };
  // Observed post-fixture playback: first post-worklet analyser RMS above
  // threshold AFTER a quiet analyser sample observed at/after the scheduled
  // fixture end (t0 + buf.duration), measured in mic AudioContext clock
  // (currentTime minus scheduled end) with a low-overhead 25 ms sampler.
  // Armed per turn with a per-turn sequence; the sampler + timeout are
  // (re)started from the fixture-end marker (cap = maxWaitMs after the end),
  // stale cross-turn callbacks are rejected by reference + sequence, and a
  // late/repeated marker is ignored. Stopped on reset/take, so no timer
  // outlives the turn.
  window.__vpPost = null;
  window.__vpPostSeq = (window.__vpPostSeq || 0);
  window.__vpArmPostFixture = (threshold = 0.001, maxWaitMs = 20000) => {
    try { if (window.__vpPost && window.__vpPost.timer) clearInterval(window.__vpPost.timer); } catch {}
    try { if (window.__vpPost && window.__vpPost.timeout) clearTimeout(window.__vpPost.timeout); } catch {}
    try { if (window.__vpPost && window.__vpPost.armTimeout) clearTimeout(window.__vpPost.armTimeout); } catch {}
    window.__vpPostSeq++;
    const seq = window.__vpPostSeq;
    window.__vpPost = {
      seq,
      threshold: Number(threshold) > 0 ? Number(threshold) : 0.001,
      tEndAudio: null, seenQuiet: false, firstDeltaMs: null, timer: 0, timeout: 0, armTimeout: 0,
      maxWaitMs: Number(maxWaitMs) > 0 ? Number(maxWaitMs) : 20000,
    };
    try {
      window.__vpPost.armTimeout = setTimeout(() => {
        try {
          if (window.__vpPost && window.__vpPost.seq === seq && window.__vpPost.tEndAudio == null) {
            if (window.__vpPost.timer) clearInterval(window.__vpPost.timer);
            if (window.__vpPost.timeout) clearTimeout(window.__vpPost.timeout);
          }
        } catch {}
      }, window.__vpPost.maxWaitMs + 15000);
    } catch {}
    return true;
  };
  window.__vpMarkFixtureEnd = (schedEndSec) => {
    const st = window.__vpPost;
    if (!st || window.__vpPost !== st) return false;
    if (st.tEndAudio != null) return false;
    if (typeof schedEndSec !== 'number' || !Number.isFinite(schedEndSec)) return false;
    st.tEndAudio = schedEndSec;
    st.seenQuiet = false;
    if (st.timer) { try { clearInterval(st.timer); } catch {} st.timer = 0; }
    if (st.timeout) { try { clearTimeout(st.timeout); } catch {} st.timeout = 0; }
    if (st.armTimeout) { try { clearTimeout(st.armTimeout); } catch {} st.armTimeout = 0; }
    const seq = st.seq;
    try {
      st.timer = setInterval(() => {
        try {
          if (window.__vpPost !== st || st.seq !== seq || st.seq !== window.__vpPostSeq) { try { clearInterval(st.timer); } catch {} return; }
          const r = (typeof window.__vpAnalyserRms === 'function' ? window.__vpAnalyserRms() : 0);
          if (!st.seenQuiet) {
            if (r <= st.threshold) st.seenQuiet = true;
            return;
          }
          if (r > st.threshold && st.tEndAudio != null && st.firstDeltaMs == null) {
            const ct = (window.__vpMicCtx ? window.__vpMicCtx.currentTime : NaN);
            if (!Number.isFinite(ct)) return;
            st.firstDeltaMs = Math.round((ct - st.tEndAudio) * 1000 * 10) / 10;
            try { clearInterval(st.timer); } catch {}
            st.timer = 0;
            try { if (st.timeout) clearTimeout(st.timeout); } catch {}
            st.timeout = 0;
          }
        } catch {}
      }, 25);
    } catch {}
    try {
      st.timeout = setTimeout(() => {
        try { if (window.__vpPost === st) { if (st.timer) clearInterval(st.timer); st.timer = 0; } } catch {}
      }, st.maxWaitMs);
    } catch {}
    return true;
  };
  window.__vpTakePostFixtureMs = () => {
    const st = window.__vpPost;
    if (!st) return null;
    try { if (st.timer) clearInterval(st.timer); } catch {}
    try { if (st.timeout) clearTimeout(st.timeout); } catch {}
    try { if (st.armTimeout) clearTimeout(st.armTimeout); } catch {}
    const v = (typeof st.firstDeltaMs === 'number' && Number.isFinite(st.firstDeltaMs)) ? st.firstDeltaMs : null;
    window.__vpPost = null;
    return v;
  };
  window.__vpResetTurn = () => {
    try { if (window.__vpPost && window.__vpPost.timer) clearInterval(window.__vpPost.timer); } catch {}
    try { if (window.__vpPost && window.__vpPost.timeout) clearTimeout(window.__vpPost.timeout); } catch {}
    try { if (window.__vpPost && window.__vpPost.armTimeout) clearTimeout(window.__vpPost.armTimeout); } catch {}
    window.__vpPost = null;
    window.__vp.play.packets = 0; window.__vp.play.sum = 0; window.__vp.play.peak = 0;
    window.__vp.mic.chunks = 0; window.__vp.mic.peak = 0;
    return true;
  };
  return 'installed';
})();`;

export function viewerUrl(hash, wt, layerScale = null) {
  const p = new URLSearchParams({
    hash, wt, mode: 'xr', audio: '1', mic: '1', micCodec: 'mulaw', aec: '1',
  });
  if (layerScale !== null && layerScale !== undefined && layerScale !== '') {
    p.set('layerScale', String(validateLayerScale(layerScale)));
  }
  return `http://127.0.0.1:8080/?${p.toString()}`;
}

// Calibrated-dims check (pure, offline-testable): decoded transport tex is a
// raster x raster square (the encoded size from /api/status), while the XR projection layer must equal the
// calibrated IWER geometry for the scale (width = 2*round(1680*scale),
// height = round(1760*scale)). Never compare tex to projection sizes.
export function calibratedDimsOk(actual, scale, raster) {
  let expected;
  try {
    expected = expectedCalibratedDims(scale);
  } catch {
    return false;
  }
  const rasterNum = Number(raster);
  if (!Number.isInteger(rasterNum) || rasterNum <= 0) return false;
  if (!actual || typeof actual !== 'object') return false;
  return actual.texWidth === rasterNum
    && actual.texHeight === rasterNum
    && actual.layerWidth === expected.width
    && actual.layerHeight === expected.height;
}

// Attribute only a single fresh examinee/reply pair to this playback.
// Colyseus publishes state in patches, so /health may lead the observer.
export function scoreTurn(f, before, after, state, startedMs) {
  const [question, answer] = Array.from(state?.transcript || []).slice(-2);
  const fresh = Number.isInteger(before?.transcriptTotal)
    && after?.transcriptTotal === before.transcriptTotal + 2
    && after.ttsVersion === before.ttsVersion + 1
    && state?.ttsVersion === after.ttsVersion
    && state?.transcript?.length === after.transcriptLength
    && question?.t * 1000 >= startedMs && answer?.t >= question.t
    && question?.role === 'examinee' && answer?.role === f.target
    && answer.text === after.activeLine;
  return {
    recognized: fresh ? question.text : null,
    transcriptMatched: fresh && transcriptMatches(f.text, question.text),
    expectedReplyMatched: fresh && matchesReply(f, answer.text),
  };
}

// Browser submission rate and encoded cadence can differ. Measure the
// latter on disk, after restoring the headset, when ffprobe is installed.
export function encodedCadence(seconds) {
  if (seconds.length < 2 || !seconds.every(Number.isFinite)) throw Error('Missing video timestamps');
  const gaps = seconds.slice(1).map((v, i) => (v - seconds[i]) * 1000).sort((a,b) => a-b);
  const span = seconds.at(-1) - seconds[0];
  if (gaps[0] < 0 || span <= 0) throw Error('Invalid video timestamps');
  const round = n => Math.round(n * 100) / 100;
  return { frames: seconds.length, fps: round(gaps.length / span),
    p95GapMs: round(gaps[Math.ceil(gaps.length * .95) - 1]), maxGapMs: round(gaps.at(-1)) };
}

async function measureEncodedVideo(outDir, file = 'capture.webm') {
  const { stdout } = await execFileP('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', path.join(outDir, file)],
    { timeout: 10000, maxBuffer: 4 * 1024 * 1024 });
  return encodedCadence(stdout.trim().split(/\s+/).map(Number));
}

async function main() {
  const cli = parseCli(process.argv.slice(2));
  if (cli.help) { process.stdout.write(`${usage()}\n`); return; }
  const { mode: pairsMode, repeat, base: pairSet, idleSec, title, maxResponseMs } = resolveFixtures(cli);
  const outDir = resolveOutDir(cli.out);
  if (cli.check) {
    const audio = await ensureFixtures(pairSet, outDir);
    console.log(JSON.stringify({ title, turns: pairSet.map(f => ({
      name: f.name, target: f.target, source: f.wavPath ? 'wav' : 'say', bytes: audio[f.name].bytes.length,
    })) }, null, 2));
    return;
  }
  requireHarnessDir();
  const raster = resolveClinicRaster({ explicit: cli.raster || '' });
  const layerScale = layerScaleForRaster(raster);
  // IWER setEyeRes(w, h) is a cap, NOT the actual resolution. Always pin the
  // cap to 2400 so the calibrated layer is never clamped.
  const eyeRes = IWER_EYE_CAP;
  const expectedTurns = pairSet.length * repeat;
  if (cli.record && expectedTurns > 10) throw new Error('record at most 10 turns per preview');
  const wsImpl = loadWsImpl();
  for (const f of [IWER_BUNDLE, HOST_INJECT]) {
    if (!fs.existsSync(f)) {
      throw new Error(`missing harness file ${f} (run make demo-setup and check any IWSDK_HARNESS_DIR override)`);
    }
  }

  const globalTimeoutMs = Number(process.env.QUEST_E2E_TIMEOUT_MS || '240000');
  const evidence = {
    tool: 'test/quest-voice-e2e.mjs',
    cdp: CDP_HOST,
    wsKind: wsImpl.kind,
    pairs: pairsMode, scenario: title,
    repeat,
    idleSec,
    maxResponseMs,
    responseSummary: summarizeResponseTimes([], maxResponseMs),
    outDir: path.basename(outDir),
    viewer: { mode: 'xr', audio: 1, mic: 1, micCodec: 'mulaw', aec: 1, origin: EXPECTED_ORIGIN, raster, layerScale, eyeRes },
    fixtures: {},
    headAim: { headPos: HEAD_POS, patient: PATIENT_TARGET, nurse: NURSE_TARGET },
    thresholds: { ...THRESHOLDS },
    turns: [],
    perf: {},
    asserts: {},
    pass: false,
  };
  const evidencePath = path.join(outDir, 'quest-voice-evidence.json');
  const saveEvidence = () => {
    try { fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2)); } catch {}
  };
  // Interruption/deadline handling: record + fail the run, never process.exit
  // here so the finally{} cleanup below always runs.
  let interruptedBySignal = null;
  let globalTimedOut = false;
  const checkAborted = () => {
    if (interruptedBySignal) throw new Error(`interrupted by ${interruptedBySignal}`);
    if (globalTimedOut) throw new Error(`global timeout after ${globalTimeoutMs}ms`);
  };
  const onSignal = (sig) => {
    evidence.interrupted = sig;
    interruptedBySignal = sig;
    saveEvidence();
    process.exitCode = 2;
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  const globalTimer = setTimeout(() => {
    globalTimedOut = true;
    evidence.interrupted = 'global-timeout';
    saveEvidence();
    process.exitCode = 2;
  }, globalTimeoutMs);

  const startedAt = Date.now();
  let observer;
  let cdp = null, host = null, movie = null;
  const mac = cli.record && !cli.questRecorder;
  const sids = [];
  let restoreOk = false;
  let restoreUrl = null;
  let navigated = false;
  try {
    checkAborted();
    const fixtures = await ensureFixtures(pairSet, outDir);
    for (const f of pairSet) {
      const loaded = fixtures[f.name];
      evidence.fixtures[f.name] = evidenceFixtureEntry(loaded, path.basename(loaded.path));
      if (cli.scenario) evidence.fixtures[f.name].sha256 = createHash('sha256').update(loaded.bytes).digest('hex');
    }

    const t0status = Date.now();
    const status = await httpJson(`${HOST_BASE}/api/status`);
    checkAborted();
    evidence.perf.statusRttMs = Date.now() - t0status;
    // The recorder keeps the encoder's own pictures, and nothing undoes the warp there.
    if (cli.record && mac && status.foveationK > 0) {
      throw new Error('Recording needs an unwarped stream: start the demo with CLINIC_FOVEATION=off');
    }
    const streamSize = status.encodeWidth || raster;
    const hash = status.certHash;
    if (!hash || typeof hash !== 'string' || hash.length < 32) {
      throw new Error('live /api/status returned no usable certHash; refusing to hardcode one');
    }
    const wt = process.env.WT_URL || process.env.OPENCLINXR_WT_URL || process.env.Q72B_URL
      || status.webtransportURL;
    if (!wt) throw new Error('no WebTransport URL (env WT_URL* or live /api/status webtransportURL)');
    evidence.wtSource = process.env.WT_URL ? 'env:WT_URL'
      : process.env.OPENCLINXR_WT_URL ? 'env:OPENCLINXR_WT_URL'
        : process.env.Q72B_URL ? 'env:Q72B_URL' : 'live:/api/status';
    // Disclosure for the operator: an env override that differs from the live
    // status URL sends Q72M uplink somewhere else. Recorded, never masked.
    if (wt !== status.webtransportURL) throw Error("Transport must match the active host");
    evidence.wtMatchesLive = true;

    // Single exact viewer tab only: path "/" on the loopback origin. Zero or
    // 2+ matches throw (never hijack a live user session).
    if (mac) {
      const {hostPort, hostPage} = await import('./mac-movie.mjs');
      const port = hostPort();
      const pages = await httpJson('http://127.0.0.1:' + port + '/json/list');
      host = new CDP(hostPage(pages, new URL(EXAM_BASE).origin, port), wsImpl);
      await host.connect();
      if (!await host.evalJS('typeof window.__ocxrMovieKeyframe === "function"'))
        throw Error('Rebuild the URL host with Mac recording support');
    }
    const tabs = await httpJson(CDP_LIST_URL);
    checkAborted();
    const page = findViewerTab(tabs);

    const debuggerUrl = new URL(page.webSocketDebuggerUrl);
    if (debuggerUrl.protocol !== 'ws:' || !['localhost','127.0.0.1'].includes(debuggerUrl.hostname))
      throw Error("Refusing non-local debugger");
    cdp = new CDP(page.webSocketDebuggerUrl, wsImpl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    if (!await cdp.evalJS('!window.__iwerHost && document.querySelector("#start")?.disabled === false && !!document.getElementById("metrics")'))
      throw Error('Viewer is busy or unavailable');
    // All injected setup lives inside this try/finally so interrupts and the
    // global deadline still remove scripts and restore the native viewer.
    sids.push((await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: fs.readFileSync(IWER_BUNDLE, 'utf8'),
    })).identifier);
    checkAborted();
    sids.push((await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: (cli.questRecorder ? instrumentHost : String)(calibrateHostInject(fs.readFileSync(HOST_INJECT, 'utf8'))),
    })).identifier);
    checkAborted();
    sids.push((await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: VP_PRELUDE })).identifier);
    checkAborted();

    restoreUrl = viewerUrl(hash, wt, layerScale);
    evidence.viewer.hashPrefix = shortHash(hash);
    evidence.viewer.urlLayerScale = new URL(restoreUrl).searchParams.get('layerScale');
    evidence.restore = { native: false };
    saveEvidence();
    navigated = true;
    await cdp.send('Page.navigate', { url: restoreUrl });
    await sleep(2500);
    // The voice scenario checks stereo metadata and captures its own evidence.
    // IWSDK's periodic synchronous readPixels audit is unused here. Forced
    // reset probes and explicit snapshots remain independent.
    await cdp.evalJS(`window.__iwerHost.setEyeRes(${IWER_EYE_CAP}, ${IWER_EYE_CAP}); window.__iwerHost.setProbeEvery(0); window.__iwerHost.startLoop(90);`);
    // Arm synthetic mic BEFORE the gesture; fail closed when the media
    // override is absent (never use a physical mic, never touch permissions).
    const overrideInfo = await cdp.evalJS(`({
      armed: !!(window.__vp && window.__vp.armed),
      wrapped: !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia &&
        navigator.mediaDevices.getUserMedia.toString().includes('__vp.armed')),
      flag: !!(navigator.mediaDevices && navigator.mediaDevices.__vpWrapped),
    })`);
    evidence.mediaOverride = overrideInfo;
    if (!overrideInfo?.armed || !overrideInfo?.wrapped || !overrideInfo?.flag) {
      throw new Error('no synthetic media override (getUserMedia hook missing); refusing physical mic');
    }
    await cdp.evalJS(`document.getElementById('start').click()`);
    await sleep(5000);

    // Confirm native mic path came up (synthetic stream, no permissions).
    const micState = await cdp.evalJS(`({
      vp: !!window.__vpMicStream,
      tracks: (window.__vpMicStream ? window.__vpMicStream.getAudioTracks().length : 0),
      playNodes: (window.__vpPlayNodes || []).length,
    })`);
    evidence.micState = micState;
    if (!micState.vp || micState.tracks < 1) {
      throw new Error('synthetic mic stream was not acquired (getUserMedia override missed)');
    }

    // Deliver fixture WAV bytes into the page.
    for (const f of pairSet) {
      await cdp.evalJS(`window.__vp.fixtures[${JSON.stringify(f.name)}] = ${JSON.stringify(fixtures[f.name].b64)}; true;`);
    }

    if (cli.scenario) {
      const { Client } = await import('@colyseus/sdk');
      observer = await new Client(EXAM_BASE.replace(/^http/, 'ws')).joinOrCreate('exam');
    }
    if (mac) {
      const {startMacMovie} = await import('./mac-movie.mjs');
      movie = await startMacMovie({host, origin:new URL(EXAM_BASE).origin, dir:outDir, raster, timeout:withTimeout});
      await startCameraOnly(cdp);
      await movie.align(cdp);
    } else if (cli.record) await startMovie(cdp);
    let prevTts = 0;
    try {
      const t0 = Date.now();
      const v0 = await httpJson(`${EXAM_BASE}/tts/visemes.json`, { timeoutMs: 3000 }).catch(() => null);
      evidence.perf.visemesRttMs = Date.now() - t0;
      prevTts = (v0 && v0.ttsVersion) || 0;
    } catch { prevTts = 0; }

    // Synchronous PNG encoding can stall the recorder for several frames.
    const snapshotsOn = cli.record && !process.env.QUEST_E2E_SNAPSHOTS ? false : isSnapshotsEnabled();
    evidence.snapshots = snapshotsOn ? 'on' : 'off';

    for (let loop = 0; loop < repeat; loop++) {
      checkAborted();
      for (let i = 0; i < pairSet.length; i++) {
        checkAborted();
        const f = pairSet[i];
        const turnIndex = evidence.turns.length;
        const q = quatForTarget(HEAD_POS, f.aim);
        if (loop === 0) evidence[`${f.name}Quat`] = q.map((v) => +v.toFixed(5));
        if (mac) await movie.pan(cdp, q, f.name, 2000, panMovie);
        else if (cli.record) await panMovie(cdp, q, f.name);
        // The Mac recording pan already set the final orientation and
        // rotated the stereo baseline. Preserve those eye positions.
        if (!mac) await cdp.evalJS(`(() => {
          const dv = window.__iwerHost.state.defaultViews;
          const q = ${JSON.stringify(q)};
          dv[0] = -0.0315; dv[1] = 1.6; dv[2] = 0; dv[3] = q[0]; dv[4] = q[1]; dv[5] = q[2]; dv[6] = q[3];
          dv[11] = 0.0315; dv[12] = 1.6; dv[13] = 0; dv[14] = q[0]; dv[15] = q[1]; dv[16] = q[2]; dv[17] = q[3];
          return true;
        })()`);
        // Read the pose back immediately: proves the write landed (dot > 0.98
        // required per turn), independent of the server gaze that follows.
        const dvBack = await cdp.evalJS(`Array.from(window.__iwerHost.state.defaultViews || [])`).catch(() => null);
        const qBack = Array.isArray(dvBack) && dvBack.length > 17
          ? [dvBack[3], dvBack[4], dvBack[5], dvBack[6]] : null;
        const aimDot = qBack ? viewDotForTarget(HEAD_POS, f.aim, qBack) : null;
        await sleep(2200); // gaze hysteresis settle + server gaze @~5 Hz

        const baseline = await httpJson(`${EXAM_BASE}/health`).catch(() => ({}));
        const gazeBefore = baseline.gazeActor || '';
        const mBefore = await cdp.evalJS(`JSON.parse(document.getElementById('metrics').textContent || '{}')`).catch(() => ({}));
        const underrunsBeforeInput = mBefore?.audio?.underruns ?? null;
        await cdp.evalJS(`window.__vpResetTurn()`);
        await cdp.evalJS(`window.__vpArmPostFixture(${THRESHOLDS.analyserMin}, 42000)`).catch(() => false);
        const playBefore = await cdp.evalJS(`({ ...window.__vp.play })`);
        const micBefore = await cdp.evalJS(`({ ...window.__vp.mic })`);
        const ttsBefore = prevTts;

        // Speak the fixture through the synthetic mic (lead silence = VAD pre-roll).
        const tSpeak = Date.now();
        const playInfo = await cdp.evalJS(`window.__vpPlayFixture(${JSON.stringify(f.name)}, 400, 1400)`, 35000);
        evidence.turnWallMs = Date.now() - tSpeak;

        // Wait for the full loop: VAD hang + STT + LLM + TTS + Q72A, tracking
        // the post-worklet analyser MAX during the response (not a late read).
        const deadline = Date.now() + 18500;
        let health = null; let after = null; let analyserMax = 0; let tBump = null; let gazeAtSpeak = '';
        for (;;) {
          health = await httpJson(`${EXAM_BASE}/health`).catch(() => null);
          if (!gazeAtSpeak && health?.gazeActor) gazeAtSpeak = health.gazeActor;
          after = await cdp.evalJS(`({
            m: JSON.parse(document.getElementById('metrics').textContent || '{}'),
            play: { ...window.__vp.play },
            analyserRms: (typeof window.__vpAnalyserRms === 'function' ? window.__vpAnalyserRms() : 0),
          })`).catch(() => null);
          const aNow = after?.analyserRms || 0;
          if (aNow > analyserMax) analyserMax = aNow;
          const ttsNow = health ? health.ttsVersion : 0;
          const rxNow = after?.m?.audio?.speakerRx || 0;
          const rxBefore = mBefore?.audio?.speakerRx || 0;
          if (ttsNow > ttsBefore && rxNow > rxBefore && (after?.play?.peak ?? 0) > THRESHOLDS.playPeakMin) {
            if (tBump == null) tBump = Date.now();
            break;
          }
          if (Date.now() > deadline) break;
          await sleep(200);
        }
        prevTts = (health && health.ttsVersion) || prevTts;
        await sleep(600);
        const analyserLate = await cdp.evalJS(`window.__vpAnalyserRms()`).catch(() => 0);
        analyserMax = Math.max(analyserMax, analyserLate || 0);
        const mAfter = await cdp.evalJS(`JSON.parse(document.getElementById('metrics').textContent || '{}')`).catch(() => ({}));
        const playAfter = await cdp.evalJS(`({ ...window.__vp.play })`).catch(() => ({}));
        const micAfter = await cdp.evalJS(`({ ...window.__vp.mic })`).catch(() => ({}));
        const postFixturePlaybackMsRaw = await cdp.evalJS(`window.__vpTakePostFixtureMs()`).catch(() => null);
        const postFixturePlaybackMs = (typeof postFixturePlaybackMsRaw === 'number'
          && Number.isFinite(postFixturePlaybackMsRaw)) ? postFixturePlaybackMsRaw : null;
        const heapUsed = await cdp.evalJS(
          `(performance && performance.memory) ? performance.memory.usedJSHeapSize : null`,
        ).catch(() => null);
        let vis = null, wav = null; let wavBytes = 0; let visRttMs = null;
        try {
          const t0 = Date.now();
          vis = await httpJson(`${EXAM_BASE}/tts/visemes.json`, { timeoutMs: 5000 });
          visRttMs = Date.now() - t0;
          wav = await httpBytes(`${EXAM_BASE}/tts/current.wav`, { timeoutMs: 8000 });
          wavBytes = wav.length;
        } catch { /* keep nulls; asserts fail closed below */ }
        await sleep(400);
        if (movie) await movie.turn(fixtures[f.name].bytes, playInfo.movieStart, wav, vis?.ttsVersion);
        // Pre-snapshot sample: delta vs underrunsBeforeInput covers the turn;
        // delta vs underrunsAtNext (sampled at the end of this same turn's
        // cooldown) isolates the snapshot + cooldown observer cost.
        const mPreSnap = await cdp.evalJS(`JSON.parse(document.getElementById('metrics').textContent || '{}')`).catch(() => ({}));
        const underrunsPreSnapshot = mPreSnap?.audio?.underruns ?? null;
        let snap = null;
        if (snapshotsOn) {
          const size = cli.record ? '2048, 1072' : '1280, 640';
          snap = await cdp.evalJS(`window.__iwerHost.captureSnapshot(${size})`).catch(() => null);
        }
        let shot = null;
        if (snap?.dataUrl) {
          shot = `quest-voice-turn${turnIndex + 1}_${f.target}.png`;
          fs.writeFileSync(path.join(outDir, shot),
            Buffer.from(snap.dataUrl.replace(/^data:image\/\w+;base64,/, ''), 'base64'));
        }
        const visProblems = validateVisemes(vis, { expectedActor: f.target, expectedTtsVersion: health?.ttsVersion ?? null });
        // Calibrated-layer geometry: decoded tex is the encoded square
        // (transport) and the XR layer must match the IWER calibration for
        // this scale. Mismatch fails the run.
        const calibExpected = expectedCalibratedDims(layerScale);
        const calibOk = calibratedDimsOk({
          texWidth: mAfter?.texWidth ?? null,
          texHeight: mAfter?.texHeight ?? null,
          layerWidth: mAfter?.layerWidth ?? null,
          layerHeight: mAfter?.layerHeight ?? null,
        }, layerScale, streamSize);
        let score;
        if (observer) {
          const limit = Date.now() + 2500;
          for (;;) {
            score = scoreTurn(f, baseline, health, observer.state, tSpeak);
            if (score.recognized != null || Date.now() >= limit) break;
            await sleep(50);
          }
        }
        evidence.turns.push({
          ...score,
          loop: loop + 1,
          target: f.target,
          fixture: f.name,
          question: f.text,
          gazeBefore,
          gazeAtSpeak,
          aimDot,
          fixtureMs: playInfo?.durMs ?? null,
          wallMs: Date.now() - tSpeak,
          ttsLatencyMs: tBump != null ? tBump - tSpeak : null,
          // Approximate upper bound: polling starts after the fixture tail.
          postFixtureTtsMs: tBump != null && Number.isFinite(playInfo?.durMs)
            ? Math.max(0, tBump - tSpeak - 400 - playInfo.durMs) : null,
          // Observed: first post-worklet analyser rising edge above threshold
          // only after a quiet sample at/after the scheduled fixture end
          // (t0 + buf.duration), in mic AudioContext clock. Null when
          // unavailable; never inferred from polling tBump.
          postFixturePlaybackMs,
          healthRttMs: null,
          ttsVersion: { before: ttsBefore, after: health?.ttsVersion ?? null },
          actor: health?.activeActor ?? vis?.actor ?? null,
          visemeActor: vis?.actor ?? null,
          replySource: health?.replySource ?? null,
          activeLinePreview: typeof health?.activeLine === 'string' ? health.activeLine.slice(0, 160) : null,
          visemeProblems: visProblems,
          visemeDurationSec: vis?.durationSec ?? null,
          wavBytes,
          visemeCount: vis?.visemes?.length ?? 0,
          visRttMs,
          heapUsed,
          // Stream raster + projection-layer geometry for this turn (from the
          // in-page metrics summary): decoded tex dims (transport) and the
          // actual XR layer dims + applied scale factor.
          raster,
          layerScale,
          decoded: {
            left: mAfter?.decodedL ?? null,
            right: mAfter?.decodedR ?? null,
            texWidth: mAfter?.texWidth ?? null,
            texHeight: mAfter?.texHeight ?? null,
          },
          layer: {
            width: mAfter?.layerWidth ?? null,
            height: mAfter?.layerHeight ?? null,
            scaleFactor: mAfter?.layerScaleFactor ?? null,
          },
          calibrated: {
            expectedWidth: calibExpected.width,
            expectedHeight: calibExpected.height,
            ok: calibOk,
          },
          audio: {
            speakerRx: { before: mBefore?.audio?.speakerRx ?? null, after: mAfter?.audio?.speakerRx ?? null },
            micTx: { before: mBefore?.audio?.micTx ?? null, after: mAfter?.audio?.micTx ?? null },
            micActive: mAfter?.audio?.micActive ?? null,
            micLevel: mAfter?.audio?.micLevel ?? null,
            tappedPlayPackets: { before: playBefore?.packets ?? 0, after: playAfter?.packets ?? 0 },
            tappedPlayPeakRms: playAfter?.peak ?? 0,
            tappedPlayMeanRms: (playAfter?.packets ? (playAfter.sum / playAfter.packets) : 0),
            analyserMaxRms: analyserMax ?? 0,
            analyserLateRms: analyserLate ?? 0,
            micChunks: { before: micBefore?.chunks ?? 0, after: micAfter?.chunks ?? 0 },
            micPeakRms: micAfter?.peak ?? 0,
          },
          metrics: {
            appDrawHz: mAfter?.appDrawHz ?? null,
            // Viewer snapshots. Counters accumulate across turns in the session.
            xrRafHz: mAfter?.xrRafHz ?? null,
            submitted: mAfter?.submitted ?? null,
            paired: mAfter?.paired ?? null,
            laterEyeGapP95Ms: mAfter?.laterEyeGapP95Ms ?? null,
            rttP95Ms: mAfter?.rttP95Ms ?? null,
            micDropped: mAfter?.micDropped ?? null,
            drawErrors: mAfter?.drawErrors ?? null,
            bufferMs: mAfter?.audio?.bufferMs ?? null,
            underruns: mAfter?.audio?.underruns ?? null,
            underrunsBefore: underrunsBeforeInput ?? null,
            underrunsPreSnapshot: underrunsPreSnapshot ?? null,
            underrunsAtNext: null,
            underrunsDeltaInputToPreSnap: underrunsDelta(underrunsBeforeInput, underrunsPreSnapshot),
            underrunsDeltaPreSnapToNext: null,
          },
          screenshot: shot,
        });
        evidence.responseSummary = summarizeResponseTimes(evidence.turns, maxResponseMs);
        saveEvidence(); // incremental summary even if interrupted
        // VAD/echo cooldown before the next turn.
        await sleep(Math.max(3500, (vis?.durationSec || 4) * 1000) + (f.pauseMs || 0));
        // Same-turn close: sample underruns at the end of THIS turn's own
        // cooldown (before the next aim), so every turn uses identical timing
        // and no prior-turn fill leaks next-turn aim/settle cost in.
        try {
          const mNext = await cdp.evalJS(`JSON.parse(document.getElementById('metrics').textContent || '{}')`).catch(() => null);
          const uNext = mNext?.audio?.underruns ?? null;
          const cur = evidence.turns[evidence.turns.length - 1];
          if (cur?.metrics && Number.isFinite(uNext)) {
            cur.metrics.underrunsAtNext = uNext;
            cur.metrics.underrunsDeltaPreSnapToNext = underrunsDelta(
              cur.metrics.underrunsPreSnapshot, uNext);
            saveEvidence();
          }
        } catch { /* keep nulls; asserts fail closed below */ }
      }
    }

    // Final underrun read is diagnostic only: per-turn underrunsAtNext was
    // already sampled at the end of each turn's own cooldown above. Fill the
    // last turn only when its same-turn sample is still missing (best-effort).
    try {
      const mFinal = await cdp.evalJS(`JSON.parse(document.getElementById('metrics').textContent || '{}')`).catch(() => null);
      const uFinal = mFinal?.audio?.underruns ?? null;
      evidence.finalUnderruns = uFinal;
      const last = evidence.turns[evidence.turns.length - 1];
      if (last?.metrics && last.metrics.underrunsAtNext == null && Number.isFinite(uFinal)) {
        last.metrics.underrunsAtNext = uFinal;
        last.metrics.underrunsDeltaPreSnapToNext = underrunsDelta(
          last.metrics.underrunsPreSnapshot, uFinal);
      }
      saveEvidence();
    } catch { /* keep nulls; asserts fail closed below */ }

    // ---- strengthened assertions (fail closed; every field must prove the
    // ---- true path ran — no HTTP speech shortcuts, no silent fixtures).
    const nz = (t) => (t?.audio?.tappedPlayPackets?.after ?? 0) > 0
      && (t?.audio?.tappedPlayPeakRms ?? 0) > THRESHOLDS.playPeakMin
      && (t?.wavBytes ?? 0) > THRESHOLDS.wavMinBytes;
    const micGrew = (t) => (t?.audio?.micTx?.after ?? -1) > (t?.audio?.micTx?.before ?? -1)
      && ((t?.audio?.micChunks?.after ?? 0) - (t?.audio?.micChunks?.before ?? 0)) > 0
      && (t?.audio?.micPeakRms ?? 0) > THRESHOLDS.micPeakMin;
    const analyserLive = (t) => (t?.audio?.analyserMaxRms ?? 0) > THRESHOLDS.analyserMin;
    const llmOk = (t, wantActor) => t?.replySource === 'llm'
      && t?.actor === wantActor
      && typeof t?.activeLinePreview === 'string' && t.activeLinePreview.length > 0;
    const visOk = (t, wantActor) => (t?.visemeProblems ?? ['missing']).length === 0
      && (t?.visemeCount ?? 0) > 0 && t?.visemeActor === wantActor;
    const noSelfSymptom = (t) => (t?.target === 'nurse' ? !isNurseSelfLine(t?.activeLinePreview) : true);
    const drawOk = (t) => t?.metrics?.drawErrors === 0 && Number(t?.metrics?.appDrawHz) > 0;
    const ttsBumped = (t) => (t?.ttsVersion?.after ?? -1) > (t?.ttsVersion?.before ?? -1);
    const clinicalOk = (t) => (pairsMode === 'clinical'
      ? clinicalAnswerOk(t?.fixture, t?.activeLinePreview) === true
      : true);
    // Two stable server gaze samples (post-settle + first wait-loop poll) must
    // both name the target: proves routing came from held head aim.
    const gazeStable = (t) => t?.gazeBefore === t?.target && t?.gazeAtSpeak === t?.target;
    const aimOk = (t) => (t?.aimDot ?? -1) > 0.98;
    const layerDimsOk = (t) => t?.calibrated?.ok === true;

    const perTurn = evidence.turns.map((t) => ({
      fixture: t.fixture,
      decodedAudio: nz(t),
      micUplink: micGrew(t),
      analyserLive: analyserLive(t),
      llmProvenance: llmOk(t, t.target),
      visemesFresh: visOk(t, t.target),
      nurseVoice: noSelfSymptom(t),
      drawClean: drawOk(t),
      ttsBumped: ttsBumped(t),
      clinicalText: clinicalOk(t),
      gazeStable: gazeStable(t),
      aimAligned: aimOk(t),
      layerDims: layerDimsOk(t),
    }));
    const all = (k) => perTurn.length > 0 && perTurn.every((p) => p[k] === true);
    evidence.perTurn = perTurn;
    evidence.asserts = {
      ...(cli.scenario && {
        transcripts: evidence.turns.every(t => t.transcriptMatched),
        expectedReplies: evidence.turns.every(t => t.expectedReplyMatched),
      }),
      sufficientTurns: evidence.turns.length >= expectedTurns,
      decodedAudioAllTurns: all('decodedAudio'),
      micUplinkAllTurns: all('micUplink'),
      analyserLiveAllTurns: all('analyserLive'),
      llmProvenanceAllTurns: all('llmProvenance'),
      visemesFreshAllTurns: all('visemesFresh'),
      nurseVoiceClean: all('nurseVoice'),
      drawCleanAllTurns: all('drawClean'),
      ttsBumpedAllTurns: all('ttsBumped'),
      clinicalAnswers: pairsMode === 'clinical' ? all('clinicalText') : true,
      gazePatientBeforeSpeak: evidence.turns.filter((t) => t.target === 'patient').every((t) => t.gazeBefore === 'patient' && t.gazeAtSpeak === 'patient'),
      gazeNurseBeforeSpeak: evidence.turns.filter((t) => t.target === 'nurse').every((t) => t.gazeBefore === 'nurse' && t.gazeAtSpeak === 'nurse'),
      aimAlignedAllTurns: all('aimAligned'),
      layerDimsAllTurns: all('layerDims'),
    };
    // Opt-in response budget: derived from every turn's observed
    // postFixturePlaybackMs (repeated runs accumulate in evidence.turns).
    // Only present when the operator set --max-response-ms, so default
    // runs keep their existing pass/fail semantics.
    evidence.responseSummary = summarizeResponseTimes(evidence.turns, maxResponseMs);
    if (maxResponseMs != null) {
      evidence.asserts.responseBudget = evidence.responseSummary.budgetOk === true;
    }
    // replySource may be absent on older demo servers: report, don't mask.
    if (evidence.turns.some((t) => t.replySource == null)) {
      evidence.asserts.llmProvenanceAllTurns = false;
      evidence.asserts.replySourceNote = 'replySource missing from /health (older demo server?)';
    }
    if (cli.record) {
      checkAborted();
      const monitor = quatForTarget(HEAD_POS, [-0.88, 1.30, -1.12]);
      if (mac) await movie.pan(cdp, monitor, 'monitor', 3400, panMovie);
      else await panMovie(cdp, monitor, 'monitor', 2600);
      await sleep(3100);
      evidence.movie = movie
        ? await movie.stop(await cdp.evalJS('({events:window.__vpMovie.events})'))
        : await saveMovie(cdp, outDir);
      checkAborted();
    }
    // Optional post-run soak: idle with the viewer up, then snapshot metrics.
    if (idleSec > 0) {
      checkAborted();
      const until = Date.now() + idleSec * 1000;
      const baseline = await httpJson(`${EXAM_BASE}/health`);
      evidence.idleSamples = [];
      let nextSample = 0;
      while (Date.now() < until) {
        checkAborted();
        if (Date.now() >= nextSample) {
          const m = await cdp.evalJS(`JSON.parse(document.getElementById('metrics').textContent || '{}')`);
          const h = await httpJson(`${EXAM_BASE}/health`);
          const aRms = await cdp.evalJS(
            `window.__vpAnalyser ? window.__vpAnalyserRms() : null`).catch(() => null);
          evidence.idleSamples.push({at:Date.now(),hz:m.appDrawHz,errors:m.drawErrors,
            eyeGap95:m.laterEyeGapP95Ms,rx:m.audio?.speakerRx,tx:m.audio?.micTx,
            buffer:m.audio?.bufferMs,underruns:m.audio?.underruns,tts:h.ttsVersion,lines:h.transcriptTotal,
            analyserRms: (typeof aRms === 'number' && Number.isFinite(aRms)) ? aRms : null});
          saveEvidence();
          nextSample = Date.now()+10000;
        }
        await sleep(Math.min(1000, Math.max(0,until-Date.now())));
      }
      checkAborted();
      const soakHealth = await httpJson(`${EXAM_BASE}/health`).catch(() => null);
      const soakMetrics = await cdp.evalJS(`JSON.parse(document.getElementById('metrics').textContent || '{}')`).catch(() => ({}));
      evidence.soak = {
        idleSec,
        drawErrors: soakMetrics?.drawErrors ?? null,
        appDrawHz: soakMetrics?.appDrawHz ?? null,
        bufferMs: soakMetrics?.audio?.bufferMs ?? null,
        underruns: soakMetrics?.audio?.underruns ?? null,
        ttsVersion: soakHealth?.ttsVersion ?? null,
      };
      evidence.asserts.soakClean = evidence.soak.drawErrors === 0
        && evidence.soak.appDrawHz > 0 && evidence.soak.ttsVersion === baseline.ttsVersion
        && evidence.idleSamples.every((m,i,a)=>m.hz > 0 && m.errors===0 && m.tts===baseline.ttsVersion &&
          m.lines===baseline.transcriptTotal && (!i || m.tx>a[i-1].tx));
      // Explicitly measured quiet-gap transport after playback: longest
      // contiguous quiet analyser window in the idle samples, with speakerRx
      // packet delta + elapsed. Informational only (nullable, never gates
      // pass, so non-idle and non-clinical runs are unaffected).
      try {
        evidence.quietGap = quietGapFromIdle(evidence.idleSamples);
      } catch { evidence.quietGap = null; }
    } else {
      evidence.quietGap = null;
    }
    // Perf aggregates for the longer no-wearer proof.
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const wall = evidence.turns.map((t) => num(t.wallMs)).filter((v) => v != null);
    const hz = evidence.turns.map((t) => num(t.metrics?.appDrawHz)).filter((v) => v != null);
    const lat = evidence.turns.map((t) => num(t.ttsLatencyMs)).filter((v) => v != null);
    evidence.perf = {
      ...evidence.perf,
      totalTimeSec: Math.round(((Date.now() - startedAt) / 1000) * 10) / 10,
      turns: evidence.turns.length,
      expectedTurns,
      meanWallMs: wall.length ? Math.round(wall.reduce((a, b) => a + b, 0) / wall.length) : null,
      meanAppDrawHz: hz.length ? Math.round((hz.reduce((a, b) => a + b, 0) / hz.length) * 10) / 10 : null,
      meanTtsLatencyMs: lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : null,
      maxBufferMs: evidence.turns.reduce((m, t) => Math.max(m, num(t.metrics?.bufferMs) ?? 0), 0),
      drawErrorsTotal: evidence.turns.reduce((s, t) => s + (num(t.metrics?.drawErrors) ?? 0), 0),
      stalls: evidence.turns.filter((t) => (num(t.metrics?.bufferMs) ?? 0) > 200).length,
      // This is a stream counter, not a count per turn.
      underruns: num(evidence.soak?.underruns) ?? num(evidence.turns.at(-1)?.metrics?.underruns),
      nodeRssMB: Math.round((process.memoryUsage().rss / 1048576) * 10) / 10,
    };
    if (evidence.interrupted || globalTimedOut || interruptedBySignal) {
      evidence.asserts.interruptedNote = evidence.interrupted || 'interrupted';
    }
    evidence.pass = !evidence.interrupted && !globalTimedOut && !interruptedBySignal
      && Object.entries(evidence.asserts)
        .filter(([k]) => k !== 'replySourceNote' && k !== 'interruptedNote')
        .every(([, v]) => v === true);
    saveEvidence();

    console.log(JSON.stringify(evidence.asserts, null, 2));
    console.log(`evidence: ${evidencePath}`);
    if (!evidence.pass) process.exitCode = 1;
  } finally {
    clearTimeout(globalTimer);
    if (movie) await movie.cleanup().catch(err => console.error(err.message));
    else if (host) host.close();
    if (observer) {
      try { await withTimeout(observer.leave(), 2500, 'leave exam'); } catch { /* always restore */ }
    }
    if (cdp) {
      if (navigated) try { await cdp.evalJS(`try { window.__iwerHost.stopLoop(); } catch {} try { document.getElementById('stop')?.click(); } catch {}`); } catch {}
      for (const sid of sids) {
        try { await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: sid }); } catch {}
      }
      // Restore the native viewer (mic on) via navigation ONLY — never Start,
      // never permissions. A failed restore fails the run.
      if (navigated) try {
        await withTimeout(cdp.send('Page.navigate', { url: restoreUrl }), 10000, 'restore navigate');
        for (let i = 0; i < 20 && !restoreOk; ++i) {
          await sleep(350);
          restoreOk = await cdp.evalJS(`!window.__iwerHost && !window.__vp && location.origin === "http://127.0.0.1:8080" &&
            document.getElementById("start")?.disabled === false && document.getElementById("audioMic")?.checked === true`).catch(()=>false);
        }
      } catch { restoreOk = false; }
      try { cdp.close(); } catch {}
    }
    evidence.restore = { ...(evidence.restore || {}), native: restoreOk };
    evidence.asserts.restoredNative = restoreOk;
    if (evidence.movie) {
      try {
        evidence.movie.encoded = await measureEncodedVideo(outDir, evidence.movie.file);
      } catch (err) {
        if (err.code === 'ENOENT') evidence.movie.encoded = null;
        else {
          evidence.asserts.encodedVideo = false;
          evidence.pass = false;
          process.exitCode = 1;
          console.error('Could not verify encoded video:', err.message);
        }
      }
    }
    if (!restoreOk) {
      evidence.asserts = { ...(evidence.asserts || {}), restoredNative: false };
      evidence.pass = false;
      if (!process.exitCode) process.exitCode = 1;
    }
    saveEvidence();
    console.log(`QUEST_VOICE_RESULT: ${evidence.pass ? 'PASS' : 'PARTIAL'}`);
  }
}

const isMain = process.argv[1] != null && __filename === path.resolve(process.argv[1]);
if (isMain) {
  main().catch((e) => {
    console.error(e?.message ?? e);
    if (!process.exitCode) process.exitCode = 1;
  });
}
