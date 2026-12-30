// host-pacing.test.mjs — optional ?ocxrHostHz=72|60 deadline pacing for webxr_shim.js.
// Virtual-clock tests: steady 90 Hz poses hit the chosen cadence (a pose renders as
// it arrives, so gaps are one or two pose intervals: 11.1 or 22.2 ms), bursts
// coalesce to the latest pose, the tail is never lost, DRS stays put on a
// healthy paced stream (and can step back up), true FPS telemetry is kept.
// setHostComputeBusy(true) drops a paced host to ~36 Hz until cleared (or the
// session ends); an unpaced host ignores it. Toggles must never burst.
// setHostComputeBusy(true, true) reaches ~24 Hz (stats.extraHeadroom) only
// under recently measured heavy encoder backpressure at the nonbusy cadence.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runShim } from './load-shim.mjs';


// ---- Browser stubs ---------------------------------------------------------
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
class FakeVideoEncoder {
  static instances = [];
  static calls = [];
  constructor({ output, error }) {
    this._output = output;
    this._error = error;
    this.encodeQueueSize = 0;
    this.state = 'configured';
    this.eye = FakeVideoEncoder.instances.length;
    FakeVideoEncoder.instances.push(this);
  }
  configure() { this.state = 'configured'; }
  encode(frame) { FakeVideoEncoder.calls.push(this.eye); this.timestamp = frame.timestamp; }
  // Delivers a finished picture, stamped as the last one encoded.
  finish() {
    this._output({ type: 'delta', timestamp: this.timestamp, byteLength: 8, copyTo() {} }, {});
  }
  close() { this.state = 'closed'; }
}
class FakeVideoFrame {
  constructor(_source, options) { this.timestamp = options.timestamp; }
  close() {}
}

// ---- Virtual clock ----------------------------------------------------------
// Installed per-test so node --test scheduling (real timers) is unaffected.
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

// (Re)load the shim under a given ?ocxrHostHz query. Clears the installed
// guard so HOST_HZ is re-read; resets sockets, encoders and the clock.
function loadShim(search) {
  delete globalThis.__opencloudxrShimInstalled;
  installBaseStubs();
  globalThis.location = { search };
  window.__OPENCLOUDXR_BRIDGE_CFG = { wsUrl: 'ws://test.local/api/url-bridge' };
  FakeWebSocket.instances = [];
  FakeVideoEncoder.instances = [];
  FakeVideoEncoder.calls = [];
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

// Keep-alive rAF loop like a real page: re-arm every frame, record times/pids.
function attachLoop(session) {
  const times = [];
  const pids = [];
  const origStep = session._stepFrame.bind(session);
  session._stepFrame = (pid) => { pids.push(pid); return origStep(pid); };
  const cb = (t) => { times.push(t); session.requestAnimationFrame(cb); };
  session.requestAnimationFrame(cb);
  return { times, pids };
}
function drivePoses(n, count, stepMs, startId = 1) {
  const sock = FakeWebSocket.latest();
  for (let i = 0; i < count; i++) {
    sock.deliver(poseMsg(startId + i));
    advance(stepMs);
  }
  return startId + count - 1;
}
function assertGapsInRange(samples, lo, hi) {
  for (let i = 1; i < samples.length; i++) {
    const gap = samples[i] - samples[i - 1];
    assert.ok(gap >= lo && gap <= hi, `gap ${gap.toFixed(2)} ms outside ${lo}-${hi} at frame ${i}`);
  }
}

// ---- Tests ------------------------------------------------------------------

test('default (no param) pumps every pose immediately', async () => {
  loadShim('');
  try {
    assert.equal(stats().hostHz, 0);
    const session = await navigator.xr.requestSession('immersive-vr');
    const { pids } = attachLoop(session);
    const sock = FakeWebSocket.latest();
    for (let i = 1; i <= 5; i++) {
      sock.deliver(poseMsg(i));
      advance(0);
    }
    assert.deepEqual(pids.map(String), ['1', '2', '3', '4', '5']);
    assert.equal(stats().renderedFrames, 5);
  } finally {
    restoreRealClock();
  }
});

test('ocxrHostHz=72 paces steady 90 Hz input near target, no bursts, keeps tail', async () => {
  loadShim('?ocxrHostHz=72');
  try {
    assert.equal(stats().hostHz, 72);
    const session = await navigator.xr.requestSession('immersive-vr');
    const { times, pids } = attachLoop(session);
    const POSE_MS = 100 / 9; // 90 Hz
    const last = drivePoses(0, 180, POSE_MS, 1); // 2 s of poses
    advance(50); // drain trailing deadline
    // ~144 frames for 2 s at 72 Hz (allow timer-slop margin).
    assert.ok(times.length >= 136 && times.length <= 152, `expected ~144 frames, got ${times.length}`);
    // Even pacing: no catch-up bursts, no long stalls.
    for (let i = 1; i < times.length; i++) {
      const gap = times[i] - times[i - 1];
      assert.ok(gap >= 10, `burst at frame ${i}: gap ${gap.toFixed(2)} ms`);
      assert.ok(gap <= 23, `stall at frame ${i}: gap ${gap.toFixed(2)} ms`);
    }
    // Coalescing happened (fewer frames than poses) and the tail survived.
    assert.ok(times.length < 180, 'expected coalescing: frames < poses');
    assert.equal(String(pids[pids.length - 1]), String(last), 'last pose must render');
    // Strictly increasing pairIDs, never a duplicate/catch-up repeat.
    for (let i = 1; i < pids.length; i++) assert.ok(pids[i] > pids[i - 1], 'pairIDs must increase');
  } finally {
    restoreRealClock();
  }
});

test('ocxrHostHz=60 paces steady 90 Hz input near target', async () => {
  loadShim('?ocxrHostHz=60');
  try {
    assert.equal(stats().hostHz, 60);
    const session = await navigator.xr.requestSession('immersive-vr');
    const { times, pids } = attachLoop(session);
    const last = drivePoses(0, 180, 100 / 9, 1);
    advance(50);
    assert.ok(times.length >= 112 && times.length <= 128, `expected ~120 frames, got ${times.length}`);
    for (let i = 1; i < times.length; i++) {
      const gap = times[i] - times[i - 1];
      assert.ok(gap >= 11, `burst at frame ${i}: gap ${gap.toFixed(2)} ms`);
      // Nothing replaces the last pose, so the timer renders it a period later.
      assert.ok(gap <= (i === times.length - 1 ? 40 : 26), `stall at frame ${i}: gap ${gap.toFixed(2)} ms`);
    }
    assert.equal(String(pids[pids.length - 1]), String(last));
  } finally {
    restoreRealClock();
  }
});

test('at 90 poses a second no rendered pose has waited', async () => {
  loadShim('?ocxrHostHz=72');
  try {
    const session = await navigator.xr.requestSession('immersive-vr');
    new window.XRWebGLLayer(session, { canvas: { width: 1792 * 2, height: 1792 } });
    const { times } = attachLoop(session);
    const sock = FakeWebSocket.latest();
    const arrivals = [];
    for (let i = 1; i <= 180; i++) {
      sock.deliver(poseMsg(i));
      arrivals.push(now);
      advance(5); // the encoder finishes a picture between two poses
      FakeVideoEncoder.instances[0]?.finish();
      advance(100 / 9 - 5);
    }
    const late = times.filter((t) => !arrivals.some((a) => Math.abs(a - t) < 1e-6));
    assert.deepEqual(late, []);
    assert.ok(times.length >= 140 && times.length <= 148, `about four poses in five, got ${times.length}`);
  } finally {
    restoreRealClock();
  }
});

test('late poses do not let an old one render first', async () => {
  for (const poseHz of [80, 90]) {
    loadShim('?ocxrHostHz=72');
    try {
      const session = await navigator.xr.requestSession('immersive-vr');
      const { times } = attachLoop(session);
      const sock = FakeWebSocket.latest();
      for (let i = 1; i <= 400; i++) {
        const late = [0, 3, 1, 0, 2, 4, 1][i % 7];
        advance((i * 1000) / poseHz + late - now);
        sock.deliver(poseMsg(i));
        advance(0);
      }
      assertGapsInRange(times, 7, 31);
    } finally {
      restoreRealClock();
    }
  }
});

test('short encoder holds do not count as pressure', async () => {
  loadShim('?ocxrHostHz=72');
  try {
    const session = await navigator.xr.requestSession('immersive-vr');
    new window.XRWebGLLayer(session, { canvas: { width: 1792 * 2, height: 1792 } });
    const { times } = attachLoop(session);
    drivePoses(0, 5, 100 / 9, 1);
    const sock = FakeWebSocket.latest();
    const [left, right] = FakeVideoEncoder.instances;
    const before = times.length;
    for (let i = 6; i <= 185; i++) {
      left.encodeQueueSize = right.encodeQueueSize = i % 3 ? 0 : 2;
      sock.deliver(poseMsg(i));
      advance(3);
      left.encodeQueueSize = right.encodeQueueSize = 0;
      left.finish();
      advance(100 / 9 - 3);
    }
    assert.ok(times.length - before >= 136, `held poses still render, got ${times.length - before}`);
    assert.equal(stats().skippedQueue, 0);
  } finally {
    restoreRealClock();
  }
});

test('paced burst coalesces to the single latest pose', async () => {
  loadShim('?ocxrHostHz=60');
  try {
    const session = await navigator.xr.requestSession('immersive-vr');
    const pids = [];
    const origStep = session._stepFrame.bind(session);
    session._stepFrame = (pid) => { pids.push(pid); return origStep(pid); };
    session.requestAnimationFrame(() => {});
    const sock = FakeWebSocket.latest();
    // 5 poses arrive in the same millisecond (one pump already armed).
    for (let i = 1; i <= 5; i++) sock.deliver(poseMsg(i));
    advance(0);
    assert.deepEqual(pids.map(String), ['5'], 'burst must render once with latest pose');
    // Next deadline (~16.67 ms) has nothing pending: no phantom frame.
    const n = pids.length;
    advance(30);
    assert.equal(pids.length, n, 'no frame without a pending pose');
  } finally {
    restoreRealClock();
  }
});

test('paced healthy stream does not downscale DRS, keeps true FPS, can step up', async () => {
  loadShim('?ocxrHostHz=60');
  try {
    const session = await navigator.xr.requestSession('immersive-vr');
    attachLoop(session);
    const sock = FakeWebSocket.latest();
    let seq = 1;
    sock.deliver(ctrlMsg({ flags: 4, seq: seq++, mode: 1 })); // autoDRS on
    advance(0);
    assert.equal(stats().autoDRS, 'on');
    drivePoses(0, 140, 100 / 9, 1); // ~1.55 s healthy at 60 Hz cadence
    advance(50);
    assert.equal(stats().renderScalePct, 100, 'healthy 60 Hz must not ratchet down');
    const fps = stats().windowFPS;
    assert.ok(fps >= 55 && fps <= 65, `true FPS telemetry must read ~60, got ${fps}`);
    // Drop to 80 % via operator grab (pauses auto), then re-enable and recover.
    sock.deliver(ctrlMsg({ flags: 2, seq: seq++, scale: 80 }));
    advance(30);
    assert.equal(stats().renderScalePct, 80);
    sock.deliver(ctrlMsg({ flags: 4, seq: seq++, mode: 1 }));
    advance(0);
    drivePoses(0, 560, 100 / 9, 1000); // >6 s past the 5 s up-cooldown
    advance(50);
    assert.ok(stats().renderScalePct > 80, `DRS must step back up from 80, got ${stats().renderScalePct}`);
  } finally {
    restoreRealClock();
  }
});

test('session end drops pending pose and timer; new session starts immediate', async () => {
  loadShim('?ocxrHostHz=72');
  try {
    const session = await navigator.xr.requestSession('immersive-vr');
    const pids = [];
    const origStep = session._stepFrame.bind(session);
    session._stepFrame = (pid) => { pids.push(pid); return origStep(pid); };
    session.requestAnimationFrame(() => {});
    const sock = FakeWebSocket.latest();
    sock.deliver(poseMsg(1));
    advance(0);
    assert.equal(pids.length, 1, 'first frame immediate');
    await session.end();
    sock.deliver(poseMsg(2));
    advance(100);
    assert.equal(pids.length, 1, 'no frames after end');
    const s2 = await navigator.xr.requestSession('immersive-vr');
    const pids2 = [];
    const orig2 = s2._stepFrame.bind(s2);
    s2._stepFrame = (pid) => { pids2.push(pid); return orig2(pid); };
    s2.requestAnimationFrame(() => {});
    FakeWebSocket.latest().deliver(poseMsg(3));
    advance(0);
    assert.deepEqual(pids2.map(String), ['3'], 'new session renders first pose immediately');
  } finally {
    restoreRealClock();
  }
});

test('paced frames never encode a single eye alone', async () => {
  loadShim('?ocxrHostHz=72');
  try {
    const session = await navigator.xr.requestSession('immersive-vr');
    // Fake stereo GL canvas at full EYE_W*2 x EYE_H so the encode path runs.
    const gl = { canvas: { width: 1792 * 2, height: 1792 } };
    new window.XRWebGLLayer(session, gl);
    attachLoop(session);
    drivePoses(0, 90, 100 / 9, 1); // 1 s
    advance(50);
    const c0 = FakeVideoEncoder.calls.filter((e) => e === 0).length;
    const c1 = FakeVideoEncoder.calls.filter((e) => e === 1).length;
    assert.ok(c0 > 0 && c1 > 0, 'both eyes must encode');
    assert.equal(c0, c1, `eyes must stay paired (L=${c0} R=${c1})`);
  } finally {
    restoreRealClock();
  }
});

test('ocxrHostHz rejects 72.1 and malformed values', async () => {
  for (const bad of ['?ocxrHostHz=72.1', '?ocxrHostHz=60.0', '?ocxrHostHz=72x', '?ocxrHostHz=', '?ocxrHostHz=foo', '?ocxrHostHz=072']) {
    loadShim(bad);
    try {
      assert.equal(stats().hostHz, 0, `bad query ${bad} must be rejected`);
      const session = await navigator.xr.requestSession('immersive-vr');
      const pids = [];
      const orig = session._stepFrame.bind(session);
      session._stepFrame = (pid) => { pids.push(pid); return orig(pid); };
      session.requestAnimationFrame(() => {});
      const sock = FakeWebSocket.latest();
      sock.deliver(poseMsg(1));
      advance(0); // same-task deliveries are coalesced even in unpaced mode
      sock.deliver(poseMsg(2));
      advance(0);
      assert.deepEqual(pids.map(String), ['1', '2'], `bad query ${bad} must pump immediately`);
      await session.end();
    } finally {
      restoreRealClock();
    }
  }
  loadShim('?foo=1&ocxrHostHz=60&bar=2');
  try {
    assert.equal(stats().hostHz, 60);
  } finally {
    restoreRealClock();
  }
});

test('sustained WS pressure does not spin timers, tail survives', async () => {
  loadShim('?ocxrHostHz=72');
  try {
    const session = await navigator.xr.requestSession('immersive-vr');
    session.requestAnimationFrame(() => {});
    const pids = [];
    const orig = session._stepFrame.bind(session);
    session._stepFrame = (pid) => { pids.push(pid); return orig(pid); };
    const sock = FakeWebSocket.latest();
    sock.bufferedAmount = 5 * 1024 * 1024;
    for (let i = 1; i <= 90; i++) {
      sock.deliver(poseMsg(i));
      advance(100 / 9);
      assert.ok(timers.length <= 1, `timer spin at pose ${i}: ${timers.length} pending`);
    }
    assert.equal(pids.length, 0, 'no frames under sustained pressure');
    assert.ok(stats().skippedQueue > 0, 'pressure must count skips');
    sock.bufferedAmount = 0;
    advance(20);
    assert.equal(pids.length, 1, 'tail must render once after pressure clears');
    assert.equal(String(pids[0]), '90');
  } finally {
    restoreRealClock();
  }
});

test('setHostComputeBusy(true) drops 72/60 paced host to ~36 Hz, false restores it', async () => {
  for (const hz of [72, 60]) {
    loadShim(`?ocxrHostHz=${hz}`);
    try {
      assert.equal(stats().hostHz, hz);
      const session = await navigator.xr.requestSession('immersive-vr');
      assert.equal(typeof session.setHostComputeBusy, 'function');
      const { times, pids } = attachLoop(session);
      const minGap = hz === 72 ? 10 : 11;
      drivePoses(0, 45, 100 / 9, 1); // 0.5 s warm-up at the paced cadence
      const busyStart = times.length;
      session.setHostComputeBusy(true); // speech starts, mid-stream
      drivePoses(0, 180, 100 / 9, 46); // 2 s of 90 Hz poses
      const busyTimes = times.slice(busyStart);
      assert.ok(busyTimes[0] - times[busyStart - 1] >= minGap, 'burst entering busy mode');
      assert.ok(busyTimes.length >= 66 && busyTimes.length <= 80,
        `busy ${hz} Hz host: expected ~72 frames at ~36 Hz, got ${busyTimes.length}`);
      assertGapsInRange(busyTimes, 22, 34); // ~27.78 ms, never the old cadence
      const normalStart = times.length;
      session.setHostComputeBusy(false); // speech ends, mid-stream
      const last = drivePoses(0, 180, 100 / 9, 226);
      advance(50); // drain trailing deadline
      const normalTimes = times.slice(normalStart);
      assert.ok(normalTimes[0] - busyTimes[busyTimes.length - 1] >= minGap, 'burst leaving busy mode');
      const expected = hz * 2;
      assert.ok(normalTimes.length >= expected - 8 && normalTimes.length <= expected + 8,
        `restored ${hz} Hz host: expected ~${expected} frames, got ${normalTimes.length}`);
      assertGapsInRange(normalTimes.slice(0, -1), minGap, hz === 72 ? 23 : 26);
      assert.equal(String(pids[pids.length - 1]), String(last), 'last pose must render');
      for (let i = 1; i < pids.length; i++) assert.ok(pids[i] > pids[i - 1], 'pairIDs must increase');
      await session.end();
    } finally {
      restoreRealClock();
    }
  }
});

test('setHostComputeBusy is per-session and ignored when unpaced', async () => {
  loadShim('');
  try {
    assert.equal(stats().hostHz, 0);
    const session = await navigator.xr.requestSession('immersive-vr');
    assert.equal(typeof session.setHostComputeBusy, 'function');
    const { times, pids } = attachLoop(session);
    session.setHostComputeBusy(true);
    const sock = FakeWebSocket.latest();
    for (let i = 1; i <= 5; i++) {
      sock.deliver(poseMsg(i));
      advance(0);
    }
    assert.deepEqual(pids.map(String), ['1', '2', '3', '4', '5'], 'unpaced host must ignore busy mode');
    assert.ok(times.every((t) => t === times[0]), 'unpaced frames must not wait for a busy deadline');
    await session.end();
  } finally {
    restoreRealClock();
  }

  loadShim('?ocxrHostHz=72');
  try {
    const busy = await navigator.xr.requestSession('immersive-vr');
    busy.setHostComputeBusy(true);
    attachLoop(busy);
    FakeWebSocket.latest().deliver(poseMsg(1));
    advance(0);
    await busy.end(); // ended while busy: must not leak into the next session
    const session = await navigator.xr.requestSession('immersive-vr');
    const { times, pids } = attachLoop(session);
    const last = drivePoses(0, 180, 100 / 9, 10); // 2 s
    advance(50);
    assert.ok(times.length >= 136 && times.length <= 152,
      `new session: expected ~144 frames at 72 Hz, got ${times.length}`);
    assertGapsInRange(times, 10, 23);
    assert.equal(String(pids[pids.length - 1]), String(last));
    await session.end();
  } finally {
    restoreRealClock();
  }
});

test('busy+inference: 36 Hz without pressure, 24 Hz extra headroom after sustained encoder backpressure', async () => {
  loadShim('?ocxrHostHz=72');
  try {
    assert.equal(stats().hostHz, 72);
    const session = await navigator.xr.requestSession('immersive-vr');
    assert.equal(typeof session.setHostComputeBusy, 'function');
    const gl = { canvas: { width: 1792 * 2, height: 1792 } };
    new window.XRWebGLLayer(session, gl); // creates the fake encoders on first frames
    const { times, pids } = attachLoop(session);
    const sock = FakeWebSocket.latest();
    let nextPid = 1;
    const setQueue = (n) => { for (const e of FakeVideoEncoder.instances) e.encodeQueueSize = n; };
    // Drive a pose stream for `seconds`. When pressured, hold the encoder
    // queue at the gate (>= 2) on every 4th tick, so ~25% of pump ticks skip;
    // the pressured stretch runs poses at the 72 Hz cadence, making each pose
    // exactly one pump opportunity.
    const drive = (seconds, { pressured = false } = {}) => {
      const startIdx = times.length;
      const startT = now;
      const poseHz = pressured ? 72 : 90;
      const ticks = Math.round(seconds * poseHz);
      for (let i = 0; i < ticks; i++) {
        setQueue(pressured && i % 4 === 3 ? 3 : 0);
        sock.deliver(poseMsg(nextPid++));
        advance(1000 / poseHz);
      }
      setQueue(0);
      advance(50); // drain trailing deadline / pending pressured tick
      return { samples: times.slice(startIdx), startT, endT: startT + seconds * 1000 };
    };
    // Skip the first second (deadline/block transitions) before checking rate.
    const assertRate = (phase, hz, gapLo, gapHi, label) => {
      const measured = phase.samples.filter((t) => t >= phase.startT + 1000 && t <= phase.endT);
      const expected = hz * ((phase.endT - phase.startT) / 1000 - 1);
      const tol = Math.max(5, Math.round(expected * 0.07));
      assert.ok(Math.abs(measured.length - expected) <= tol,
        `${label}: expected ~${expected} frames at ${hz} Hz after first second, got ${measured.length}`);
      assertGapsInRange(measured, gapLo, gapHi);
    };

    drive(1); // warm-up: pacing anchors, encoders created, startup second passes
    assert.equal(FakeVideoEncoder.instances.length, 2, 'fake encoders must exist for the gate');

    // 1) No encoder pressure yet: inference alone stays at the busy rate.
    session.setHostComputeBusy(true, true);
    assertRate(drive(3), 36, 22, 34, 'no-pressure busy+inference');
    assert.notEqual(stats().extraHeadroom, true, 'no extra headroom without measured pressure');

    // 2) Idle normal stream sustaining encoder-gate backpressure for 4 s
    //    (~25% of ticks skipped). Heavy latches at a completed block boundary;
    //    deliberately do not assert when exactly it flips.
    session.setHostComputeBusy(false);
    const skippedBefore = stats().skippedQueue;
    const pressured = drive(4, { pressured: true });
    const skipped = stats().skippedQueue - skippedBefore;
    const attempts = skipped + pressured.samples.length;
    const ratio = skipped / attempts;
    assert.ok(ratio >= 0.2 && ratio <= 0.3,
      `pressure simulation must skip 20-30% of ticks, got ${skipped}/${attempts} (${(ratio * 100).toFixed(1)}%)`);
    setQueue(0); // healthy encoder again

    // 3) Plain busy captures 36 Hz; adding inference while still busy
    //    captures the 24 Hz extra headroom, reported in stats.
    session.setHostComputeBusy(true, false);
    assertRate(drive(3), 36, 22, 34, 'post-pressure busy');
    assert.notEqual(stats().extraHeadroom, true, 'busy without inference must not report extra headroom');
    session.setHostComputeBusy(true, true);
    assertRate(drive(1.8), 24, 33, 53, 'post-pressure busy+inference');
    assert.equal(stats().extraHeadroom, true, 'extra headroom must be reported under measured pressure');

    // An unchanged app hint cannot indefinitely extend the two-second limit.
    session.setHostComputeBusy(true, true);
    assertRate(drive(3), 36, 22, 34, 'long inference returns to 36 Hz');
    assert.equal(stats().extraHeadroom, false);
    // Short bursts of normal rendering must cumulatively clear pressure.
    for (let i = 0; i < 6; i++) {
      session.setHostComputeBusy(false);
      drive(0.45);
      session.setHostComputeBusy(true, true);
      drive(0.2);
    }
    assert.equal(stats().extraHeadroom, false);

    // 4) Release restores 72 Hz; after several healthy seconds the measured
    //    pressure clears, so the next inference turn is back to 36 Hz.
    session.setHostComputeBusy(false);
    assertRate(drive(3), 72, 10, 23, 'released host');
    drive(4); // several healthy idle seconds: fresh blocks clear the heavy latch
    session.setHostComputeBusy(true, true);
    assertRate(drive(3), 36, 22, 34, 'inference after healthy seconds');
    assert.notEqual(stats().extraHeadroom, true, 'extra headroom must decay after healthy blocks');

    for (let i = 1; i < pids.length; i++) assert.ok(pids[i] > pids[i - 1], 'pairIDs must increase');
    await session.end();
  } finally {
    restoreRealClock();
  }
});
