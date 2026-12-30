// Drives internal/urlbridge/webxr_shim.js in Node with minimal browser stubs:
// inputsourceschange / select* / squeeze* events, vertical-aim pose math, and
// the ~200 ms Q72M microphone pre-roll ring.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runShim } from './load-shim.mjs';


// ---- Browser stubs -------------------------------------------------------
class FakeCanvas {
  getContext() { return null; }
}
class FailGUM {
  async getUserMedia() { throw new Error('real getUserMedia must not be used'); }
}
const fakeNavigator = { mediaDevices: new FailGUM() };

class FakeWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.OPEN;
    this.bufferedAmount = 0;
    this.sent = [];
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    FakeWebSocket.instances.push(this);
  }
  send(data) { this.sent.push(data); }
  close() { this.readyState = 3; }
  deliver(data) { this.onmessage?.({ data }); }
  static latest() { return FakeWebSocket.instances[FakeWebSocket.instances.length - 1]; }
}

class FakePoint {
  constructor(x = 0, y = 0, z = 0, w = 1) { Object.assign(this, { x, y, z, w }); }
}

class FakeAudioBuffer {
  constructor(channels, length) { this.data = new Float32Array(length); }
  copyToChannel(src) { this.data.set(src); }
}
class FakeBufferSource {
  constructor() { this.buffer = null; }
  connect() {}
  disconnect() {}
  start(when) { FakeAudioContext.started.push({ when, buffer: this.buffer }); }
}
class FakeAudioContext {
  static started = [];
  constructor() {
    this.sampleRate = 48000;
    this.state = 'running';
    this.destination = {};
  }
  // Simulated playout clock: advances as packets are scheduled, like a real
  // context, so the shim's "too far in the future" guard does not reset.
  get currentTime() { return FakeAudioContext.started.length * 0.01; }
  resume() { return Promise.resolve(); }
  createMediaStreamDestination() {
    return { stream: { getAudioTracks: () => [{ clone: () => ({ kind: 'audio' }) }] } };
  }
  createBuffer(_channels, length) { return new FakeAudioBuffer(1, length); }
  createBufferSource() { return new FakeBufferSource(); }
  createGain() { return { gain: { value: 0 }, connect() {} }; }
}
class FakeMediaStream {
  constructor(tracks) { this.tracks = tracks; }
  getAudioTracks() { return this.tracks; }
}

// The shim keeps a MessageChannel for its frame pump; Node's real MessagePort
// is ref'd and would keep `node --test` alive forever. A timer-backed channel
// preserves the coalescing semantics without holding the event loop open.
class FakeMessageChannel {
  constructor() {
    const port1 = { onmessage: null };
    this.port1 = port1;
    this.port2 = { postMessage: () => setTimeout(() => port1.onmessage?.(), 0) };
  }
}

function installStubs() {
  globalThis.window = globalThis;
  window.__OPENCLOUDXR_BRIDGE_CFG = { wsUrl: 'ws://test.local/api/url-bridge' };
  Object.defineProperty(globalThis, 'navigator', { value: fakeNavigator, configurable: true });
  Object.defineProperty(globalThis, 'WebSocket', { value: FakeWebSocket, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'MessageChannel', { value: FakeMessageChannel, configurable: true, writable: true });
  globalThis.HTMLCanvasElement = FakeCanvas;
  globalThis.DOMPointReadOnly = FakePoint;
  globalThis.MediaStream = FakeMediaStream;
  globalThis.document = {
    addEventListener() {},
    createElement() { return new FakeCanvas(); },
  };
}

// Load the shim exactly once (its IIFE installs into the shared global realm).
installStubs();
runShim();

// ---- Helpers -------------------------------------------------------------
const flush = () => new Promise((r) => setTimeout(r, 0));

function writeVec3(dv, off, v) {
  for (let k = 0; k < 3; k++) dv.setFloat32(off + k * 4, v[k] || 0, true);
}

// 352-byte 0x01 pose packet: base 280B + 2 compact hand states.
function poseMsg(hands) {
  const buf = new ArrayBuffer(352);
  const dv = new DataView(buf);
  dv.setUint8(0, 0x01);
  dv.setBigUint64(8, 1n, true);
  dv.setUint32(16, 1, true);
  let off = 280;
  for (let i = 0; i < 2; i++) {
    const h = hands[i] || {};
    dv.setUint32(off, h.mode ?? 0, true); off += 4;
    writeVec3(dv, off, h.grip || [0, 1.2, -0.4]); off += 12;
    writeVec3(dv, off, h.aim || [0, 0, -1]); off += 12;
    dv.setFloat32(off, h.trigger ?? 0, true); off += 4;
    dv.setFloat32(off, h.squeeze ?? 0, true); off += 4;
  }
  return buf;
}

// 0x04 mic packet: codec 0 (PCM16LE), 480 samples whose value is the packet id.
function micMsg(id) {
  const samples = 480;
  const buf = new ArrayBuffer(12 + samples * 2);
  const dv = new DataView(buf);
  dv.setUint8(0, 0x04);
  dv.setUint8(1, 0); // PCM16
  dv.setUint16(4, samples, true);
  dv.setUint32(8, id * samples, true);
  for (let i = 0; i < samples; i++) dv.setInt16(12 + i * 2, id, true);
  return buf;
}

async function createSession() {
  return navigator.xr.requestSession('immersive-vr');
}

// Applies a pose and runs exactly one frame, returning the XRFrame.
async function step(session, hands) {
  FakeWebSocket.latest().deliver(poseMsg(hands));
  let frame = null;
  session.requestAnimationFrame((_t, f) => { frame = f; });
  session._stepFrame(1);
  await flush(); // let the coalesced pose pump drain (no-op: rAF queue is empty)
  return frame;
}

function det3(m) {
  return m[0] * (m[5] * m[10] - m[6] * m[9])
    - m[4] * (m[1] * m[10] - m[2] * m[9])
    + m[8] * (m[1] * m[6] - m[2] * m[5]);
}
function col(m, c) { return [m[c * 4], m[c * 4 + 1], m[c * 4 + 2]]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function len(a) { return Math.hypot(a[0], a[1], a[2]); }

// ---- Tests ---------------------------------------------------------------

test('inputsourceschange fires on first activation, then select*/squeeze* edges', async () => {
  const session = await createSession();
  const events = [];
  for (const t of ['inputsourceschange', 'selectstart', 'select', 'selectend', 'squeezestart', 'squeeze', 'squeezeend']) {
    session.addEventListener(t, (ev) => events.push({ type: t, ev }));
  }

  await step(session, [{ mode: 1 }, { mode: 1 }]);
  const first = events.filter((e) => e.type === 'inputsourceschange');
  assert.equal(first.length, 1, 'one initial inputsourceschange');
  assert.equal(first[0].ev.added.length, 2);
  assert.equal(first[0].ev.removed.length, 0);
  assert.equal(session.inputSources.length, 2);

  events.length = 0;
  await step(session, [{ mode: 1, trigger: 1, squeeze: 1 }, { mode: 1 }]);
  assert.deepEqual(events.map((e) => e.type), ['selectstart', 'squeezestart']);
  assert.equal(events[0].ev.inputSource, session.inputSources[0]);
  assert.equal(events[1].ev.inputSource, session.inputSources[0]);

  events.length = 0;
  await step(session, [{ mode: 1 }, { mode: 1 }]);
  assert.deepEqual(events.map((e) => e.type), ['selectend', 'select', 'squeezeend', 'squeeze']);

  // Right controller disconnects -> removed, and inputSources shrinks.
  events.length = 0;
  await step(session, [{ mode: 1 }, { mode: 0 }]);
  const chg = events.filter((e) => e.type === 'inputsourceschange');
  assert.equal(chg.length, 1);
  assert.equal(chg[0].ev.removed.length, 1);
  assert.equal(chg[0].ev.added.length, 0);
  assert.equal(session.inputSources.length, 1);

  // Controller -> hand on the same slot is announced as removed + added.
  events.length = 0;
  await step(session, [{ mode: 2 }, { mode: 0 }]);
  const swap = events.filter((e) => e.type === 'inputsourceschange');
  assert.equal(swap.length, 1);
  assert.equal(swap[0].ev.removed.length, 1);
  assert.equal(swap[0].ev.added.length, 1);
  assert.equal(swap[0].ev.added[0].hand !== null, true);
});

test('held trigger and grip get selectend/squeezeend before removal on dropout', async () => {
  const session = await createSession();
  const events = [];
  for (const t of ['inputsourceschange', 'selectstart', 'select', 'selectend', 'squeezestart', 'squeeze', 'squeezeend']) {
    session.addEventListener(t, (ev) => events.push({ type: t, ev }));
  }

  await step(session, [{ mode: 1, trigger: 1, squeeze: 1 }, { mode: 1 }]);
  assert.deepEqual(events.map((e) => e.type), ['inputsourceschange', 'selectstart', 'squeezestart']);

  events.length = 0;
  await step(session, [{ mode: 0 }, { mode: 1 }]);
  assert.deepEqual(events.map((e) => e.type), ['selectend', 'squeezeend', 'inputsourceschange'],
    'releases must precede the inputsourceschange that removes the source');
  const removed = events[2].ev.removed;
  assert.equal(removed.length, 1);
  assert.equal(events[0].ev.inputSource, removed[0]);
  assert.equal(events[1].ev.inputSource, removed[0]);
  assert.equal(events.filter((e) => e.type === 'select').length, 0, 'dropout is cancelled: no select');
  assert.equal(events.filter((e) => e.type === 'squeeze').length, 0, 'dropout is cancelled: no squeeze');

  // Exactly once: staying disconnected must not re-fire the releases.
  events.length = 0;
  await step(session, [{ mode: 0 }, { mode: 1 }]);
  assert.deepEqual(events.map((e) => e.type), []);
});

test('controller -> hand switch releases before removal, starts after', async () => {
  const session = await createSession();
  const events = [];
  for (const t of ['inputsourceschange', 'selectstart', 'select', 'selectend', 'squeezestart', 'squeeze', 'squeezeend']) {
    session.addEventListener(t, (ev) => events.push({ type: t, ev }));
  }

  await step(session, [{ mode: 1, trigger: 1 }, { mode: 0 }]);
  assert.deepEqual(events.map((e) => e.type), ['inputsourceschange', 'selectstart']);

  events.length = 0;
  await step(session, [{ mode: 2, trigger: 1 }, { mode: 0 }]);
  assert.deepEqual(events.map((e) => e.type), ['selectend', 'inputsourceschange', 'selectstart']);
  const change = events[1].ev;
  assert.equal(change.removed.length, 1);
  assert.equal(change.added.length, 1);
  assert.equal(events[0].ev.inputSource, change.removed[0]);
  assert.equal(events[2].ev.inputSource, change.added[0]);

  // A normal release on the new hand still fires selectend + select.
  events.length = 0;
  await step(session, [{ mode: 2 }, { mode: 0 }]);
  assert.deepEqual(events.map((e) => e.type), ['selectend', 'select']);
});

test('dropping one hand does not release a button held on the other', async () => {
  const session = await createSession();
  const events = [];
  for (const t of ['inputsourceschange', 'selectstart', 'select', 'selectend', 'squeezestart', 'squeeze', 'squeezeend']) {
    session.addEventListener(t, (ev) => events.push({ type: t, ev }));
  }

  await step(session, [{ mode: 1, trigger: 1 }, { mode: 1, trigger: 1, squeeze: 1 }]);
  const rightSource = session.inputSources[1];
  assert.ok(rightSource);

  events.length = 0;
  await step(session, [{ mode: 0 }, { mode: 1, trigger: 1, squeeze: 1 }]);
  assert.deepEqual(events.map((e) => e.type), ['selectend', 'inputsourceschange']);
  assert.equal(events[0].ev.inputSource, events[1].ev.removed[0]);
  assert.notEqual(events[0].ev.inputSource, rightSource);

  // The right hand is still tracked as held and releases normally.
  events.length = 0;
  await step(session, [{ mode: 0 }, { mode: 1 }]);
  assert.deepEqual(events.map((e) => e.type), ['selectend', 'select', 'squeezeend', 'squeeze']);
  assert.equal(events[0].ev.inputSource, rightSource);
});

test('oninputsourceschange handler property also receives the event', async () => {
  const session = await createSession();
  let got = null;
  session.oninputsourceschange = (ev) => { got = ev; };
  await step(session, [{ mode: 1 }, { mode: 0 }]);
  assert.ok(got);
  assert.equal(got.added.length, 1);
});

test('lookMat4 stays orthonormal, right-handed and finite when aiming straight up/down', async () => {
  const session = await createSession();
  const space = session._inputs[0].targetRaySpace;
  const aims = [
    [0, 1, 0],
    [0, -1, 0],
    [0, 0.99, 0.141],
    [0, -0.99, 0.141],
    [0, 0, -1],
  ];
  for (const aim of aims) {
    const frame = await step(session, [{ mode: 1, aim, grip: [0.1, 1.2, -0.4] }, { mode: 0 }]);
    const pose = frame.getPose(space);
    assert.ok(pose, `pose for aim ${aim}`);
    const m = pose.transform.matrix;
    for (let i = 0; i < 16; i++) assert.ok(Number.isFinite(m[i]), `finite m[${i}] for ${aim}`);
    const r = col(m, 0);
    const u = col(m, 1);
    const z = col(m, 2);
    for (const [name, v] of [['right', r], ['up', u], ['back', z]]) {
      assert.ok(Math.abs(len(v) - 1) < 1e-5, `${name} unit for aim ${aim}`);
    }
    assert.ok(Math.abs(dot(r, u)) < 1e-5, `right. up for ${aim}`);
    assert.ok(Math.abs(dot(r, z)) < 1e-5, `right. back for ${aim}`);
    assert.ok(Math.abs(dot(u, z)) < 1e-5, `up. back for ${aim}`);
    assert.ok(Math.abs(det3(m) - 1) < 1e-5, `det=+1 for aim ${aim} (got ${det3(m)})`);
  }
});

test('pose basis rolls continuously through the vertical band (no gimbal snap)', async () => {
  const session = await createSession();
  const space = session._inputs[0].targetRaySpace;
  let prevRight = null;
  for (let a = 0.80; a <= 0.999; a += 0.02) {
    const horiz = Math.sqrt(Math.max(0, 1 - a * a));
    const frame = await step(session, [{ mode: 1, aim: [0, a, horiz] }, { mode: 0 }]);
    const m = frame.getPose(space).transform.matrix;
    const right = col(m, 0);
    if (prevRight) {
      assert.ok(dot(prevRight, right) > 0.5,
        `right vector flipped near |aim.y|=${a.toFixed(3)} (dot=${dot(prevRight, right).toFixed(3)})`);
    }
    prevRight = right;
  }
});

test('Q72M pre-roll keeps the last 20 packets and flushes them in order on attach', async () => {
  await createSession();
  FakeAudioContext.started.length = 0;
  window.AudioContext = FakeAudioContext;
  const sock = FakeWebSocket.latest();

  // 25 packets (~250 ms) arrive before the page asks for the mic.
  for (let i = 0; i < 25; i++) sock.deliver(micMsg(i));
  assert.equal(FakeAudioContext.started.length, 0, 'nothing scheduled before attach');

  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  assert.ok(stream.getAudioTracks().length >= 1);
  assert.equal(FakeAudioContext.started.length, 20, 'ring caps at 20 packets (~200 ms)');
  // FIFO drop-oldest: packets 0..4 were evicted, 5..24 flush in order.
  for (let i = 0; i < 20; i++) {
    const got = Math.round(FakeAudioContext.started[i].buffer.data[0] * 32768);
    assert.equal(got, i + 5, `flushed packet ${i} out of order`);
  }
  for (let i = 1; i < 20; i++) {
    const d = FakeAudioContext.started[i].when - FakeAudioContext.started[i - 1].when;
    assert.ok(Math.abs(d - 0.01) < 1e-6, `10 ms spacing at ${i} (got ${d})`);
  }

  // After attach, new packets go straight through (no extra buffering).
  sock.deliver(micMsg(25));
  assert.equal(FakeAudioContext.started.length, 21);
  assert.equal(Math.round(FakeAudioContext.started[20].buffer.data[0] * 32768), 25);
});
