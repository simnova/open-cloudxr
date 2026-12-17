// Focused tests for speech-output.mjs: local Kokoro synthesis + visemes.
// Run: node --test test/speech-output.test.mjs
// Unit tests always run. Integration tests use real synthesized audio:
// they talk to SPEECH_LOCAL_URL when reachable, else boot tts-local.py on
// a test port with the Kokoro venv python when present, else skip.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeLipAmps30,
  ensureMonoPcm16Wav,
  graphemeVisemes,
  kokoroVoiceForActor,
  makeToneWav,
  normalizeActor,
  OVR_VISEMES,
  parseWavInfo,
  resolveRhubarbBin,
  RHUBARB_TO_OVR,
  rhubarbCuesToVisemes,
  synthesizeSpeech,
  VISEME_SHAPES,
  visemesViaRhubarb,
  wavDurationSec,
} from "../speech-output.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");

function makeWav(samples, sampleRate = 24000, channels = 1, fmtSize = 16) {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + (fmtSize - 16) + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + (fmtSize - 16) + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(fmtSize, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  if (fmtSize > 16) buf.fill(0, 44, 44 + (fmtSize - 16));
  const sampleBase = 28 + fmtSize;
  buf.write("data", sampleBase - 8, "ascii");
  buf.writeUInt32LE(dataBytes, sampleBase - 4);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i] | 0, sampleBase + i * 2);
  }
  return buf;
}

function checkVisemeTrack(track, durationSec) {
  assert.ok(Array.isArray(track) && track.length > 0, "track non-empty");
  let prev = -Infinity;
  for (const kf of track) {
    assert.ok(typeof kf.t === "number" && kf.t >= prev, `t monotonic (${kf.t})`);
    assert.ok(kf.t >= 0 && kf.t <= durationSec + 1e-6, `t in range (${kf.t})`);
    assert.ok(OVR_VISEMES.includes(kf.v), `valid OVR code (${kf.v})`);
    for (const k of ["open", "wide", "round"]) {
      assert.ok(kf[k] >= 0 && kf[k] <= 1, `${kf.v}.${k} in 0..1`);
    }
    prev = kf.t;
  }
}

// ------------------------------------------------------------- WAV utils

test("(s1) parseWavInfo handles say-style fmt chunks and computes duration", () => {
  const n = 22050;
  const samples = new Int16Array(n).fill(1000);
  for (const fmtSize of [16, 28]) {
    const wav = makeWav(samples, 22050, 1, fmtSize);
    const info = parseWavInfo(wav);
    assert.equal(info.sampleRate, 22050);
    assert.equal(info.channels, 1);
    assert.equal(info.bitsPerSample, 16);
    assert.ok(Math.abs(wavDurationSec(wav) - 1) < 1e-6);
  }
});

test("(s2) ensureMonoPcm16Wav downmixes stereo, passes mono through", () => {
  const frames = 100;
  const inter = new Int16Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    inter[i * 2] = 1000;
    inter[i * 2 + 1] = 3000;
  }
  const stereo = makeWav(inter, 24000, 2);
  assert.equal(parseWavInfo(stereo).channels, 2);
  const mono = ensureMonoPcm16Wav(stereo);
  const info = parseWavInfo(mono);
  assert.equal(info.channels, 1);
  assert.equal(info.sampleRate, 24000);
  assert.equal(mono.readInt16LE(info.dataOffset), 2000);
  const already = makeWav(new Int16Array([1, 2, 3]), 22050, 1);
  assert.ok(ensureMonoPcm16Wav(already).equals(already));
});

test("(s3) computeLipAmps30: silence flat, tone voiced", () => {
  const silent = makeWav(new Int16Array(24000).fill(0));
  assert.ok(computeLipAmps30(silent).every((a) => a === 0));
  const tone = makeToneWav("hello world");
  const amps = computeLipAmps30(tone);
  assert.ok(amps.length > 20, `envelope length ${amps.length}`);
  assert.ok(Math.max(...amps) > 0.9, "peak-normalized near 1");
});

// ------------------------------------------------------- rhubarb mapping

test("(s4) RHUBARB_TO_OVR covers every Rhubarb shape with valid OVR codes", () => {
  for (const shape of ["A", "B", "C", "D", "E", "F", "G", "H", "X"]) {
    const ovr = RHUBARB_TO_OVR[shape];
    assert.ok(OVR_VISEMES.includes(ovr), `${shape} -> ${ovr}`);
    assert.ok(VISEME_SHAPES[ovr], `shape table has ${ovr}`);
  }
  assert.equal(RHUBARB_TO_OVR.X, "sil");
  assert.equal(RHUBARB_TO_OVR.A, "PP");
  assert.equal(RHUBARB_TO_OVR.G, "FF");
});

test("(s5) rhubarbCuesToVisemes matches /tts/visemes.json shape", () => {
  const cues = [
    { start: 0.0, end: 0.35, value: "X" },
    { start: 0.35, end: 0.42, value: "C" },
    { start: 0.42, end: 0.63, value: "E" },
    { start: 0.63, end: 0.77, value: "F" },
    { start: 4.2, end: 4.3, value: "BOGUS" },
    null,
    { start: "bad", end: 1, value: "A" },
  ];
  const track = rhubarbCuesToVisemes(cues, 5.85);
  checkVisemeTrack(track, 5.85);
  assert.equal(track[0].t, 0);
  assert.equal(track[track.length - 1].v, "sil");
  assert.equal(track[track.length - 1].t, 5.85);
  const bogus = track.find((k) => k.t === 4.2);
  assert.equal(bogus?.v, "sil");
  assert.deepEqual(rhubarbCuesToVisemes([], 1), [
    { t: 1, v: "sil", open: 0, wide: 0, round: 0 },
  ]);
});

// ------------------------------------------------------- voices / actors

test("(s6) actor + voice resolution with env overrides", () => {
  assert.equal(normalizeActor("nurse"), "nurse");
  assert.equal(normalizeActor("patient"), "patient");
  assert.equal(normalizeActor("weird"), "patient");
  assert.equal(normalizeActor(undefined), "patient");
  assert.equal(kokoroVoiceForActor("nurse", {}), "af_heart");
  assert.equal(kokoroVoiceForActor("patient", {}), "am_adam");
  assert.equal(
    kokoroVoiceForActor("nurse", { SPEECH_KOKORO_NURSE_VOICE: "af_bella" }),
    "af_bella",
  );
});

// ------------------------------------------------------- fallback chain

test("(s7) synthesizeSpeech falls back without a service, keeps shape", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw Error("service offline"); });
  const out = await synthesizeSpeech({
    actor: "nurse",
    text: "Fallback shape check.",
  });
  assert.ok(Buffer.isBuffer(out.wav));
  assert.equal(out.wav.toString("ascii", 0, 4), "RIFF");
  const info = parseWavInfo(out.wav);
  assert.equal(info.channels, 1);
  assert.equal(info.bitsPerSample, 16);
  checkVisemeTrack(out.visemes, wavDurationSec(out.wav));
  assert.match(out.engine, /^(say(-rhubarb)?|tone)$/);
});

test("(s8) synthesizeSpeech rejects empty text", async () => {
  await assert.rejects(() => synthesizeSpeech({ actor: "nurse", text: "  " }));
});

// ------------------------------------------------------- live integration

const TEST_PORT = Number(process.env.SPEECH_TEST_PORT || 18766);
const TEST_URL = `http://127.0.0.1:${TEST_PORT}`;
const KOKORO_PYTHON =
  process.env.OPENCLINXR_KOKORO_PYTHON ||
  path.join(os.homedir(), ".openclinxr-tools", "kokoro", "venv", "bin", "python");

let liveUrl = null;
let ownedChild = null;

async function serviceOk(url) {
  try {
    const resp = await fetch(`${url}/health`, { signal: AbortSignal.timeout(5000) });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

async function trialSynth(url, voice) {
  try {
    const resp = await fetch(`${url}/synthesize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Hi.", voice, seed: 0 }),
      signal: AbortSignal.timeout(60000),
    });
    if (!resp.ok) return false;
    const buf = Buffer.from(await resp.arrayBuffer());
    return buf.length > 44 && buf.toString("ascii", 0, 4) === "RIFF";
  } catch {
    return false;
  }
}

async function ensureLiveService() {
  if (!process.env.SPEECH_LOCAL_URL && !process.env.CLINIC_LIVE_TESTS) return null;
  const envUrl = process.env.SPEECH_LOCAL_URL;
  if (envUrl) {
    const health = await serviceOk(envUrl);
    if (health?.ok && (await trialSynth(envUrl, health.voices?.[0] || "af_heart"))) {
      liveUrl = envUrl;
      return { url: envUrl, owned: false, health };
    }
  }
  const direct = await serviceOk(TEST_URL);
  if (direct?.ok) {
    if (await trialSynth(TEST_URL, direct.voices?.[0] || "af_heart")) {
      liveUrl = TEST_URL;
      return { url: TEST_URL, owned: false, health: direct };
    }
  }
  if (!existsSync(KOKORO_PYTHON)) return null;
  ownedChild = spawn(
    KOKORO_PYTHON,
    [path.join(ROOT, "tts-local.py"), "--port", String(TEST_PORT), "--warm-text", "Hello."],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  ownedChild.stdout?.on("data", () => {});
  ownedChild.stderr?.on("data", () => {});
  const start = Date.now();
  let health = null;
  while (Date.now() - start < 180000) {
    health = await serviceOk(TEST_URL);
    if (health?.ok && (await trialSynth(TEST_URL, health.voices?.[0] || "af_heart"))) {
      liveUrl = TEST_URL;
      return { url: TEST_URL, owned: true, health };
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  try {
    ownedChild.kill("SIGKILL");
  } catch {
    /* already gone */
  }
  ownedChild = null;
  return null;
}

test(
  "(s9) live: kokoro nurse+patient synthesis, real audio measured",
  { timeout: 300000 },
  async (t) => {
    const live = await ensureLiveService();
    if (!live) {
      t.skip("no Kokoro service reachable and no Kokoro venv python to boot one");
      return;
    }
    t.after(() => {
      if (ownedChild) {
        try {
          ownedChild.kill("SIGTERM");
        } catch {
          /* already gone */
        }
        ownedChild = null;
      }
    });
    process.env.SPEECH_LOCAL_URL = live.url;
    const lines = {
      nurse: "Hello, I am your nurse. Your blood pressure is about 138 over 86.",
      patient: "Pressure, six of ten, worse on exertion, and it radiates to my jaw.",
    };
    for (const actor of ["nurse", "patient"]) {
      const t0 = Date.now();
      const out = await synthesizeSpeech({ actor, text: lines[actor], seed: 0 });
      const ms = Date.now() - t0;
      const info = parseWavInfo(out.wav);
      const dur = wavDurationSec(out.wav);
      console.log(
        `   [live] ${actor} engine=${out.engine} wav=${out.wav.length}B ` +
          `sr=${info.sampleRate} dur=${dur.toFixed(2)}s visemes=${out.visemes.length} total=${ms}ms`,
      );
      assert.ok(out.engine.startsWith("kokoro"), `kokoro engine (${out.engine})`);
      assert.equal(info.channels, 1);
      assert.equal(info.bitsPerSample, 16);
      assert.ok(dur > 1 && dur < 30, `plausible duration (${dur})`);
      checkVisemeTrack(out.visemes, dur);
      assert.ok(out.visemes.length > 5, "non-trivial viseme track");
      if (out.engine === "kokoro-aligned" || resolveRhubarbBin()) {
        assert.match(out.engine, /-(aligned|rhubarb)$/, "timed visemes");
        const span = out.visemes[out.visemes.length - 1].t;
        assert.ok(
          Math.abs(span - dur) < 0.25 ||
            // Aligned cues mark the onset of the final silence. Confirm the
            // remaining PCM is actually quiet, including longer pauses.
            (out.visemes.at(-1).v === "sil" &&
              computeLipAmps30(out.wav).slice(Math.ceil((span + .1)*30)).every(a => a < .12)),
          `timed track spans the audio (span=${span}, dur=${dur})`,
        );
      }
    }
    // Distinct voices: identical text through both actors must differ.
    const a = await synthesizeSpeech({ actor: "nurse", text: "Distinct voice check.", seed: 0 });
    const b = await synthesizeSpeech({ actor: "patient", text: "Distinct voice check.", seed: 0 });
    assert.notDeepEqual(a.wav, b.wav, "nurse and patient voices differ");
  },
);

test("(s10) live: wav+visemes round-trip through /hook/speak shape", async (t) => {
  if (!liveUrl) {
    const live = await ensureLiveService();
    if (!live) {
      t.skip("no Kokoro service for round-trip audio");
      return;
    }
    t.after(() => {
      if (ownedChild) {
        try {
          ownedChild.kill("SIGTERM");
        } catch {
          /* already gone */
        }
        ownedChild = null;
      }
    });
    process.env.SPEECH_LOCAL_URL = live.url;
  }
  const { createExamServer } = await import("../server.mjs");
  const app = createExamServer();
  const port = await app.listen(0);
  try {
    const base = `http://127.0.0.1:${port}`;
    const { wav, visemes } = await synthesizeSpeech({
      actor: "patient",
      text: "Round trip shape check.",
      seed: 0,
    });
    const resp = await fetch(`${base}/hook/speak`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        actor: "patient",
        text: "Round trip shape check.",
        anim: "nod",
        wavBase64: wav.toString("base64"),
        visemes,
      }),
    });
    assert.equal(resp.status, 200);
    const track = await (await fetch(`${base}/tts/visemes.json`)).json();
    assert.deepEqual(track.visemes, visemes);
    assert.equal(track.actor, "patient");
  } finally {
    await app.close();
  }
});

test("(s11) graphemeVisemes degrades to sil on silence", () => {
  const silent = makeWav(new Int16Array(24000).fill(0));
  const track = graphemeVisemes("hello world", silent);
  assert.ok(track.length > 0);
  assert.ok(track.every((k) => k.v === "sil" && k.open === 0));
});

test("(s12) visemesViaRhubarb honors SPEECH_RHUBARB=0", async () => {
  const tone = makeToneWav("quiet opt out");
  const out = await visemesViaRhubarb(tone, { env: { ...process.env, SPEECH_RHUBARB: "0" } });
  assert.equal(out, null);
});
