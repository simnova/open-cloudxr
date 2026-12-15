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

export class ExamState extends Schema {
  constructor() {
    super();
    this.examPhase = "intro";
    this.actorState = "idle";
    this.currentAnim = "wave";
    this.activeLine = "";
    this.ttsVersion = 0;
  }
}
type("string")(ExamState.prototype, "examPhase");
type("string")(ExamState.prototype, "actorState");
type("string")(ExamState.prototype, "currentAnim");
type([TranscriptLine])(ExamState.prototype, "transcript");
type("string")(ExamState.prototype, "activeLine");
type(["float32"])(ExamState.prototype, "lipAmps");
type("number")(ExamState.prototype, "ttsVersion");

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
  return { state, rooms: new Set(), wav: null, timer: null };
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

function scheduleRevert(holder, durationMs) {
  const { state } = holder;
  if (holder.timer) clearTimeout(holder.timer);
  holder.timer = setTimeout(() => {
    holder.timer = null;
    state.actorState = "idle";
    state.currentAnim = "breathe";
  }, Math.max(50, durationMs));
  holder.timer.unref?.();
}

function estimateSpeechMs(text) {
  return Math.min(6000, Math.max(1600, String(text).length * 85));
}

function speakLine(holder, text, anim, durationMs) {
  const { state } = holder;
  state.actorState = "speaking";
  state.activeLine = text;
  state.currentAnim = ANIM_NAMES.includes(anim) ? anim : "nod";
  scheduleRevert(holder, durationMs);
}

// Patient replies to a clinician prompt for the current phase.
// Sets 'thinking' first, waits briefly, then speaks the scripted line.
export async function applyPatientReply(holder, clinicianText, { thinkingDelayMs = THINKING_MS } = {}) {
  const { state } = holder;
  state.actorState = "thinking";
  if (thinkingDelayMs > 0) await sleep(thinkingDelayMs);
  const reply = respond(clinicianText, state.examPhase);
  appendTranscript(holder, "patient", reply.text);
  speakLine(holder, reply.text, reply.anim, estimateSpeechMs(reply.text));
  return reply;
}

// Full utterance flow shared by the ws message, /hook/utterance and tests.
export async function applyUtterance(holder, role, text) {
  const cleanRole = role === "patient" ? "patient" : "clinician";
  const cleanText = String(text ?? "").slice(0, 2000);
  appendTranscript(holder, cleanRole, cleanText);
  if (cleanRole !== "clinician") return { reply: null };
  const reply = await applyPatientReply(holder, cleanText);
  return { reply };
}

export function applyAdvance(holder) {
  const { state } = holder;
  const idx = PHASES.indexOf(state.examPhase);
  const next = PHASES[(idx + 1 + PHASES.length) % PHASES.length];
  state.examPhase = next;
  state.currentAnim = PHASE_ANIMS[next];
  return next;
}

// Store a WAV, bump ttsVersion and compute the 30 Hz lip envelope.
export function applySpeak(holder, { text = "", anim = "nod", wavBase64 } = {}) {
  if (!wavBase64 || typeof wavBase64 !== "string") {
    throw new Error("wavBase64 is required");
  }
  const wav = Buffer.from(wavBase64, "base64");
  if (wav.length === 0) throw new Error("wavBase64 decoded to an empty buffer");
  const { state } = holder;
  holder.wav = wav;
  state.ttsVersion += 1;
  const amps = computeLipAmps(wav, 30);
  state.lipAmps.clear();
  for (const a of amps) state.lipAmps.push(a);
  const durationMs = Math.max(400, wavDurationMs(wav));
  speakLine(holder, String(text).slice(0, 2000), anim, durationMs);
  return {
    ttsVersion: state.ttsVersion,
    lipAmps: amps.length,
    durationMs,
  };
}

// ------------------------------------------------------------------- room

export function createExamRoomClass(holder) {
  return class ExamRoom extends Room {
    onCreate() {
      this.autoDispose = false;
      this.setState(holder.state);
      holder.rooms.add(this);
      this.onMessage("prompt", async () => {
        appendTranscript(holder, "clinician", "(prompt)");
        await applyPatientReply(holder, "", {});
      });
      this.onMessage("advance", () => {
        applyAdvance(holder);
      });
      this.onMessage("utterance", async (_client, payload = {}) => {
        await applyUtterance(holder, payload?.role, payload?.text);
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
        });
        return;
      }

      if (req.method === "POST" && pathname === "/hook/utterance") {
        const body = await readJsonBody(req);
        const { reply } = await applyUtterance(holder, body?.role, body?.text);
        sendJson(res, 200, { ok: true, reply });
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
        sendJson(res, 200, { ok: true, ...result, anim: state.currentAnim });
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
