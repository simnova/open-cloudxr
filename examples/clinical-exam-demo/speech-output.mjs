// Local low-latency voice synthesis + real timed visemes for the clinical
// exam demo. Single entry point:
//
//   import { synthesizeSpeech } from "./speech-output.mjs";
//   const { wav, visemes, engine } = await synthesizeSpeech({ actor, text });
//
// Contract:
//   wav     Buffer holding a WAV file, mono PCM16 (24 kHz Kokoro, 22.05 kHz
//           say fallback). Drop-in for POST /hook/speak { wavBase64 }.
//   visemes [{ t, v, open, wide, round }] matching the GET /tts/visemes.json
//           shape (OVR codes, t in seconds, monotonic, 0..1 shapes).
//   engine  which chain produced the audio, e.g. 'kokoro-rhubarb',
//           'kokoro', 'say-rhubarb', 'say', 'tone'. A '-rhubarb' suffix
//           means timed Rhubarb visemes; otherwise grapheme-aligned
//           textToVisemes() modulated by the WAV 30 Hz RMS envelope.
//
// Chain (each step degrades gracefully, never throws except on bad input):
//   1. Kokoro-82M via the warmed loopback service (tts-local.py,
//      SPEECH_LOCAL_URL, default http://127.0.0.1:8766). Distinct natural
//      voices: nurse af_heart, patient am_adam (override with
//      SPEECH_KOKORO_NURSE_VOICE / SPEECH_KOKORO_PATIENT_VOICE).
//   2. macOS /usr/bin/say (darwin only): Samantha nurse / Daniel patient
//      (OPENCLINXR_NURSE_VOICE / OPENCLINXR_PATIENT_VOICE), else default.
//   3. Generated 220 Hz tone WAV so the lip-sync pipeline still animates.
// Visemes: Rhubarb (-r phonetic, fast sub-realtime) timed mouth cues mapped
// to OVR, unless SPEECH_RHUBARB=0 or the binary is missing/fails.
//
// Does NOT touch voice-bridge.mjs or server.mjs (imports only visemes.mjs).
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeExternalVisemes, OVR_VISEMES, textToVisemes, VISEME_SHAPES } from "./visemes.mjs";
import { trimEndChars } from "./trim-chars.mjs";

export const KOKORO_SAMPLE_RATE_HZ = 24000;
export const KOKORO_NURSE_VOICE = "af_heart";
export const KOKORO_PATIENT_VOICE = "am_adam";
export const TTS_LOCAL_URL_DEFAULT = "http://127.0.0.1:8766";

// Rhubarb mouth shapes -> OVR visemes. Rhubarb docs (mouth-shapes section):
//   A closed P/B/M, B clenched-teeth generic consonant (+EE), C open EH/AE,
//   D wide-open AA, E slightly-rounded AO/ER, F puckered UW/OW/W,
//   G teeth-on-lip F/V, H long-L tongue-up, X idle/silence.
export const RHUBARB_TO_OVR = {
  X: "sil",
  A: "PP",
  B: "SS",
  C: "E",
  D: "aa",
  E: "oh",
  F: "ou",
  G: "FF",
  H: "nn",
};

export function normalizeActor(actor) {
  return actor === "nurse" ? "nurse" : "patient";
}

export function kokoroVoiceForActor(actor, env = process.env) {
  if (normalizeActor(actor) === "nurse") {
    return env.SPEECH_KOKORO_NURSE_VOICE || KOKORO_NURSE_VOICE;
  }
  return env.SPEECH_KOKORO_PATIENT_VOICE || KOKORO_PATIENT_VOICE;
}

export function sayVoiceForActor(actor, env = process.env) {
  if (normalizeActor(actor) === "nurse") {
    return env.OPENCLINXR_NURSE_VOICE !== undefined ? env.OPENCLINXR_NURSE_VOICE : "Samantha";
  }
  return env.OPENCLINXR_PATIENT_VOICE !== undefined ? env.OPENCLINXR_PATIENT_VOICE : "Daniel";
}

// ------------------------------------------------------------ WAV utilities

// Chunk-walking WAV probe (handles say-style fmt chunks > 16 bytes).
// Returns { sampleRate, channels, bitsPerSample, dataOffset, dataLength }.
export function parseWavInfo(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const fallback = {
    sampleRate: 22050,
    channels: 1,
    bitsPerSample: 16,
    dataOffset: 0,
    dataLength: buf.length,
  };
  if (buf.length < 44) return fallback;
  if (buf.toString("ascii", 0, 4) !== "RIFF") return fallback;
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

export function wavDurationSec(buffer) {
  const w = parseWavInfo(buffer);
  const bytesPerSec = w.sampleRate * w.channels * Math.max(1, w.bitsPerSample / 8);
  if (bytesPerSec <= 0) return 0;
  return w.dataLength / bytesPerSec;
}

function writeWavPcm16(samples, sampleRate) {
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

// Ensure mono PCM16 WAV bytes: stereo PCM16 is downmixed, everything else
// passes through untouched for server.mjs to parse.
export function ensureMonoPcm16Wav(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const w = parseWavInfo(buf);
  if (w.channels !== 2 || w.bitsPerSample !== 16) return buf;
  const frames = Math.floor(w.dataLength / 4);
  const mono = new Int16Array(frames);
  for (let i = 0; i < frames; i++) {
    const l = buf.readInt16LE(w.dataOffset + i * 4);
    const r = buf.readInt16LE(w.dataOffset + i * 4 + 2);
    mono[i] = Math.round((l + r) / 2);
  }
  return writeWavPcm16(mono, w.sampleRate);
}

// 30 Hz peak-normalized RMS envelope (0..1), mirroring computeLipAmps in
// server.mjs so grapheme visemes modulate identically here.
export function computeLipAmps30(buffer, fps = 30) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const w = parseWavInfo(buf);
  if (w.bitsPerSample !== 16) return [];
  if (!(w.sampleRate > 0) || !(fps > 0)) return [];
  const frameBytes = Math.max(1, w.channels * 2);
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
    for (let p = start; p + 1 < end; p += 2) {
      const v = buf.readInt16LE(p) / 32768;
      sumSq += v * v;
      n++;
    }
    const rms = n > 0 ? Math.sqrt(sumSq / n) : 0;
    rmsValues.push(rms);
    if (rms > peak) peak = rms;
  }
  return rmsValues.map((rms) => (peak > 1e-6 ? Math.min(1, Math.max(0, rms / peak)) : 0));
}

// ------------------------------------------------------- viseme construction

// Map Rhubarb mouthCues [{ start, end, value }] to OVR keyframes. One
// keyframe per cue at cue.start plus a closing sil at the track duration,
// then validated/clamped through normalizeExternalVisemes so the result
// always matches the /tts/visemes.json shape.
export function rhubarbCuesToVisemes(cues, durationSec) {
  const dur = Number(durationSec);
  const safeDur = Number.isFinite(dur) && dur > 0 ? dur : 0;
  const frames = [];
  if (Array.isArray(cues)) {
    for (const cue of cues) {
      if (!cue || typeof cue !== "object") continue;
      const t = Number(cue.start ?? cue.t);
      if (!Number.isFinite(t) || t < 0) continue;
      const raw = String(cue.value ?? cue.v ?? "X")
        .trim()
        .toUpperCase();
      frames.push({ t, v: RHUBARB_TO_OVR[raw] ?? "sil" });
    }
  }
  frames.push({ t: safeDur, v: "sil" });
  return normalizeExternalVisemes(frames);
}

async function withTempDirAsync(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exam-speech-"));
  try {
    return await fn(dir);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

function findOnPath(name, env = process.env) {
  for (const dir of String(env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (existsSync(candidate)) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

export function resolveRhubarbBin(env = process.env) {
  if (env.SPEECH_RHUBARB_BIN) return env.SPEECH_RHUBARB_BIN;
  const onPath = findOnPath("rhubarb", env);
  if (onPath) return onPath;
  const home = env.HOME || os.homedir();
  const bundled = path.join(home, ".openclinxr-tools", "rhubarb", "rhubarb");
  try {
    accessSync(bundled, constants.X_OK);
    if (existsSync(bundled)) return bundled;
  } catch {
    /* not present */
  }
  return null;
}

function runBin(cmd, args, { timeoutMs = 30000 } = {}) {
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
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }, timeoutMs);
    child.stdout?.on("data", (d) => {
      stdout += d;
    });
    child.stderr?.on("data", (d) => {
      stderr += d;
    });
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

// Timed visemes via Rhubarb phonetic recognizer (fast: ~0.3x realtime).
// Returns null when disabled, missing, or failed -> caller uses graphemes.
export async function visemesViaRhubarb(wav, { timeoutMs = 30000, env = process.env } = {}) {
  if (env.SPEECH_RHUBARB === "0") return null;
  const bin = resolveRhubarbBin(env);
  if (!bin) return null;
  const durationSec = wavDurationSec(wav);
  if (!(durationSec > 0.05)) return null;
  const run = async () =>
    withTempDirAsync(async (dir) => {
      const wavPath = path.join(dir, "utt.wav");
      const outPath = path.join(dir, "cues.json");
      writeFileSync(wavPath, wav);
      const threads = String(env.SPEECH_RHUBARB_THREADS || "4");
      const r = await runBin(
        bin,
        ["-f", "json", "-r", "phonetic", "--threads", threads, "-o", outPath, wavPath],
        { timeoutMs },
      );
      if (r.code !== 0 || !existsSync(outPath)) return null;
      try {
        const parsed = JSON.parse(readFileSync(outPath, "utf8"));
        const cues = parsed?.mouthCues;
        if (!Array.isArray(cues) || cues.length === 0) return null;
        const track = rhubarbCuesToVisemes(cues, durationSec);
        return track.length > 0 ? track : null;
      } catch {
        return null;
      }
    });
  try {
    return await run();
  } catch {
    return null;
  }
}

export function graphemeVisemes(text, wav) {
  const durationSec = Math.max(0.001, wavDurationSec(wav));
  return textToVisemes(String(text), durationSec, computeLipAmps30(wav, 30));
}

// ------------------------------------------------------------------ engines

async function synthesizeViaService(text, voice, { baseUrl, timeoutMs, seed } = {}) {
  const base = trimEndChars(String(baseUrl ?? process.env.SPEECH_LOCAL_URL ?? TTS_LOCAL_URL_DEFAULT), "/");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs ?? 30000);
  try {
    const resp = await fetch(`${base}/synthesize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, voice, seed, aligned: process.env.SPEECH_RHUBARB !== "1" }),
      signal: controller.signal,
    });
    if (!resp.ok) return null;
    const data = resp.headers.get("content-type")?.includes("application/json") ? await resp.json() : null;
    const buf = data ? Buffer.from(data.wavBase64, "base64") : Buffer.from(await resp.arrayBuffer());
    if (buf.length <= 44) return null;
    if (buf.toString("ascii", 0, 4) !== "RIFF") return null;
    return { wav: buf, visemes: data?.visemes };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function synthesizeViaSay(text, actor, env = process.env) {
  if (process.platform !== "darwin") return null;
  const sayBin = "/usr/bin/say";
  try {
    accessSync(sayBin, constants.X_OK);
  } catch {
    return null;
  }
  if (!existsSync(sayBin)) return null;
  const voice = sayVoiceForActor(actor, env);
  return withTempDirAsync(async (dir) => {
    const out = path.join(dir, "say.wav");
    const trySay = async (voiceArgs) => {
      const r = await runBin(sayBin, [...voiceArgs, "-o", out, "--data-format=LEI16@22050", String(text)], {
        timeoutMs: 30000,
      });
      if (r.code !== 0 || !existsSync(out)) return null;
      const data = readFileSync(out);
      return data.length > 44 && data.toString("ascii", 0, 4) === "RIFF" ? data : null;
    };
    const args = voice ? ["-v", voice] : [];
    return (await trySay(args)) || (voice ? await trySay([]) : null);
  });
}

export function makeToneWav(text, sampleRate = 22050) {
  const seconds = Math.min(6, Math.max(0.8, 0.6 + String(text).length * 0.045));
  const n = Math.round(seconds * sampleRate);
  const samples = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const env = Math.min(1, i / (sampleRate * 0.08), (n - i) / (sampleRate * 0.08));
    samples[i] = Math.round(Math.sin(2 * Math.PI * 220 * t) * 9000 * Math.max(0, env));
  }
  return writeWavPcm16(samples, sampleRate);
}

// ------------------------------------------------------------- speech cache
//
// Small bounded in-memory exact cache for Kokoro *aligned* replies only
// (wav + viseme track). The LLM stays live for every turn: this cache
// never touches dialog text generation, only the TTS fetch below.
//
// Key: model endpoint (SPEECH_LOCAL_URL) + Kokoro voice + normalized text
//   + seed + changing config (service `aligned` flag + SPEECH_RHUBARB).
//   Normalized text = trim + collapse /\s+/ to one space + 2000-char cap,
//   matching synthesizeSpeech() input shaping (case preserved: exact).
// Miss rules: service errors/non-WAV, macOS `say`, and tone fallback are
//   NEVER cached. No disk, no text/audio persistence, no logs.
// Bounds: 32 items or 12 MiB (wav bytes + viseme JSON bytes), LRU evict,
//   per-entry TTL ~30 min. Concurrent overlapping requests for one key
//   share a single service fetch. Stored and returned buffers/tracks are
//   copies so caller mutation cannot corrupt the cache.
// Opt-out: SPEECH_CACHE=0|off|false|no bypasses read and write.

export const SPEECH_CACHE_MAX_ITEMS = 32;
export const SPEECH_CACHE_MAX_BYTES = 12 * 1024 * 1024;
export const SPEECH_CACHE_TTL_MS = 30 * 60 * 1000;

const speechCache = new Map();
let speechCacheBytes = 0;
const speechCacheInflight = new Map();

export function normalizeSpeechCacheText(text) {
  return String(text ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 2000);
}

export function isSpeechCacheEnabled(env = process.env) {
  const v = String(env?.SPEECH_CACHE ?? "")
    .trim()
    .toLowerCase();
  return v !== "0" && v !== "off" && v !== "false" && v !== "no";
}

export function resolveSpeechEndpoint(env = process.env) {
  return trimEndChars(String(env?.SPEECH_LOCAL_URL ?? TTS_LOCAL_URL_DEFAULT), "/");
}

export function resolveSpeechCacheKey({ baseUrl, voice, text, seed, env = process.env } = {}) {
  const endpoint = trimEndChars(String(baseUrl ?? resolveSpeechEndpoint(env)), "/");
  const normalized = normalizeSpeechCacheText(text);
  const seedKey = seed === undefined ? null : seed;
  const rhubarb = String(env?.SPEECH_RHUBARB ?? "");
  const aligned = rhubarb !== "1";
  return JSON.stringify({
    endpoint,
    voice: String(voice ?? ""),
    text: normalized,
    seed: seedKey,
    aligned,
    rhubarb,
  });
}

function estimateSpeechCacheBytes(wav, visemes) {
  let visemeBytes = 0;
  try {
    visemeBytes = Buffer.byteLength(JSON.stringify(visemes ?? []), "utf8");
  } catch {
    visemeBytes = Array.isArray(visemes) ? visemes.length * 64 : 0;
  }
  return (wav?.length ?? 0) + visemeBytes;
}

function pruneExpiredSpeechCache(now = Date.now()) {
  for (const [key, entry] of speechCache) {
    if (entry.expiresAt <= now) {
      speechCacheBytes -= entry.bytes;
      speechCache.delete(key);
    }
  }
  if (speechCacheBytes < 0) speechCacheBytes = 0;
}

function cloneVisemeTrack(track) {
  return Array.isArray(track) ? track.map((k) => ({ ...k })) : track;
}

function readSpeechCache(key) {
  const entry = speechCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    speechCacheBytes -= entry.bytes;
    speechCache.delete(key);
    return null;
  }
  speechCache.delete(key);
  speechCache.set(key, entry);
  return {
    wav: Buffer.from(entry.wav),
    visemes: cloneVisemeTrack(entry.visemes),
    engine: entry.engine,
  };
}

function writeSpeechCache(key, wav, visemes, engine = "kokoro-aligned") {
  pruneExpiredSpeechCache();
  const storedWav = Buffer.from(wav);
  const storedVisemes = cloneVisemeTrack(visemes);
  const bytes = estimateSpeechCacheBytes(storedWav, storedVisemes);
  if (bytes > SPEECH_CACHE_MAX_BYTES) return;
  const prev = speechCache.get(key);
  if (prev) {
    speechCacheBytes -= prev.bytes;
    speechCache.delete(key);
  }
  const entry = {
    wav: storedWav,
    visemes: storedVisemes,
    engine,
    bytes,
    expiresAt: Date.now() + SPEECH_CACHE_TTL_MS,
  };
  speechCache.set(key, entry);
  speechCacheBytes += bytes;
  while (speechCache.size > SPEECH_CACHE_MAX_ITEMS || speechCacheBytes > SPEECH_CACHE_MAX_BYTES) {
    const oldest = speechCache.keys().next();
    if (oldest.done) break;
    const evicted = speechCache.get(oldest.value);
    speechCache.delete(oldest.value);
    if (evicted) speechCacheBytes -= evicted.bytes;
  }
  if (speechCacheBytes < 0) speechCacheBytes = 0;
}

export function clearSpeechCache() {
  speechCache.clear();
  speechCacheInflight.clear();
  speechCacheBytes = 0;
}

export function getSpeechCacheStats() {
  return {
    size: speechCache.size,
    bytes: speechCacheBytes,
    maxItems: SPEECH_CACHE_MAX_ITEMS,
    maxBytes: SPEECH_CACHE_MAX_BYTES,
    ttlMs: SPEECH_CACHE_TTL_MS,
    inflight: speechCacheInflight.size,
  };
}

// ------------------------------------------------------------- entry point

// synthesizeSpeech({ actor, text, seed? }) -> { wav, visemes, engine }.
// actor 'nurse' | 'patient' (anything else -> 'patient'). text 1..2000 chars.
// Never throws for missing engines (falls back to say, then tone); throws
// only on invalid input. Timed Rhubarb visemes when available, otherwise
// grapheme alignment modulated by the WAV envelope.
export async function synthesizeSpeech({ actor, text, seed } = {}) {
  const clean = String(text ?? "").trim();
  if (!clean) throw new Error("synthesizeSpeech: text is required");
  const who = normalizeActor(actor);
  const line = clean.slice(0, 2000);
  const voice = kokoroVoiceForActor(who);
  const baseUrl = resolveSpeechEndpoint();
  const cacheEnabled = isSpeechCacheEnabled();
  const cacheKey = cacheEnabled ? resolveSpeechCacheKey({ baseUrl, voice, text: line, seed }) : null;

  const hasUsableVisemes = (visemes) =>
    Array.isArray(visemes) &&
    visemes.some((cue) => cue && typeof cue.v === "string" && cue.v !== "sil");

  if (cacheEnabled) {
    const hit = readSpeechCache(cacheKey);
    if (hit) return { ...hit, cached: true };
    let inflight = speechCacheInflight.get(cacheKey);
    if (!inflight) {
      inflight = (async () => {
        try {
          const speech = await synthesizeViaService(line, voice, { baseUrl, seed });
          const rawWav = speech?.wav;
          if (!rawWav) return null;
          const wav = ensureMonoPcm16Wav(rawWav);
          if (hasUsableVisemes(speech.visemes)) {
            const aligned = { wav, visemes: speech.visemes, engine: "kokoro-aligned" };
            writeSpeechCache(cacheKey, aligned.wav, aligned.visemes);
            return aligned;
          }
          // Valid Kokoro audio without usable alignment: keep it (never
          // cache it) and supply Rhubarb/grapheme timing, mirroring the
          // cache-off path below instead of falling through to say/tone.
          const timed = await visemesViaRhubarb(wav);
          if (timed) return { wav, visemes: timed, engine: "kokoro-rhubarb" };
          return { wav, visemes: graphemeVisemes(line, wav), engine: "kokoro" };
        } catch {
          return null;
        } finally {
          speechCacheInflight.delete(cacheKey);
        }
      })();
      speechCacheInflight.set(cacheKey, inflight);
    }
    const shared = await inflight;
    if (shared) {
      return {
        wav: Buffer.from(shared.wav),
        visemes: cloneVisemeTrack(shared.visemes),
        engine: shared.engine,
        cached: false,
      };
    }
  } else {
    const speech = await synthesizeViaService(line, voice, { baseUrl, seed });
    let wav = speech?.wav;
    if (wav && hasUsableVisemes(speech.visemes)) {
      return {
        wav: ensureMonoPcm16Wav(wav),
        visemes: speech.visemes,
        engine: "kokoro-aligned",
        cached: false,
      };
    }
    let engine = "kokoro";
    if (!wav) {
      wav = await synthesizeViaSay(line, who);
      engine = "say";
    }
    if (!wav) {
      wav = makeToneWav(line);
      engine = "tone";
    }
    wav = ensureMonoPcm16Wav(wav);

    const timed = await visemesViaRhubarb(wav);
    if (timed) return { wav, visemes: timed, engine: `${engine}-rhubarb`, cached: false };
    return { wav, visemes: graphemeVisemes(line, wav), engine, cached: false };
  }

  // Cache miss and the service returned no valid WAV: fall back without
  // caching. (Service was already tried once via the shared inflight above;
  // do not re-hit it here.) Errors, say, and tone are never cached.
  let wav = await synthesizeViaSay(line, who);
  let engine = "say";
  if (!wav) {
    wav = makeToneWav(line);
    engine = "tone";
  }
  wav = ensureMonoPcm16Wav(wav);

  const timed = await visemesViaRhubarb(wav);
  if (timed) return { wav, visemes: timed, engine: `${engine}-rhubarb`, cached: false };
  return { wav, visemes: graphemeVisemes(line, wav), engine, cached: false };
}

async function normalizeClauseMessage(msg, total, fallbackText) {
  const wav = Buffer.from(String(msg?.wav_base64 ?? msg?.wavBase64 ?? ""), "base64");
  const clauseText = String(msg?.text ?? fallbackText ?? "");
  const mono = ensureMonoPcm16Wav(wav);
  let visemes = Array.isArray(msg?.visemes) ? normalizeExternalVisemes(msg.visemes) : null;
  if (!visemes || visemes.length === 0) {
    const timed = await visemesViaRhubarb(mono).catch(() => null);
    visemes = timed || graphemeVisemes(clauseText, mono);
  }
  const durationSecRaw = msg?.duration_s ?? msg?.durationSec;
  const durationSec = Number.isFinite(Number(durationSecRaw)) ? Number(durationSecRaw) : wavDurationSec(mono);
  return {
    index: Number(msg?.index ?? 0),
    total: Number(total ?? msg?.total ?? 1),
    text: clauseText,
    wav: mono,
    visemes,
    durationSec,
    engine: "kokoro-clause",
  };
}

export async function* synthesizeSpeechClauses({ actor, text, env = process.env, fetchImpl = fetch } = {}) {
  const clean = String(text ?? "").trim();
  if (!clean) throw new Error("synthesizeSpeechClauses: text is required");
  const who = normalizeActor(actor);
  const line = clean.slice(0, 2000);
  const voice = kokoroVoiceForActor(who, env);
  const baseUrl = resolveSpeechEndpoint(env);
  let yielded = 0;

  const fallbackOnce = async function* () {
    const one = await synthesizeSpeech({ actor: who, text: line });
    yield {
      index: 0,
      total: 1,
      text: line,
      wav: one.wav,
      visemes: one.visemes,
      durationSec: wavDurationSec(one.wav),
      engine: "kokoro-clause",
    };
  };

  try {
    const resp = await fetchImpl(`${baseUrl}/synthesize-clauses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: line, voice }),
    });

    if (!resp || resp.status === 404) {
      yield* fallbackOnce();
      return;
    }
    if (!resp.ok) {
      throw new Error(`synthesize-clauses HTTP ${resp.status}`);
    }

    const processLine = async (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return null;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return null;
      }
      if (Array.isArray(msg?.clauses)) {
        const out = [];
        for (const clause of msg.clauses) {
          out.push(await normalizeClauseMessage(clause, msg.clauses.length, line));
        }
        return out;
      }
      return [await normalizeClauseMessage(msg, msg?.total, line)];
    };

    let buffer = "";
    const body = resp.body;
    if (body && typeof body.getReader === "function") {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const rawLine = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          const clauses = await processLine(rawLine);
          if (!clauses) continue;
          for (const clause of clauses) {
            yielded++;
            yield clause;
          }
        }
      }
      buffer += decoder.decode();
    } else {
      const textBody = typeof resp.text === "function" ? await resp.text() : String(body ?? "");
      buffer += textBody;
    }

    if (buffer.trim()) {
      const trimmed = buffer.trim();
      let parsedWhole = null;
      try {
        parsedWhole = JSON.parse(trimmed);
      } catch {
        parsedWhole = null;
      }
      if (parsedWhole !== null) {
        const clauses = Array.isArray(parsedWhole?.clauses)
          ? await Promise.all(
              parsedWhole.clauses.map((c) => normalizeClauseMessage(c, parsedWhole.clauses.length, line)),
            )
          : [await normalizeClauseMessage(parsedWhole, parsedWhole?.total, line)];
        for (const clause of clauses) {
          yielded++;
          yield clause;
        }
      } else {
        for (const rawLine of buffer.split("\n")) {
          const clauses = await processLine(rawLine);
          if (!clauses) continue;
          for (const clause of clauses) {
            yielded++;
            yield clause;
          }
        }
      }
    }

    if (yielded === 0) {
      yield* fallbackOnce();
    }
  } catch (err) {
    if (yielded === 0) {
      yield* fallbackOnce();
      return;
    }
    throw err;
  }
}

export { OVR_VISEMES, VISEME_SHAPES };
export default synthesizeSpeech;
