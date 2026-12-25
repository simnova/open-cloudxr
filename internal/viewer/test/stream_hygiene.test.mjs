// stream_hygiene.test.mjs — teardown / worker-message hygiene regressions:
// fire-and-forget stream teardown (ignoreStreamOp) must swallow synchronous
// throws AND async rejections, and the decode worker must ignore messages
// that originate from a different origin than its own.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Q72Viewer } from '../web/q72-viewer.mjs';

function makeViewer() {
  return new Q72Viewer({
    url: 'https://127.0.0.1:4433/q72b',
    certHashHex: '00'.repeat(32),
    mode: 'noxr',
    audioEngine: { start: async () => {}, stop: async () => {} },
  });
}

test('Q72Viewer.stop swallows sync throws and async rejections from stream teardown ops', async () => {
  const v = makeViewer();
  v.uniReader = {
    cancel: () => Promise.reject(new Error('cancel failed')),
    releaseLock: () => { throw new Error('releaseLock threw'); },
  };
  v.dgReader = {
    cancel: () => undefined,
    releaseLock: () => Promise.reject(new Error('dg release failed')),
  };
  v.dgWriter = {
    releaseLock: () => Promise.reject(new Error('writer release failed')),
  };
  // Must resolve cleanly: every ignored stream rejection is handled.
  await v.stop('test');
  assert.equal(v.running, false);
  assert.equal(v.uniReader, null);
  assert.equal(v.dgReader, null);
  assert.equal(v.dgWriter, null);
  // Give microtasks a tick to surface any leaked unhandled rejection.
  await new Promise((resolve) => setImmediate(resolve));
});

test('Q72Viewer._teardownTransportForRebind swallows sync throws and async rejections cleanly', async () => {
  const v = makeViewer();
  let closed = false;
  v.uniReader = {
    cancel: () => Promise.reject(new Error('uni cancel failed')),
    releaseLock: () => { throw new Error('uni release threw'); },
  };
  v.dgReader = {
    cancel: () => Promise.reject(new Error('dg cancel failed')),
    releaseLock: () => { throw new Error('dg release threw'); },
  };
  v.dgWriter = {
    releaseLock: () => Promise.reject(new Error('writer release failed')),
  };
  v.transport = {
    close: () => { closed = true; throw new Error('wt close threw'); },
  };
  v._teardownTransportForRebind();
  assert.equal(closed, true);
  assert.equal(v.uniReader, null);
  assert.equal(v.dgReader, null);
  assert.equal(v.dgWriter, null);
  assert.equal(v.transport, null);
  await new Promise((resolve) => setImmediate(resolve));
});

test('Q72Viewer._watchTransportClosed handles replaced close and normal reconnect scheduling', async () => {
  const v = makeViewer();
  v.running = true;
  v._stopping = false;
  v._starting = false;
  let stoppedReason = null;
  v.stop = async (reason) => { stoppedReason = reason; };
  const replaced = { closed: Promise.resolve({ closeCode: 1, reason: 'replaced by newer client' }) };
  v._watchTransportClosed(replaced, v._transportGen);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(v._replacedFatal, true);
  assert.equal(stoppedReason, 'replaced');

  const v2 = makeViewer();
  v2.running = true;
  v2._stopping = false;
  v2._starting = false;
  let rebindCalled = false;
  v2._rebindTransport = async () => { rebindCalled = true; };
  v2._onTransportClosed(v2._transportGen, { closeCode: 0, reason: 'network drop' });
  assert.ok(v2._reconnectTimer !== null);
  clearTimeout(v2._reconnectTimer);
  v2._reconnectTimer = null;
  assert.equal(rebindCalled, false);
});

test('decode worker ignores messages from a different origin and handles same/missing origin', async () => {
  const listeners = [];
  const posted = [];
  const prevSelf = globalThis.self;
  const fakeSelf = {
    location: { origin: 'https://viewer.example' },
    performance: { now: () => 100, timeOrigin: 50 },
    addEventListener(type, fn) {
      if (type === 'message') listeners.push(fn);
    },
    postMessage(msg) {
      posted.push(msg);
    },
  };
  globalThis.self = fakeSelf;
  try {
    const modPath = `../web/q72-decode-worker.mjs?origin-guard=${Date.now()}-${Math.random()}`;
    await import(modPath);
    assert.equal(listeners.length, 1, 'worker global registers one message listener');

    // Cross-origin message is ignored completely (no engine reaction).
    listeners[0]({ origin: 'https://evil.example', data: { type: 'init', mainTimeOrigin: 0 } });
    assert.equal(posted.length, 0);

    // Same-origin message is processed normally.
    listeners[0]({ origin: 'https://viewer.example', data: { type: 'init', mainTimeOrigin: 0 } });
    assert.equal(posted.length, 1);
    assert.equal(posted[0].type, 'ready');

    // Synthetic messages without an origin (or without location.origin) pass.
    listeners[0]({ data: { type: 'need-key' } });
    assert.equal(posted[posted.length - 1].type, 'needkey');

    fakeSelf.location = {};
    listeners[0]({ origin: 'https://anything.example', data: { type: 'need-key' } });
    assert.equal(posted[posted.length - 1].type, 'needkey');
  } finally {
    globalThis.self = prevSelf;
  }
});
