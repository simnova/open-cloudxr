// feedback_loss_flags.test.mjs — the LOSS_DECODER_ERROR feedback bit must
// mean a real video decoder error (main-thread onDecoderError or the decode
// worker's "decoder-error" message), never a WebXR/WebGL draw error, and it
// must survive datagram backpressure (sendLatest === false) exactly once.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  decodeFeedback,
  FEEDBACK_SIZE,
  LOSS_BORDER_CLAMP,
  LOSS_DECODER_ERROR,
  LOSS_GAP50,
} from "../web/feedback.mjs";
import { Q72Viewer } from "../web/q72-viewer.mjs";

// Minimal spec-shaped fake: an error closes the decoder BEFORE the error
// callback runs, mirroring the real WebCodecs contract.
class FakeVideoDecoder {
  constructor({ output, error }) {
    this.output = output;
    this.error = error;
    this.state = "configured";
  }
  configure() {
    this.state = "configured";
  }
  close() {
    this.state = "closed";
  }
  fail() {
    this.state = "closed";
    this.error(new Error("decode failed"));
  }
}

const saved = {};
beforeEach(() => {
  saved.VideoDecoder = Object.getOwnPropertyDescriptor(globalThis, "VideoDecoder");
  globalThis.VideoDecoder = FakeVideoDecoder;
});
afterEach(() => {
  if (saved.VideoDecoder) Object.defineProperty(globalThis, "VideoDecoder", saved.VideoDecoder);
  else delete globalThis.VideoDecoder;
});

function makeViewer() {
  return new Q72Viewer({
    url: "https://127.0.0.1:4433/q72b",
    certHashHex: "00".repeat(32),
    mode: "noxr",
    audioEngine: { start: async () => {}, stop: async () => {}, summary: () => null },
    onLog: () => {},
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond, label) {
  const deadline = Date.now() + 3000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await sleep(5);
  }
}

// Run the real 10 Hz feedbackLoop against a stubbed sendLatest. `admit(pkt,
// call)` decides per attempt whether the datagram goes out (true) or is
// dropped under backpressure (false); only admitted packets land in `sent`.
async function runFeedback(viewer, admit = () => true) {
  const attempts = [];
  const sent = [];
  let calls = 0;
  viewer.sendLatest = (pkt) => {
    calls++;
    const copy = new Uint8Array(pkt);
    attempts.push(copy);
    const ok = admit(copy, calls);
    if (ok) sent.push(copy);
    return ok;
  };
  viewer.running = true;
  const loop = viewer.feedbackLoop(viewer.gen);
  loop.catch(() => {});
  return {
    attempts,
    sent,
    async stop() {
      viewer.running = false;
      await loop.catch(() => {});
    },
  };
}

const flagsOf = (pkt) => decodeFeedback(pkt).lossFlags;

test("main-thread decoder error sets LOSS_DECODER_ERROR in exactly one sent packet", async () => {
  const viewer = makeViewer();
  viewer.setupDecoders();
  viewer.decoders[0].fail();
  assert.equal(viewer.decoderErrors, 1, "one error counted once");
  assert.equal(viewer.drawErrors, 0);

  const fb = await runFeedback(viewer);
  try {
    await waitFor(() => fb.sent.length >= 2, "two feedback packets");
  } finally {
    await fb.stop();
  }
  for (const pkt of fb.sent) assert.equal(pkt.length, FEEDBACK_SIZE, "48-byte layout unchanged");
  assert.ok(flagsOf(fb.sent[0]) & LOSS_DECODER_ERROR, "first packet carries the bit");
  assert.equal(flagsOf(fb.sent[1]) & LOSS_DECODER_ERROR, 0, "bit is not repeated");
  assert.equal(
    fb.sent.filter((p) => flagsOf(p) & LOSS_DECODER_ERROR).length,
    1,
    "exactly one sent packet carries the bit",
  );
  const summary = viewer.metricsSummary();
  assert.equal(summary.decoderErrors, 1);
  assert.equal(summary.drawErrors, 0);
});

test("worker decoder-error message sets the bit once; a stale-generation message does not count", async () => {
  const viewer = makeViewer();
  viewer.onDecodeWorkerMessage(
    { type: "decoder-error", eye: 0, message: "stale" },
    viewer.gen + 1,
  );
  assert.equal(viewer.decoderErrors, 0, "stale worker error is inert");

  viewer.onDecodeWorkerMessage(
    { type: "decoder-error", eye: 1, message: "decoder1 error boom" },
    viewer.gen,
  );
  assert.equal(viewer.decoderErrors, 1, "one worker error counted once");

  const fb = await runFeedback(viewer);
  try {
    await waitFor(() => fb.sent.length >= 2, "two feedback packets");
  } finally {
    await fb.stop();
  }
  assert.ok(flagsOf(fb.sent[0]) & LOSS_DECODER_ERROR, "first packet carries the bit");
  assert.equal(flagsOf(fb.sent[1]) & LOSS_DECODER_ERROR, 0, "bit is not repeated");
  assert.equal(viewer.metricsSummary().decoderErrors, 1);
  assert.equal(viewer.metricsSummary().drawErrors, 0);
});

test("a draw error alone never sets LOSS_DECODER_ERROR but is still counted", async () => {
  const viewer = makeViewer();
  viewer.noteDrawError(new Error("WebGL draw failed"));
  assert.equal(viewer.drawErrors, 1);
  assert.equal(viewer.decoderErrors, 0);

  const fb = await runFeedback(viewer);
  try {
    await waitFor(() => fb.sent.length >= 2, "two feedback packets");
  } finally {
    await fb.stop();
  }
  for (const pkt of fb.sent) {
    assert.equal(flagsOf(pkt) & LOSS_DECODER_ERROR, 0, "draw errors never set the decoder bit");
  }
  const summary = viewer.metricsSummary();
  assert.equal(summary.drawErrors, 1, "draw error kept as render telemetry");
  assert.equal(summary.decoderErrors, 0);
});

test("backpressure: pending decoder/gap/border flags ride the next sent packet exactly once", async () => {
  const viewer = makeViewer();
  viewer.onDecodeWorkerMessage(
    { type: "decoder-error", eye: 0, message: "decoder0 error boom" },
    viewer.gen,
  );
  viewer.ingressStalls = 1;
  viewer.laterEyeGaps = [80];
  viewer.outOfRange = 1;

  // First attempt is dropped by backpressure. Inside that same attempt the
  // gap sample shrinks back under 50 ms, so only a latched pending flag
  // (not a re-read of the latest gap) can carry LOSS_GAP50 to the retry.
  const fb = await runFeedback(viewer, (_pkt, call) => {
    if (call === 1) {
      viewer.laterEyeGaps = [12];
      return false;
    }
    return true;
  });
  try {
    await waitFor(() => fb.sent.length >= 2, "two sent feedback packets");
  } finally {
    await fb.stop();
  }
  assert.equal(fb.attempts.length, fb.sent.length + 1, "exactly one dropped attempt");
  const want = LOSS_DECODER_ERROR | LOSS_GAP50 | LOSS_BORDER_CLAMP;
  assert.equal(flagsOf(fb.sent[0]), want, "first sent packet carries every pending flag");
  assert.equal(flagsOf(fb.sent[1]), 0, "flags are reported exactly once, not repeated");
  assert.equal(fb.sent[0].length, FEEDBACK_SIZE, "48-byte layout unchanged");
});
