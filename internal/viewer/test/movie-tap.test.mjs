// movie-tap.test.mjs — optional host-only __ocxrMovieTap(buf, renderMs) hook
// and __ocxrMovieKeyframe() IDR request in webxr_shim.js.
// The tap receives the exact type-2 ArrayBuffer already passed to ws.send,
// with renderMs = performance.now() captured once per stereo pair at encode
// time in captureAndEncodeStereo (shared by both eyes, never the artificial
// 11111-step encoder timestamp, never the encoder-output arrival time).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const shimPath = path.resolve(here, '../../urlbridge/webxr_shim.js');
const shimSrc = fs.readFileSync(shimPath, 'utf8');
const realSetTimeout = globalThis.setTimeout;
const flush = () => new Promise((r) => realSetTimeout(r, 0));

// ---- Browser stubs ---------------------------------------------------------
class FakeCanvas {
  constructor() { this.width = 0; this.height = 0; this.style = {}; }
  getContext(kind) {
    if (kind === '2d') return { drawImage() {}, imageSmoothingEnabled: true, imageSmoothingQuality: 'low' };
    return null;
  }
}
class FakeWebSocket {
  static OPEN = 1;
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.OPEN;
    this.bufferedAmount = 0;
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }
  send(d) { this.sent.push(d); }
  close() { this.readyState = 3; }
  deliver(d) { this.onmessage?.({ data: d }); }
  static latest() { return FakeWebSocket.instances[FakeWebSocket.instances.length - 1]; }
}
class FakePoint {
  constructor(x = 0, y = 0, z = 0, w = 1) { Object.assign(this, { x, y, z, w }); }
}
class FakeMessageChannel {
  constructor() {
    const port1 = { onmessage: null };
    this.port1 = port1;
    this.port2 = { postMessage: () => realSetTimeout(() => port1.onmessage?.(), 0) };
  }
}
class FakeVideoEncoder {
  static instances = [];
  static calls = [];
  constructor({ output }) {
    this._output = output;
    this.encodeQueueSize = 0;
    this.state = 'configured';
    this.eye = FakeVideoEncoder.instances.length;
    FakeVideoEncoder.instances.push(this);
  }
  configure() { this.state = 'configured'; }
  encode(frame, opts) {
    FakeVideoEncoder.calls.push({ eye: this.eye, timestamp: frame.timestamp, keyFrame: !!opts?.keyFrame });
  }
  close() { this.state = 'closed'; }
}
class FakeVideoFrame {
  constructor(_src, init) { this.timestamp = init.timestamp; }
  close() {}
}
class FakeChunk {
  constructor(type, timestamp) { this.type = type; this.timestamp = timestamp; this.byteLength = 4; }
  copyTo(dest) { dest.set(new Uint8Array([0xca, 0xfe, 0xba, 0xbe])); }
}

globalThis.window = globalThis;
globalThis.HTMLCanvasElement = FakeCanvas;
globalThis.DOMPointReadOnly = FakePoint;
globalThis.VideoEncoder = FakeVideoEncoder;
globalThis.VideoFrame = FakeVideoFrame;
globalThis.location = { search: '' };
Object.defineProperty(globalThis, 'navigator', {
  value: { mediaDevices: { async getUserMedia() { throw new Error('unused'); } } },
  configurable: true, writable: true,
});
Object.defineProperty(globalThis, 'WebSocket', { value: FakeWebSocket, configurable: true, writable: true });
Object.defineProperty(globalThis, 'MessageChannel', { value: FakeMessageChannel, configurable: true, writable: true });
globalThis.document = { addEventListener() {}, createElement: () => new FakeCanvas() };
window.__OPENCLOUDXR_BRIDGE_CFG = { wsUrl: 'ws://test.local/api/url-bridge' };
new Function(shimSrc)();

// ---- Helpers ---------------------------------------------------------------
let session = null;
let sock = null;
let pairSeq = 0;
async function ensureSession() {
  if (session) return;
  session = await navigator.xr.requestSession('immersive-vr');
  sock = FakeWebSocket.latest();
  // Fake stereo GL canvas at full EYE_W*2 x EYE_H so the encode path runs.
  new window.XRWebGLLayer(session, { canvas: { width: 1792 * 2, height: 1792 } });
}
function poseMsg(pairID) {
  const buf = new ArrayBuffer(280);
  const dv = new DataView(buf);
  dv.setUint8(0, 0x01);
  dv.setBigUint64(8, BigInt(pairID), true);
  dv.setUint32(16, pairID, true);
  return buf;
}
// Runs one rendered+encoded stereo pair; returns the recorded encode calls.
// Encoder outputs are flushed separately via flushOutputs (async arrival).
async function driveFrame() {
  await ensureSession();
  FakeVideoEncoder.calls.length = 0;
  session.requestAnimationFrame(() => {});
  sock.deliver(poseMsg(++pairSeq));
  for (let i = 0; i < 50 && FakeVideoEncoder.calls.length < 2; i++) await flush();
  assert.equal(FakeVideoEncoder.calls.length, 2, 'both eyes must encode');
  return [...FakeVideoEncoder.calls];
}
function flushOutputs(calls) {
  for (const call of calls) {
    const enc = FakeVideoEncoder.instances[call.eye];
    enc._output(new FakeChunk(call.keyFrame ? 'key' : 'delta', call.timestamp), undefined);
  }
}
const type2Sent = () => sock.sent.filter((b) => new Uint8Array(b)[0] === 2);
const eyesOf = (bufs) => bufs.map((b) => new Uint8Array(b)[1]);

// ---- Tests -----------------------------------------------------------------
test('absent tap: type-2 frames still sent to both eyes, no throw', async () => {
  await ensureSession();
  delete window.__ocxrMovieTap;
  sock.sent.length = 0;
  flushOutputs(await driveFrame());
  const sent = type2Sent();
  assert.equal(sent.length, 2);
  assert.deepEqual(eyesOf(sent), [0, 1]);
});

test('tap fires after ws.send with the same buffer and shared encode-time renderMs', async () => {
  await ensureSession();
  const taps = [];
  window.__ocxrMovieTap = (buf, renderMs) => {
    taps.push({ buf, renderMs, alreadySent: sock.sent.includes(buf) });
  };
  const realPerformance = globalThis.performance;
  let fakeNow = 424242.25;
  globalThis.performance = { now: () => fakeNow };
  try {
    const calls = await driveFrame(); // encodes while fakeNow == 424242.25
    fakeNow = 555555.5; // encoder output "arrives" much later
    flushOutputs(calls);
  } finally {
    globalThis.performance = realPerformance;
    delete window.__ocxrMovieTap;
  }
  assert.equal(taps.length, 2);
  assert.ok(taps.every((t) => t.alreadySent), 'tap must run after ws.send(buf)');
  assert.ok(taps.every((t) => sock.sent.includes(t.buf)), 'tap buf must be the sent ArrayBuffer');
  assert.ok(taps.every((t) => new Uint8Array(t.buf)[0] === 2), 'type-2 message');
  assert.deepEqual(eyesOf(taps.map((t) => t.buf)), [0, 1]);
  assert.notEqual(taps[0].buf, taps[1].buf);
  // Encode-time capture, shared by both eyes: not artificial ts, not arrival.
  assert.ok(taps.every((t) => t.renderMs === 424242.25), `renderMs=${taps.map((t) => t.renderMs)}`);
});

test('throwing tap does not break streaming', async () => {
  await ensureSession();
  window.__ocxrMovieTap = () => { throw new Error('tap boom'); };
  try {
    const before = window.__opencloudxrBridgeStats();
    sock.sent.length = 0;
    const calls = await driveFrame();
    assert.doesNotThrow(() => flushOutputs(calls));
    assert.equal(type2Sent().length, 2);
    const after = window.__opencloudxrBridgeStats();
    assert.equal(after.encodedL, before.encodedL + 1);
    assert.equal(after.encodedR, before.encodedR + 1);
  } finally {
    delete window.__ocxrMovieTap;
  }
});

test('__ocxrMovieKeyframe forces exactly one IDR pair, cadence otherwise unchanged', async () => {
  await ensureSession();
  assert.equal(typeof window.__ocxrMovieKeyframe, 'function');
  flushOutputs(await driveFrame()); // warm-up: consume any initial pendingKey
  const baseline = await driveFrame();
  assert.deepEqual(baseline.map((c) => c.keyFrame), [false, false]);
  flushOutputs(baseline);

  window.__ocxrMovieKeyframe();
  const keyed = await driveFrame();
  assert.deepEqual(keyed.map((c) => c.keyFrame), [true, true], 'both eyes IDR');
  flushOutputs(keyed);

  const after = await driveFrame();
  assert.deepEqual(after.map((c) => c.keyFrame), [false, false], 'no repeated IDR');
  flushOutputs(after);
});

test('renderMs storage is bounded: oldest pair evicted after 128 encodes', async () => {
  await ensureSession();
  assert.match(shimSrc, /tsToRenderMs\.size > 128/, 'renderMs map must prune like tsToPair');
  const taps = [];
  window.__ocxrMovieTap = (buf, renderMs) => taps.push({ buf, renderMs });
  const realPerformance = globalThis.performance;
  let fakeNow = 5000;
  globalThis.performance = { now: () => fakeNow };
  try {
    fakeNow = 5001;
    const firstCalls = await driveFrame();
    let lastCalls = null;
    let lastNow = fakeNow;
    for (let i = 2; i <= 130; i++) {
      fakeNow = 5000 + i;
      lastNow = fakeNow;
      lastCalls = await driveFrame(); // outputs deliberately not flushed
    }
    taps.length = 0;
    sock.sent.length = 0;
    flushOutputs(firstCalls);
    assert.equal(taps.length, 0, 'evicted oldest pair must not tap');
    assert.equal(type2Sent().length, 0);
    flushOutputs(lastCalls);
    assert.equal(taps.length, 2);
    assert.ok(taps.every((t) => t.renderMs === lastNow), `last renderMs must survive (${lastNow})`);
  } finally {
    globalThis.performance = realPerformance;
    delete window.__ocxrMovieTap;
  }
});

test('each eye reports how long the page took over its pair', async () => {
  await ensureSession();
  const realPerformance = globalThis.performance;
  let fakeNow = 9000;
  globalThis.performance = { now: () => fakeNow };
  try {
    sock.sent.length = 0;
    session.requestAnimationFrame(() => { fakeNow += 3; }); // the scene script takes 3 ms
    FakeVideoEncoder.calls.length = 0;
    sock.deliver(poseMsg(++pairSeq));
    fakeNow += 2; // and starts 2 ms after the pose arrived
    for (let i = 0; i < 50 && FakeVideoEncoder.calls.length < 2; i++) await flush();
    const [left, right] = FakeVideoEncoder.calls;
    fakeNow += 20;
    flushOutputs([left]);
    fakeNow += 5;
    flushOutputs([right]);
  } finally {
    globalThis.performance = realPerformance;
  }
  const reports = sock.sent.filter((b) => new Uint8Array(b)[0] === 9).map((b) => {
    const dv = new DataView(b);
    return [dv.getUint8(1), Number(dv.getBigUint64(8, true)), dv.getFloat32(16, true), dv.getFloat32(20, true), dv.getFloat32(24, true)];
  });
  assert.deepEqual(reports, [[0, pairSeq, 2, 3, 20], [1, pairSeq, 2, 3, 25]]);
});
