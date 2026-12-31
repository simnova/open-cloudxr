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


test('page clipping is cached per session and preserves projection shape', async () => {
  const session = await navigator.xr.requestSession('immersive-vr');
  const space = await session.requestReferenceSpace('local-floor');
  const frame = () => {
    let matrices;
    session.requestAnimationFrame((_, f) => { matrices = f.getViewerPose(space).views.map(v => [...v.projectionMatrix]); });
    session._stepFrame(1);
    return matrices;
  };
  const packet = new ArrayBuffer(352);
  const dv = new DataView(packet);
  dv.setUint8(0, 1);
  const identity = [1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];
  const projection = [1.2,0,0,0,0,1.4,0,0,0.12,-0.08,-1.0002,-1,0,0,-0.20002,0];
  let offset = 24;
  for (const matrix of [identity, projection, identity, projection]) {
    for (const value of matrix) { dv.setFloat32(offset, value, true); offset += 4; }
  }
  FakeWebSocket.latest().deliver(packet);
  const original = frame();
  session.updateRenderState({baseLayer: null});
  assert.deepEqual(frame(), original);
  session.updateRenderState({depthNear: 0.01, depthFar: 20000});
  const clipped = frame();
  for (let eye = 0; eye < 2; eye++) {
    const m = clipped[eye];
    assert.ok(Math.abs(m[14] / (m[10] - 1) - 0.01) < 1e-8);
    assert.ok(Math.abs(m[14] / (m[10] + 1) - 20000) / 20000 < 0.06);
    for (const i of [0,5,8,9,11]) assert.equal(m[i], original[eye][i]);
  }
  for (const update of [{depthNear: NaN}, {depthNear: -1}, {depthNear: 20000}, {depthFar: -1}]) {
    session.updateRenderState(update);
    assert.deepEqual(frame(), clipped);
  }
  session.updateRenderState({depthFar: Infinity});
  for (const m of frame()) { assert.equal(m[10], -1); assert.ok(Math.abs(m[14] + 0.02) < 1e-8); }
  await session.end();
  const fresh = await navigator.xr.requestSession('immersive-vr');
  let result;
  fresh.requestAnimationFrame((_, f) => { result = f.getViewerPose(space).views.map(v => [...v.projectionMatrix]); });
  fresh._stepFrame(1);
  assert.deepEqual(result, original);
  await fresh.end();
});
