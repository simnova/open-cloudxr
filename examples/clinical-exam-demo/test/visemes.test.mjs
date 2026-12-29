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

test("amplitude-gated silence still snaps to sil", () => {
  // Without an envelope the contraction has no silence beat...
  assert.ok(!codes(textToVisemes("don't", 1)).includes("sil"));
  // ...but a silent (all-zero) lip envelope still snaps every frame to sil.
  const silent = textToVisemes("don't", 1, Array(30).fill(0));
  assert.ok(silent.length > 0);
  assert.ok(silent.every((k) => k.v === "sil" && k.open === 0));
});
