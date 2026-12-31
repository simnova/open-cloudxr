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

test('inline preview stays independent and resumes after immersion', async () => {
  installStubs();
  const ticks = new Map(); let id = 0;
  window.requestAnimationFrame = cb => { ticks.set(++id, cb); return id; };
  window.cancelAnimationFrame = id => ticks.delete(id);
  const tick = () => { const batch = [...ticks.values()]; ticks.clear(); batch.forEach(cb => cb(10)); };
  runShim();
  const inline = await navigator.xr.requestSession('inline');
  const canvas = { width: 640, height: 320, style: {} };
  const layer = new XRWebGLLayer(inline, { canvas });
  inline.updateRenderState({ baseLayer: layer });
  assert.equal(window.__opencloudxrBridgeStats().sessionActive, false);
  assert.equal(FakeWebSocket.instances.length, 0);
  assert.equal(canvas.width, 640);
  let calls = 0;
  inline.requestAnimationFrame((_, frame) => {
    calls++;
    const views = frame.getViewerPose().views;
    assert.equal(views.length, 1);
    assert.equal(views[0].eye, 'none');
    assert.equal(views[0].projectionMatrix[5] / views[0].projectionMatrix[0], 2);
    assert.deepEqual(layer.getViewport(views[0]), { x: 0, y: 0, width: 640, height: 320 });
  });
  tick(); assert.equal(calls, 1);
  inline.updateRenderState({ depthFar: Infinity });
  let clipped;
  inline.requestAnimationFrame((_, frame) => { clipped = frame.getViewerPose().views[0].projectionMatrix; });
  tick();
  assert.equal(clipped[10], -1);
  assert.ok(Number.isFinite(clipped[14]));
  const immersive = await navigator.xr.requestSession('immersive-vr');
  inline.requestAnimationFrame(() => calls++);
  tick(); assert.equal(calls, 1);
  await immersive.end();
  tick(); assert.equal(calls, 2);
  const immersive2 = await navigator.xr.requestSession('immersive-vr');
  await inline.end();
  assert.equal(window.__opencloudxrBridgeStats().sessionActive, true);
  await immersive2.end();
});
