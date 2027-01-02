// urlbridge-bitrate-recovery.test.mjs — --url shim bitrate recovery.
// After the first live change the probe learns configure() forces a key
// frame, and the old shim then discarded every increase, pinning the
// stream at the post-dip bitrate. Increases must recover once they are
// >=20% over current and >=5 s after the last applied change, with the
// latest deferred target remembered (single send suffices), at most one
// reconfigure per 5 s during a 10 Hz AIMD ramp, and a drop during the
// wait applying at once in place of the deferred increase.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runShim } from './load-shim.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

// ---- Browser stubs (copied from host-pacing.test.mjs) -----------------------
class FakeCanvas {
  constructor() { this.width = 0; this.height = 0; this.style = {}; }
  getContext(kind) {
    if (kind === '2d') return { drawImage() {}, imageSmoothingEnabled: true, imageSmoothingQuality: 'low' };
    return null;
  }
}
class FailGUM {
  async getUserMedia() { throw new Error('real getUserMedia must not be used'); }
}
class FakeWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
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
class FakeMediaStream {
  constructor(tracks) { this.tracks = tracks; }
}
class FakeMessageChannel {
  constructor() {
    const port1 = { onmessage: null };
    this.port1 = port1;
    // Virtual-clock backed: postMessage enqueues a 0 ms timer.
    this.port2 = { postMessage: () => setTimeout(() => port1.onmessage?.(), 0) };
  }
}
// Unlike host-pacing, the fake encoder emits an output chunk per encode so
// the shim's one-shot configureForcesKey probe actually runs on key frames.
class FakeChunk {
  constructor(type, timestamp) {
    this.type = type;
    this.timestamp = timestamp;
    this.byteLength = 8;
  }
  copyTo(dest) { dest.fill(0xab); }
}
class FakeVideoEncoder {
  static instances = [];
  static calls = [];
  static configureCalls = [];
  constructor({ output, error }) {
    this._output = output;
    this._error = error;
    this.encodeQueueSize = 0;
    this.state = 'configured';
    this.bitrate = 0;
    this.eye = FakeVideoEncoder.instances.length;
    FakeVideoEncoder.instances.push(this);
  }
  configure(cfg) {
    this.state = 'configured';
    this.bitrate = cfg?.bitrate ?? 0;
    FakeVideoEncoder.configureCalls.push({ eye: this.eye, bitrate: this.bitrate, at: now });
  }
  encode(vf, opts = {}) {
    FakeVideoEncoder.calls.push(this.eye);
    this._output(new FakeChunk(opts.keyFrame ? 'key' : 'delta', vf.timestamp), {});
  }
  close() { this.state = 'closed'; }
}
class FakeVideoFrame {
  constructor(_source, opts = {}) { this.timestamp = opts.timestamp ?? 0; }
  close() {}
}

// ---- Virtual clock ----------------------------------------------------------
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realPerformance = globalThis.performance;
let now = 0;
let timers = [];
let nextTimerId = 1;
function installVirtualClock() {
  now = 0;
  timers = [];
  nextTimerId = 1;
  globalThis.setTimeout = (cb, ms = 0, ...args) => {
    const id = nextTimerId++;
    timers.push({ id, at: now + Math.max(0, Number(ms) || 0), cb: () => cb(...args) });
    return id;
  };
  globalThis.clearTimeout = (id) => { timers = timers.filter((t) => t.id !== id); };
  globalThis.performance = { now: () => now };
}
function restoreRealClock() {
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
  globalThis.performance = realPerformance;
}
// Fire every virtual timer due by now+ms, in chronological order.
function advance(ms) {
  const end = now + ms;
  for (;;) {
    timers.sort((a, b) => a.at - b.at);
    const t = timers[0];
    if (!t || t.at > end + 1e-9) break;
    timers.shift();
    now = t.at;
    t.cb();
  }
  now = end;
}

function installBaseStubs() {
  globalThis.window = globalThis;
  globalThis.HTMLCanvasElement = FakeCanvas;
  globalThis.DOMPointReadOnly = FakePoint;
  globalThis.MediaStream = FakeMediaStream;
  globalThis.VideoEncoder = FakeVideoEncoder;
  globalThis.VideoFrame = FakeVideoFrame;
  Object.defineProperty(globalThis, 'navigator', { value: { mediaDevices: new FailGUM() }, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'WebSocket', { value: FakeWebSocket, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'MessageChannel', { value: FakeMessageChannel, configurable: true, writable: true });
  globalThis.document = { addEventListener() {}, createElement: () => new FakeCanvas() };
}

function loadShim(search) {
  delete globalThis.__opencloudxrShimInstalled;
  installBaseStubs();
  globalThis.location = { search };
  window.__OPENCLOUDXR_BRIDGE_CFG = { wsUrl: 'ws://test.local/api/url-bridge' };
  FakeWebSocket.instances = [];
  FakeVideoEncoder.instances = [];
  FakeVideoEncoder.calls = [];
  FakeVideoEncoder.configureCalls = [];
  installVirtualClock();
  runShim();
}

function poseMsg(pairID) {
  const buf = new ArrayBuffer(280);
  const dv = new DataView(buf);
  dv.setUint8(0, 0x01);
  dv.setBigUint64(8, BigInt(pairID), true);
  dv.setUint32(16, Number(pairID), true);
  return buf;
}
function ctrlMsg({ eyeMask = 0, flags = 0, seq = 1, bps = 0, scale = null, mode = null }) {
  const buf = new ArrayBuffer(15);
  const dv = new DataView(buf);
  dv.setUint8(0, 0x05);
  dv.setUint8(2, eyeMask);
  dv.setUint8(3, flags);
  dv.setUint32(4, seq, true);
  dv.setUint32(8, bps, true);
  if (scale !== null) dv.setUint16(12, scale, true);
  if (mode !== null) dv.setUint8(14, mode);
  return buf;
}
const stats = () => window.__opencloudxrBridgeStats();

// Fresh unpaced shim + session + stereo layer, with pose/bitrate drivers.
async function setup() {
  loadShim('');
  const session = await navigator.xr.requestSession('immersive-vr');
  const gl = { canvas: { width: 1792 * 2, height: 1792 } };
  new window.XRWebGLLayer(session, gl);
  const pids = [];
  const origStep = session._stepFrame.bind(session);
  session._stepFrame = (pid) => { pids.push(pid); return origStep(pid); };
  const cb = () => { session.requestAnimationFrame(cb); };
  session.requestAnimationFrame(cb);
  const sock = FakeWebSocket.latest();
  let nextPid = 0;
  let seq = 0;
  function drive(count = 1, stepMs = 11) {
    for (let i = 0; i < count; i++) {
      sock.deliver(poseMsg(++nextPid));
      advance(stepMs);
    }
  }
  function sendBitrate(mbps, operator = false) {
    sock.deliver(ctrlMsg({ flags: operator ? 9 : 1, seq: ++seq, bps: Math.round(mbps * 1e6) }));
    advance(0);
    return now;
  }
  // 35 -> 10, then a pose so the key chunk runs the probe. Returns the
  // virtual time at which the drop was applied (the 5 s clock starts here).
  function dropTo10() {
    drive(3);
    assert.equal(stats().currentBitrateMbps, 35, 'must start at 35 Mbps');
    const dropAt = sendBitrate(10);
    assert.equal(stats().currentBitrateMbps, 10, 'drop to 10 must apply at once');
    drive(3);
    assert.equal(stats().configureForcesKey, true, 'probe must learn configure() forces a key');
    return dropAt;
  }
  return { session, sock, drive, sendBitrate, dropTo10, pids };
}

// ---- Tests ------------------------------------------------------------------

test('35 -> 10 -> 35 with poses flowing ends at currentBitrateMbps 35', async () => {
  const h = await setup();
  try {
    h.dropTo10();
    for (const mbps of [12, 15, 20, 30, 35]) {
      h.sendBitrate(mbps);
      h.drive(9); // ~100 ms of poses between targets, well inside 5 s
    }
    assert.equal(stats().currentBitrateMbps, 10, 'increases must wait out the 5 s interval');
    h.drive(500); // ~5.5 s of flowing poses past the drop
    assert.equal(stats().currentBitrateMbps, 35, 'stream must recover to 35 Mbps');
  } finally {
    restoreRealClock();
  }
});

test('single deferred 35 target sent within 5 s is applied later without resend', async () => {
  const h = await setup();
  try {
    h.dropTo10();
    h.drive(9);
    h.sendBitrate(35); // sent once, inside the 5 s window after the drop
    h.drive(90); // ~1 s: still deferred
    assert.equal(stats().currentBitrateMbps, 10);
    h.drive(500); // past 5 s from the drop, target never resent
    assert.equal(stats().currentBitrateMbps, 35, 'remembered 35 must apply at the deadline');
  } finally {
    restoreRealClock();
  }
});

test('10 Hz ramp 10 -> 35 in small steps reconfigures at most once per 5 s', async () => {
  const h = await setup();
  try {
    h.dropTo10();
    const mark = FakeVideoEncoder.configureCalls.length;
    for (let mbps = 10.25; mbps <= 35.001; mbps += 0.25) {
      h.sendBitrate(mbps);
      h.drive(1, 100); // one pose per 100 ms step (10 Hz), poses flowing
      assert.ok(timers.length <= 2, `deferred wakeup must not busy-loop timers: ${timers.length} pending`);
    }
    h.drive(30); // cross any trailing deadline
    assert.equal(stats().currentBitrateMbps, 35, 'ramp must end at the 35 Mbps target');
    const reconfigAt = FakeVideoEncoder.configureCalls
      .slice(mark)
      .filter((c) => c.eye === 0)
      .map((c) => c.at);
    assert.ok(reconfigAt.length >= 1 && reconfigAt.length <= 3,
      `expected ~2 ramp reconfigures over 10 s, got ${reconfigAt.length} at ${reconfigAt.join(',')}`);
    for (let i = 1; i < reconfigAt.length; i++) {
      assert.ok(reconfigAt[i] - reconfigAt[i - 1] >= 5000 - 1e-9,
        `reconfigures at ${reconfigAt[i - 1]} and ${reconfigAt[i]} are <5 s apart`);
    }
  } finally {
    restoreRealClock();
  }
});

test('drop during the wait applies immediately and replaces the deferred increase', async () => {
  const h = await setup();
  try {
    h.dropTo10();
    h.sendBitrate(35); // deferred increase
    h.drive(90); // ~1 s into the wait
    assert.equal(stats().currentBitrateMbps, 10);
    h.sendBitrate(5); // ratio 0.5 <= 0.85: applies at once
    assert.equal(stats().currentBitrateMbps, 5, 'drop must apply immediately, not wait');
    h.drive(600); // ~6.6 s: past the original 5 s deadline
    assert.equal(stats().currentBitrateMbps, 5, 'deferred 35 must not resurrect after the drop');
  } finally {
    restoreRealClock();
  }
});

for (const [initial, target] of [[25, 22], [25, 28], [30, 35]]) {
  test(`operator ${initial} -> ${target} applies immediately`, async () => {
    const h = await setup();
    try {
      h.drive(3);
      h.sendBitrate(initial, true);
      h.drive(3);
      h.sendBitrate(target);
      assert.equal(stats().currentBitrateMbps, initial);
      h.sendBitrate(target, true);
      assert.equal(stats().currentBitrateMbps, target);
      h.drive(600);
      assert.equal(stats().currentBitrateMbps, target);
    } finally { restoreRealClock(); }
  });
}

test('operator replaces a deferred automatic increase', async () => {
  const h = await setup();
  try {
    h.dropTo10();
    h.sendBitrate(35);
    h.sendBitrate(11, true);
    assert.equal(stats().currentBitrateMbps, 11);
    h.drive(600);
    assert.equal(stats().currentBitrateMbps, 11);
  } finally { restoreRealClock(); }
});
