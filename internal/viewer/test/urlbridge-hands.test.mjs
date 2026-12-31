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
  const buf = new ArrayBuffer(536);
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
  for (let f = 0; f < 5; f++) {
    for (let k = 0; k < 4; k++) dv.setFloat32(376 + f * 16 + k * 4, [f + 1, 2, 3, 1][k], true);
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


test('hand joint names and bulk poses preserve missing joints', async () => {
  const session = await createSession();
  const frame = await step(session, [{mode: 2}]);
  const hand = session.inputSources[0].hand;
  assert.equal(hand.size, 25);
  const joints = {};
  for (const [name, space] of hand) {
    assert.equal(space.jointName, name);
    joints[space.jointName] = space;
  }
  assert.ok(joints['index-finger-tip']);
  assert.ok(joints['thumb-tip']);
  for (const name of ['thumb-tip', 'index-finger-tip']) {
    const pose = frame.getJointPose(joints[name]);
    assert.equal(pose.transform.position.y, 2);
    assert.equal(pose.transform.position.z, 3);
  }
  const ref = await session.requestReferenceSpace('local');
  const offset = ref.getOffsetReferenceSpace(new XRRigidTransform({x: 1, y: 0, z: 0}));
  const shifted = new Float32Array(16);
  assert.equal(frame.fillPoses([joints['thumb-tip']], offset, shifted), true);
  assert.equal(shifted[12], 0);
  assert.equal(frame.fillJointRadii([joints['thumb-tip'], joints['index-finger-tip']], new Float32Array(2)), true);

  const wrist = hand.get('wrist');
  assert.ok(frame.getJointPose(wrist));
  assert.equal(frame.getJointPose(hand.get('index-finger-metacarpal')), null);
  const matrices = new Float32Array(32);
  const radii = new Float32Array(2);
  assert.equal(frame.fillPoses([wrist], null, matrices), true);
  assert.equal(frame.fillJointRadii([wrist], radii), true);
  const missing = hand.get('index-finger-metacarpal');
  assert.equal(frame.fillPoses([wrist, missing], null, matrices), false);
  assert.ok(matrices.slice(16).every(Number.isNaN));
  assert.equal(frame.fillJointRadii([wrist, missing], radii), false);
  assert.ok(Number.isNaN(radii[1]));
  await session.end();
});
