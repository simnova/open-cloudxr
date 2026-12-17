// burst-retain.test.mjs — XR retainPair with four texture slots total:
// one active slot plus three pending pre-uploads. Overflow evicts the
// oldest pending pair and reuses its slot. Successful pairs queue fresh
// lightweight metadata (no VideoFrames) and close both frames exactly
// once; failed uploads also close both frames exactly once and queue no
// metadata for the failed pair. Mock GL + fake pairs only; no XR/browser.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Q72Viewer } from '../web/q72-viewer.mjs';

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

function makeMockGl() {
  const calls = [];
  const failFrames = new Set();
  const rec = (name) => (...args) => { calls.push({ name, args }); };
  const tex = (name) => (...args) => {
    calls.push({ name, args });
    if (failFrames.has(args[args.length - 1])) throw new Error(`mock ${name} failure`);
  };
  const gl = {
    TEXTURE_2D: 'TEXTURE_2D', RGBA: 'RGBA', UNSIGNED_BYTE: 'UNSIGNED_BYTE',
    SRGB8_ALPHA8: 'SRGB8_ALPHA8', NO_ERROR: 0,
    bindTexture: rec('bindTexture'),
    texImage2D: tex('texImage2D'),
    texSubImage2D: tex('texSubImage2D'),
    getError: rec('getError'),
  };
  return { gl, calls, failFrames };
}

function makeViewer(activeTexSlot = 0, slots = 4) {
  const { gl, calls, failFrames } = makeMockGl();
  const v = new Q72Viewer({
    url: 'https://127.0.0.1:4433/q72b',
    certHashHex: '00'.repeat(32),
    mode: 'xr',
    audioEngine: { start: async () => {}, stop: async () => {}, summary: () => null },
  });
  // Texture sentinels carry their slot/eye so bindTexture calls identify
  // the target slot unambiguously.
  const rtexRing = Array.from({ length: slots }, (_, slot) =>
    [0, 1].map((eye) => ({ slot, eye })));
  v.gl = gl;
  v.glReady = true;
  v.rtexRing = rtexRing;
  v.activeTexSlot = activeTexSlot;
  v.rtex = rtexRing[activeTexSlot];
  v.texAllocatedRing = Array.from({ length: slots }, () => [[0, 0], [0, 0]]);
  v.texTopDownRing = Array.from({ length: slots }, () => [false, false]);
  v.texAllocated = v.texAllocatedRing[activeTexSlot];
  v.texTopDown = v.texTopDownRing[activeTexSlot];
  v.pairQueue = [];
  return { v, calls, failFrames, rtexRing };
}

function makeFrame(seq, eye) {
  const side = eye ? 'R' : 'L';
  return {
    displayWidth: 320,
    displayHeight: 240,
    _sampleMs: 8000 + seq * 10 + eye,
    _recvMs: 7000 + seq * 10 + eye,
    _ringIdx: seq * 2 + eye,
    _capC2W: { seq, side, kind: 'c2w' },
    _capProj: { seq, side, kind: 'proj' },
    _topDown: eye === 0 ? seq % 2 === 0 : seq % 2 === 1,
    closes: 0,
    close() { this.closes++; },
  };
}

function makePair(poseSeq) {
  return {
    L: makeFrame(poseSeq, 0),
    R: makeFrame(poseSeq, 1),
    poseSeq,
    epoch: 1000 + poseSeq,
  };
}

const boundSlotEye = (calls) => calls
  .filter((c) => c.name === 'bindTexture')
  .map((c) => [c.args[1].slot, c.args[1].eye]);
const texFrames = (calls) => calls
  .filter((c) => c.name === 'texImage2D' || c.name === 'texSubImage2D')
  .map((c) => c.args[c.args.length - 1]);
const queueSlots = (v) => v.pairQueue.map((p) => [p.poseSeq, p.preUploadedSlot]);

function assertMeta(meta, pair, slot, queuedAtMs) {
  assert.equal(meta.preUploadedSlot, slot);
  assert.equal(meta.poseSeq, pair.poseSeq);
  assert.equal(meta.epoch, pair.epoch);
  assert.equal(meta.sampleMs, pair.L._sampleMs);
  assert.equal(meta.recvMs, pair.L._recvMs);
  assert.equal(meta.ringIdxL, pair.L._ringIdx);
  assert.equal(meta.ringIdxR, pair.R._ringIdx);
  assert.equal(meta.capC2W_L, pair.L._capC2W);
  assert.equal(meta.capProj_L, pair.L._capProj);
  assert.equal(meta.capC2W_R, pair.R._capC2W);
  assert.equal(meta.capProj_R, pair.R._capProj);
  assert.equal(meta.topDownL, pair.L._topDown);
  assert.equal(meta.topDownR, pair.R._topDown);
  assert.equal(meta.queuedAtMs, queuedAtMs);
  assert.ok(!meta.L && !meta.R, 'queued metadata retains no VideoFrames');
}

function assertClosedOnce(pair) {
  assert.equal(pair.L.closes, 1, 'L closed exactly once');
  assert.equal(pair.R.closes, 1, 'R closed exactly once');
}

function assertActiveUntouched(v, rtexRing, active) {
  assert.equal(v.activeTexSlot, active);
  assert.equal(v.rtex, rtexRing[active]);
  assert.deepEqual(v.texAllocatedRing[active], [[0, 0], [0, 0]]);
  assert.deepEqual(v.texTopDownRing[active], [false, false]);
}

test('three pending pairs upload to non-active slots 1,2,3 in order with fresh metadata', () => {
  withClock(10_000, (advance) => {
    const { v, calls, rtexRing } = makeViewer(0);
    const pairs = [11, 12, 13].map(makePair);
    pairs.forEach((pair, i) => {
      v.retainPair(10_000 + i * 5, pair);
      advance(5);
    });

    assert.deepEqual(boundSlotEye(calls),
      [[1, 0], [1, 1], [2, 0], [2, 1], [3, 0], [3, 1]],
    'L then R into slots 1, 2, 3; slot 3 is valid');
    assert.deepEqual(texFrames(calls), pairs.flatMap((p) => [p.L, p.R]));
    assert.deepEqual(queueSlots(v), [[11, 1], [12, 2], [13, 3]]);
    pairs.forEach((pair, i) => {
      assertMeta(v.pairQueue[i], pair, i + 1, 10_000 + i * 5);
      assert.deepEqual(v.texTopDownRing[i + 1], [pair.L._topDown, pair.R._topDown]);
      assertClosedOnce(pair);
    });
    assert.equal(v.pairedCount, 3);
    assertActiveUntouched(v, rtexRing, 0);
  });
});

test('active slot 3: pending pairs upload to slots 0,1,2 and never overwrite slot 3', () => {
  withClock(10_000, (advance) => {
    const { v, calls, rtexRing } = makeViewer(3);
    const pairs = [15, 16, 17].map(makePair);
    pairs.forEach((pair, i) => {
      v.retainPair(10_000 + i * 5, pair);
      advance(5);
    });

    assert.deepEqual(boundSlotEye(calls),
      [[0, 0], [0, 1], [1, 0], [1, 1], [2, 0], [2, 1]]);
    assert.deepEqual(texFrames(calls), pairs.flatMap((p) => [p.L, p.R]));
    assert.deepEqual(queueSlots(v), [[15, 0], [16, 1], [17, 2]]);
    pairs.forEach((pair, i) => {
      assertMeta(v.pairQueue[i], pair, i, 10_000 + i * 5);
      assertClosedOnce(pair);
    });
    assertActiveUntouched(v, rtexRing, 3);
  });
});

test('overflow evicts oldest pending FIFO and reuses its slot; evicted metadata is gone', () => {
  withClock(10_000, (advance) => {
    const { v, calls, rtexRing } = makeViewer(0);
    const pairs = [21, 22, 23, 24, 25].map(makePair);
    const retain = (pair, now) => { v.retainPair(now, pair); advance(5); };

    retain(pairs[0], 10_000);
    retain(pairs[1], 10_005);
    retain(pairs[2], 10_010);
    const [meta21, meta22] = v.pairQueue;

    retain(pairs[3], 10_015); // full (3 pending): evict 21, reuse slot 1
    assert.deepEqual(queueSlots(v), [[22, 2], [23, 3], [24, 1]]);
    assert.ok(!v.pairQueue.includes(meta21), 'evicted metadata must not linger');
    assertMeta(v.pairQueue[2], pairs[3], 1, 10_015); // fresh fields, not stale 21 fields in reused slot 1
    assertClosedOnce(pairs[0]); // eviction does not re-close the original frames

    retain(pairs[4], 10_020); // evict 22, reuse slot 2
    assert.deepEqual(queueSlots(v), [[23, 3], [24, 1], [25, 2]]);
    assert.ok(!v.pairQueue.includes(meta21) && !v.pairQueue.includes(meta22));
    assertMeta(v.pairQueue[2], pairs[4], 2, 10_020);
    assert.equal(new Set(v.pairQueue.map((p) => p.preUploadedSlot)).size, 3, 'no duplicate queued slots');

    assert.deepEqual(boundSlotEye(calls).filter((_, i) => i % 2 === 0).map(([s]) => s),
      [1, 2, 3, 1, 2], 'upload slot sequence including oldest-slot reuse');
    pairs.forEach(assertClosedOnce);
    assertActiveUntouched(v, rtexRing, 0);
  });
});

test('upload failure on either eye closes both frames once, queues nothing, and frees the attempted slot', () => {
  for (const failEye of [0, 1]) {
    const label = failEye === 0 ? 'eye0 failure' : 'eye1 failure';
    withClock(10_000, (advance) => {
      const { v, calls, failFrames, rtexRing } = makeViewer(0);
      const good = makePair(31);
      v.retainPair(10_000, good);
      advance(5);
      const metaGood = v.pairQueue[0];

      const bad = makePair(32);
      failFrames.add(failEye === 0 ? bad.L : bad.R);
      const beforeBad = calls.length;
      v.retainPair(10_005, bad);
      advance(5);

      assert.equal(v.pairQueue.length, 1, label);
      assert.equal(v.pairQueue[0], metaGood, `${label}: prior metadata untouched`);
      assert.deepEqual(queueSlots(v), [[31, 1]], label);
      assertClosedOnce(bad);
      assert.deepEqual(boundSlotEye(calls.slice(beforeBad)),
        failEye === 0 ? [[2, 0]] : [[2, 0], [2, 1]], label);
      assertActiveUntouched(v, rtexRing, 0);

      const next = makePair(33);
      const beforeNext = calls.length;
      v.retainPair(10_010, next);
      assert.deepEqual(boundSlotEye(calls.slice(beforeNext)), [[2, 0], [2, 1]],
        `${label}: next pair reuses the freed slot`);
      assert.deepEqual(queueSlots(v), [[31, 1], [33, 2]], label);
      assertMeta(v.pairQueue[1], next, 2, 10_010);
      assertClosedOnce(good);
      assertClosedOnce(next);
    });
  }
});

test('failure at full queue leaves no failed/stale metadata; next success reuses oldest slot within bound', () => {
  withClock(10_000, (advance) => {
    const { v, calls, failFrames, rtexRing } = makeViewer(0);
    const fill = [41, 42, 43].map(makePair);
    fill.forEach((pair, i) => { v.retainPair(10_000 + i * 5, pair); advance(5); });
    const metas = [...v.pairQueue];

    const bad = makePair(44);
    failFrames.add(bad.R);
    const beforeBad = calls.length;
    v.retainPair(10_015, bad);
    advance(5);

    assertClosedOnce(bad);
    assert.ok(boundSlotEye(calls.slice(beforeBad)).every(([slot]) => slot !== 0),
      'failed upload never targets the active slot');
    assert.ok(v.pairQueue.every((m) => metas.includes(m)),
      'only pre-existing pending metadata may survive a failed upload');
    assert.ok(!v.pairQueue.some((m) => m.poseSeq === 44), 'no metadata for the failed pair');
    assert.ok(v.pairQueue.length >= 2 && v.pairQueue.length <= 3);
    assert.equal(new Set(v.pairQueue.map((m) => m.preUploadedSlot)).size, v.pairQueue.length,
      'surviving queue slots stay unique');
    assertActiveUntouched(v, rtexRing, 0);

    const good = makePair(45);
    const beforeGood = calls.length;
    v.retainPair(10_020, good);
    assert.deepEqual(boundSlotEye(calls.slice(beforeGood)), [[1, 0], [1, 1]],
      'next success reuses the oldest pending slot');
    assert.deepEqual(queueSlots(v), [[42, 2], [43, 3], [45, 1]]);
    assert.ok(!v.pairQueue.includes(metas[0]), 'oldest metadata evicted, not stale in reused slot 1');
    assertMeta(v.pairQueue[2], good, 1, 10_020);
    assertClosedOnce(good);
    assertActiveUntouched(v, rtexRing, 0);
  });
});

test('six pending uploads protect each possible active slot during wraparound', () => {
  withClock(10_000, () => {
    for (let active = 0; active < 7; active++) {
      const { v, rtexRing, calls } = makeViewer(active, 7);
      for (let seq = 1; seq <= 13; seq++) {
        const pair = makePair(seq);
        v.retainPair(10_000, pair);
        assertClosedOnce(pair);
      }
      assert.equal(v.queueOverflowDrops, 7);
      assert.deepEqual(queueSlots(v).map(([seq]) => seq), [8, 9, 10, 11, 12, 13]);
      assert.equal(new Set(queueSlots(v).map(([, slot]) => slot)).size, 6);
      assert.ok(boundSlotEye(calls).every(([slot]) => slot !== active));
      assertActiveUntouched(v, rtexRing, active);
    }
  });
});
