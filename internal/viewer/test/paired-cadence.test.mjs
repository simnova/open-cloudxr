// paired-cadence.test.mjs — bounded-FIFO keep rule for the 2-entry
// pre-upload queue: when drawTrackedPair's drain sees a front pair older
// than 60 ms (sample age), it sheds it unseen unless shouldKeepQueuedPair
// says the front was queued <=15 ms ago (queuedAtMs, Window clock), pose
// age <=250 ms, next is strictly newer (poseSeq + sample gap in [0,24] ms)
// in the same epoch, and both stamps/slots are valid. The 15 ms bound
// widens to 22 ms only when both pose ages are <=150 ms and gap <=12 ms.
// Pure-helper cases
// plus a deterministic burst through the real drawTrackedPair (stubbed
// drawEye/HUD, fake clock); no GL/XR/WebTransport.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Q72Viewer, shouldKeepQueuedPair } from '../web/q72-viewer.mjs';

const NOW = 10_000;
const IDENT = new Float32Array(16);
IDENT[0] = IDENT[5] = IDENT[10] = IDENT[15] = 1;

// Mirrors the XR pre-uploaded meta built in retainPair (plus identity caps
// for drawTrackedPair's homography path).
function makePair({ poseSeq, sampleMs, queuedAtMs, slot, epoch = 7 }) {
  return {
    preUploadedSlot: slot,
    queuedAtMs,
    poseSeq, epoch, sampleMs, recvMs: queuedAtMs - 1,
    capC2W_L: IDENT, capProj_L: IDENT, capC2W_R: IDENT, capProj_R: IDENT,
    topDownL: false, topDownR: false,
  };
}
// Front sample age 120 ms (>60 ms drain context, <=250 ms pose bound),
// queued 5 ms ago; next is one ~90 Hz sample later, queued 4 ms ago.
const frontPair = (over = {}) => makePair({
  poseSeq: 100, sampleMs: NOW - 120, queuedAtMs: NOW - 5, slot: 0, ...over,
});
const nextPair = (over = {}) => makePair({
  poseSeq: 101, sampleMs: NOW - 109, queuedAtMs: NOW - 4, slot: 1, ...over,
});

test('keeps two fresh consecutive pre-uploaded pairs (distinct slots 0/1)', () => {
  assert.equal(shouldKeepQueuedPair(frontPair(), nextPair(), NOW), true);
});

test('front queued-age bound is inclusive at 15 ms, exclusive above when extension does not apply', () => {
  // Gap 24 ms (>12 ms) blocks the 22 ms extension, so the 15 ms bound decides.
  const nextGap24 = () => nextPair({ sampleMs: NOW - 96 });
  assert.equal(shouldKeepQueuedPair(
    frontPair({ queuedAtMs: NOW - 15 }), nextGap24(), NOW), true);
  assert.equal(shouldKeepQueuedPair(
    frontPair({ queuedAtMs: NOW - 16 }), nextGap24(), NOW), false);
});

test('queued age widens to 22 ms only when both pose ages <=150 ms and gap <=12 ms', () => {
  // Boundary: queued 22 ms, front pose age 150 ms, next pose age 138 ms, gap 12 ms.
  const front = (over = {}) => frontPair({
    sampleMs: NOW - 150, queuedAtMs: NOW - 22, ...over,
  });
  const next = (over = {}) => nextPair({ sampleMs: NOW - 138, ...over });
  assert.equal(shouldKeepQueuedPair(front(), next(), NOW), true, '22/150/12 keeps');
  assert.equal(shouldKeepQueuedPair(
    front({ queuedAtMs: NOW - 23 }), next(), NOW), false, 'queued 23 ms sheds');
  assert.equal(shouldKeepQueuedPair(
    front({ sampleMs: NOW - 151 }), next({ sampleMs: NOW - 139 }), NOW), false,
  'front pose age 151 ms sheds in extended window');
  assert.equal(shouldKeepQueuedPair(
    front(), next({ sampleMs: NOW - 137 }), NOW), false, 'gap 13 ms sheds in extended window');
  // Both pose ages at exactly 150 ms (gap 0) also keep at 22 ms.
  assert.equal(shouldKeepQueuedPair(
    front(), next({ sampleMs: NOW - 150 }), NOW), true, 'both pose ages 150 ms keeps');
  // Just above 15 ms still keeps inside the extension (default fixtures: age 120, gap 11).
  assert.equal(shouldKeepQueuedPair(
    frontPair({ queuedAtMs: NOW - 16 }), nextPair(), NOW), true, '16 ms keeps when extension applies');
});

test('15 ms base bound still allows pose age up to 250 ms and gap up to 24 ms', () => {
  assert.equal(shouldKeepQueuedPair(
    frontPair({ sampleMs: NOW - 250, queuedAtMs: NOW - 15 }),
    nextPair({ sampleMs: NOW - 226 }), NOW), true);
});

test('invalid pairs never qualify in the extended 22 ms window', () => {
  const front = (over = {}) => frontPair({
    sampleMs: NOW - 150, queuedAtMs: NOW - 22, ...over,
  });
  const next = (over = {}) => nextPair({ sampleMs: NOW - 138, ...over });
  assert.equal(shouldKeepQueuedPair(front(), next({ slot: 0 }), NOW), false, 'same slot');
  assert.equal(shouldKeepQueuedPair(front(), next({ epoch: 8 }), NOW), false, 'epoch mismatch');
  assert.equal(shouldKeepQueuedPair(front(), next({ poseSeq: 100 }), NOW), false, 'poseSeq not increasing');
  assert.equal(shouldKeepQueuedPair(
    front(), next({ sampleMs: NOW - 151 }), NOW), false, 'backwards sample (negative gap)');
  // Isolated negative gap in the extended window: pose ages 100/101 ms, queued
  // 22 ms ago, so only the -1 ms gap violates the keep bounds.
  assert.equal(shouldKeepQueuedPair(
    frontPair({ sampleMs: NOW - 100, queuedAtMs: NOW - 22 }),
    nextPair({ sampleMs: NOW - 101 }), NOW), false, 'negative gap -1 ms (ages 100/101)');
  assert.equal(shouldKeepQueuedPair(front(), next({ queuedAtMs: NOW + 1 }), NOW), false, 'future queued');
  assert.equal(shouldKeepQueuedPair(front({ sampleMs: NaN }), next(), NOW), false, 'NaN sample');
  assert.equal(shouldKeepQueuedPair(front(), next(), NaN), false, 'NaN now');
});

test('front pose-age bound is inclusive at 250 ms, exclusive above', () => {
  // Gap kept at 24 ms in both cases so only the pose bound decides.
  assert.equal(shouldKeepQueuedPair(
    frontPair({ sampleMs: NOW - 250 }), nextPair({ sampleMs: NOW - 226 }), NOW), true);
  assert.equal(shouldKeepQueuedPair(
    frontPair({ sampleMs: NOW - 251 }), nextPair({ sampleMs: NOW - 227 }), NOW), false);
});

test('sample gap must be in [0, 24] ms and poseSeq strictly increasing', () => {
  assert.equal(shouldKeepQueuedPair(
    frontPair(), nextPair({ sampleMs: NOW - 96 }), NOW), true, 'gap 24 keeps');
  assert.equal(shouldKeepQueuedPair(
    frontPair(), nextPair({ sampleMs: NOW - 95 }), NOW), false, 'gap 25 sheds');
  assert.equal(shouldKeepQueuedPair(
    frontPair(), nextPair({ sampleMs: NOW - 120 }), NOW), true, 'distinct renders can share a sample');
  assert.equal(shouldKeepQueuedPair(
    frontPair(), nextPair({ sampleMs: NOW - 121 }), NOW), false, 'backwards sample sheds');
  assert.equal(shouldKeepQueuedPair(
    frontPair(), nextPair({ poseSeq: 100 }), NOW), false, 'equal poseSeq sheds');
  assert.equal(shouldKeepQueuedPair(
    frontPair(), nextPair({ poseSeq: 99 }), NOW), false, 'older poseSeq sheds');
});

test('same epoch required; missing epoch never qualifies', () => {
  assert.equal(shouldKeepQueuedPair(frontPair(), nextPair({ epoch: 8 }), NOW), false);
  const n = nextPair(); delete n.epoch;
  assert.equal(shouldKeepQueuedPair(frontPair(), n, NOW), false);
  const f = frontPair(); delete f.epoch;
  assert.equal(shouldKeepQueuedPair(f, nextPair(), NOW), false);
});

test('both pre-upload slots must be valid 3-ring slots (0..2)', () => {
  const cases = [
    ['front slot missing', (f) => { delete f.preUploadedSlot; }],
    ['next slot missing', (f, n) => { delete n.preUploadedSlot; }],
    ['front slot -1', (f) => { f.preUploadedSlot = -1; }],
    ['next slot 3', (f, n) => { n.preUploadedSlot = 3; }],
    ['next slot non-integer', (f, n) => { n.preUploadedSlot = 1.5; }],
    ['next slot string', (f, n) => { n.preUploadedSlot = '1'; }],
    ['same slot on both pairs', (f, n) => { n.preUploadedSlot = 0; }],
  ];
  for (const [label, mutate] of cases) {
    const f = frontPair(), n = nextPair();
    mutate(f, n);
    assert.equal(shouldKeepQueuedPair(f, n, NOW), false, label);
  }
});

test('missing/future/invalid stamps fail on either pair', () => {
  const cases = [
    ['front queuedAtMs missing', (f) => { delete f.queuedAtMs; }],
    ['next queuedAtMs missing', (f, n) => { delete n.queuedAtMs; }],
    ['front sampleMs missing', (f) => { delete f.sampleMs; }],
    ['next sampleMs missing', (f, n) => { delete n.sampleMs; }],
    ['front queuedAtMs future', (f, n) => { f.queuedAtMs = NOW + 1; n.queuedAtMs = NOW + 2; }],
    ['next queuedAtMs future', (f, n) => { n.queuedAtMs = NOW + 1; }],
    // Front sample 1 ms in the future, gap still 6 ms: only futurity decides.
    ['front sampleMs future', (f, n) => { f.sampleMs = NOW + 1; n.sampleMs = NOW + 7; }],
    ['next sampleMs future', (f, n) => { f.sampleMs = NOW - 5; n.sampleMs = NOW + 1; }],
    ['front queuedAtMs NaN', (f) => { f.queuedAtMs = NaN; }],
    ['next queuedAtMs string', (f, n) => { n.queuedAtMs = String(NOW - 4); }],
    ['front sampleMs null', (f) => { f.sampleMs = null; }],
    ['next sampleMs Infinity', (f, n) => { n.sampleMs = Infinity; }],
    ['front sampleMs 0', (f) => { f.sampleMs = 0; }],
    // Next queued before front: sample<=queued still holds on both pairs,
    // so only the queued-stamp monotonicity decides.
    ['next queuedAtMs before front', (f, n) => { n.queuedAtMs = NOW - 10; }],
    // Sample after its own queued stamp (all ages/gaps/monotonicity valid).
    ['next sampleMs after its queuedAtMs', (f, n) => {
      f.sampleMs = NOW - 10; f.queuedAtMs = NOW - 9;
      n.sampleMs = NOW - 2; n.queuedAtMs = NOW - 5;
    }],
  ];
  for (const [label, mutate] of cases) {
    const f = frontPair(), n = nextPair();
    mutate(f, n);
    assert.equal(shouldKeepQueuedPair(f, n, NOW), false, label);
  }
  assert.equal(shouldKeepQueuedPair(null, nextPair(), NOW), false);
  assert.equal(shouldKeepQueuedPair(frontPair(), undefined, NOW), false);
  assert.equal(shouldKeepQueuedPair(frontPair(), nextPair(), NaN), false);
  assert.equal(shouldKeepQueuedPair(frontPair(), nextPair(), undefined), false);
});

// ---- Deterministic burst through the real drawTrackedPair ------------------
const views = [0, 1].map(() => ({
  projectionMatrix: IDENT, transform: { matrix: IDENT },
}));

function withClock(startMs, fn) {
  const realPerformance = globalThis.performance;
  let clock = startMs;
  globalThis.performance = { now: () => clock };
  try {
    return fn((ms) => { clock += ms; });
  } finally {
    globalThis.performance = realPerformance;
  }
}

function makeDrawViewer() {
  const v = new Q72Viewer({
    url: 'https://127.0.0.1:4433/q72b',
    certHashHex: '00'.repeat(32),
    audioEngine: { start: async () => {}, stop: async () => {}, summary: () => null },
  });
  const drawnEyes = [];
  v.rtexRing = [[{}, {}], [{}, {}], [{}, {}]];
  v.locomotor = { swayReprojectGain: () => 1 };
  v.uploadHudIfDirty = () => {};
  v.drawEye = (eye) => { drawnEyes.push(eye); return null; };
  return { v, drawnEyes };
}

test('drawTrackedPair: fresh burst presents FIFO (one pair per refresh)', () => {
  withClock(NOW, (advance) => {
    const { v, drawnEyes } = makeDrawViewer();
    v.pairQueue = [frontPair(), nextPair()];
    const presented = [];
    // Front sample age is 120 ms, so the >60 ms drain consults the keep
    // rule: queued 5 ms ago -> kept and presented now, not shed unseen.
    v.drawTrackedPair(views);
    presented.push(v.eyePresentedPoseSeq[0]);
    assert.equal(v.preservedQueuedPairs, 1);
    assert.equal(v.activeTexSlot, 0);
    assert.deepEqual(v.pairQueue.map((p) => p.poseSeq), [101]);
    advance(11); // ~90 Hz display interval
    v.drawTrackedPair(views);
    presented.push(v.eyePresentedPoseSeq[0]);
    assert.deepEqual(presented, [100, 101]);
    assert.equal(v.preservedQueuedPairs, 1, 'single-entry queue never consults the rule');
    assert.equal(v.activeTexSlot, 1);
    assert.equal(v.pairQueue.length, 0);
    assert.equal(v.submittedPairs, 2);
    assert.deepEqual(drawnEyes, [0, 1, 0, 1], 'both eyes drawn per presented pair');
  });
});

test('drawTrackedPair: front queued >15 ms ago is still shed for next when gap >12 ms', () => {
  withClock(NOW, () => {
    const { v } = makeDrawViewer();
    // Gap 24 ms blocks the 22 ms extension, so the old >15 ms shed still applies.
    v.pairQueue = [
      frontPair({ queuedAtMs: NOW - 16 }),
      nextPair({ sampleMs: NOW - 96 }),
    ];
    v.drawTrackedPair(views);
    assert.equal(v.eyePresentedPoseSeq[0], 101);
    assert.equal(v.preservedQueuedPairs, 0);
    assert.equal(v.activeTexSlot, 1);
    assert.equal(v.pairQueue.length, 0);
  });
});

test('drawTrackedPair: front queued 22 ms ago is kept at pose-age/gap boundary; both burst entries drawn in order', () => {
  withClock(NOW, (advance) => {
    const { v, drawnEyes } = makeDrawViewer();
    v.pairQueue = [
      frontPair({ sampleMs: NOW - 150, queuedAtMs: NOW - 22 }),
      nextPair({ sampleMs: NOW - 138 }),
    ];
    v.drawTrackedPair(views);
    assert.equal(v.eyePresentedPoseSeq[0], 100);
    assert.equal(v.preservedQueuedPairs, 1);
    assert.equal(v.activeTexSlot, 0);
    assert.deepEqual(v.pairQueue.map((p) => p.poseSeq), [101]);
    advance(11); // next refresh presents the single remaining entry
    v.drawTrackedPair(views);
    assert.equal(v.eyePresentedPoseSeq[0], 101);
    assert.equal(v.activeTexSlot, 1);
    assert.equal(v.pairQueue.length, 0);
    assert.equal(v.submittedPairs, 2);
    assert.deepEqual(drawnEyes, [0, 1, 0, 1], 'both burst entries drawn in order');
  });
});

test('drawTrackedPair: gap 13 ms and front pose age 151 ms shed at 22 ms queued age', () => {
  const cases = [
    ['gap 13 ms', { sampleMs: NOW - 150, queuedAtMs: NOW - 22 }, { sampleMs: NOW - 137 }],
    ['front pose age 151 ms', { sampleMs: NOW - 151, queuedAtMs: NOW - 22 }, { sampleMs: NOW - 139 }],
  ];
  for (const [label, frontOver, nextOver] of cases) {
    withClock(NOW, () => {
      const { v } = makeDrawViewer();
      v.pairQueue = [frontPair(frontOver), nextPair(nextOver)];
      v.drawTrackedPair(views);
      assert.equal(v.eyePresentedPoseSeq[0], 101, label);
      assert.equal(v.preservedQueuedPairs, 0, label);
      assert.equal(v.activeTexSlot, 1, label);
      assert.equal(v.pairQueue.length, 0, label);
    });
  }
});

test('drawTrackedPair: 250 ms pose age / 24 ms gap kept at 15 ms queued age (original bounds)', () => {
  withClock(NOW, () => {
    const { v } = makeDrawViewer();
    v.pairQueue = [
      frontPair({ sampleMs: NOW - 250, queuedAtMs: NOW - 15 }),
      nextPair({ sampleMs: NOW - 226 }),
    ];
    v.drawTrackedPair(views);
    assert.equal(v.eyePresentedPoseSeq[0], 100);
    assert.equal(v.preservedQueuedPairs, 1);
    assert.equal(v.activeTexSlot, 0);
    assert.deepEqual(v.pairQueue.map((p) => p.poseSeq), [101]);
  });
});

for (const moving of [false, true]) {
  test('four queued stereo pairs with ' + (moving ? 'changed world pose' : 'steady world pose'), () => {
    withClock(NOW, () => {
      const { v, drawnEyes } = makeDrawViewer();
      v.rtexRing.push([{}, {}], [{}, {}]);
      v.activeTexSlot = 4;
      v.pairQueue = [130, 115, 100, 80].map((age, slot) => makePair({
        poseSeq: 100 + slot, sampleMs: NOW - age, queuedAtMs: NOW - 15 + slot, slot,
      }));
      const right = IDENT.slice();
      if (moving) right[12] = 0.003;
      v.drawTrackedPair(views, [IDENT, right]);
      const first = moving ? 102 : 100;
      assert.equal(v.eyePresentedPoseSeq[0], first);
      assert.equal(v.eyePresentedPoseSeq[1], first);
      assert.deepEqual(drawnEyes, [0, 1]);
      assert.equal(v.stillBurstDraws, moving ? 0 : 1);
      assert.equal(v.queueAgeShedDrops, moving ? 2 : 0);
      assert.equal(v.pairQueue.length, moving ? 1 : 3);
    });
  });
}

for (const change of ['steady', 'motion', 'epoch', 'expired', 'unlocked']) {
  test('delivery pacing with ' + change, () => withClock(NOW, (advance) => {
    const { v, drawnEyes } = makeDrawViewer();
    v.glReady = true;
    v.pairQueue = [frontPair()];
    v.drawTrackedPair(views);
    v.deliveryPhase.until = () => change === 'unlocked' ? Infinity : 60;
    advance(11);
    const left = IDENT.slice();
    if (change === 'motion') left[12] = 0.003;
    v.pairQueue = [nextPair({
      epoch: change === 'epoch' ? 8 : 7,
      queuedAtMs: change === 'expired' ? NOW - 95 : NOW - 4,
    })];
    v.drawTrackedPair(views, [left, IDENT]);
    const held = change === 'steady';
    assert.equal(v.pacedRepeats, held ? 1 : 0);
    assert.equal(v.submittedPairs, held ? 1 : 2);
    assert.equal(v.pairQueue.length, held ? 1 : 0);
    assert.deepEqual(drawnEyes, [0, 1, 0, 1]);
    if (held) {
      advance(26);
      v.drawTrackedPair(views);
      assert.equal(v.submittedPairs, 2);
      assert.equal(v.pairQueue.length, 0);
    }
    assert.equal(v.drawErrors, 0);
  }));
}

test('delivery pacing spreads a small reserve and drains a full queue immediately', () => {
  // 30 ms after submission, one pending frame can still be held for
  // the 36 ms cap. Three pairs have a 20 ms interval with 60 ms left.
  for (const [pending, elapsed, held] of [[1, 30, true], [1, 36, false],
    [3, 19, true], [3, 20, false], [4, 11, false], [6, 11, false]]) {
    withClock(NOW, (advance) => {
      const { v } = makeDrawViewer();
      v.glReady = true;
      v.rtexRing = Array.from({ length: 7 }, () => [{}, {}]);
      v.pairQueue = [frontPair()];
      v.drawTrackedPair(views);
      advance(elapsed);
      v.deliveryPhase.until = () => 60;
      v.pairQueue = Array.from({ length: pending }, (_, i) => nextPair({
        slot: i + 1, sampleMs: NOW - 105 + i * 11, poseSeq: 101 + i,
      }));
      v.drawTrackedPair(views);
      assert.equal(v.pacedRepeats, Number(held));
      assert.equal(v.pairQueue.length, held ? pending : pending - 1);
      assert.equal(v.eyePresentedPoseSeq[0], held ? 100 : 101);
      assert.equal(v.eyePresentedPoseSeq[0], v.eyePresentedPoseSeq[1]);
      assert.equal(v.drawErrors, 0);
    });
  }
});
