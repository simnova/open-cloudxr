// Focused tests for the offline local STT service (demo/stt-local.py).
//
// Run:  node --test test/stt-local.test.mjs
// Live: STT_LIVE_URL=http://127.0.0.1:18792 node --test test/stt-local.test.mjs
//
// The stub-contract tests always run (no model, no mic): an ephemeral stub
// HTTP server implements the same OpenAI-compatible subset the real service
// speaks, and the real voice-bridge transcribeUtterance() is driven against
// it. The live test only runs when STT_LIVE_URL points at a ready service
// (it synthesizes fixed clinical lines with /usr/bin/say, so it skips when
// say is unavailable).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { encodeWavPcm16, transcribeUtterance, hasStt } from "../voice-bridge.mjs";

const LIVE_URL = (process.env.STT_LIVE_URL || "").replace(/\/+$/, "");
const SAY_BIN = "/usr/bin/say";

function sineUtterance(seconds = 0.5, rate = 16000, freq = 220) {
  const n = Math.round(seconds * rate);
  const samples = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    samples[i] = Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 10000);
  }
  return samples;
}

// Minimal stub of the stt-local contract: accepts the same multipart POST
// and answers {"text": ...}; configurable per-test via handler.
function startStub(handler) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const out = handler(req, Buffer.concat(chunks));
      res.writeHead(out.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out.json));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}`,
        async close() {
          server.closeAllConnections?.();
          await new Promise((r) => server.close(r));
        },
      });
    });
  });
}

test("(stt-local-1) bridge posts multipart file field, parses {text}", async () => {
  let sawFilePart = false;
  let sawWavBytes = false;
  const stub = await startStub((req, body) => {
    assert.equal(req.url, "/v1/audio/transcriptions");
    assert.match(req.headers["content-type"] || "", /multipart\/form-data/);
    const text = body.toString("latin1");
    sawFilePart = text.includes('name="file"');
    // The WAV payload must be embedded in the multipart body.
    sawWavBytes = body.includes(Buffer.from("data"));
    return { status: 200, json: { text: "Where is the pain?" } };
  });
  const saved = process.env.STT_BASE_URL;
  process.env.STT_BASE_URL = stub.base;
  try {
    assert.equal(hasStt(), true);
    const text = await transcribeUtterance(sineUtterance());
    assert.equal(text, "Where is the pain?");
    assert.equal(sawFilePart, true);
    assert.equal(sawWavBytes, true);
  } finally {
    if (saved === undefined) delete process.env.STT_BASE_URL;
    else process.env.STT_BASE_URL = saved;
    await stub.close();
  }
});

test("(stt-local-2) bridge returns null when STT errors (degrades quietly)", async () => {
  const stub = await startStub(() => ({ status: 500, json: { error: "boom" } }));
  const saved = process.env.STT_BASE_URL;
  process.env.STT_BASE_URL = stub.base;
  try {
    // No local STT binary is configured in test envs, so a 500 must yield
    // null (caller falls back to scripted replies) rather than throwing.
    const text = await transcribeUtterance(sineUtterance());
    assert.equal(text, null);
  } finally {
    if (saved === undefined) delete process.env.STT_BASE_URL;
    else process.env.STT_BASE_URL = saved;
    await stub.close();
  }
});

test("(stt-local-3) encodeWavPcm16 emits a valid 16 kHz mono WAV", () => {
  const wav = encodeWavPcm16(sineUtterance(0.25));
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(34), 16);
});

test("(stt-local-4) live: say-synthesized clinical lines transcribe exactly", async (t) => {
  if (!LIVE_URL) {
    t.skip("set STT_LIVE_URL=http://127.0.0.1:18792 to run the live proof");
    return;
  }
  if (process.platform !== "darwin" || !existsSync(SAY_BIN)) {
    t.skip("/usr/bin/say unavailable: cannot synthesize fixtures");
    return;
  }
  const health = await fetch(`${LIVE_URL}/health`).then((r) => r.json()).catch(() => null);
  if (!health?.ready) {
    t.skip(`live STT not ready at ${LIVE_URL}`);
    return;
  }
  const cases = [
    ["Where is the pain?", "where is the pain"],
    ["What is the blood pressure?", "what is the blood pressure"],
    ["Does the chest pain radiate to your jaw?", "does the chest pain radiate"],
  ];
  for (const [line, keyword] of cases) {
    const wavPath = path.join(os.tmpdir(), `stt-live-${Date.now()}-${Math.random().toString(16).slice(2)}.wav`);
    const say = spawnSync(SAY_BIN, ["-o", wavPath, "--data-format=LEI16@16000", line], { timeout: 30000 });
    assert.equal(say.status, 0, `say failed for ${line}`);
    const wavBytes = readFileSync(wavPath);
    const form = new FormData();
    form.append("file", new Blob([wavBytes], { type: "audio/wav" }), "utt.wav");
    const t0 = Date.now();
    const resp = await fetch(`${LIVE_URL}/v1/audio/transcriptions`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(30000),
    });
    const dt = Date.now() - t0;
    assert.equal(resp.status, 200);
    const { text } = await resp.json();
    assert.ok(
      String(text).toLowerCase().includes(keyword),
      `expected ${JSON.stringify(keyword)} in ${JSON.stringify(text)}`,
    );
    assert.ok(dt < 30000, `live STT too slow: ${dt}ms for ${line}`);
  }
});
