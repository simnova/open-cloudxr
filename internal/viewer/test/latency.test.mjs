import test from 'node:test';
import assert from 'node:assert/strict';
import { findAdb, joinHops, summarize, formatTable } from '../../../tools/latency/latency.mjs';

const host = (poseSeq, sampleMs) => ({
  poseSeq, sampleMs, poseRx: 1000, prep: 1001, pageWait: 2, pageRender: 3, pageEncode: [20, 25], pageQueue: 0,
  encRx: [1030, 1032], sendStart: [1030, 1032], sendDone: [1031, 1034], bytes: [10, 20], key: false,
});
const ring = (width, rows) => ({ width, n: rows.length, rows: rows.flat() });

test('the steps of a pair add up to its total', () => {
  // Headset clock: sampled at 500, received at 545 and 547, decoded 555, uploaded 557, drawn 560.
  const viewer = {
    ...ring(8, [[7, 500, 545, 0, 0, 0, 0, 0], [7, 500, 547, 0, 0, 0, 0, 1]]),
    submits: ring(9, [[7, 1, 500, 545, 555, 560, 557, 2, 1], [8, 1, 514, 0, 0, 574, 0, 1, 0]]),
  };
  const pairs = joinHops([host(7, 500), { ...host(8, 514), sendDone: [0, 0] }], viewer);
  assert.equal(pairs.length, 1, 'a pair the host did not finish sending is left out');
  const p = pairs[0];
  assert.equal(p.network, 13, '47 ms from pose to later eye, minus 34 ms on the host');
  assert.equal(p.decode, 8);
  assert.equal(p.drawWait, 3);
  assert.equal(p.total, 60);
  const steps = ['poseWait', 'pageWait', 'pageRender', 'pageEncode', 'hostTransfer', 'send', 'network', 'decode', 'upload', 'drawWait'];
  assert.equal(steps.reduce((a, k) => a + p[k], 0), p.total);
});

test('gaps are counted and charged to the pair that ended them', () => {
  const draws = [0, 14, 28, 90, 104].map((t, i) => [i + 1, 1, 500 + i, 545, 555, 600 + t, 557, 1, 0]);
  const viewer = { ...ring(8, []), submits: ring(9, draws) };
  const s = summarize(joinHops(draws.map((d) => host(d[0], d[2])), viewer));
  assert.equal(s.gapsOver50, 1);
  assert.equal(s.steps.find((r) => r.key === 'total').slow, 690 - 503);
  assert.match(formatTable(s), /gaps over 50 ms: 1/);
});

test("adb comes from the SDK or an absolute PATH entry, never the current folder", () => {
  const has = (...files) => (f) => files.includes(f);
  assert.equal(findAdb({ ANDROID_HOME: "/sdk", PATH: "/bin" }, has("/sdk/platform-tools/adb", "/bin/adb")), "/sdk/platform-tools/adb");
  assert.equal(findAdb({ PATH: ".::bin:/opt/bin" }, has("adb", "bin/adb", "/opt/bin/adb")), "/opt/bin/adb");
  assert.throws(() => findAdb({ PATH: "." }, has("adb")), /not installed/);
});
