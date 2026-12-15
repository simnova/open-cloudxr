// Offline tests for the clinical exam demo: zero GPU, zero whisper,
// zero headset. Run with: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { segmentUtterances } from "../vad.mjs";
import { respond } from "../responder.mjs";
import { createExamServer } from "../server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");

const EXPECTED_VITALS = "About 138 over 86, pulse around 92.";
const EXPECTED_PAIN = "Pressure, 6 of 10, worse on exertion.";
const EXPECTED_BONES = [
  "hips", "spine", "chest", "neck", "head", "jaw",
  "shoulderL", "upperArmL", "lowerArmL",
  "shoulderR", "upperArmR", "lowerArmR",
];
const ANIM_NAMES = ["idle", "breathe", "nod", "cough", "point_chest", "wave"];

test("(1) VAD splits silent-loud-silent PCM16 into exactly 1 utterance", () => {
  const rate = 16000;
  const samples = new Int16Array(rate * 2); // 2 s total, starts silent
  const loudStart = Math.floor(rate * 0.5);
  const loudEnd = loudStart + rate; // 1 s of loud sine
  for (let i = loudStart; i < loudEnd; i++) {
    samples[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 12000);
  }
  const utterances = segmentUtterances(samples);
  assert.equal(utterances.length, 1, `expected 1 utterance, got ${utterances.length}`);
  // 300 ms minimum duration must hold, and the burst is ~1 s long.
  assert.ok(utterances[0].length >= rate * 0.3, "utterance shorter than 300 ms");
  assert.ok(utterances[0].length <= rate * 1.2, "utterance implausibly long");
});

test("(2) responder maps vitals and pain questions to scripted lines", () => {
  const vitals = respond("what is the blood pressure?", "history");
  assert.equal(vitals.text, EXPECTED_VITALS);
  assert.equal(vitals.anim, "point_chest");

  const pain = respond("where is the pain?", "history");
  assert.equal(pain.text, EXPECTED_PAIN);
  assert.equal(pain.anim, "nod");
});

test("(3) every anim clip has 12 bones and unit quaternions", () => {
  for (const name of ANIM_NAMES) {
    const clip = JSON.parse(readFileSync(path.join(ROOT, "public", "anims", `${name}.json`), "utf8"));
    assert.deepEqual(clip.bones, EXPECTED_BONES, `${name}: bone list mismatch`);
    assert.equal(clip.fps, 30, `${name}: fps must be 30`);
    assert.ok(Array.isArray(clip.frames) && clip.frames.length >= 2, `${name}: needs frames`);
    for (const frame of clip.frames) {
      assert.equal(frame.q.length, 12, `${name}: frame must hold 12 quats`);
      for (const q of frame.q) {
        assert.equal(q.length, 4, `${name}: quat must be [x,y,z,w]`);
        const len = Math.hypot(q[0], q[1], q[2], q[3]);
        assert.ok(Math.abs(len - 1) < 1e-3, `${name}: non-unit quat |${len} - 1| >= 1e-3`);
      }
    }
  }
});

test("(4) index.html has zero external references", () => {
  const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8").toLowerCase();
  for (const banned of ["cdn", "unpkg", "jsdelivr", "https://"]) {
    assert.ok(!html.includes(banned), `index.html must not contain "${banned}"`);
  }
});

function makeTestWavBase64(seconds = 0.5, sampleRate = 22050, freq = 330) {
  const n = Math.round(seconds * sampleRate);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * 10000), 44 + i * 2);
  }
  return buf.toString("base64");
}

async function waitFor(fn, timeoutMs = 3000) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("(5) ephemeral server: health, utterance flow, speak + TTS wav", async () => {
  const app = createExamServer();
  const port = await app.listen(0);
  assert.ok(port > 0, "ephemeral port must be assigned");
  const base = `http://127.0.0.1:${port}`;
  try {
    // GET /health
    let resp = await fetch(`${base}/health`);
    assert.equal(resp.status, 200);
    let health = await resp.json();
    assert.equal(health.ok, true);
    assert.equal(health.phase, "intro");
    const transcriptBefore = health.transcriptLength;

    // POST /hook/utterance -> transcript grows, patient nods the pain line
    resp = await fetch(`${base}/hook/utterance`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "clinician", text: "where is the pain" }),
    });
    assert.equal(resp.status, 200);
    const utter = await resp.json();
    assert.equal(utter.ok, true);

    resp = await fetch(`${base}/health`);
    health = await resp.json();
    assert.ok(
      health.transcriptLength > transcriptBefore,
      `transcript should grow (${transcriptBefore} -> ${health.transcriptLength})`,
    );
    // 'thinking' lasts 200 ms server-side; poll briefly for the speaking line.
    await waitFor(async () => {
      const h = await (await fetch(`${base}/health`)).json();
      return h.currentAnim === "nod" && h.actorState === "speaking" ? h : null;
    });
    health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.currentAnim, "nod");
    assert.equal(health.activeLine, EXPECTED_PAIN);

    // POST /hook/speak with a synthetic WAV -> non-empty lip envelope
    resp = await fetch(`${base}/hook/speak`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: EXPECTED_PAIN,
        anim: "nod",
        wavBase64: makeTestWavBase64(),
      }),
    });
    assert.equal(resp.status, 200);
    const spoken = await resp.json();
    assert.equal(spoken.ok, true);
    assert.ok(spoken.lipAmps > 0, "lipAmps must be non-empty");
    assert.ok(spoken.ttsVersion >= 1, "ttsVersion must increment");

    // GET /tts/current.wav serves the stored audio
    resp = await fetch(`${base}/tts/current.wav`);
    assert.equal(resp.status, 200);
    assert.match(resp.headers.get("content-type") || "", /audio\/wav/);
    const wavBytes = Buffer.from(await resp.arrayBuffer());
    assert.equal(wavBytes.toString("ascii", 0, 4), "RIFF");

    // Static page + vendored client are served from the same port
    resp = await fetch(`${base}/`);
    assert.equal(resp.status, 200);
    assert.match(resp.headers.get("content-type") || "", /text\/html/);
  } finally {
    await app.close();
  }
});
