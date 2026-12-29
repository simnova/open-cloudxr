// FixedRing.markSubmit regression tests (OUT-STREAM-01).
//
// After the ring fills (16384 rows = 91.0 s at 90 Hz stereo), push() rejects
// new rows and frames carry no row index, so markSubmit used to scan all
// 16384 rows on every frame for a poseSeq that cannot be stored. The fix
// tracks the highest stored poseSeq in push() and returns early in
// markSubmit when the queried poseSeq exceeds it. The no-scan property is
// proven deterministically by counting numeric buffer reads through a
// Proxy, never by timing.
//
// Row layout (RING_WIDTH=8): [poseSeq,sampleMs,receiptMs,decodeMs,
// submitMs,byteLen,isKey,eye].
import assert from "node:assert/strict";
import test from "node:test";
import { FixedRing, RING_CAP, RING_WIDTH } from "../web/q72-wire.mjs";

function makeRow(poseSeq, eye) {
  return [poseSeq, poseSeq * 10, poseSeq * 10 + 1, poseSeq * 10 + 2, 0, 4096, 0, eye];
}

function pushPair(ring, poseSeq) {
  assert.equal(ring.push(makeRow(poseSeq, 0)), true, `push eye0 seq=${poseSeq}`);
  assert.equal(ring.push(makeRow(poseSeq, 1)), true, `push eye1 seq=${poseSeq}`);
}

function submitAt(ring, rowIdx) {
  return ring.export().rows[rowIdx * RING_WIDTH + 4];
}

// Wrap ring.buf so every numeric-index read is counted. TypedArray methods
// (set/subarray) are bound to the real buffer so push/export still work.
function countBufferReads(ring) {
  let reads = 0;
  const buf = ring.buf;
  ring.buf = new Proxy(buf, {
    get(target, prop) {
      if (typeof prop === "string" && /^(0|[1-9][0-9]*)$/.test(prop)) reads++;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    get reads() {
      return reads;
    },
    reset() {
      reads = 0;
    },
  };
}

test("full default ring: newer poseSeq returns false without scanning, stored row still found by scan", () => {
  const ring = new FixedRing();
  for (let seq = 1; seq <= RING_CAP / 2; seq++) pushPair(ring, seq);
  assert.equal(ring.n, RING_CAP);
  assert.equal(ring.cap, RING_CAP);

  // Frames decoded after the ring filled: push rejects them, they carry no
  // index, and the rejected poseSeq must not become "potentially stored".
  assert.equal(ring.push(makeRow(RING_CAP / 2 + 1, 0)), false);
  assert.equal(ring.push(makeRow(RING_CAP / 2 + 1, 1)), false);

  const counter = countBufferReads(ring);
  const newest = RING_CAP / 2 + 1;
  // Omitted idx (viewer passes undefined when push failed), an explicitly
  // undefined idx, a far-future seq, and an out-of-range idx: the indexed
  // path cannot read anything, and the early exit must skip the scan. A
  // scan of a full ring would read at least one cell per row.
  assert.equal(ring.markSubmit(newest, 0, 9000), false);
  assert.equal(ring.markSubmit(newest, 1, 9001), false);
  assert.equal(ring.markSubmit(newest, 0, 9000, undefined), false);
  assert.equal(ring.markSubmit(999999, 1, 9002, RING_CAP + 100), false);
  assert.equal(counter.reads, 0, "no buffer reads: no scan happened");

  // Control: the counter really observes a scan, and a stored row in the
  // full ring is still found (via scan) when idx points at the wrong row.
  counter.reset();
  assert.equal(ring.markSubmit(RING_CAP / 2, 1, 9100, 0), true);
  assert.ok(counter.reads >= RING_CAP, `expected a full scan, saw ${counter.reads} reads`);
  assert.equal(submitAt(ring, RING_CAP - 1), 9100);
});

test("stored rows are marked with omitted, wrong, negative, and out-of-range idx, including when full", () => {
  const ring = new FixedRing(8);
  pushPair(ring, 10);
  pushPair(ring, 11);

  // Not full yet.
  assert.equal(ring.markSubmit(10, 0, 100), true); // omitted
  assert.equal(ring.markSubmit(11, 1, 111, 0), true); // wrong idx (row 0: seq 10 eye 0)
  assert.equal(ring.markSubmit(11, 0, 112, 999), true); // out of range
  assert.equal(ring.markSubmit(10, 1, 101, -7), true); // negative
  assert.equal(submitAt(ring, 0), 100);
  assert.equal(submitAt(ring, 3), 111);
  assert.equal(submitAt(ring, 2), 112);
  assert.equal(submitAt(ring, 1), 101);

  // Fill the ring, then repeat through the scan fallback.
  pushPair(ring, 12);
  pushPair(ring, 13);
  assert.equal(ring.n, ring.cap);
  assert.equal(ring.markSubmit(12, 0, 120), true); // omitted, full
  assert.equal(ring.markSubmit(13, 1, 131, 1), true); // wrong idx, full
  assert.equal(ring.markSubmit(13, 0, 130, ring.cap), true); // idx == n is out of range, full
  assert.equal(submitAt(ring, 4), 120);
  assert.equal(submitAt(ring, 7), 131);
  assert.equal(submitAt(ring, 6), 130);
});

test("poseSeq restart at a low number (reconnect) still finds rows", () => {
  const ring = new FixedRing(12);
  pushPair(ring, 1);
  assert.equal(ring.markSubmit(1, 0, 100), true);
  assert.equal(ring.markSubmit(1, 1, 101), true);

  // Reconnect on the same ring: poseSeq restarts at 1 and rows are appended
  // again. The scan must skip the already-marked old rows and mark the new
  // duplicates (this only works if low seqs still scan below the old max).
  pushPair(ring, 1);
  assert.equal(ring.markSubmit(1, 0, 200), true);
  assert.equal(ring.markSubmit(1, 1, 201, 999), true);
  assert.equal(submitAt(ring, 0), 100, "old row untouched");
  assert.equal(submitAt(ring, 2), 200, "new duplicate row marked");

  // Distinct low seqs after a high-water mark, then climbing past it with
  // rows that really are pushed (push must raise the tracked maximum).
  pushPair(ring, 100);
  pushPair(ring, 2);
  assert.equal(ring.markSubmit(2, 0, 202), true);
  pushPair(ring, 101);
  assert.equal(ring.markSubmit(101, 1, 301, 0), true);

  // Full again: a rejected newer seq is not stored, a stored low seq is.
  pushPair(ring, 102);
  assert.equal(ring.n, ring.cap);
  assert.equal(ring.push(makeRow(103, 0)), false);
  assert.equal(ring.markSubmit(103, 0, 400), false);
  assert.equal(ring.markSubmit(2, 1, 203), true);
  assert.equal(submitAt(ring, 7), 203);
});

test("already-marked rows are not overwritten; export() and ring size are unchanged", () => {
  const ring = new FixedRing(4);
  pushPair(ring, 7);
  pushPair(ring, 8);
  const cap = ring.cap;
  const bufLen = ring.buf.length;
  const width = ring.width;

  assert.equal(ring.markSubmit(7, 0, 700, 0), true, "indexed fast path");
  assert.equal(submitAt(ring, 0), 700);
  const afterMark = ring.export();

  // Re-marking attempts (indexed, omitted, wrong) must all fail harmlessly.
  assert.equal(ring.markSubmit(7, 0, 999, 0), false);
  assert.equal(ring.markSubmit(7, 0, 999), false);
  assert.equal(ring.markSubmit(7, 0, 999, 2), false);
  // A newer, never-stored seq also changes nothing.
  assert.equal(ring.markSubmit(999, 1, 999), false);

  assert.equal(submitAt(ring, 0), 700);
  assert.deepEqual(ring.export(), afterMark);
  assert.equal(ring.cap, cap);
  assert.equal(ring.buf.length, bufLen);
  assert.equal(ring.width, width);
  assert.equal(ring.n, 4);
  assert.equal(ring.export().rows.length, 4 * width);
});

test("empty ring exports nothing and marks nothing", () => {
  const ring = new FixedRing(4);
  assert.deepEqual(ring.export(), { width: RING_WIDTH, n: 0, rows: [] });
  assert.equal(ring.markSubmit(1, 0, 1), false);
  assert.equal(ring.markSubmit(1, 1, 1, 0), false);
  assert.deepEqual(ring.export(), { width: RING_WIDTH, n: 0, rows: [] });
});

test("non-full ring: poseSeq above every stored row needs no scan, stored row still scans", () => {
  const ring = new FixedRing(4);
  const counter = countBufferReads(ring);
  pushPair(ring, 3);
  counter.reset();

  assert.equal(ring.markSubmit(4, 0, 400), false);
  assert.equal(counter.reads, 0);

  counter.reset();
  assert.equal(ring.markSubmit(3, 1, 301), true);
  assert.ok(counter.reads > 0, "stored row below the max still goes through the scan");
});
