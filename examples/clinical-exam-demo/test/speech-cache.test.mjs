// Bounded in-memory exact speech cache for Kokoro aligned replies.
// Run: node --test test/speech-cache.test.mjs
// Repro (no real service, fully mocked):
//   SPEECH_RHUBARB=0 node --test test/speech-cache.test.mjs
// All service calls are a mocked global fetch; no Kokoro, no say binary
// assertion depends on real audio, fallback shape is only checked for
// non-cacheability (engine != kokoro-aligned).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  clearSpeechCache,
  getSpeechCacheStats,
  isSpeechCacheEnabled,
  makeToneWav,
  normalizeSpeechCacheText,
  parseWavInfo,
  resolveSpeechCacheKey,
  SPEECH_CACHE_MAX_BYTES,
  SPEECH_CACHE_MAX_ITEMS,
  SPEECH_CACHE_TTL_MS,
  synthesizeSpeech,
} from "../speech-output.mjs";

const ALIGNED_VISEMES = [
  { t: 0, v: "aa", open: 0.9, wide: 0.4, round: 0.1 },
  { t: 0.4, v: "sil", open: 0, wide: 0, round: 0 },
];

function jsonResponse(payload) {
  return {
    ok: true,
    headers: { get: () => "application/json" },
    json: async () => payload,
  };
}

let fetchCalls = 0;
let mockImpl = null;
const realFetch = globalThis.fetch;
globalThis.fetch = async (...args) => {
  fetchCalls++;
  return mockImpl(...args);
};

function mockAlignedWavPerText() {
  mockImpl = async (_url, opts) => {
    const body = JSON.parse(opts?.body ?? "{}");
    const wav = makeToneWav(`mock:${body.text}:${body.voice}:${body.seed}`);
    return jsonResponse({
      wavBase64: wav.toString("base64"),
      visemes: ALIGNED_VISEMES,
    });
  };
}

function saveEnv() {
  return {
    SPEECH_LOCAL_URL: process.env.SPEECH_LOCAL_URL,
    SPEECH_CACHE: process.env.SPEECH_CACHE,
    SPEECH_RHUBARB: process.env.SPEECH_RHUBARB,
    SPEECH_RHUBARB_BIN: process.env.SPEECH_RHUBARB_BIN,
  };
}

function restoreEnv(saved) {
  for (const k of Object.keys(saved)) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}

function baseSetup() {
  clearSpeechCache();
  fetchCalls = 0;
  process.env.SPEECH_LOCAL_URL = "http://127.0.0.1:1";
  process.env.SPEECH_RHUBARB = "0";
  delete process.env.SPEECH_RHUBARB_BIN;
  delete process.env.SPEECH_CACHE;
  mockAlignedWavPerText();
}

test("(c1) aligned reply is cached: 2nd identical call skips fetch", async () => {
  const saved = saveEnv();
  try {
    baseSetup();
    const first = await synthesizeSpeech({ actor: "nurse", text: "Hello cache.", seed: 7 });
    assert.equal(first.engine, "kokoro-aligned");
    assert.equal(first.cached, false);
    assert.equal(fetchCalls, 1);
    const second = await synthesizeSpeech({ actor: "nurse", text: "Hello cache.", seed: 7 });
    assert.equal(fetchCalls, 1);
    assert.equal(second.cached, true);
    assert.ok(second.wav.equals(first.wav));
    assert.deepEqual(second.visemes, first.visemes);
    assert.notEqual(second.wav, first.wav, "isolated Buffer instances");
  } finally {
    restoreEnv(saved);
    clearSpeechCache();
  }
});

test("(c2) key: whitespace-normalized hit; voice/seed/endpoint/config miss", async () => {
  const saved = saveEnv();
  try {
    baseSetup();
    await synthesizeSpeech({ actor: "nurse", text: "Key probe.", seed: 1 });
    assert.equal(fetchCalls, 1);
    // Collapsed whitespace hits the same entry.
    await synthesizeSpeech({ actor: "nurse", text: "  Key   probe.\n", seed: 1 });
    assert.equal(fetchCalls, 1, "normalized text hits");
    // Voice differs (nurse af_heart vs patient am_adam).
    await synthesizeSpeech({ actor: "patient", text: "Key probe.", seed: 1 });
    assert.equal(fetchCalls, 2, "voice miss");
    await synthesizeSpeech({ actor: "nurse", text: "Key probe.", seed: 2 });
    assert.equal(fetchCalls, 3, "seed miss");
    await synthesizeSpeech({ actor: "nurse", text: "Key probe!", seed: 1 });
    assert.equal(fetchCalls, 4, "text miss");
    process.env.SPEECH_LOCAL_URL = "http://127.0.0.1:2";
    await synthesizeSpeech({ actor: "nurse", text: "Key probe.", seed: 1 });
    assert.equal(fetchCalls, 5, "endpoint miss");
    process.env.SPEECH_LOCAL_URL = "http://127.0.0.1:1";
    process.env.SPEECH_RHUBARB = "1";
    await synthesizeSpeech({ actor: "nurse", text: "Key probe.", seed: 1 });
    assert.equal(fetchCalls, 6, "changing config miss");
  } finally {
    restoreEnv(saved);
    clearSpeechCache();
  }
});

test("(c3) service errors are never cached", async () => {
  const saved = saveEnv();
  const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux" });
  try {
    baseSetup();
    mockImpl = async () => ({ ok: false, headers: { get: () => "" } });
    const a = await synthesizeSpeech({ actor: "nurse", text: "E." });
    assert.notEqual(a.engine, "kokoro-aligned");
    assert.equal(a.engine, "tone", "linux platform forces fast tone fallback, no say binary");
    const b = await synthesizeSpeech({ actor: "nurse", text: "E." });
    assert.notEqual(b.engine, "kokoro-aligned");
    assert.equal(fetchCalls, 2, "each turn retries the service");
  } finally {
    Object.defineProperty(process, "platform", realPlatform);
    restoreEnv(saved);
    clearSpeechCache();
  }
});

test("(c4) non-aligned service reply (no visemes) kept as kokoro and not cached", async () => {
  const saved = saveEnv();
  const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux" });
  try {
    baseSetup();
    const serviceWav = makeToneWav("plain:F.", 24000);
    mockImpl = async (_url, opts) => {
      const body = JSON.parse(opts?.body ?? "{}");
      const wav = makeToneWav(`plain:${body.text}`, 24000);
      return jsonResponse({ wavBase64: wav.toString("base64") });
    };
    const a = await synthesizeSpeech({ actor: "nurse", text: "F." });
    assert.equal(a.engine, "kokoro");
    assert.equal(a.cached, false);
    assert.ok(a.wav.equals(serviceWav), "returned bytes are the service WAV, not say/tone");
    assert.equal(parseWavInfo(a.wav).sampleRate, 24000, "service sample rate preserved");
    assert.ok(Array.isArray(a.visemes) && a.visemes.length > 0, "grapheme visemes supplied");
    const b = await synthesizeSpeech({ actor: "nurse", text: "F." });
    assert.equal(b.engine, "kokoro");
    assert.ok(b.wav.equals(serviceWav));
    assert.equal(parseWavInfo(b.wav).sampleRate, 24000);
    assert.equal(fetchCalls, 2, "unaligned reply never cached: service retried");
    assert.equal(getSpeechCacheStats().size, 0, "unaligned reply not written to cache");
    // Cache off: same unaligned service WAV is still Kokoro audio.
    process.env.SPEECH_CACHE = "0";
    const c = await synthesizeSpeech({ actor: "nurse", text: "F." });
    assert.equal(c.engine, "kokoro");
    assert.ok(c.wav.equals(serviceWav));
    assert.equal(parseWavInfo(c.wav).sampleRate, 24000);
    assert.equal(fetchCalls, 3);
  } finally {
    Object.defineProperty(process, "platform", realPlatform);
    restoreEnv(saved);
    clearSpeechCache();
  }
});

test("(c5) concurrent overlapping requests share one service fetch", async () => {
  const saved = saveEnv();
  try {
    baseSetup();
    mockImpl = async () => {
      await new Promise((r) => setTimeout(r, 50));
      const wav = makeToneWav("concurrent");
      return jsonResponse({
        wavBase64: wav.toString("base64"),
        visemes: ALIGNED_VISEMES,
      });
    };
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        synthesizeSpeech({ actor: "nurse", text: "Concurrent probe.", seed: 3 }),
      ),
    );
    assert.equal(fetchCalls, 1, "single shared fetch");
    for (const r of results) {
      assert.equal(r.engine, "kokoro-aligned");
      assert.ok(r.wav.equals(results[0].wav));
    }
    assert.equal(getSpeechCacheStats().inflight, 0, "inflight drained");
  } finally {
    restoreEnv(saved);
    clearSpeechCache();
  }
});

test("(c6) mutable buffer/track isolation: caller mutation does not corrupt cache", async () => {
  const saved = saveEnv();
  try {
    baseSetup();
    const first = await synthesizeSpeech({ actor: "nurse", text: "Isolation probe.", seed: 9 });
    const pristineWav = Buffer.from(first.wav);
    const pristineVisemes = JSON.parse(JSON.stringify(first.visemes));
    first.wav[44] = first.wav[44] ^ 0xff;
    first.visemes[0].v = "MUTATED";
    first.visemes[0].open = 12345;
    const second = await synthesizeSpeech({ actor: "nurse", text: "Isolation probe.", seed: 9 });
    assert.equal(fetchCalls, 1);
    assert.ok(second.wav.equals(pristineWav));
    assert.deepEqual(second.visemes, pristineVisemes);
  } finally {
    restoreEnv(saved);
    clearSpeechCache();
  }
});

test("(c7) bound: at most 32 items, LRU evicts oldest", async () => {
  const saved = saveEnv();
  try {
    baseSetup();
    assert.equal(SPEECH_CACHE_MAX_ITEMS, 32);
    assert.equal(SPEECH_CACHE_MAX_BYTES, 12 * 1024 * 1024);
    for (let i = 0; i < 35; i++) {
      await synthesizeSpeech({ actor: "nurse", text: `LRU item ${i}.`, seed: 0 });
    }
    const stats = getSpeechCacheStats();
    assert.ok(stats.size <= 32, `size ${stats.size} <= 32`);
    assert.ok(stats.bytes <= 12 * 1024 * 1024);
    const before = fetchCalls;
    await synthesizeSpeech({ actor: "nurse", text: "LRU item 0.", seed: 0 });
    assert.equal(fetchCalls, before + 1, "oldest entry was evicted");
    assert.ok(getSpeechCacheStats().size <= 32);
  } finally {
    restoreEnv(saved);
    clearSpeechCache();
  }
});

test("(c8) TTL ~30min: stats plus expiry refetches after 31min", async () => {
  const saved = saveEnv();
  const realNow = Date.now;
  try {
    baseSetup();
    assert.ok(Math.abs(SPEECH_CACHE_TTL_MS - 30 * 60 * 1000) < 1000);
    await synthesizeSpeech({ actor: "nurse", text: "TTL probe.", seed: 4 });
    assert.equal(fetchCalls, 1);
    await synthesizeSpeech({ actor: "nurse", text: "TTL probe.", seed: 4 });
    assert.equal(fetchCalls, 1, "hit inside TTL");
    Date.now = () => realNow() + 31 * 60 * 1000;
    await synthesizeSpeech({ actor: "nurse", text: "TTL probe.", seed: 4 });
    assert.equal(fetchCalls, 2, "expired entry refetches");
  } finally {
    Date.now = realNow;
    restoreEnv(saved);
    clearSpeechCache();
  }
});

test("(c9) opt-out: SPEECH_CACHE=0 bypasses read and write", async () => {
  const saved = saveEnv();
  try {
    baseSetup();
    process.env.SPEECH_CACHE = "0";
    assert.equal(isSpeechCacheEnabled(), false);
    await synthesizeSpeech({ actor: "nurse", text: "Opt-out probe.", seed: 5 });
    await synthesizeSpeech({ actor: "nurse", text: "Opt-out probe.", seed: 5 });
    assert.equal(fetchCalls, 2);
    assert.equal(getSpeechCacheStats().size, 0);
    delete process.env.SPEECH_CACHE;
    assert.equal(isSpeechCacheEnabled(), true);
    await synthesizeSpeech({ actor: "nurse", text: "Opt-out probe.", seed: 5 });
    assert.equal(fetchCalls, 3);
    assert.equal(getSpeechCacheStats().size, 1);
  } finally {
    restoreEnv(saved);
    clearSpeechCache();
  }
});

test("(c11) audio/wav reply with SPEECH_RHUBARB=1 kept as kokoro (missing rhubarb bin)", async () => {
  const saved = saveEnv();
  const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux" });
  try {
    baseSetup();
    process.env.SPEECH_RHUBARB = "1";
    process.env.SPEECH_RHUBARB_BIN = "/nonexistent/openclinxr-rhubarb-missing";
    const serviceWav = makeToneWav("rhubarb-offline wav reply.", 24000);
    let seenAligned = null;
    mockImpl = async (_url, opts) => {
      const body = JSON.parse(opts?.body ?? "{}");
      seenAligned = body.aligned;
      return {
        ok: true,
        headers: { get: () => "audio/wav" },
        arrayBuffer: async () => Uint8Array.from(serviceWav).buffer,
      };
    };
    const a = await synthesizeSpeech({ actor: "nurse", text: "Real wav reply." });
    assert.equal(seenAligned, false, "SPEECH_RHUBARB=1 sends aligned:false");
    assert.equal(a.engine, "kokoro");
    assert.equal(a.cached, false);
    assert.ok(a.wav.equals(serviceWav), "returned bytes are the service WAV, not say/tone");
    assert.equal(parseWavInfo(a.wav).sampleRate, 24000);
    assert.ok(Array.isArray(a.visemes) && a.visemes.length > 0, "grapheme visemes supplied");
    assert.equal(fetchCalls, 1, "service called once for one request");
    const b = await synthesizeSpeech({ actor: "nurse", text: "Real wav reply." });
    assert.equal(b.engine, "kokoro");
    assert.ok(b.wav.equals(serviceWav));
    assert.equal(fetchCalls, 2, "unaligned reply never cached");
    assert.equal(getSpeechCacheStats().size, 0);
  } finally {
    Object.defineProperty(process, "platform", realPlatform);
    restoreEnv(saved);
    clearSpeechCache();
  }
});

test("(c12) concurrent unaligned requests share one fetch, each gets own copy", async () => {
  const saved = saveEnv();
  const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux" });
  try {
    baseSetup();
    const serviceWav = makeToneWav("concurrent-unaligned", 24000);
    mockImpl = async () => {
      await new Promise((r) => setTimeout(r, 50));
      return jsonResponse({
        wavBase64: serviceWav.toString("base64"),
        visemes: [{ t: 0, v: "sil", open: 0, wide: 0, round: 0 }],
      });
    };
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        synthesizeSpeech({ actor: "nurse", text: "Concurrent unaligned probe.", seed: 11 }),
      ),
    );
    assert.equal(fetchCalls, 1, "single shared service fetch");
    for (const r of results) {
      assert.equal(r.engine, "kokoro");
      assert.equal(r.cached, false);
      assert.ok(r.wav.equals(serviceWav), "each caller gets the service WAV");
      assert.equal(parseWavInfo(r.wav).sampleRate, 24000);
      assert.ok(Array.isArray(r.visemes) && r.visemes.length > 0);
    }
    assert.notEqual(results[0].wav, results[1].wav, "isolated Buffer instances");
    assert.notEqual(results[0].visemes, results[1].visemes, "isolated viseme tracks");
    assert.notEqual(results[0].visemes[0], results[1].visemes[0], "isolated viseme keyframes");
    results[0].wav[44] = results[0].wav[44] ^ 0xff;
    results[0].visemes[0].v = "MUTATED";
    assert.ok(results[1].wav.equals(serviceWav), "peer buffer unaffected by caller mutation");
    assert.notEqual(results[1].visemes[0].v, "MUTATED", "peer track unaffected by caller mutation");
    assert.equal(getSpeechCacheStats().size, 0, "unaligned reply never cached");
    assert.equal(getSpeechCacheStats().inflight, 0, "inflight drained");
    const again = await synthesizeSpeech({ actor: "nurse", text: "Concurrent unaligned probe.", seed: 11 });
    assert.equal(again.engine, "kokoro");
    assert.equal(fetchCalls, 2, "sequential retry refetches (never cached)");
  } finally {
    Object.defineProperty(process, "platform", realPlatform);
    restoreEnv(saved);
    clearSpeechCache();
  }
});

test("(c13) service failure falls back to tone once per request and is not cached", async () => {
  const saved = saveEnv();
  const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux" });
  try {
    baseSetup();
    mockImpl = async () => {
      throw new Error("service offline");
    };
    const a = await synthesizeSpeech({ actor: "nurse", text: "Failure probe." });
    assert.equal(a.engine, "tone", "linux: no say binary, tone only when service gives no valid WAV");
    assert.equal(a.cached, false);
    assert.equal(parseWavInfo(a.wav).sampleRate, 22050, "tone WAV, not a service WAV");
    assert.ok(Array.isArray(a.visemes) && a.visemes.length > 0);
    assert.equal(fetchCalls, 1, "service not called twice for one request");
    assert.equal(getSpeechCacheStats().size, 0, "failure never cached");
    const b = await synthesizeSpeech({ actor: "nurse", text: "Failure probe." });
    assert.equal(b.engine, "tone");
    assert.equal(fetchCalls, 2, "each sequential turn retries the service");
    assert.equal(getSpeechCacheStats().size, 0);
    assert.equal(getSpeechCacheStats().inflight, 0, "inflight drained");
  } finally {
    Object.defineProperty(process, "platform", realPlatform);
    restoreEnv(saved);
    clearSpeechCache();
  }
});

test("(c10) helpers: text normalization and key stability", () => {
  assert.equal(normalizeSpeechCacheText("  a   b\nc  "), "a b c");
  assert.equal(normalizeSpeechCacheText(""), "");
  const k1 = resolveSpeechCacheKey({
    baseUrl: "http://127.0.0.1:8766/",
    voice: "af_heart",
    text: "Hi.",
    seed: 0,
    env: {},
  });
  const k2 = resolveSpeechCacheKey({
    baseUrl: "http://127.0.0.1:8766",
    voice: "af_heart",
    text: "Hi.",
    seed: 0,
    env: {},
  });
  assert.equal(k1, k2, "trailing-slash endpoint normalizes");
  globalThis.fetch = realFetch;
});
