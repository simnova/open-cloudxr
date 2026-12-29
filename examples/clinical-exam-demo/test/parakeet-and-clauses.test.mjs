// Unit tests for Parakeet STT selection and clause-streamed Kokoro TTS consumer.
// Run: node --test test/parakeet-and-clauses.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseWavInfo, synthesizeSpeechClauses, wavDurationSec } from "../speech-output.mjs";
import { applyRoundsPreset, selectSttService } from "../start-clinic.mjs";

function makeWav(samples, sampleRate = 24000, channels = 1) {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i] | 0, 44 + i * 2);
  }
  return buf;
}

function ndjsonStream(chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function collect(gen) {
  const out = [];
  for await (const item of gen) out.push(item);
  return out;
}

test("selectSttService defaults to whisper/stt-mlx.py", () => {
  assert.deepEqual(selectSttService({}), {
    label: "Whisper",
    script: "stt-mlx.py",
  });
  assert.deepEqual(selectSttService({ CLINIC_STT_BACKEND: "whisper" }), {
    label: "Whisper",
    script: "stt-mlx.py",
  });
});

test("selectSttService selects parakeet when opted in", () => {
  assert.deepEqual(selectSttService({ CLINIC_STT_BACKEND: "parakeet" }), {
    label: "Parakeet",
    script: "stt-parakeet.py",
  });
  assert.deepEqual(selectSttService({ CLINIC_STT_BACKEND: " PARAKEET " }), {
    label: "Parakeet",
    script: "stt-parakeet.py",
  });
});

test("selectSttService rejects unknown backend", () => {
  assert.throws(
    () => selectSttService({ CLINIC_STT_BACKEND: "nope" }),
    /CLINIC_STT_BACKEND must be "whisper" or "parakeet"/,
  );
});

const whisperWeightsPresent = () => true;
const whisperWeightsAbsent = () => false;

test("applyRoundsPreset does not give the Whisper model to parakeet rounds", () => {
  const out = applyRoundsPreset({ CLINIC_STT_BACKEND: "parakeet" }, whisperWeightsPresent);
  assert.equal(out.STT_MODEL_PATH, undefined);
  // Every other preset value is unchanged.
  assert.equal(out.CLINIC_LLM_SIZE, "4b");
  assert.equal(out.CLINIC_FAST_DIALOG, "1");
  assert.equal(out.CLINIC_LOW_LATENCY, "1");
  assert.equal(out.CLINIC_RASTER, "2176");
  assert.equal(out.CLINIC_BITRATE, "15");
  assert.equal(out.CLINIC_HOST_HZ, "72");
});

test("applyRoundsPreset sets the Whisper model for whisper/unset rounds when weights exist", () => {
  for (const env of [{}, { CLINIC_STT_BACKEND: "whisper" }, { CLINIC_STT_BACKEND: " WHISPER " }]) {
    assert.equal(applyRoundsPreset(env, whisperWeightsPresent).STT_MODEL_PATH, ".models/whisper-base.en-mlx");
  }
  assert.equal(applyRoundsPreset({}, whisperWeightsAbsent).STT_MODEL_PATH, undefined);
  assert.equal(
    applyRoundsPreset({ CLINIC_STT_BACKEND: "parakeet" }, whisperWeightsAbsent).STT_MODEL_PATH,
    undefined,
  );
});

test("applyRoundsPreset never overwrites a user STT_MODEL_PATH or STT_MODEL", () => {
  for (const backend of ["whisper", "parakeet"]) {
    assert.equal(
      applyRoundsPreset({ CLINIC_STT_BACKEND: backend, STT_MODEL_PATH: "user/path" }, whisperWeightsPresent)
        .STT_MODEL_PATH,
      "user/path",
    );
    const withModel = applyRoundsPreset(
      { CLINIC_STT_BACKEND: backend, STT_MODEL: "user-model" },
      whisperWeightsPresent,
    );
    assert.equal(withModel.STT_MODEL, "user-model");
    assert.equal(withModel.STT_MODEL_PATH, undefined);
    const withBoth = applyRoundsPreset(
      { CLINIC_STT_BACKEND: backend, STT_MODEL: "user-model", STT_MODEL_PATH: "user/path" },
      whisperWeightsPresent,
    );
    assert.equal(withBoth.STT_MODEL, "user-model");
    assert.equal(withBoth.STT_MODEL_PATH, "user/path");
  }
});

test("applyRoundsPreset is pure, preserves other overrides, and rejects invalid backend", () => {
  const env = {
    CLINIC_STT_BACKEND: "parakeet",
    CLINIC_LLM_MODEL: "user-llm",
    CLINIC_RASTER: "2048",
    CLINIC_HOST_HZ: "90",
  };
  const out = applyRoundsPreset(env, whisperWeightsPresent);
  assert.deepEqual(env, {
    CLINIC_STT_BACKEND: "parakeet",
    CLINIC_LLM_MODEL: "user-llm",
    CLINIC_RASTER: "2048",
    CLINIC_HOST_HZ: "90",
  });
  assert.notEqual(out, env);
  assert.equal(out.CLINIC_LLM_SIZE, undefined);
  assert.equal(out.CLINIC_RASTER, "2048");
  assert.equal(out.CLINIC_HOST_HZ, "90");
  assert.throws(
    () => applyRoundsPreset({ CLINIC_STT_BACKEND: "nope" }, whisperWeightsPresent),
    /CLINIC_STT_BACKEND must be "whisper" or "parakeet"/,
  );
});

test("synthesizeSpeechClauses streams NDJSON clauses with partial-line buffering", async () => {
  const wavA = makeWav(new Int16Array(2400).fill(200));
  const wavB = makeWav(new Int16Array(4800).fill(-200));
  const line1 = JSON.stringify({
    index: 0,
    total: 2,
    text: "Hello there.",
    wav_base64: wavA.toString("base64"),
    sample_rate: 24000,
    duration_s: 0.1,
    visemes: [
      { t: 0, v: "aa" },
      { t: 0.1, v: "sil" },
    ],
  });
  const line2 = JSON.stringify({
    index: 1,
    total: 2,
    text: "How are you?",
    wav_base64: wavB.toString("base64"),
    sample_rate: 24000,
    duration_s: 0.2,
    visemes: [
      { t: 0, v: "oh" },
      { t: 0.2, v: "sil" },
    ],
  });
  // Split across chunk boundaries mid-line to exercise buffering.
  const ndjson = `${line1}\n${line2}\n`;
  const split = Math.floor(line1.length / 2);
  const chunks = [ndjson.slice(0, split), ndjson.slice(split, split + 20), ndjson.slice(split + 20)];

  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return new Response(ndjsonStream(chunks), {
      status: 200,
      headers: { "content-type": "application/x-ndjson" },
    });
  };

  const out = await collect(
    synthesizeSpeechClauses({
      actor: "nurse",
      text: "Hello there. How are you?",
      env: { SPEECH_LOCAL_URL: "http://127.0.0.1:19001" },
      fetchImpl,
    }),
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:19001/synthesize-clauses");
  const body = JSON.parse(calls[0].opts.body);
  assert.equal(body.text, "Hello there. How are you?");
  assert.equal(body.voice, "af_heart");

  assert.equal(out.length, 2);
  assert.deepEqual(
    out.map((c) => ({ index: c.index, total: c.total, text: c.text, engine: c.engine })),
    [
      { index: 0, total: 2, text: "Hello there.", engine: "kokoro-clause" },
      { index: 1, total: 2, text: "How are you?", engine: "kokoro-clause" },
    ],
  );
  assert.equal(Buffer.isBuffer(out[0].wav), true);
  assert.equal(out[0].wav.toString("ascii", 0, 4), "RIFF");
  assert.ok(Math.abs(out[0].durationSec - 0.1) < 1e-6);
  assert.ok(Array.isArray(out[0].visemes) && out[0].visemes.length > 0);
  assert.equal(out[0].visemes.at(-1).v, "sil");
  assert.ok(parseWavInfo(out[1].wav).dataLength > parseWavInfo(out[0].wav).dataLength);
});

test("synthesizeSpeechClauses computes fallback visemes when missing", async () => {
  const wav = makeWav(new Int16Array(2400).fill(500));
  const ndjson = `${JSON.stringify({
    index: 0,
    total: 1,
    text: "Fallback visemes.",
    wav_base64: wav.toString("base64"),
    sample_rate: 24000,
    duration_s: 0.1,
  })}\n`;

  const out = await collect(
    synthesizeSpeechClauses({
      actor: "patient",
      text: "Fallback visemes.",
      env: { SPEECH_LOCAL_URL: "http://127.0.0.1:19002", SPEECH_RHUBARB: "0" },
      fetchImpl: async () =>
        new Response(ndjsonStream([ndjson]), {
          status: 200,
          headers: { "content-type": "application/x-ndjson" },
        }),
    }),
  );

  assert.equal(out.length, 1);
  assert.ok(Array.isArray(out[0].visemes) && out[0].visemes.length > 0);
  assert.equal(out[0].visemes.at(-1).v, "sil");
  assert.ok(out[0].durationSec > 0);
});

test("synthesizeSpeechClauses falls back to synthesizeSpeech on 404 before yielding", async (t) => {
  // synthesizeSpeech() uses global fetch internally; make it fail so fallback is local (say/tone).
  t.mock.method(globalThis, "fetch", async () => {
    throw Error("service offline");
  });

  const out = await collect(
    synthesizeSpeechClauses({
      actor: "nurse",
      text: "Fallback please.",
      env: { SPEECH_LOCAL_URL: "http://127.0.0.1:19003", SPEECH_RHUBARB: "0" },
      fetchImpl: async () => new Response("not found", { status: 404 }),
    }),
  );

  assert.equal(out.length, 1);
  assert.equal(out[0].index, 0);
  assert.equal(out[0].total, 1);
  assert.equal(out[0].engine, "kokoro-clause");
  assert.equal(out[0].text, "Fallback please.");
  assert.equal(Buffer.isBuffer(out[0].wav), true);
  assert.equal(out[0].wav.toString("ascii", 0, 4), "RIFF");
  assert.ok(Array.isArray(out[0].visemes) && out[0].visemes.length > 0);
  assert.ok(wavDurationSec(out[0].wav) > 0);
});

test("synthesizeSpeechClauses falls back when streaming fails before yielding any clause", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw Error("service offline");
  });

  const badStream = new ReadableStream({
    start(controller) {
      controller.error(new Error("stream broke"));
    },
  });

  const out = await collect(
    synthesizeSpeechClauses({
      actor: "patient",
      text: "Stream broke.",
      env: { SPEECH_LOCAL_URL: "http://127.0.0.1:19004", SPEECH_RHUBARB: "0" },
      fetchImpl: async () =>
        new Response(badStream, {
          status: 200,
          headers: { "content-type": "application/x-ndjson" },
        }),
    }),
  );

  assert.equal(out.length, 1);
  assert.equal(out[0].engine, "kokoro-clause");
  assert.equal(out[0].text, "Stream broke.");
  assert.ok(out[0].wav.length > 44);
});
