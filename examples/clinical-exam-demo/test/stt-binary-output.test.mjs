// Binary-STT stdout parsing: whisper-cli timestamp prefixes must be
// stripped before routing so transcripts contain spoken text only.
// Covers the pure parser plus one real binary-path run through
// transcribeUtterance() with a temporary fake STT executable
// (SPEECH_CPP_BIN, STT_BASE_URL unset) -- no model or microphone needed.
// Run: node --test test/stt-binary-output.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseSttBinaryOutput,
  setTranscribeForTests,
  transcribeUtterance,
} from "../voice-bridge.mjs";

test("(stt-bin-1) example whisper-cli line yields spoken text only", () => {
  assert.equal(
    parseSttBinaryOutput("[00:00:00.000 --> 00:00:02.400]   Nurse, what are his vitals?"),
    "Nurse, what are his vitals?",
  );
});

test("(stt-bin-2) multiple timestamped segments join with single spaces", () => {
  const stdout = [
    "[00:00:00.000 --> 00:00:02.400]   Nurse, what are",
    "[00:00:02.400 --> 00:00:04.100] his vitals?",
    "",
  ].join("\n");
  assert.equal(parseSttBinaryOutput(stdout), "Nurse, what are his vitals?");
});

test("(stt-bin-3) timestamped or bare [BLANK_AUDIO] yields null; whisper_ logs dropped", () => {
  assert.equal(
    parseSttBinaryOutput("[00:00:00.000 --> 00:00:02.400]   [BLANK_AUDIO]"),
    null,
  );
  assert.equal(parseSttBinaryOutput("[BLANK_AUDIO]"), null);
  assert.equal(
    parseSttBinaryOutput("whisper_print_timings:     total time = 123.45 ms\n"),
    null,
  );
  // whisper_ log lines are dropped around real timestamped speech too.
  assert.equal(
    parseSttBinaryOutput(
      "whisper_model_load: loaded\n[00:00:00.000 --> 00:00:02.400]   Nurse, what are his vitals?",
    ),
    "Nurse, what are his vitals?",
  );
});

test("(stt-bin-4) output without timestamps is unchanged, incl. mid-sentence brackets", () => {
  assert.equal(
    parseSttBinaryOutput("Nurse, what are his vitals?"),
    "Nurse, what are his vitals?",
  );
  assert.equal(
    parseSttBinaryOutput("He said [quietly] that his vitals are stable."),
    "He said [quietly] that his vitals are stable.",
  );
  assert.equal(
    parseSttBinaryOutput("[note] check his pulse"),
    "[note] check his pulse",
  );
  assert.equal(parseSttBinaryOutput(""), null);
  assert.equal(parseSttBinaryOutput("[00:00:00.000 --> 00:00:02.400]"), null);
});

test("(stt-bin-5) real binary path via SPEECH_CPP_BIN fake executable", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "stt-bin-fake-"));
  const bin = path.join(dir, "fake-whisper-cli");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      "printf '%s\\n' '[00:00:00.000 --> 00:00:02.400]   Nurse, what are his vitals?'",
      "printf '%s\\n' '[00:00:02.400 --> 00:00:03.000]   Please hurry.'",
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);

  const envKeys = ["SPEECH_CPP_BIN", "MULTIMODAL_CPP_BIN", "STT_BASE_URL", "STT_ARGS_JSON"];
  const saved = {};
  for (const k of envKeys) saved[k] = process.env[k];
  const logLines = [];
  const prevError = console.error;

  process.env.SPEECH_CPP_BIN = bin;
  delete process.env.MULTIMODAL_CPP_BIN;
  delete process.env.STT_BASE_URL;
  delete process.env.STT_ARGS_JSON;
  setTranscribeForTests(null);
  console.error = (...a) => logLines.push(a.join(" "));
  try {
    const text = await transcribeUtterance(new Int16Array(1600));
    assert.equal(text, "Nurse, what are his vitals? Please hurry.");
  } finally {
    console.error = prevError;
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    setTranscribeForTests(null);
    rmSync(dir, { recursive: true, force: true });
  }
  // No transcript text may leak into bridge logs.
  assert.ok(
    !logLines.join("\n").includes("Nurse, what are his vitals?"),
    "log must never carry transcript text",
  );
});
