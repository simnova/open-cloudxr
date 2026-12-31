// Pre-roll seeding after _close(): speech restarting right after a
// pause must still carry a full 160 ms (8 frame) pre-roll, seeded from
// the trailing silent frames cut from the previous utterance.
// Run: node --test test/vad-preroll.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  VadSegmenter,
  FRAME_SAMPLES,
  FRAME_MS,
  HANG_MS,
  PRE_ROLL_FRAMES,
} from "../vad.mjs";

const HANG_FRAMES = Math.round(HANG_MS / FRAME_MS); // 400 ms -> 20
const SPEECH_FRAMES = 20; // 400 ms, above the 300 ms minimum

// One frame filled with a constant tag value. The tag is read back from
// sample 0, so frame order/content can be checked exactly. Silent tags
// stay <= 600 (RMS <= threshold 0.02); loud tags are >= 1000.
const tagged = (value) => new Int16Array(FRAME_SAMPLES).fill(value);
const range = (start, n) => Array.from({ length: n }, (_, i) => start + i);

function drive(vad, frames) {
  const done = [];
  for (const f of frames) {
    const utt = vad.pushFrame(f);
    if (utt) done.push(utt);
  }
  return done;
}
const driveSilence = (vad, tags) => drive(vad, tags.map(tagged));
const driveLoud = (vad, tags) => drive(vad, tags.map(tagged));

// First sample of every frame in an emitted utterance, in order.
function frameTags(samples) {
  assert.equal(samples.length % FRAME_SAMPLES, 0);
  const tags = [];
  for (let off = 0; off < samples.length; off += FRAME_SAMPLES) {
    tags.push(samples[off]);
  }
  return tags;
}

// Drive: warm-up silence, SPEECH_FRAMES loud, HANG_FRAMES silence.
// Returns the emitted first utterance (or [] with `click: true` for a
// burst shorter than the 300 ms minimum, which is discarded).
// `silTags` collects every silence tag in push order; `nextSil` continues
// the sequence after the closing hang silence.
function firstBurst(vad, { loudTags, click = false }) {
  const silTags = [];
  let nextSil = 100;
  const pushSil = (n) => {
    const tags = range(nextSil, n);
    nextSil += n;
    silTags.push(...tags);
    return driveSilence(vad, tags);
  };
  assert.deepEqual(pushSil(10), []);
  const burst = click ? loudTags.slice(0, 5) : loudTags;
  assert.deepEqual(driveLoud(vad, burst), []);
  const done = pushSil(HANG_FRAMES);
  return { done, silTags, pushSil };
}

for (const [gapFrames, gapMs] of [[0, 0], [1, 20], [3, 60], [8, 160]]) {
  test(`speech, 400 ms silence, speech again after ${gapMs} ms: full ${PRE_ROLL_FRAMES}-frame pre-roll in order`, () => {
    let starts = 0;
    let discards = 0;
    const vad = new VadSegmenter({
      onSpeechStart: () => { starts++; },
      onSpeechDiscard: () => { discards++; },
    });
    const { done, silTags, pushSil } = firstBurst(vad, { loudTags: range(1000, SPEECH_FRAMES) });
    assert.equal(done.length, 1);
    // First utterance unchanged: warm-up pre-roll + speech, no trailing silence.
    assert.deepEqual(frameTags(done[0]), [...silTags.slice(0, 10).slice(-PRE_ROLL_FRAMES), ...range(1000, SPEECH_FRAMES)]);
    // _close seeds the next pre-roll from the cut trailing silence.
    assert.deepEqual(vad.preRoll.map((f) => f[0]), silTags.slice(-PRE_ROLL_FRAMES));

    pushSil(gapFrames);
    const expectedPreRoll = silTags.slice(-PRE_ROLL_FRAMES);
    assert.equal(expectedPreRoll.length, PRE_ROLL_FRAMES);

    assert.deepEqual(driveLoud(vad, range(2000, SPEECH_FRAMES)), []);
    const second = pushSil(HANG_FRAMES);
    assert.equal(second.length, 1);
    assert.deepEqual(frameTags(second[0]), [...expectedPreRoll, ...range(2000, SPEECH_FRAMES)]);
    assert.equal(starts, 2);
    assert.equal(discards, 0);
  });
}

for (const [gapFrames, gapMs] of [[0, 0], [1, 20], [3, 60], [8, 160]]) {
  test(`discarded click (<300 ms) then speech after ${gapMs} ms: full pre-roll in order`, () => {
    let starts = 0;
    let discards = 0;
    const vad = new VadSegmenter({
      onSpeechStart: () => { starts++; },
      onSpeechDiscard: () => { discards++; },
    });
    const { done, silTags, pushSil } = firstBurst(vad, { loudTags: range(1000, SPEECH_FRAMES), click: true });
    assert.deepEqual(done, []); // 100 ms click discarded at _close
    assert.equal(discards, 1);
    assert.deepEqual(vad.preRoll.map((f) => f[0]), silTags.slice(-PRE_ROLL_FRAMES));

    pushSil(gapFrames);
    const expectedPreRoll = silTags.slice(-PRE_ROLL_FRAMES);
    assert.equal(expectedPreRoll.length, PRE_ROLL_FRAMES);

    assert.deepEqual(driveLoud(vad, range(2000, SPEECH_FRAMES)), []);
    const second = pushSil(HANG_FRAMES);
    assert.equal(second.length, 1);
    assert.deepEqual(frameTags(second[0]), [...expectedPreRoll, ...range(2000, SPEECH_FRAMES)]);
    assert.equal(starts, 2); // click onset + real onset
    assert.equal(discards, 1); // only the click
  });
}

test("first utterance unchanged: trailing silence removed, no frame in both utterances", () => {
  const vad = new VadSegmenter();
  driveSilence(vad, range(100, 8));
  driveLoud(vad, range(1000, SPEECH_FRAMES));
  const first = driveSilence(vad, range(300, HANG_FRAMES));
  assert.equal(first.length, 1);
  const firstTags = frameTags(first[0]);
  assert.deepEqual(firstTags, [...range(100, PRE_ROLL_FRAMES), ...range(1000, SPEECH_FRAMES)]);
  for (const t of range(300, HANG_FRAMES)) assert.ok(!firstTags.includes(t), `trailing silence ${t} leaked into first utterance`);

  // Restart immediately after the close (0 ms gap).
  driveLoud(vad, range(2000, SPEECH_FRAMES));
  const second = driveSilence(vad, range(400, HANG_FRAMES));
  assert.equal(second.length, 1);
  const secondTags = frameTags(second[0]);
  assert.deepEqual(secondTags, [...range(300 + HANG_FRAMES - PRE_ROLL_FRAMES, PRE_ROLL_FRAMES), ...range(2000, SPEECH_FRAMES)]);
  const overlap = firstTags.filter((t) => secondTags.includes(t));
  assert.deepEqual(overlap, []);
});

test("force-close at MAX_UTTERANCE_FRAMES while loud seeds no pre-roll", () => {
  let starts = 0;
  let discards = 0;
  const vad = new VadSegmenter({
    maxFrames: 40,
    onSpeechStart: () => { starts++; },
    onSpeechDiscard: () => { discards++; },
  });
  driveSilence(vad, range(100, PRE_ROLL_FRAMES));
  // 8 pre-roll + 32 loud = 40 frames: the 32nd loud frame force-closes.
  const forced = driveLoud(vad, range(1000, 32));
  assert.equal(forced.length, 1);
  assert.deepEqual(frameTags(forced[0]), [...range(100, PRE_ROLL_FRAMES), ...range(1000, 32)]);
  assert.equal(vad.capturing, false);
  assert.deepEqual(vad.preRoll, []); // voiced audio must not be repeated

  driveLoud(vad, range(2000, SPEECH_FRAMES));
  const second = driveSilence(vad, range(300, HANG_FRAMES));
  assert.equal(second.length, 1);
  assert.deepEqual(frameTags(second[0]), range(2000, SPEECH_FRAMES)); // no pre-roll
  assert.equal(starts, 2);
  assert.equal(discards, 0);
});

test("reset() leaves the pre-roll empty (seeded or mid-capture)", () => {
  let starts = 0;
  let discards = 0;
  const vad = new VadSegmenter({
    onSpeechStart: () => { starts++; },
    onSpeechDiscard: () => { discards++; },
  });
  driveSilence(vad, range(100, PRE_ROLL_FRAMES));
  driveLoud(vad, range(1000, SPEECH_FRAMES));
  const first = driveSilence(vad, range(300, HANG_FRAMES));
  assert.equal(first.length, 1);
  assert.equal(vad.preRoll.length, PRE_ROLL_FRAMES); // seeded by _close

  vad.reset(); // not capturing: no discard callback
  assert.deepEqual(vad.preRoll, []);
  assert.equal(discards, 0);

  // The actor's own reply audio held in the seeded pre-roll must not leak
  // into the next turn: immediate speech after reset has no pre-roll.
  driveLoud(vad, range(2000, SPEECH_FRAMES));
  const second = driveSilence(vad, range(400, HANG_FRAMES));
  assert.equal(second.length, 1);
  assert.deepEqual(frameTags(second[0]), range(2000, SPEECH_FRAMES));
  assert.equal(starts, 2);
  assert.equal(discards, 0);

  // Reset mid-capture also clears everything and fires one discard.
  const vad2 = new VadSegmenter({ onSpeechDiscard: () => { discards++; } });
  driveSilence(vad2, range(100, PRE_ROLL_FRAMES));
  driveLoud(vad2, range(1000, 5));
  vad2.reset();
  assert.deepEqual(vad2.preRoll, []);
  assert.equal(discards, 1);
  driveLoud(vad2, range(2000, SPEECH_FRAMES));
  const afterReset = driveSilence(vad2, range(400, HANG_FRAMES));
  assert.equal(afterReset.length, 1);
  assert.deepEqual(frameTags(afterReset[0]), range(2000, SPEECH_FRAMES));
});

test("flush() mid-pause (early close) seeds the pre-roll", () => {
  let starts = 0;
  let discards = 0;
  const vad = new VadSegmenter({
    onSpeechStart: () => { starts++; },
    onSpeechDiscard: () => { discards++; },
  });
  driveSilence(vad, range(100, PRE_ROLL_FRAMES));
  driveLoud(vad, range(1000, SPEECH_FRAMES));
  // 260 ms pause (the voice-bridge early-close silence), well under hang.
  driveSilence(vad, range(200, 13));
  const flushed = vad.flush();
  assert.ok(flushed);
  // Trailing pause frames are cut from the emitted utterance...
  assert.deepEqual(frameTags(flushed), [...range(100, PRE_ROLL_FRAMES), ...range(1000, SPEECH_FRAMES)]);
  // ...and the last 8 of them seed the next pre-roll.
  assert.deepEqual(vad.preRoll.map((f) => f[0]), range(200 + 13 - PRE_ROLL_FRAMES, PRE_ROLL_FRAMES));

  driveLoud(vad, range(2000, SPEECH_FRAMES));
  const second = driveSilence(vad, range(300, HANG_FRAMES));
  assert.equal(second.length, 1);
  assert.deepEqual(frameTags(second[0]), [...range(200 + 13 - PRE_ROLL_FRAMES, PRE_ROLL_FRAMES), ...range(2000, SPEECH_FRAMES)]);
  assert.equal(starts, 2);
  assert.equal(discards, 0);
});

test("flush() with a short pause seeds only min(silenceRun, preRollFrames) frames", () => {
  const vad = new VadSegmenter();
  driveLoud(vad, range(1000, SPEECH_FRAMES));
  driveSilence(vad, range(200, 3));
  const flushed = vad.flush();
  assert.ok(flushed);
  assert.deepEqual(frameTags(flushed), range(1000, SPEECH_FRAMES));
  assert.deepEqual(vad.preRoll.map((f) => f[0]), range(200, 3));

  driveLoud(vad, range(2000, SPEECH_FRAMES));
  const second = driveSilence(vad, range(300, HANG_FRAMES));
  assert.equal(second.length, 1);
  assert.deepEqual(frameTags(second[0]), [...range(200, 3), ...range(2000, SPEECH_FRAMES)]);
});

test("preRollFrames: 0 still disables pre-roll, including after _close", () => {
  let starts = 0;
  const vad = new VadSegmenter({ preRollFrames: 0, onSpeechStart: () => { starts++; } });
  driveSilence(vad, range(100, 10));
  driveLoud(vad, range(1000, SPEECH_FRAMES));
  const first = driveSilence(vad, range(200, HANG_FRAMES));
  assert.equal(first.length, 1);
  assert.deepEqual(frameTags(first[0]), range(1000, SPEECH_FRAMES));
  assert.deepEqual(vad.preRoll, []);

  driveLoud(vad, range(2000, SPEECH_FRAMES));
  const second = driveSilence(vad, range(300, HANG_FRAMES));
  assert.equal(second.length, 1);
  assert.deepEqual(frameTags(second[0]), range(2000, SPEECH_FRAMES));
  assert.equal(starts, 2);
});

test("thresholds and hang time are unchanged", () => {
  let starts = 0;
  const vad = new VadSegmenter({ onSpeechStart: () => { starts++; } });
  // Constant 655 -> RMS 655/32768 < 0.02: silence, no onset.
  // Constant 656 -> RMS > 0.02: speech onset.
  driveSilence(vad, [655, 655, 655]);
  assert.equal(starts, 0);
  assert.equal(vad.capturing, false);
  driveSilence(vad, [656]);
  assert.equal(starts, 1);
  assert.equal(vad.capturing, true);
  driveSilence(vad, range(1000, SPEECH_FRAMES - 1).map((v) => v + 1000));
  // Hang: HANG_FRAMES - 1 silent frames do not close; the next one does.
  assert.deepEqual(driveSilence(vad, range(100, HANG_FRAMES - 1)), []);
  assert.equal(vad.capturing, true);
  const done = driveSilence(vad, [119]);
  assert.equal(done.length, 1);
  assert.equal(vad.capturing, false);
  assert.equal(starts, 1);
});

test("tailFrames keeps the quiet end of an utterance and never repeats it", () => {
  const vad = new VadSegmenter({ tailFrames: 5 });
  driveLoud(vad, range(1000, SPEECH_FRAMES));
  const done = driveSilence(vad, range(100, HANG_FRAMES));
  assert.deepEqual(frameTags(done[0]), [...range(1000, SPEECH_FRAMES), ...range(100, 5)]);
  assert.equal(vad.preRoll.length, Math.min(HANG_FRAMES - 5, vad.preRollFrames));
});


test("14 seconds of continuous speech stays whole until silence", () => {
  const vad = new VadSegmenter();
  const tags = range(1000, 14000 / FRAME_MS);
  assert.deepEqual(driveLoud(vad, tags), []);
  const done = driveSilence(vad, Array(HANG_FRAMES).fill(0));
  assert.equal(done.length, 1);
  assert.deepEqual(frameTags(done[0]), tags);
});

test("continuous sound force-closes at the 30 second bound", () => {
  const vad = new VadSegmenter();
  const tags = range(1000, 30000 / FRAME_MS);
  assert.deepEqual(driveLoud(vad, tags.slice(0, -1)), []);
  const done = driveLoud(vad, tags.slice(-1));
  assert.equal(done.length, 1);
  assert.deepEqual(frameTags(done[0]), tags);
  assert.deepEqual(driveLoud(vad, range(3000, 50)), []);
});
