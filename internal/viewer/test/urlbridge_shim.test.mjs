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
// Optional eyes: {left, right, proj} column-major matrices written at byte 24
// (leftC2W, leftProj, rightC2W, rightProj) when supplied.
function poseMsg(hands, eyes) {
  const buf = new ArrayBuffer(352);
  const dv = new DataView(buf);
  dv.setUint8(0, 0x01);
  dv.setBigUint64(8, 1n, true);
  dv.setUint32(16, 1, true);
  if (eyes) {
    let eo = 24;
    for (const m of [eyes.left, eyes.proj, eyes.right, eyes.proj]) {
      for (let i = 0; i < 16; i++) { dv.setFloat32(eo, m[i], true); eo += 4; }
    }
  }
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
async function step(session, hands, eyes) {
  FakeWebSocket.latest().deliver(poseMsg(hands, eyes));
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

// WebXR on-input-end and on-squeeze-end dispatch the action before its end event:
// https://immersive-web.github.io/webxr/#on-input-end
// https://immersive-web.github.io/webxr/#on-squeeze-end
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
  assert.deepEqual(events.map((e) => e.type), ['select', 'selectend', 'squeeze', 'squeezeend']);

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

  // A normal release on the new hand still fires select + selectend.
  events.length = 0;
  await step(session, [{ mode: 2 }, { mode: 0 }]);
  assert.deepEqual(events.map((e) => e.type), ['select', 'selectend']);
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
  assert.deepEqual(events.map((e) => e.type), ['select', 'selectend', 'squeeze', 'squeezeend']);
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

test('first forward poses are level for both grip and ray spaces', async () => {
  const session = await createSession();
  const frame = await step(session, [0, 1].map(() => ({ mode: 1, aim: [0, 0, -1] })));
  for (const input of session._inputs) for (const space of [input.gripSpace, input.targetRaySpace]) {
    const m = frame.getPose(space).transform.matrix;
    for (let i = 0; i < 12; i++) assert.ok(Math.abs(m[i] - (i === 0 || i === 5 || i === 10 ? 1 : 0)) < 1e-5);
  }
});

test('first thirty degree aims have horizontal right and upward up', async () => {
  for (const aim of [[0, .5, -.8660254], [0, -.5, -.8660254], [.5, 0, -.8660254], [-.5, 0, -.8660254]]) {
    const session = await createSession();
    const frame = await step(session, [{ mode: 1, aim }, { mode: 0 }]);
    const m = frame.getPose(session._inputs[0].targetRaySpace).transform.matrix;
    assert.ok(Math.abs(m[1]) < 1e-5);
    assert.ok(m[5] > 0);
  }
});

test('three cone sweeps return to level', async () => {
  const session = await createSession();
  let frame;
  for (let sweep = 0; sweep < 3; sweep++) {
    for (let i = 0; i <= 180; i++) {
      const a = i * Math.PI / 90;
      frame = await step(session, [{ mode: 1, aim: [.5 * Math.cos(a), .5 * Math.sin(a), -Math.sqrt(.75)] }, { mode: 0 }]);
    }
    frame = await step(session, [{ mode: 1, aim: [0, 0, -1] }, { mode: 0 }]);
    const m = frame.getPose(session._inputs[0].targetRaySpace).transform.matrix;
    assert.ok(Math.abs(m[0] - 1) < 1e-5 && Math.abs(m[1]) < 1e-5);
  }
});

test('pole crossing recovers within 27 frames without jumps', async () => {
  const session = await createSession();
  let previous;
  let m;
  const aims = [];
  for (let i = 0; i <= 360; i++) {
    const a = i * Math.PI / 360;
    aims.push([0, Math.sin(a), -Math.cos(a)]);
  }
  for (let i = 359; i >= 0; i--) {
    const a = i * Math.PI / 360;
    aims.push([0, Math.sin(a), -Math.cos(a)]);
  }
  for (let i = 0; i < 27; i++) aims.push([0, 0, -1]);
  for (const aim of aims) {
    const frame = await step(session, [{ mode: 1, aim }, { mode: 0 }]);
    m = frame.getPose(session._inputs[0].targetRaySpace).transform.matrix;
    const right = col(m, 0);
    if (previous) assert.ok(dot(previous, right) > .98);
    previous = right;
  }
  assert.ok(Math.abs(m[0] - 1) < 1e-5 && Math.abs(m[1]) < 1e-5);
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

// ---- Reference-space origins: local / viewer / offset spaces -----------------
// Incoming headset poses are local-floor. The expected matrices below use
// R = Ry(yaw) * Rx(pitch) (yaw about +Y, pitch about +X, Y-up/Z-back), so the
// head columns are X=[cy,0,-sy], Y=[sy*sp,cp,cy*sp], Z=[sy*cp,-sp,cy*cp].
const TEST_PROJ = [0.92, 0, 0, 0, 0, 0.92, 0, 0, 0, 0, -1.001, -1, 0, 0, -0.10005, 0];
const IDENTITY_COLS = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };

function headCols(yaw, pitch) {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  return { x: [cy, 0, -sy], y: [sy * sp, cp, cy * sp], z: [sy * cp, -sp, cy * cp] };
}
function yawCols(yaw) {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  return { x: [cy, 0, -sy], y: [0, 1, 0], z: [sy, 0, cy] };
}
function matFromCols(pos, cols) {
  return new Float32Array([...cols.x, 0, ...cols.y, 0, ...cols.z, 0, ...pos, 1]);
}
function eyesFor(midPos, yaw, pitch) {
  const cols = headCols(yaw, pitch);
  const off = cols.x.map((v) => v * 0.032); // half the default 0.064 IPD
  const leftPos = midPos.map((v, i) => v - off[i]);
  const rightPos = midPos.map((v, i) => v + off[i]);
  return {
    left: matFromCols(leftPos, cols),
    right: matFromCols(rightPos, cols),
    proj: TEST_PROJ,
    leftPos,
    rightPos,
    cols,
  };
}
function posOf(m) { return [m[12], m[13], m[14]]; }
function assertVecApprox(actual, expected, msg) {
  const a = [...actual];
  assert.equal(a.length, expected.length, `${msg}: length`);
  for (let i = 0; i < a.length; i++) {
    assert.ok(Math.abs(a[i] - expected[i]) < 1e-4,
      `${msg}: component ${i} got ${a[i]} want ${expected[i]} (got [${a}], want [${expected}])`);
  }
}
function assertCols(actualM, expectedCols, msg) {
  assertVecApprox(col(actualM, 0), expectedCols.x, `${msg} X column`);
  assertVecApprox(col(actualM, 1), expectedCols.y, `${msg} Y column`);
  assertVecApprox(col(actualM, 2), expectedCols.z, `${msg} Z column`);
}
// Grip/ray/joint rotations come from lookMat4, whose roll seed is the
// parallel-transported basis (history-dependent), so pin their positions
// exactly and their rotations relative to the same frame's local-floor pose.
function assertOrthonormalRotation(m, msg) {
  const cs = [col(m, 0), col(m, 1), col(m, 2)];
  cs.forEach((c, i) => assert.ok(Math.abs(len(c) - 1) < 1e-4, `${msg} column ${i} unit`));
  assert.ok(Math.abs(dot(cs[0], cs[1])) < 1e-4, `${msg} X.Y`);
  assert.ok(Math.abs(dot(cs[0], cs[2])) < 1e-4, `${msg} X.Z`);
  assert.ok(Math.abs(dot(cs[1], cs[2])) < 1e-4, `${msg} Y.Z`);
  assert.ok(Math.abs(det3(m) - 1) < 1e-4, `${msg} det=+1`);
}
function transposeTimesCols(baseCols, m) {
  return [col(m, 0), col(m, 1), col(m, 2)].map((c) => [dot(baseCols.x, c), dot(baseCols.y, c), dot(baseCols.z, c)]);
}
function assertColsList(actualM, expectedColsList, msg) {
  expectedColsList.forEach((c, i) => assertVecApprox(col(actualM, i), c, `${msg} column ${i}`));
}

test('"local" captures a yaw-only origin from the first rendered pose', async () => {
  const session = await createSession();
  // Requested before any pose is rendered in this session; it must still
  // resolve to the origin captured from the first frame below.
  const localSpace = await session.requestReferenceSpace('local');
  const floorSpace = await session.requestReferenceSpace('local-floor');

  const yaw = 0.6, pitch = 0.3;
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const pitchOnly = { x: [1, 0, 0], y: [0, Math.cos(pitch), Math.sin(pitch)], z: [0, -Math.sin(pitch), Math.cos(pitch)] };
  const mid0 = [0, 1.6, 0];
  const eyes0 = eyesFor(mid0, yaw, pitch);
  const frame1 = await step(session, [{ mode: 1 }, { mode: 0 }], eyes0);

  // First frame: viewer at the local origin, yaw removed, pitch kept.
  const localPose1 = frame1.getViewerPose(localSpace);
  assertVecApprox(posOf(localPose1.transform.matrix), [0, 0, 0], 'local viewer position (frame 1)');
  assertCols(localPose1.transform.matrix, pitchOnly, 'local viewer rotation (frame 1)');
  assertVecApprox(posOf(localPose1.views[0].transform.matrix), [-0.032, 0, 0], 'local left eye (frame 1)');
  assertVecApprox(posOf(localPose1.views[1].transform.matrix), [0.032, 0, 0], 'local right eye (frame 1)');

  // local-floor is unchanged: floor-based head pose with full yaw+pitch.
  const floorPose1 = frame1.getViewerPose(floorSpace);
  assertVecApprox(posOf(floorPose1.transform.matrix), mid0, 'local-floor viewer position (frame 1)');
  assertCols(floorPose1.transform.matrix, eyes0.cols, 'local-floor viewer rotation (frame 1)');

  // getPose of the spaces themselves returns their own origins.
  const localOrigin = frame1.getPose(localSpace, floorSpace);
  assertVecApprox(posOf(localOrigin.transform.matrix), mid0, 'local origin in local-floor');
  assertCols(localOrigin.transform.matrix, yawCols(yaw), 'local origin rotation');
  const floorInLocal = frame1.getPose(floorSpace, localSpace);
  assertVecApprox(posOf(floorInLocal.transform.matrix), [0, -1.6, 0], 'local-floor origin in local');
  assertCols(floorInLocal.transform.matrix, yawCols(-yaw), 'local-floor rotation in local');

  // A space requested after the first pose resolves to the same origin.
  const localLateSpace = await session.requestReferenceSpace('local');

  // Move 0.5 m along the initial horizontal forward: [-sin(yaw), 0, -cos(yaw)].
  const mid1 = [mid0[0] - 0.5 * sy, 1.6, mid0[2] - 0.5 * cy];
  const frame2 = await step(session, [{ mode: 1 }, { mode: 0 }], eyesFor(mid1, yaw, pitch));

  // The origin stayed fixed: the move is reported in local coordinates.
  const localPose2 = frame2.getViewerPose(localSpace);
  assertVecApprox(posOf(localPose2.transform.matrix), [0, 0, -0.5], 'local viewer position after 0.5 m forward');
  assertCols(localPose2.transform.matrix, pitchOnly, 'local viewer rotation (frame 2)');
  const localLatePose2 = frame2.getViewerPose(localLateSpace);
  assertVecApprox(posOf(localLatePose2.transform.matrix), [0, 0, -0.5], 'late-requested local space (frame 2)');
  const floorPose2 = frame2.getViewerPose(floorSpace);
  assertVecApprox(posOf(floorPose2.transform.matrix), mid1, 'local-floor viewer position (frame 2)');

  // Offsets composed on "local" keep composing against the captured origin.
  const localOffsetSpace = localSpace.getOffsetReferenceSpace(
    new window.XRRigidTransform({ x: 0.1, y: 0, z: 0, w: 1 }));
  const offsetOrigin = frame2.getPose(localOffsetSpace, floorSpace);
  assertVecApprox(posOf(offsetOrigin.transform.matrix), [0.1 * cy, 1.6, -0.1 * sy], 'offset-on-local origin in local-floor');
  assertCols(offsetOrigin.transform.matrix, yawCols(yaw), 'offset-on-local rotation');
  const offsetViewer = frame2.getViewerPose(localOffsetSpace);
  assertVecApprox(posOf(offsetViewer.transform.matrix), [-0.1, 0, -0.5], 'viewer position in offset-on-local');
  assertCols(offsetViewer.transform.matrix, pitchOnly, 'viewer rotation in offset-on-local');
});

test('"viewer" is the moving head space: identity viewer pose, head-relative grips', async () => {
  const session = await createSession();
  const viewerSpace = await session.requestReferenceSpace('viewer');
  const floorSpace = await session.requestReferenceSpace('local-floor');

  const yaw = 0.6;
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const mid = [0.2, 1.6, -0.1];
  const gripPos = [-0.1, 1.1, -0.5];
  const aim = [0, 0, -1];
  const eyes = eyesFor(mid, yaw, 0);
  const frame = await step(session, [{ mode: 1, grip: gripPos, aim }, { mode: 0 }], eyes);

  // getViewerPose(viewerSpace): identity, eyes at +/- half IPD along local X.
  const viewerPose = frame.getViewerPose(viewerSpace);
  assertVecApprox(posOf(viewerPose.transform.matrix), [0, 0, 0], 'viewer-space viewer position');
  assertCols(viewerPose.transform.matrix, IDENTITY_COLS, 'viewer-space viewer rotation');
  assertVecApprox(posOf(viewerPose.views[0].transform.matrix), [-0.032, 0, 0], 'viewer left eye');
  assertVecApprox(posOf(viewerPose.views[1].transform.matrix), [0.032, 0, 0], 'viewer right eye');
  assertCols(viewerPose.views[0].transform.matrix, IDENTITY_COLS, 'viewer left-eye rotation');

  // Grip pose relative to viewer: Ry(-yaw) * (grip - mid), where
  // grip - mid = [-0.3, -0.5, -0.4], so head-relative.
  const gripInFloor = frame.getPose(session._inputs[0].gripSpace, floorSpace);
  assertVecApprox(posOf(gripInFloor.transform.matrix), gripPos, 'grip position in local-floor');
  assertOrthonormalRotation(gripInFloor.transform.matrix, 'grip rotation in local-floor');
  const gripInViewer = frame.getPose(session._inputs[0].gripSpace, viewerSpace);
  assertVecApprox(posOf(gripInViewer.transform.matrix),
    [-0.3 * cy + 0.4 * sy, -0.5, -0.3 * sy - 0.4 * cy], 'grip position in viewer');
  assertColsList(gripInViewer.transform.matrix,
    transposeTimesCols(yawCols(yaw), gripInFloor.transform.matrix), 'grip rotation in viewer');

  // Viewer space's own pose in local-floor is the mid-eye head pose, and back.
  const viewerInFloor = frame.getPose(viewerSpace, floorSpace);
  assertVecApprox(posOf(viewerInFloor.transform.matrix), mid, 'viewer origin in local-floor');
  assertCols(viewerInFloor.transform.matrix, yawCols(yaw), 'viewer rotation in local-floor');
  const floorInViewer = frame.getPose(floorSpace, viewerSpace);
  assertVecApprox(posOf(floorInViewer.transform.matrix),
    [-(0.2 * cy + 0.1 * sy), -1.6, -(0.2 * sy - 0.1 * cy)], 'local-floor origin in viewer');
  assertCols(floorInViewer.transform.matrix, yawCols(-yaw), 'local-floor rotation in viewer');

  // An offset on "viewer" composes after the moving head pose.
  const viewerOffsetSpace = viewerSpace.getOffsetReferenceSpace(
    new window.XRRigidTransform({ x: 0, y: 0, z: -0.1, w: 1 }));
  const offsetViewerPose = frame.getViewerPose(viewerOffsetSpace);
  assertVecApprox(posOf(offsetViewerPose.transform.matrix), [0, 0, 0.1], 'viewer position in offset-on-viewer');
  assertCols(offsetViewerPose.transform.matrix, IDENTITY_COLS, 'viewer rotation in offset-on-viewer');
  const gripInOffsetViewer = frame.getPose(session._inputs[0].gripSpace, viewerOffsetSpace);
  assertVecApprox(posOf(gripInOffsetViewer.transform.matrix),
    [-0.3 * cy + 0.4 * sy, -0.5, -0.3 * sy - 0.4 * cy + 0.1], 'grip position in offset-on-viewer');
  assertColsList(gripInOffsetViewer.transform.matrix,
    transposeTimesCols(yawCols(yaw), gripInFloor.transform.matrix), 'grip rotation in offset-on-viewer');

  // Joint poses resolve against viewer the same way grips do.
  const frame2 = await step(session, [{ mode: 2, grip: gripPos, aim }, { mode: 0 }], eyes);
  const wrist = session._inputs[0].hand.get('wrist');
  const jointInFloor = frame2.getJointPose(wrist, floorSpace);
  assert.ok(jointInFloor, 'wrist joint pose in local-floor');
  assertVecApprox(posOf(jointInFloor.transform.matrix), gripPos, 'wrist position in local-floor');
  assertOrthonormalRotation(jointInFloor.transform.matrix, 'wrist rotation in local-floor');
  const jointInViewer = frame2.getJointPose(wrist, viewerSpace);
  assert.ok(jointInViewer, 'wrist joint pose in viewer');
  assertVecApprox(posOf(jointInViewer.transform.matrix),
    [-0.3 * cy + 0.4 * sy, -0.5, -0.3 * sy - 0.4 * cy], 'wrist position in viewer');
  assertColsList(jointInViewer.transform.matrix,
    transposeTimesCols(yawCols(yaw), jointInFloor.transform.matrix), 'wrist rotation in viewer');
});

test('getPose of a reference/offset space returns its own origin; local-floor unchanged', async () => {
  const session = await createSession();
  const floorSpace = await session.requestReferenceSpace('local-floor');
  const boundedSpace = await session.requestReferenceSpace('bounded-floor');

  const yawOff = 0.4;
  const cO = Math.cos(yawOff), sO = Math.sin(yawOff);
  const offsetPos = [0.1, 0.2, 0.3];
  const offsetSpace = floorSpace.getOffsetReferenceSpace(new window.XRRigidTransform(
    { x: offsetPos[0], y: offsetPos[1], z: offsetPos[2], w: 1 },
    { x: 0, y: Math.sin(yawOff / 2), z: 0, w: Math.cos(yawOff / 2) }));

  const mid = [0, 1.6, 0];
  const gripPos = [0.25, 1.2, -0.4];
  const aim = [0, 0, -1];
  const eyes = eyesFor(mid, 0.7, 0.2);
  const frame = await step(session, [{ mode: 1, grip: gripPos, aim }, { mode: 0 }], eyes);

  // The offset space's own origin, not the head pose.
  const offsetOrigin = frame.getPose(offsetSpace, floorSpace);
  assertVecApprox(posOf(offsetOrigin.transform.matrix), offsetPos, 'offset origin in local-floor');
  assertCols(offsetOrigin.transform.matrix, yawCols(yawOff), 'offset rotation in local-floor');
  const floorInOffset = frame.getPose(floorSpace, offsetSpace);
  assertVecApprox(posOf(floorInOffset.transform.matrix),
    [-(0.1 * cO - 0.3 * sO), -0.2, -(0.1 * sO + 0.3 * cO)], 'local-floor origin in offset');
  assertCols(floorInOffset.transform.matrix, yawCols(-yawOff), 'local-floor rotation in offset');

  // Identity between floor spaces, and bounded-floor behaves like local-floor.
  const floorSelf = frame.getPose(floorSpace, floorSpace);
  assertVecApprox(posOf(floorSelf.transform.matrix), [0, 0, 0], 'local-floor in local-floor');
  assertCols(floorSelf.transform.matrix, IDENTITY_COLS, 'local-floor rotation in local-floor');
  const boundedSelf = frame.getPose(boundedSpace, floorSpace);
  assertVecApprox(posOf(boundedSelf.transform.matrix), [0, 0, 0], 'bounded-floor in local-floor');

  // local-floor viewer / grip / ray poses are exactly as before.
  const floorViewer = frame.getViewerPose(floorSpace);
  assertVecApprox(posOf(floorViewer.transform.matrix), mid, 'local-floor viewer position');
  assertCols(floorViewer.transform.matrix, eyes.cols, 'local-floor viewer rotation');
  assertVecApprox(posOf(floorViewer.views[0].transform.matrix), eyes.leftPos, 'local-floor left eye');
  assertVecApprox(posOf(floorViewer.views[1].transform.matrix), eyes.rightPos, 'local-floor right eye');
  const boundedViewer = frame.getViewerPose(boundedSpace);
  assertVecApprox(posOf(boundedViewer.transform.matrix), mid, 'bounded-floor viewer position');
  assertCols(boundedViewer.transform.matrix, eyes.cols, 'bounded-floor viewer rotation');

  const gripInFloor = frame.getPose(session._inputs[0].gripSpace, floorSpace);
  assertVecApprox(posOf(gripInFloor.transform.matrix), gripPos, 'grip position in local-floor');
  assertOrthonormalRotation(gripInFloor.transform.matrix, 'grip rotation in local-floor');
  const gripNoBase = frame.getPose(session._inputs[0].gripSpace);
  assertVecApprox(posOf(gripNoBase.transform.matrix), gripPos, 'grip position without base');
  assertColsList(gripNoBase.transform.matrix,
    [col(gripInFloor.transform.matrix, 0), col(gripInFloor.transform.matrix, 1), col(gripInFloor.transform.matrix, 2)],
    'grip rotation without base');
  const rayInFloor = frame.getPose(session._inputs[0].targetRaySpace, floorSpace);
  assertVecApprox(posOf(rayInFloor.transform.matrix), gripPos, 'ray position in local-floor');
  assertOrthonormalRotation(rayInFloor.transform.matrix, 'ray rotation in local-floor');

  // Grip relative to the offset space (already worked via _offsetMat) is kept.
  const gripInOffset = frame.getPose(session._inputs[0].gripSpace, offsetSpace);
  assertVecApprox(posOf(gripInOffset.transform.matrix),
    [0.15 * cO + 0.7 * sO, 1.0, 0.15 * sO - 0.7 * cO], 'grip position in offset');
  assertColsList(gripInOffset.transform.matrix,
    transposeTimesCols(yawCols(yawOff), gripInFloor.transform.matrix), 'grip rotation in offset');

  // Joint pose in local-floor is unchanged.
  const frame2 = await step(session, [{ mode: 2, grip: gripPos, aim }, { mode: 0 }], eyes);
  const wrist = session._inputs[0].hand.get('wrist');
  const jointInFloor = frame2.getJointPose(wrist, floorSpace);
  assert.ok(jointInFloor, 'wrist joint pose in local-floor');
  assertVecApprox(posOf(jointInFloor.transform.matrix), gripPos, 'wrist position in local-floor');
  assertOrthonormalRotation(jointInFloor.transform.matrix, 'wrist rotation in local-floor');
  assert.equal(jointInFloor.radius, 0.008);
});

test('page activates its pressed target before selectend clears it', async () => {
  const session = await createSession();
  const target = { clicks: 0 };
  let pressed = null;
  session.addEventListener('selectstart', () => { pressed = target; });
  session.addEventListener('select', () => { if (pressed) pressed.clicks++; });
  session.addEventListener('selectend', () => { pressed = null; });
  await step(session, [{ mode: 1, trigger: 1 }, { mode: 0 }]);
  assert.equal(pressed, target);
  await step(session, [{ mode: 1 }, { mode: 0 }]);
  assert.equal(target.clicks, 1);
  assert.equal(pressed, null);
});
