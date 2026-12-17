// eye-telemetry.test.mjs — lean per-eye stall telemetry for stereo stalls.
// Locks down: age-since-decoded-output per eye, last presented source IDs per
// eye (app-draw submission, NEVER a compositor/display claim), main + worker
// paths, and reset on session. No render/scale behavior change; scalars only
// (no image/mic data, no per-frame allocations on the hot path).
import assert from 'node:assert/strict';
import test from 'node:test';
import { Q72Viewer, eyeDecodedAgeMs } from '../web/q72-viewer.mjs';

function makeViewer(opts = {}) {
  return new Q72Viewer({
    url: 'https://127.0.0.1:4433/q72b',
    certHashHex: '00'.repeat(32),
    mode: 'noxr',
    audioEngine: { start: async () => {}, stop: async () => {}, summary: () => null },
    ...opts,
  });
}

function header({ poseSeq, eye, sampleMs, recvMs }) {
  return {
    poseSeq, eye, prevEncoded: 0, isKey: false,
    sampleMs, _recvMs: recvMs,
    epoch: 1, c2w: new Float32Array(16), proj: new Float32Array(16),
    topDown: true, auLen: 10,
  };
}

function fakeFrame(poseSeq) {
  return { timestamp: poseSeq, close() {} };
}

test('eyeDecodedAgeMs: 0 means none-yet, otherwise clamped non-negative age', () => {
  assert.equal(eyeDecodedAgeMs(0, 1000), 0); // never decoded
  assert.equal(eyeDecodedAgeMs(-5, 1000), 0);
  assert.equal(eyeDecodedAgeMs(900, 1000), 100);
  assert.equal(eyeDecodedAgeMs(1000, 1000), 0);
  assert.equal(eyeDecodedAgeMs(1200, 1000), 0); // future stamp: never negative
  assert.equal(eyeDecodedAgeMs(900, NaN), 0);
});

test('fresh viewer: per-eye telemetry starts at zero (no stale session leak)', () => {
  const v = makeViewer();
  const m = v.metricsSummary();
  assert.deepEqual(m.eyeDecodedAgeMs, [0, 0]);
  assert.deepEqual(m.eyeDecodedPoseSeq, [0, 0]);
  assert.deepEqual(m.eyeDecodedSampleMs, [0, 0]);
  assert.deepEqual(m.eyePresentedPoseSeq, [0, 0]);
  assert.deepEqual(m.eyePresentedSampleMs, [0, 0]);
});

test('main path: onDecoded records per-eye output; exact pair records presented IDs', () => {
  const v = makeViewer();
  const now = performance.now();
  const hL = header({ poseSeq: 7, eye: 0, sampleMs: 1000, recvMs: now });
  const hR = header({ poseSeq: 7, eye: 1, sampleMs: 1000, recvMs: now });
  v.pendingDecode[0].set(7, hL);
  v.pendingDecode[1].set(7, hR);
  v.onDecoded(0, fakeFrame(7));
  v.onDecoded(1, fakeFrame(7));
  assert.deepEqual(v.eyeDecodedPoseSeq, [7, 7]);
  assert.deepEqual(v.eyeDecodedSampleMs, [1000, 1000]);
  assert.ok(v.eyeDecodedAtMs[0] > 0 && v.eyeDecodedAtMs[1] > 0);
  // Exact stereo pair (poseSeq 7) flowed through retainPair in noxr mode.
  assert.deepEqual(v.eyePresentedPoseSeq, [7, 7]);
  assert.deepEqual(v.eyePresentedSampleMs, [1000, 1000]);
  const m = v.metricsSummary();
  assert.ok(m.eyeDecodedAgeMs[0] >= 0 && m.eyeDecodedAgeMs[1] >= 0);
  assert.deepEqual(m.eyeDecodedPoseSeq, [7, 7]);
  assert.deepEqual(m.eyePresentedPoseSeq, [7, 7]);
});

test('main path: one-eye stall diverges per-eye decoded IDs while presented holds', () => {
  const v = makeViewer();
  const now = performance.now();
  for (const seq of [7]) {
    for (const eye of [0, 1]) {
      const h = header({ poseSeq: seq, eye, sampleMs: 1000, recvMs: now });
      v.pendingDecode[eye].set(seq, h);
      v.onDecoded(eye, fakeFrame(seq));
    }
  }
  // Right eye stalls: only left decodes poseSeq 8 (no pair forms, no present).
  const hL8 = header({ poseSeq: 8, eye: 0, sampleMs: 1011, recvMs: performance.now() });
  v.pendingDecode[0].set(8, hL8);
  v.onDecoded(0, fakeFrame(8));
  assert.deepEqual(v.eyeDecodedPoseSeq, [8, 7]); // stall visible per eye
  assert.deepEqual(v.eyeDecodedSampleMs, [1011, 1000]);
  assert.deepEqual(v.eyePresentedPoseSeq, [7, 7]); // last exact pair still holds
});

test('worker path: decoded message mirrors stall telemetry from the ring row', () => {
  const v = makeViewer();
  const gen = v.gen;
  v.onDecodeWorkerMessage({
    type: 'decoded', eye: 0, poseSeq: 11,
    frameRing: [11, 2000, 2001, 2002, 0, 50, 0, 0],
    statsDelta: null,
  }, gen);
  assert.equal(v.eyeDecodedPoseSeq[0], 11);
  assert.equal(v.eyeDecodedAtMs[0], 2002); // worker Window-clock decode stamp
  assert.equal(v.eyeDecodedSampleMs[0], 2000);
  assert.equal(v.eyeDecodedPoseSeq[1], 0); // other eye untouched
});

test('worker path: pair backfills missing decoded events, presents IDs, never clobbers newer', () => {
  const v = makeViewer();
  v.running = true; // handleWorkerPair drops while stopped
  const L = { close() {} };
  const R = { close() {} };
  v.handleWorkerPair({
    L, R,
    meta: {
      poseSeq: 12, epoch: 1, sampleMs: 2100, recvMs: 2101,
      decodeMsL: 2102, decodeMsR: 2103,
      capC2W_L: null, capProj_L: null, capC2W_R: null, capProj_R: null,
      topDownL: true, topDownR: true,
    },
    frameRings: null, statsDelta: null,
  });
  assert.deepEqual(v.eyeDecodedPoseSeq, [12, 12]);
  assert.deepEqual(v.eyePresentedPoseSeq, [12, 12]);
  assert.deepEqual(v.eyePresentedSampleMs, [2100, 2100]);
  // A stale pair (12) must not clobber a newer eye record (13).
  v.eyeDecodedPoseSeq[0] = 13;
  v.eyeDecodedAtMs[0] = 5000;
  v.eyeDecodedSampleMs[0] = 2200;
  v.handleWorkerPair({
    L: { close() {} }, R: { close() {} },
    meta: {
      poseSeq: 12, epoch: 1, sampleMs: 2100, recvMs: 2101,
      decodeMsL: 2102, decodeMsR: 2103,
      capC2W_L: null, capProj_L: null, capC2W_R: null, capProj_R: null,
      topDownL: true, topDownR: true,
    },
    frameRings: null, statsDelta: null,
  });
  assert.equal(v.eyeDecodedPoseSeq[0], 13);
  assert.equal(v.eyeDecodedAtMs[0], 5000);
});

test('resetEyeTelemetry clears per-eye state for a fresh session', () => {
  const v = makeViewer();
  v.eyeDecodedAtMs = [111, 222];
  v.eyeDecodedPoseSeq = [7, 8];
  v.eyeDecodedSampleMs = [1000, 1011];
  v.eyePresentedPoseSeq = [7, 7];
  v.eyePresentedSampleMs = [1000, 1000];
  v.resetEyeTelemetry();
  assert.deepEqual(v.eyeDecodedAtMs, [0, 0]);
  assert.deepEqual(v.eyeDecodedPoseSeq, [0, 0]);
  assert.deepEqual(v.eyeDecodedSampleMs, [0, 0]);
  assert.deepEqual(v.eyePresentedPoseSeq, [0, 0]);
  assert.deepEqual(v.eyePresentedSampleMs, [0, 0]);
  const m = v.metricsSummary();
  assert.deepEqual(m.eyeDecodedAgeMs, [0, 0]);
});

test('metrics expose scalars only (no image/mic payloads) and keep existing fields', () => {
  const v = makeViewer();
  const m = v.metricsSummary();
  for (const k of ['eyeDecodedAgeMs', 'eyeDecodedPoseSeq', 'eyeDecodedSampleMs', 'eyePresentedPoseSeq', 'eyePresentedSampleMs']) {
    assert.ok(Array.isArray(m[k]), k);
    assert.equal(m[k].length, 2);
    for (const n of m[k]) assert.equal(typeof n, 'number');
  }
  // Existing behavior untouched: core counters and defaults still present.
  assert.equal(typeof m.paired, 'number');
  assert.equal(typeof m.decodedL, 'number');
  assert.equal(typeof m.decodedR, 'number');
  assert.equal(m.noxrHz, 0);
});
