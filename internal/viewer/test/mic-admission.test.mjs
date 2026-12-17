// mic-admission.test.mjs — bounded in-order mic admission (voice must not shrink).
// Locks down: mic writes directly to dgWriter EVEN when desiredSize<=0
// (adjacent 10 ms frames preserved), capped at MIC_INFLIGHT_CAP pending
// writes via a sync counter (no await/timers/backlog), pose latest-only
// policy preserved, mic submitted/drop counters in metrics, teardown-safe.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Q72Viewer, MIC_INFLIGHT_CAP } from '../web/q72-viewer.mjs';

function makeViewer(opts = {}) {
  return new Q72Viewer({
    url: 'https://127.0.0.1:4433/q72b',
    certHashHex: '00'.repeat(32),
    mode: 'noxr',
    audioEngine: { start: async () => {}, stop: async () => {}, summary: () => null },
    ...opts,
  });
}

function dgByte(fill) {
  return new Uint8Array([fill]);
}

function immediateWriter() {
  return {
    desiredSize: 0,
    writes: [],
    write(dg) { this.writes.push(dg); return Promise.resolve(); },
    releaseLock() {},
  };
}

function pendingWriter() {
  return {
    desiredSize: 0,
    writes: [],
    write(dg) { this.writes.push(dg); return new Promise(() => {}); },
    releaseLock() {},
  };
}

function controllableWriter() {
  const w = {
    desiredSize: 0,
    writes: [],
    resolvers: [],
    rejecters: [],
    write(dg) {
      this.writes.push(dg);
      return new Promise((res, rej) => { w.resolvers.push(res); w.rejecters.push(rej); });
    },
    releaseLock() {},
  };
  return w;
}

const tick = async (n = 5) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

test('mic admits under backpressure in order; pose latest-only still drops', () => {
  const v = makeViewer();
  const w = immediateWriter();
  w.desiredSize = 0; // saturated: pose must drop, mic must not
  v.dgWriter = w;
  const pkts = [dgByte(1), dgByte(2), dgByte(3)];
  for (const p of pkts) {
    const r = v.sendMic(p);
    assert.equal(r, true);
    assert.ok(!(r instanceof Promise), 'sendMic is sync fire-and-forget');
  }
  assert.equal(w.writes.length, 3);
  assert.deepEqual(w.writes.map((b) => b[0]), [1, 2, 3]);
  // Pose policy untouched: latest-only drop on desiredSize<=0.
  assert.equal(v.sendLatest(dgByte(9)), false);
  assert.equal(w.writes.length, 3, 'pose drop must not append');
  assert.equal(v.micSent, 3);
  assert.equal(v.micDropped, 0);
});

test('mic caps pending writes at MIC_INFLIGHT_CAP with local drop, no backlog', () => {
  assert.equal(MIC_INFLIGHT_CAP, 10);
  const v = makeViewer();
  v.dgWriter = pendingWriter(); // never settles: inflight grows synchronously
  for (let i = 0; i < MIC_INFLIGHT_CAP; i++) {
    assert.equal(v.sendMic(dgByte(i)), true);
  }
  assert.equal(v._micInflight, MIC_INFLIGHT_CAP);
  assert.equal(v.micSent, MIC_INFLIGHT_CAP);
  // 11th is a local drop: sync false, no write, no growth.
  assert.equal(v.sendMic(dgByte(99)), false);
  assert.equal(v.micDropped, 1);
  assert.equal(v.micSent, MIC_INFLIGHT_CAP);
  assert.equal(v.dgWriter.writes.length, MIC_INFLIGHT_CAP);
  assert.equal(v._micInflight, MIC_INFLIGHT_CAP, 'no unbounded backlog');
});

test('async reject releases the slot without counting a drop', async () => {
  const v = makeViewer();
  v.dgWriter = {
    desiredSize: 0,
    writes: [],
    write(dg) { this.writes.push(dg); return Promise.reject(new Error('boom')); },
    releaseLock() {},
  };
  assert.equal(v.sendMic(dgByte(7)), true);
  assert.equal(v.micSent, 1);
  assert.equal(v._micInflight, 1);
  await tick();
  assert.equal(v._micInflight, 0, 'rejection releases the pending slot');
  assert.equal(v.micSent, 1, 'submitted stays counted');
  assert.equal(v.micDropped, 0, 'async reject is not a local drop');
  assert.equal(v.micRejected, 1);
  // Slot reusable after reject.
  assert.equal(v.sendMic(dgByte(8)), true);
  assert.equal(v.micSent, 2);
});

test('sync write throw counts a local drop, never throws', () => {
  const v = makeViewer();
  v.dgWriter = {
    desiredSize: 5,
    write() { throw new Error('closed'); },
  };
  assert.equal(v.sendMic(dgByte(1)), false);
  assert.equal(v.micDropped, 1);
  assert.equal(v.micSent, 0);
  assert.equal(v._micInflight, 0);
});

test('teardown resets inflight and ignores stale settles (generation-safe)', async () => {
  const v = makeViewer();
  const w = controllableWriter();
  v.dgWriter = w;
  assert.equal(v.sendMic(dgByte(1)), true);
  assert.equal(v._micInflight, 1);
  const epochBefore = v._micEpoch;
  v._teardownTransportForRebind();
  assert.equal(v._micInflight, 0);
  assert.ok(v._micEpoch !== epochBefore, 'epoch bumped');
  assert.equal(v.dgWriter, null);
  // Stale settle from the old transport must not corrupt the new run.
  w.resolvers[0]();
  await tick();
  assert.equal(v._micInflight, 0);
  // New transport starts clean and admits again.
  v.dgWriter = immediateWriter();
  assert.equal(v.sendMic(dgByte(2)), true);
  assert.equal(v.micSent, 2, 'cumulative submitted preserved across rebind');
  await tick();
  assert.equal(v._micInflight, 0);
});

test('stop-equivalent reset ignores stale settles', async () => {
  const v = makeViewer();
  const w = controllableWriter();
  v.dgWriter = w;
  v.sendMic(dgByte(1));
  assert.equal(v._micInflight, 1);
  v._resetMicInflight();
  assert.equal(v._micInflight, 0);
  w.rejecters[0](new Error('late'));
  await tick();
  assert.equal(v._micInflight, 0, 'stale reject after reset is ignored, never negative');
});

test('fallback ephemeral writer admits; no transport drops locally', async () => {
  const v = makeViewer();
  v.dgWriter = null;
  let released = 0;
  const fw = {
    writes: [],
    write(dg) { this.writes.push(dg); return Promise.resolve(); },
    releaseLock() { released++; },
  };
  v.transport = { datagrams: { writable: { getWriter: () => fw } } };
  assert.equal(v.sendMic(dgByte(42)), true);
  assert.equal(fw.writes.length, 1);
  await tick();
  assert.equal(released, 1);
  assert.equal(v.micSent, 1);
  // No cached writer and no transport at all: local drop.
  v.dgWriter = null;
  v.transport = null;
  assert.equal(v.sendMic(dgByte(43)), false);
  assert.equal(v.micDropped, 1);
  assert.equal(v.micSent, 1);
});

test('fallback honors the same in-flight cap', () => {
  const v = makeViewer();
  v.dgWriter = null;
  v.transport = {
    datagrams: {
      writable: {
        getWriter: () => ({ write() { return new Promise(() => {}); }, releaseLock() {} }),
      },
    },
  };
  for (let i = 0; i < MIC_INFLIGHT_CAP; i++) assert.equal(v.sendMic(dgByte(i)), true);
  assert.equal(v.sendMic(dgByte(99)), false);
  assert.equal(v.micDropped, 1);
});

test('metrics expose mic submitted/drop counters; unrelated traffic never counts', async () => {
  const v = makeViewer();
  v.dgWriter = immediateWriter();
  v.sendMic(dgByte(1));
  v.sendMic(dgByte(2));
  await tick();
  const m = v.metricsSummary();
  assert.equal(m.micSent, 2);
  assert.equal(m.micRejected, 0);
  assert.equal(m.micDropped, 0);
  assert.equal(typeof m.micInflight, 'number');
  // Pose/rtt admission paths must not touch mic counters.
  v.sendLatest(dgByte(3));
  v.rttSent++;
  const m2 = v.metricsSummary();
  assert.equal(m2.micSent, 2);
  assert.equal(m2.micDropped, 0);
});

test('audio onMicPacket routes through bounded mic admission, not latest-only', () => {
  const v = makeViewer();
  const w = immediateWriter();
  w.desiredSize = 0;
  v.dgWriter = w;
  assert.equal(typeof v.audio.onMicPacket, 'function');
  v.audio.onMicPacket(dgByte(11));
  v.audio.onMicPacket(dgByte(12));
  assert.equal(w.writes.length, 2, 'backpressured mic frames are preserved in order');
  assert.deepEqual(w.writes.map((b) => b[0]), [11, 12]);
  assert.equal(v.micSent, 2);
});

test('temporary stream lock never blocks the next packet while writes drain', async () => {
  const v = makeViewer();
  const received = [];
  let drain;
  const held = new Promise(resolve => { drain = resolve; });
  const writable = new WritableStream({
    async write(bytes) { received.push(bytes[0]); await held; },
  });
  v.dgWriter = null;
  v.transport = {datagrams: {writable}};
  for (let n = 0; n < MIC_INFLIGHT_CAP; n++) {
    assert.equal(v.sendMic(dgByte(n)), true);
    assert.equal(writable.locked, false);
  }
  assert.equal(v.sendMic(dgByte(11)), false);
  drain();
  await writable.close();
  await tick();
  assert.deepEqual(received, Array.from({length: MIC_INFLIGHT_CAP}, (_, n) => n));
  assert.equal(v._micInflight, 0);
  assert.equal(v.micRejected, 0);
});
