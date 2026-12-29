// Focused tests for visemes.mjs mapping fixes: contractions must not
// close the mouth mid-word, and common IPA phonemes from external
// engines must not fall back to 'sil'. Mapping fix only -- no claim
// about headset-verified lip-sync quality.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  OVR_VISEMES,
  VISEME_SHAPES,
  textToVisemes,
  normalizeExternalVisemes,
} from "../visemes.mjs";

const codes = (frames) => frames.map((f) => f.v);

test("apostrophe between two letters emits no viseme (don't, I'm, it’s)", () => {
  assert.deepEqual(codes(textToVisemes("don't", 1)), ["DD", "oh", "nn", "DD"]);
  assert.deepEqual(codes(textToVisemes("I'm", 1)), ["ih", "PP"]);
  // Curly apostrophe U+2019 between letters, as in "it’s".
  assert.deepEqual(codes(textToVisemes("it\u2019s", 1)), ["ih", "DD", "SS"]);
  for (const text of ["don't", "I'm", "it\u2019s"]) {
    assert.ok(
      !codes(textToVisemes(text, 1)).includes("sil"),
      `${text} must not contain a mid-word silence beat`,
    );
  }
});

test("leading/trailing quotes, spaces and punctuation still give a silence beat", () => {
  const quoted = textToVisemes('"hello"', 1);
  assert.equal(quoted[0].v, "sil");
  assert.equal(quoted.at(-1).v, "sil");
  assert.deepEqual(codes(textToVisemes("'hello'", 1))[0], "sil");
  assert.equal(textToVisemes("'hello'", 1).at(-1).v, "sil");
  // Interior space/punctuation (not an apostrophe) still separates words.
  assert.ok(codes(textToVisemes("hello world", 1)).includes("sil"));
  assert.ok(codes(textToVisemes("hello, world", 1)).includes("sil"));
});

test("normalizeExternalVisemes maps common IPA phonemes to non-sil OVR codes", () => {
  // Expected codes follow kokoro_alignment.py where they overlap;
  // diphthongs map to the single onset code documented in visemes.mjs
  // (eɪ -> E, aɪ -> aa), keeping one keyframe per input entry.
  const cases = [
    ["\u0259", "E"], // ə schwa
    ["\u0261", "kk"], // ɡ voiced velar plosive
    ["\u025C", "E"], // ɜ reversed open e
    ["\u0252", "aa"], // ɒ turned alpha
    ["i\u02D0", "ih"], // iː long close front vowel (length mark stripped)
    ["e\u026A", "E"], // eɪ diphthong -> onset E
    ["a\u026A", "aa"], // aɪ diphthong -> onset aa
    ["h", "ih"], // h glottal
    ["\u02C8a", "aa"], // ˈa (primary-stress mark stripped)
    ["\u02CCa", "aa"], // ˌa (secondary-stress mark stripped)
    ["a\u02D0", "aa"], // aː (length mark stripped)
  ];
  for (const [phoneme, expected] of cases) {
    const out = normalizeExternalVisemes([{ t: 0.25, v: phoneme }]);
    assert.equal(out.length, 1, `${phoneme}: one keyframe per input entry`);
    assert.equal(out[0].v, expected, `${phoneme} should map to ${expected}`);
    assert.notEqual(out[0].v, "sil", `${phoneme} must not fall back to sil`);
    assert.ok(OVR_VISEMES.includes(out[0].v));
    assert.deepEqual(
      { open: out[0].open, wide: out[0].wide, round: out[0].round },
      VISEME_SHAPES[expected],
    );
  }
  // Diphthongs stay single entries (not split into two keyframes).
  const dips = normalizeExternalVisemes([
    { t: 0, v: "e\u026A" },
    { t: 0.1, v: "a\u026A" },
  ]);
  assert.deepEqual(codes(dips), ["E", "aa"]);
});

test("truly unknown external codes still fall back to sil", () => {
  const out = normalizeExternalVisemes([
    { t: 0, v: "\u2603-not-a-phoneme" },
    { t: 0.1, v: "p" },
  ]);
  assert.deepEqual(codes(out), ["sil", "PP"]);
});

test("monotonic t across contractions and quoted text", () => {
  const dur = 2;
  const track = textToVisemes('"don\u2019t worry, I\u2019m fine."', dur);
  assert.equal(track[0].t, 0);
  let prev = -Infinity;
  for (const kf of track) {
    assert.ok(kf.t >= prev, `t must be monotonic (${kf.t} after ${prev})`);
    assert.ok(kf.t >= 0 && kf.t <= dur, `t=${kf.t} outside [0, ${dur}]`);
    prev = kf.t;
  }
});

const VOWEL_LIKE_CODES = new Set(["aa", "E", "ih", "oh", "ou"]);

test('"ph" is FF, not PP, before the first vowel (phone, pharmacy, physical)', () => {
  for (const word of ["phone", "pharmacy", "physical"]) {
    const seq = codes(textToVisemes(word, 1));
    assert.equal(seq[0], "FF", `${word} should start with FF, got ${seq.join(" ")}`);
    const firstVowel = seq.findIndex((v) => VOWEL_LIKE_CODES.has(v));
    assert.ok(firstVowel > 0, `${word} should have a vowel, got ${seq.join(" ")}`);
    assert.ok(
      !seq.slice(0, firstVowel).includes("PP"),
      `${word} must not close the lips (PP) before its first vowel, got ${seq.join(" ")}`,
    );
  }
  // The "m" in pharmacy still closes the lips.
  assert.ok(
    codes(textToVisemes("pharmacy", 1)).includes("PP"),
    "pharmacy should keep the PP for its m",
  );
  // "ph" across an "up-" + h- compound is not the f digraph.
  assert.deepEqual(codes(textToVisemes("uphill", 1)), ["ou", "PP", "ih", "ih", "nn", "nn"]);
  assert.deepEqual(codes(textToVisemes("upheld", 1)), ["ou", "PP", "ih", "E", "nn", "DD"]);
});

test('"gh" in cough/laugh family is FF; other gh after a vowel is silent', () => {
  for (const word of ["cough", "coughing", "laugh", "laughing", "rough", "tough", "enough"]) {
    const seq = codes(textToVisemes(word, 1));
    assert.ok(seq.includes("FF"), `${word} should contain FF, got ${seq.join(" ")}`);
    const firstVowel = seq.findIndex((v) => VOWEL_LIKE_CODES.has(v));
    assert.ok(
      !seq.slice(firstVowel + 1).includes("kk"),
      `${word} must have no kk after its vowel, got ${seq.join(" ")}`,
    );
  }
  for (const word of ["night", "right", "high", "weight", "through"]) {
    assert.ok(
      !codes(textToVisemes(word, 1)).includes("kk"),
      `${word} should have no kk (silent gh), got ${codes(textToVisemes(word, 1)).join(" ")}`,
    );
  }
  // Word-initial gh stays kk.
  assert.equal(codes(textToVisemes("ghost", 1))[0], "kk");
});

test("word-initial kn/wr drop the silent first letter (knee, wrist)", () => {
  assert.equal(codes(textToVisemes("knee", 1))[0], "nn");
  assert.equal(codes(textToVisemes("wrist", 1))[0], "RR");
});

test("unaffected words keep their previous sequences (pain, help, stomach, back)", () => {
  assert.deepEqual(codes(textToVisemes("pain", 1)), ["PP", "aa", "ih", "nn"]);
  assert.deepEqual(codes(textToVisemes("help", 1)), ["ih", "E", "nn", "PP"]);
  assert.deepEqual(codes(textToVisemes("stomach", 1)), ["SS", "DD", "oh", "PP", "aa", "CH"]);
  assert.deepEqual(codes(textToVisemes("back", 1)), ["PP", "aa", "kk"]);
});

test("keyframe times stay monotonic within [0, duration] for ph/gh/kn/wr words", () => {
  const dur = 2;
  const track = textToVisemes(
    "phone pharmacy physical cough coughing laugh night right high knee wrist uphill",
    dur,
  );
  assert.equal(track[0].t, 0);
  let prev = -Infinity;
  for (const kf of track) {
    assert.ok(kf.t >= prev, `t must be monotonic (${kf.t} after ${prev})`);
    assert.ok(kf.t >= 0 && kf.t <= dur, `t=${kf.t} outside [0, ${dur}]`);
    prev = kf.t;
  }
});

test("amplitude-gated silence still snaps to sil", () => {
  // Without an envelope the contraction has no silence beat...
  assert.ok(!codes(textToVisemes("don't", 1)).includes("sil"));
  // ...but a silent (all-zero) lip envelope still snaps every frame to sil.
  const silent = textToVisemes("don't", 1, Array(30).fill(0));
  assert.ok(silent.length > 0);
  assert.ok(silent.every((k) => k.v === "sil" && k.open === 0));
});
