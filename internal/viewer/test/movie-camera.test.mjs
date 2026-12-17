// movie-camera.test.mjs — optional __ocxrMovieCamera hook in webxr_shim.js.
// Only when __ocxrMovieTap AND __ocxrMovieCamera are both functions may the
// camera rewrite the per-frame local copies in _stepFrame; a `true` return
// sends the exact matrices to Go as a 0x08 packet before the video frames
// and reuses the step-start renderMs as the tap timestamp.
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

// ---- Browser stubs (borrowed from movie-tap.test.mjs) -----------------------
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
let lastPairID = 0;
const BASE = Array.from({ length: 64 }, (_, i) => 1000 + i); // pose matrices
const OV = [0, 1, 2, 3].flatMap((k) => Array.from({ length: 16 }, (_, i) => (k + 1) * 100 + i));
const mutate = (c2wL, projL, c2wR, projR) => {
  [c2wL, projL, c2wR, projR].forEach((m, k) => { for (let i = 0; i < 16; i++) m[i] = (k + 1) * 100 + i; });
};
async function ensureSession() {
  if (session) return;
  session = await navigator.xr.requestSession('immersive-vr');
  sock = FakeWebSocket.latest();
  new window.XRWebGLLayer(session, { canvas: { width: 1792 * 2, height: 1792 } });
}
function poseMsg(pairID, mats) {
  const buf = new ArrayBuffer(280);
  const dv = new DataView(buf);
  dv.setUint8(0, 0x01);
  dv.setBigUint64(8, BigInt(pairID), true);
  dv.setUint32(16, pairID, true);
  if (mats) new Float32Array(buf, 24, 64).set(mats);
  return buf;
}
async function driveFrame(onFrame, mats = BASE) {
  await ensureSession();
  FakeVideoEncoder.calls.length = 0;
  session.requestAnimationFrame(onFrame || (() => {}));
  lastPairID = ++pairSeq;
  sock.deliver(poseMsg(lastPairID, mats));
  for (let i = 0; i < 50 && FakeVideoEncoder.calls.length < 2; i++) await flush();
  assert.equal(FakeVideoEncoder.calls.length, 2, 'both eyes must encode');
  return [...FakeVideoEncoder.calls];
}
function flushOutputs(calls) {
  for (const call of calls) {
    FakeVideoEncoder.instances[call.eye]._output(
      new FakeChunk(call.keyFrame ? 'key' : 'delta', call.timestamp), undefined);
  }
}
const byType = (t) => sock.sent.filter((b) => new Uint8Array(b)[0] === t);
const capturePose = () => {
  let pose = null;
  return {
    cb: (_now, frame) => { pose = frame.getViewerPose(); },
    get: () => pose,
  };
};
function stubNow(start) {
  const real = globalThis.performance;
  let now = start;
  globalThis.performance = { now: () => now };
  return {
    add: (d) => { now += d; },
    get: () => now,
    restore: () => { globalThis.performance = real; },
  };
}
function clearHooks() { delete window.__ocxrMovieTap; delete window.__ocxrMovieCamera; }
const viewMats = (pose) => [
  ...pose.views[0].transform.matrix, ...pose.views[0].projectionMatrix,
  ...pose.views[1].transform.matrix, ...pose.views[1].projectionMatrix,
];

// ---- Tests -----------------------------------------------------------------
test('camera hook is gated on BOTH functions: no call, no packet, live unchanged otherwise', async () => {
  await ensureSession();
  clearHooks();
  // Only camera (no tap): never called, no 0x08, original pose survives.
  let camCalls = 0;
  window.__ocxrMovieCamera = (ms, c2wL, projL, c2wR, projR) => { camCalls++; mutate(c2wL, projL, c2wR, projR); return true; };
  sock.sent.length = 0;
  const cap1 = capturePose();
  flushOutputs(await driveFrame(cap1.cb));
  assert.equal(camCalls, 0);
  assert.equal(byType(0x08).length, 0);
  assert.equal(byType(2).length, 2);
  assert.deepEqual(viewMats(cap1.get()), BASE);

  // Only tap (no camera): tap still fires at encode time, still no 0x08.
  delete window.__ocxrMovieCamera;
  const taps = [];
  window.__ocxrMovieTap = (buf, renderMs) => taps.push(renderMs);
  sock.sent.length = 0;
  flushOutputs(await driveFrame());
  clearHooks();
  assert.equal(byType(0x08).length, 0);
  assert.equal(taps.length, 2);
  assert.ok(taps.every((t) => Number.isFinite(t)));
});

test('true override: exact 0x08 packet before video, tap uses step-start renderMs', async () => {
  await ensureSession();
  clearHooks();
  const perf = stubNow(10000);
  const taps = [];
  const camSeen = [];
  window.__ocxrMovieTap = (buf, renderMs) => taps.push(renderMs);
  window.__ocxrMovieCamera = (ms, c2wL, projL, c2wR, projR) => {
    camSeen.push({ ms, vals: [...c2wL, ...projL, ...c2wR, ...projR] });
    mutate(c2wL, projL, c2wR, projR);
    perf.add(5000); // render work: encode time now differs from step start
    return true;
  };
  try {
    sock.sent.length = 0;
    const calls = await driveFrame();
    // Packet already sent synchronously in _stepFrame, before any encoder output.
    assert.equal(byType(0x08).length, 1);
    assert.equal(byType(2).length, 0);
    flushOutputs(calls);

    assert.equal(camSeen.length, 1);
    assert.equal(camSeen[0].ms, 10000, 'renderMs at step start');
    assert.deepEqual(camSeen[0].vals, BASE, 'hook receives copies of pose matrices');

    const pkt = byType(0x08)[0];
    assert.ok(pkt instanceof ArrayBuffer);
    assert.equal(pkt.byteLength, 272);
    const dv = new DataView(pkt);
    const u8 = new Uint8Array(pkt);
    assert.equal(u8[0], 0x08);
    assert.equal(u8[1], 1);
    assert.deepEqual([...u8.subarray(2, 8)], [0, 0, 0, 0, 0, 0]);
    assert.equal(dv.getBigUint64(8, true), BigInt(lastPairID));
    const floats = Array.from({ length: 64 }, (_, i) => dv.getFloat32(16 + i * 4, true));
    assert.deepEqual(floats, OV, '[c2wL,projL,c2wR,projR] Float32 LE at 16');

    // (ignore any 0x07 DRS telemetry the pump may interleave)
    assert.deepEqual(
      sock.sent.map((b) => new Uint8Array(b)[0]).filter((t) => t === 0x08 || t === 2),
      [0x08, 2, 2], 'camera before video');
    assert.deepEqual(taps, [10000, 10000], 'tap reuses step-start renderMs, not encode time 15000');
  } finally { perf.restore(); clearHooks(); }
});

test('true override pose: rAF views and midpoint use overridden copies; next hookless step shows state unmutated', async () => {
  await ensureSession();
  clearHooks();
  window.__ocxrMovieTap = () => {};
  window.__ocxrMovieCamera = (ms, c2wL, projL, c2wR, projR) => { mutate(c2wL, projL, c2wR, projR); return true; };
  const cap = capturePose();
  flushOutputs(await driveFrame(cap.cb));
  const pose = cap.get();
  assert.deepEqual(viewMats(pose), OV);
  const head = pose.transform.matrix;
  assert.deepEqual([head[12], head[13], head[14]],
    [0.5 * (OV[12] + OV[44]), 0.5 * (OV[13] + OV[45]), 0.5 * (OV[14] + OV[46])]);

  // Step again with NO new pose: copies must come from untouched state.
  clearHooks();
  const cap2 = capturePose();
  session.requestAnimationFrame(cap2.cb);
  session._stepFrame(999999n);
  assert.deepEqual(viewMats(cap2.get()), BASE, 'hook must never mutate original state');
  FakeVideoEncoder.calls.length = 0;
});

test('false return: no packet, mutations discarded, tap keeps encode-time renderMs', async () => {
  await ensureSession();
  clearHooks();
  const perf = stubNow(20000);
  const taps = [];
  window.__ocxrMovieTap = (buf, renderMs) => taps.push(renderMs);
  window.__ocxrMovieCamera = (ms, c2wL, projL, c2wR, projR) => {
    assert.equal(ms, 20000);
    mutate(c2wL, projL, c2wR, projR);
    perf.add(700);
    return false;
  };
  try {
    sock.sent.length = 0;
    const cap = capturePose();
    flushOutputs(await driveFrame(cap.cb));
    assert.equal(byType(0x08).length, 0);
    assert.equal(byType(2).length, 2);
    assert.deepEqual(viewMats(cap.get()), BASE);
    assert.deepEqual(taps, [20700, 20700], 'not overridden: encode-time renderMs');
  } finally { perf.restore(); clearHooks(); }
});

test('throwing camera hook: guarded, no packet, original pose streamed, tap at encode time', async () => {
  await ensureSession();
  clearHooks();
  const perf = stubNow(30000);
  const taps = [];
  window.__ocxrMovieTap = (buf, renderMs) => taps.push(renderMs);
  window.__ocxrMovieCamera = (ms, c2wL, projL, c2wR, projR) => {
    mutate(c2wL, projL, c2wR, projR);
    perf.add(700);
    throw new Error('camera boom');
  };
  try {
    sock.sent.length = 0;
    const cap = capturePose();
    let calls;
    await assert.doesNotReject(async () => { calls = await driveFrame(cap.cb); });
    flushOutputs(calls);
    assert.equal(byType(0x08).length, 0);
    assert.equal(byType(2).length, 2);
    assert.deepEqual(viewMats(cap.get()), BASE);
    assert.deepEqual(taps, [30700, 30700]);
  } finally { perf.restore(); clearHooks(); }
});

test('true override with closed ws: no packet sent, frame still encodes', async () => {
  await ensureSession();
  clearHooks();
  window.__ocxrMovieTap = () => { throw new Error('tap must not fire while ws closed'); };
  window.__ocxrMovieCamera = (ms, c2wL, projL, c2wR, projR) => { mutate(c2wL, projL, c2wR, projR); return true; };
  sock.sent.length = 0;
  sock.readyState = 3;
  try {
    const calls = await driveFrame();
    assert.equal(calls.length, 2);
    assert.equal(sock.sent.length, 0, 'no 0x08 (or anything) attempted on closed ws');
  } finally {
    sock.readyState = FakeWebSocket.OPEN;
    clearHooks();
  }
  FakeVideoEncoder.calls.length = 0;
});
