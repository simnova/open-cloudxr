// Tests for voice-scenario.mjs: synchronous manifest loading, WAV validation,
// path containment, and reply/transcript matching. Temp files only; no
// processes (in particular no `say`), network, or services are used.
// Run: node --test test/voice-scenario.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadScenario, matchesReply, transcriptMatches } from "./voice-scenario.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function tempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "voice-scenario-"));
}

function writeIn(dir, relativePath, content) {
  const target = path.join(dir, relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
  return target;
}

function fixture(manifest, files = {}) {
  const dir = tempDir();
  for (const [relativePath, content] of Object.entries(files)) {
    writeIn(dir, relativePath, content);
  }
  const manifestPath = writeIn(
    dir,
    "scenario.json",
    typeof manifest === "string" ? manifest : JSON.stringify(manifest),
  );
  return { dir, manifestPath };
}

function turn(overrides = {}) {
  return {
    name: "intro",
    target: "patient",
    text: "Hello, I need help.",
    ...overrides,
  };
}

function manifest(turns = [turn()], overrides = {}) {
  return { title: "Test scenario", turns, ...overrides };
}

// ------------------------------------------------------------------ WAV builder

function chunk(id, payload) {
  const head = Buffer.alloc(8);
  head.write(id, 0, "ascii");
  head.writeUInt32LE(payload.length, 4);
  return Buffer.concat([head, payload, payload.length % 2 ? Buffer.from([0]) : Buffer.alloc(0)]);
}

function fmtChunk({
  audioFormat = 1,
  channels = 1,
  sampleRate = 16000,
  bitsPerSample = 16,
  fmtSize = 16,
  validBits,
  subFormat,
} = {}) {
  const bytesPerSample = Math.max(1, Math.ceil(bitsPerSample / 8));
  const body = Buffer.alloc(Math.max(16, fmtSize));
  body.writeUInt16LE(audioFormat, 0);
  body.writeUInt16LE(channels, 2);
  body.writeUInt32LE(sampleRate, 4);
  body.writeUInt32LE(sampleRate * channels * bytesPerSample, 8);
  body.writeUInt16LE(channels * bytesPerSample, 12);
  body.writeUInt16LE(bitsPerSample, 14);
  if (body.length >= 18) body.writeUInt16LE(body.length - 18, 16);
  if (body.length >= 40) {
    body.writeUInt16LE(validBits ?? bitsPerSample, 18);
    body.writeUInt32LE(0, 20);
    body.writeUInt32LE(subFormat ?? audioFormat, 24);
    Buffer.from([0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71])
      .copy(body, 28);
  }
  return chunk("fmt ", body);
}

function riffBuffer(chunks, riffSizeOverride) {
  const chunksBuf = Buffer.concat(chunks);
  const head = Buffer.alloc(12);
  head.write("RIFF", 0, "ascii");
  head.writeUInt32LE(riffSizeOverride ?? 4 + chunksBuf.length, 4);
  head.write("WAVE", 8, "ascii");
  return Buffer.concat([head, chunksBuf]);
}

function wavBuffer({
  frames = 16000,
  sampleRate = 16000,
  channels = 1,
  bitsPerSample = 16,
  audioFormat = 1,
  fmtSize = 16,
  validBits,
  subFormat,
  preFmtChunks = [],
  midChunks = [],
  postDataChunks = [],
  dataPayload,
  riffSizeOverride,
} = {}) {
  const bytesPerSample = Math.max(1, Math.ceil(bitsPerSample / 8));
  const payload = dataPayload ?? Buffer.alloc(frames * channels * bytesPerSample);
  return riffBuffer(
    [
      ...preFmtChunks,
      fmtChunk({ audioFormat, channels, sampleRate, bitsPerSample, fmtSize, validBits, subFormat }),
      ...midChunks,
      chunk("data", payload),
      ...postDataChunks,
    ],
    riffSizeOverride,
  );
}

function loadWithWav(wavContent, turnOverrides = {}) {
  const { manifestPath } = fixture(manifest([turn({ wav: "clip.wav", ...turnOverrides })]), {
    "clip.wav": wavContent,
  });
  return loadScenario(manifestPath);
}

// ------------------------------------------------------------------ happy paths

test("loads a minimal manifest synchronously and applies defaults", () => {
  const { manifestPath } = fixture({
    title: "Intake",
    turns: [
      { name: "intro", target: "patient", text: "Hello there." },
      { name: "nurse-ask-1", target: "nurse", text: "Where does it hurt?" },
    ],
  });
  const scenario = loadScenario(manifestPath);
  assert.ok(!(scenario instanceof Promise), "loadScenario must be synchronous");
  assert.deepEqual(scenario, {
    title: "Intake",
    turns: [
      {
        name: "intro",
        target: "patient",
        text: "Hello there.",
        expect: [],
        pauseMs: 0,
        wavPath: null,
      },
      {
        name: "nurse-ask-1",
        target: "nurse",
        text: "Where does it hurt?",
        expect: [],
        pauseMs: 0,
        wavPath: null,
      },
    ],
  });
  assert.equal("wav" in scenario.turns[0], false, "absent wav stays absent; wavPath carries null");
});

test("preserves fields and returns an absolute wavPath for a referenced wav", () => {
  const { dir, manifestPath } = fixture(
    manifest([
      turn({
        name: "nurse_intro",
        target: "nurse",
        wav: "audio/intro.WAV",
        expect: ["chest pain"],
        pauseMs: 250,
      }),
    ]),
    { "audio/intro.WAV": wavBuffer() },
  );
  const scenario = loadScenario(manifestPath);
  assert.equal(scenario.turns[0].wav, "audio/intro.WAV");
  assert.equal(scenario.turns[0].wavPath, path.join(dir, "audio", "intro.WAV"));
  assert.ok(path.isAbsolute(scenario.turns[0].wavPath));
  assert.deepEqual(scenario.turns[0].expect, ["chest pain"]);
  assert.equal(scenario.turns[0].pauseMs, 250);
  assert.equal(scenario.turns[0].text, "Hello, I need help.");
});

test("resolves wav paths relative to the manifest, not the process cwd", () => {
  const { dir, manifestPath } = fixture(
    manifest([turn({ wav: "nested/../clip.wav" }), turn({ name: "second", wav: "./clip.wav" })]),
    { "clip.wav": wavBuffer() },
  );
  const scenario = loadScenario(manifestPath);
  assert.equal(scenario.turns[0].wavPath, path.join(dir, "clip.wav"));
  assert.equal(scenario.turns[1].wavPath, path.join(dir, "clip.wav"));
});

test("a turn without wav means macOS say synthesis by the runner", () => {
  const { manifestPath } = fixture(manifest());
  const scenario = loadScenario(manifestPath);
  assert.equal(scenario.turns[0].wavPath, null);
  assert.equal(scenario.turns[0].text, "Hello, I need help.");
  const source = readFileSync(path.join(HERE, "voice-scenario.mjs"), "utf8");
  assert.match(source, /macOS `say`/, "loader must document the say fallback for wavPath null");
  assert.doesNotMatch(source, /child_process/, "loader itself must not spawn say");
});

test("accepts a UTF-8 BOM before the JSON document", () => {
  const { manifestPath } = fixture(`\uFEFF${JSON.stringify(manifest())}`);
  assert.equal(loadScenario(manifestPath).title, "Test scenario");
});

test("accepts boundary pauseMs values and an empty expect array", () => {
  const { manifestPath } = fixture(
    manifest([turn({ pauseMs: 0, expect: [] }), turn({ name: "later", pauseMs: 60_000 })]),
  );
  const scenario = loadScenario(manifestPath);
  assert.deepEqual(scenario.turns.map((t) => t.pauseMs), [0, 60_000]);
  assert.deepEqual(scenario.turns[0].expect, []);
});

test("accepts 200 turns and short slug name variants", () => {
  const names = ["a", "x1", "patient-intro-2", "nurse_ask_2", "a1-b2_c3"];
  const { manifestPath } = fixture(
    manifest(names.map((name) => turn({ name }))),
  );
  assert.deepEqual(loadScenario(manifestPath).turns.map((t) => t.name), names);

  const many = Array.from({ length: 200 }, (_, i) => turn({ name: `t${i}` }));
  const { manifestPath: manyPath } = fixture(manifest(many));
  assert.equal(loadScenario(manyPath).turns.length, 200);
});

// ------------------------------------------------------------------ manifest validation

test("rejects unreadable, non-file, and malformed manifest files", () => {
  assert.throws(() => loadScenario(42), TypeError);
  assert.throws(() => loadScenario(""), /filePath/);
  assert.throws(() => loadScenario("   "), /filePath/);
  assert.throws(() => loadScenario(path.join(tempDir(), "nope.json")), /cannot read scenario manifest.*ENOENT/);
  assert.throws(() => loadScenario(tempDir()), /not a regular file/);

  for (const raw of ["{not json", "[]", "null", '"text"', "42"]) {
    const { manifestPath } = fixture(raw);
    assert.throws(() => loadScenario(manifestPath), /Invalid scenario manifest/, JSON.stringify(raw));
  }
});

test("rejects invalid top-level shape and fields", () => {
  const cases = [
    [{}, /missing required field "title"/],
    [{ title: "x" }, /missing required field "turns"/],
    [{ turns: [turn()] }, /missing required field "title"/],
    [{ title: "x", turns: [turn()], version: 1 }, /unsupported field "version"/],
    [{ title: "", turns: [turn()] }, /title must not be empty/],
    [{ title: "   ", turns: [turn()] }, /title must not be empty/],
    [{ title: 42, turns: [turn()] }, /title must be a string/],
    [{ title: "t".repeat(201), turns: [turn()] }, /title must be at most 200/],
    [{ title: "x", turns: {} }, /turns must be an array/],
    [{ title: "x", turns: [] }, /at least one turn/],
  ];
  for (const [value, pattern] of cases) {
    const { manifestPath } = fixture(value);
    assert.throws(() => loadScenario(manifestPath), pattern, JSON.stringify(value).slice(0, 80));
  }

  const tooMany = Array.from({ length: 201 }, (_, i) => turn({ name: `t${i}` }));
  const { manifestPath } = fixture(manifest(tooMany));
  assert.throws(() => loadScenario(manifestPath), /at most 200 turns/);
});

test("rejects malformed turns", () => {
  const cases = [
    [["not-an-object"], /must be an object/],
    [[null], /must be an object/],
    [[[]], /must be an object/],
    [[turn({ note: "extra" })], /unsupported field "note"/],
    [[{ target: "patient", text: "hi" }], /missing required field "name"/],
    [[{ name: "intro", text: "hi" }], /missing required field "target"/],
    [[{ name: "intro", target: "patient" }], /missing required field "text"/],
    [[turn({ target: "doctor" })], /target must be exactly "patient" or "nurse"/],
    [[turn({ target: "Patient" })], /target must be exactly "patient" or "nurse"/],
    [[turn({ target: "" })], /target must be exactly/],
    [[turn({ text: "" })], /text must not be empty/],
    [[turn({ text: "  \n " })], /text must not be empty/],
    [[turn({ text: 42 })], /text must be a string/],
    [[turn({ text: "x".repeat(2001) })], /text must be at most 2000/],
    [[turn({ text: "bad\u0000text" })], /control characters/],
  ];
  for (const [turns, pattern] of cases) {
    const { manifestPath } = fixture(manifest(turns));
    assert.throws(() => loadScenario(manifestPath), pattern, JSON.stringify(turns).slice(0, 80));
  }
});

test("rejects unsafe, reserved, overlong, and duplicate turn names", () => {
  const badNames = [
    "",
    "Patient",
    "patient intro",
    "patient/intro",
    "../patient",
    "patient.intro",
    "1patient",
    "-patient",
    "_patient",
    "patient-",
    "patient--intro",
    "patient__intro",
    "patient!",
    "pé",
    "a".repeat(33),
    "class",
    "constructor",
    "new",
    42,
  ];
  for (const name of badNames) {
    const { manifestPath } = fixture(manifest([turn({ name })]));
    assert.throws(() => loadScenario(manifestPath), /turn name|reserved/, String(name));
  }

  const { manifestPath } = fixture(manifest([turn(), turn({ target: "nurse" })]));
  assert.throws(() => loadScenario(manifestPath), /duplicate turn name "intro"/);
});

test("rejects invalid pauseMs and expect values", () => {
  for (const pauseMs of [-1, 1.5, "100", null, true, 60_001]) {
    const { manifestPath } = fixture(manifest([turn({ pauseMs })]));
    assert.throws(() => loadScenario(manifestPath), /pauseMs must be an integer/, String(pauseMs));
  }
  const badExpects = [
    "chest pain",
    [42],
    [""],
    ["   "],
    ["x".repeat(201)],
    Array.from({ length: 21 }, () => "phrase"),
    null,
  ];
  for (const expect of badExpects) {
    const { manifestPath } = fixture(manifest([turn({ expect })]));
    assert.throws(() => loadScenario(manifestPath), /expect/, JSON.stringify(expect)?.slice(0, 60));
  }
});

// ------------------------------------------------------------------ wav path validation

test("rejects unsafe wav references", () => {
  const badWavs = [
    "../outside.wav",
    "audio/../../outside.wav",
    "/tmp/clip.wav",
    "C:\\clip.wav",
    "audio\\clip.wav",
    "clip.mp3",
    "clipwave",
    "clip.wav ",
    " clip.wav",
    "",
    42,
    null,
  ];
  for (const wav of badWavs) {
    const { manifestPath } = fixture(manifest([turn({ wav })]), { "clip.wav": wavBuffer() });
    assert.throws(() => loadScenario(manifestPath), /wav/, JSON.stringify(wav));
  }
});

test("rejects an absolute wav path even when it points inside the tree", () => {
  const dir = tempDir();
  writeIn(dir, "clip.wav", wavBuffer());
  const manifestPath = writeIn(
    dir,
    "scenario.json",
    JSON.stringify(manifest([turn({ wav: path.join(dir, "clip.wav") })])),
  );
  assert.throws(() => loadScenario(manifestPath), /must be relative/);
});

test("rejects missing wav files and wav paths that are directories", () => {
  const { manifestPath } = fixture(manifest([turn({ wav: "missing.wav" })]));
  assert.throws(() => loadScenario(manifestPath), /wav "missing\.wav" cannot be read/);

  const dirFixture = fixture(manifest([turn({ wav: "clip.wav" })]));
  mkdirSync(path.join(dirFixture.dir, "clip.wav"));
  assert.throws(() => loadScenario(dirFixture.manifestPath), /not a regular file/);
});

test("rejects symlink escapes but allows symlinks that stay inside the tree", () => {
  const root = tempDir();
  const dir = path.join(root, "scenario");
  mkdirSync(dir, { recursive: true });
  writeIn(root, "outside.wav", wavBuffer());
  writeIn(dir, "real.wav", wavBuffer());
  symlinkSync(path.join(root, "outside.wav"), path.join(dir, "link-out.wav"));
  symlinkSync(path.join(dir, "real.wav"), path.join(dir, "link-in.wav"));

  const escaping = writeIn(
    dir,
    "escaping.json",
    JSON.stringify(manifest([turn({ wav: "link-out.wav" })])),
  );
  assert.throws(() => loadScenario(escaping), /resolves outside the manifest directory tree/);

  const inside = writeIn(
    dir,
    "inside.json",
    JSON.stringify(manifest([turn({ wav: "link-in.wav" })])),
  );
  assert.equal(loadScenario(inside).turns[0].wavPath, path.join(dir, "link-in.wav"));

  const outsideDir = path.join(root, "outside-dir");
  mkdirSync(outsideDir);
  writeIn(outsideDir, "clip.wav", wavBuffer());
  symlinkSync(outsideDir, path.join(dir, "audio-link"));
  const escapingDir = writeIn(
    dir,
    "escaping-dir.json",
    JSON.stringify(manifest([turn({ wav: "audio-link/clip.wav" })])),
  );
  assert.throws(() => loadScenario(escapingDir), /resolves outside the manifest directory tree/);
});

// ------------------------------------------------------------------ wav content validation

test("accepts say-style extra chunks, wide fmt chunks, and trailing chunks", () => {
  const wav = wavBuffer({
    fmtSize: 28,
    preFmtChunks: [chunk("JUNK", Buffer.alloc(3, 7))],
    midChunks: [chunk("fact", Buffer.alloc(4)), chunk("LIST", Buffer.alloc(5, 9))],
    postDataChunks: [chunk("bext", Buffer.alloc(10)), chunk("cue ", Buffer.alloc(3, 1))],
  });
  assert.equal(loadWithWav(wav).turns[0].wavPath.endsWith("clip.wav"), true);
});

test("accepts WAVE_FORMAT_EXTENSIBLE only for PCM16", () => {
  const pcm = wavBuffer({ audioFormat: 0xfffe, fmtSize: 40, validBits: 16, subFormat: 1 });
  assert.ok(loadWithWav(pcm).turns[0].wavPath);

  const floatPcm = wavBuffer({ audioFormat: 0xfffe, fmtSize: 40, validBits: 16, subFormat: 3 });
  assert.throws(() => loadWithWav(floatPcm), /non-PCM16 subformat/);

  const eightBit = wavBuffer({ audioFormat: 0xfffe, fmtSize: 40, validBits: 8, subFormat: 1 });
  assert.throws(() => loadWithWav(eightBit), /non-PCM16 subformat/);
});

test("rejects wav files that are not 16kHz mono PCM16", () => {
  const cases = [
    [{ channels: 2 }, /mono/],
    [{ bitsPerSample: 8 }, /16-bit/],
    [{ bitsPerSample: 24 }, /16-bit/],
    [{ sampleRate: 8000 }, /16000 Hz/],
    [{ sampleRate: 44_100 }, /16000 Hz/],
    [{ audioFormat: 3 }, /PCM/],
    [{ audioFormat: 6 }, /PCM/],
  ];
  for (const [options, pattern] of cases) {
    assert.throws(() => loadWithWav(wavBuffer(options)), pattern, JSON.stringify(options));
  }
});

test("rejects structurally invalid RIFF/WAVE data", () => {
  const valid = wavBuffer();
  const data = chunk("data", Buffer.alloc(32000));
  const badRiff = Buffer.from(valid);
  badRiff.write("RIFX", 0, "ascii");
  const badWave = Buffer.from(valid);
  badWave.write("WVAE", 8, "ascii");

  const cases = [
    [Buffer.from("RIFF"), /too small/],
    [Buffer.from("this is not a wav file at all........"), /RIFF|WAVE/],
    [badRiff, /missing RIFF/],
    [badWave, /missing WAVE/],
    [riffBuffer([data]), /missing fmt/],
    [riffBuffer([fmtChunk()]), /missing data/],
    [riffBuffer([fmtChunk(), fmtChunk(), data]), /duplicate fmt/],
    [riffBuffer([fmtChunk(), data, data]), /duplicate data/],
    [riffBuffer([chunk("fmt ", Buffer.alloc(10)), data]), /fmt chunk is 10 bytes/],
    [valid.subarray(0, valid.length - 10), /exceeds the file size|truncated/],
    [Buffer.concat([valid, Buffer.from("abc")]), /truncated chunk header/],
    [riffBuffer([fmtChunk(), data], 999_999), /RIFF chunk size/],
    [wavBuffer({ dataPayload: Buffer.alloc(16001) }), /partial 16-bit sample/],
  ];
  for (const [content, pattern] of cases) {
    assert.throws(() => loadWithWav(content), pattern);
  }
});

test("enforces the 0.25s to 20s per-file duration bounds inclusively", () => {
  assert.ok(loadWithWav(wavBuffer({ frames: 4000 })).turns[0].wavPath);
  assert.ok(loadWithWav(wavBuffer({ frames: 320_000 })).turns[0].wavPath);
  assert.throws(() => loadWithWav(wavBuffer({ frames: 3999 })), /duration/);
  assert.throws(() => loadWithWav(wavBuffer({ frames: 320_001 })), /duration/);
  assert.throws(() => loadWithWav(wavBuffer({ frames: 0 })), /duration/);
});

test("enforces per-file, total-size, and total-duration wav bounds", () => {
  const oversized = wavBuffer({
    postDataChunks: [chunk("JUNK", Buffer.alloc(4_200_000))],
  });
  assert.throws(() => loadWithWav(oversized), /per-file limit/);

  const bulky = wavBuffer({
    postDataChunks: [chunk("JUNK", Buffer.alloc(3_900_000))],
  });
  const bulkyTurns = Array.from({ length: 9 }, (_, i) =>
    turn({ name: `t${i}`, wav: "clip.wav" }),
  );
  const bulkyFixture = fixture(manifest(bulkyTurns), { "clip.wav": bulky });
  assert.throws(() => loadScenario(bulkyFixture.manifestPath), /total wav size limit/);

  const longTurns = Array.from({ length: 31 }, (_, i) =>
    turn({ name: `t${i}`, wav: "clip.wav" }),
  );
  const longFixture = fixture(manifest(longTurns), {
    "clip.wav": wavBuffer({ frames: 320_000 }),
  });
  assert.throws(() => loadScenario(longFixture.manifestPath), /total wav duration limit/);

  const exactTurns = Array.from({ length: 30 }, (_, i) =>
    turn({ name: `t${i}`, wav: "clip.wav" }),
  );
  const exactFixture = fixture(manifest(exactTurns), {
    "clip.wav": wavBuffer({ frames: 320_000 }),
  });
  assert.equal(loadScenario(exactFixture.manifestPath).turns.length, 30, "600s total is allowed");
});

// ------------------------------------------------------------------ reply matching

test("matchesReply requires every expected phrase, case-insensitively", () => {
  const loadedTurn = loadWithWav(wavBuffer(), { expect: ["Chest Pain", "120/80"] }).turns[0];
  assert.equal(matchesReply(loadedTurn, "The patient has CHEST PAIN today."), false);
  assert.equal(matchesReply(loadedTurn, "chest pain, blood pressure 120/80"), true);
  assert.equal(matchesReply({ expect: ["one", "two"] }, "two ... one"), true);
  assert.equal(matchesReply({ expect: ["one", "two"] }, "only one"), false);
});

test("matchesReply treats phrases literally and normalizes whitespace only", () => {
  assert.equal(matchesReply({ expect: ["a+b (x)"] }, "aaab x"), false, "expect is not a regex");
  assert.equal(matchesReply({ expect: ["a+b (x)"] }, "A+B (X)"), true);
  assert.equal(matchesReply({ expect: ["chest pain!"] }, "chest pain"), false, "punctuation is literal");
  assert.equal(matchesReply({ expect: ["chest pain!"] }, "... CHEST PAIN! ..."), true);
  assert.equal(matchesReply({ expect: ["chest   pain"] }, "chest\n\tpain"), true);
  assert.equal(matchesReply({ expect: ["120/80"] }, "12080"), false);
});

test("matchesReply requires whole-word boundaries at letter/number phrase edges", () => {
  // The phrase "pulse" must stand alone: a letter/digit neighbour on a
  // letter/number phrase edge defeats the match, inside larger words too.
  for (const reply of ["pulse", "A strong pulse today.", "pulse!", "pulseless pulse"]) {
    assert.equal(matchesReply({ expect: ["pulse"] }, reply), true, reply);
  }
  for (const reply of ["pulseless", "impulse", "impulses", "pulses", "apulse"]) {
    assert.equal(matchesReply({ expect: ["pulse"] }, reply), false, reply);
  }

  // Digits are word characters for boundary purposes: "92" is neither the
  // tail of "192" nor the head of "920", but a later standalone "92" counts.
  for (const reply of ["92", "blood pressure 92 today", "92.", "192 and later 92"]) {
    assert.equal(matchesReply({ expect: ["92"] }, reply), true, reply);
  }
  for (const reply of ["192", "920", "a92", "92a"]) {
    assert.equal(matchesReply({ expect: ["92"] }, reply), false, reply);
  }

  // A decimal point between digits continues the number instead of ending
  // it, so "92" must not match inside "92.5" and "5" must not match the
  // fraction of "120.5"; a sentence-final "92." above still matches.
  assert.equal(matchesReply({ expect: ["92"] }, "92.5"), false);
  assert.equal(matchesReply({ expect: ["120"] }, "120.5"), false);
  assert.equal(matchesReply({ expect: ["5"] }, "120.5"), false);
  assert.equal(matchesReply({ expect: ["5"] }, "120.5 then 5"), true);
  assert.equal(matchesReply({ expect: ["92.5"] }, "reading 92.5 today"), true);
  assert.equal(matchesReply({ expect: ["92.5"] }, "192.5"), false);
  assert.equal(matchesReply({ expect: ["92.5"] }, "92.55"), false);

  // Punctuation phrase edges impose no boundary (the phrase stays literal),
  // while a letter edge next to punctuation still requires its boundary.
  assert.equal(matchesReply({ expect: ["chest pain!"] }, "chest pain!!"), true);
  assert.equal(matchesReply({ expect: ["chest pain!"] }, "xchest pain!"), false);
  assert.equal(matchesReply({ expect: ["(x)"] }, "a(x)b"), true);
  assert.equal(matchesReply({ expect: ["a+b (x)"] }, "xa+b (x)"), false);

  // Boundaries are Unicode-aware, not ASCII-only.
  assert.equal(matchesReply({ expect: ["café"] }, "café"), true);
  assert.equal(matchesReply({ expect: ["café"] }, "xcafé"), false);
  assert.equal(matchesReply({ expect: ["café"] }, "cafés"), false);
});

test("matchesReply handles missing expectations and non-string replies", () => {
  assert.equal(matchesReply({}, "anything"), true);
  assert.equal(matchesReply({ expect: [] }, ""), true);
  assert.equal(matchesReply({ expect: ["x"] }, null), false);
  assert.equal(matchesReply({ expect: ["x"] }, undefined), false);
  assert.equal(matchesReply({ expect: ["x"] }, 42), false);
  assert.throws(() => matchesReply(null, "x"), TypeError);
  assert.throws(() => matchesReply({ expect: "x" }, "x"), TypeError);
  assert.throws(() => matchesReply({ expect: [""] }, "x"), TypeError);
  assert.throws(() => matchesReply({ expect: [42] }, "x"), TypeError);
});

test("transcriptMatches normalizes case, punctuation, and whitespace", () => {
  const matching = [
    ["Hello, WORLD!", "hello world"],
    ["  many   spaces\nand\tcase  ", "Many spaces and case"],
    ["well-being", "well being"],
    ["don't", "don t"],
    ["don't", "dont"],
    ["follow-up", "followup"],
    ["don’t", "dont"],
    ["Café, naïve!", "café naïve"],
    ["120.5", "120 5"],
    ["", "!!!"],
    ["same", "same"],
  ];
  for (const [reference, actual] of matching) {
    assert.equal(transcriptMatches(reference, actual), true, `${reference} ~ ${actual}`);
  }

  const different = [
    ["hello world", "hello brave world"],
    ["hello", "goodbye"],
    ["120.5", "1205"],
    ["92.5", "925"],
    ["hello world", "helloworld"],
  ];
  for (const [reference, actual] of different) {
    assert.equal(transcriptMatches(reference, actual), false, `${reference} !~ ${actual}`);
  }

  assert.equal(transcriptMatches(null, ""), false);
  assert.equal(transcriptMatches("x", undefined), false);
  assert.equal(transcriptMatches(123, "123"), false);
});

test("transcriptMatches tolerates removed internal apostrophes/hyphens per occurrence", () => {
  // STT may drop an internal apostrophe/hyphen or space it; either is fine,
  // whichever side carries the punctuation.
  assert.equal(transcriptMatches("don't", "dont"), true);
  assert.equal(transcriptMatches("don't", "don t"), true);
  assert.equal(transcriptMatches("dont", "don't"), true);
  assert.equal(transcriptMatches("follow-up", "followup"), true);
  assert.equal(transcriptMatches("follow-up", "follow up"), true);
  assert.equal(transcriptMatches("don’t", "don t"), true);

  // Each internal apostrophe/hyphen is decided independently, so a mixed
  // transcript (one dropped, one spaced) still matches the reference.
  assert.equal(
    transcriptMatches(
      "The patient's follow-up isn't ready.",
      "the patients follow up isnt ready",
    ),
    true,
  );
  assert.equal(transcriptMatches("mother-in-law", "motherin law"), true);
  assert.equal(transcriptMatches("mother-in-law", "motherinlaw"), true);

  // Strictness is preserved elsewhere: a decimal point is a required
  // separator, so "120.5" is "120 5" but never "1205", and a plain space
  // does not collapse into nothing.
  assert.equal(transcriptMatches("120.5", "120 5"), true);
  assert.equal(transcriptMatches("120.5", "1205"), false);
  assert.equal(transcriptMatches("hello world", "helloworld"), false);
});
