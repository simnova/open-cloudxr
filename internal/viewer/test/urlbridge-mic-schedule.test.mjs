// Multi-AudioContext mixing in --url mode: every tapped context must feed
// one shared 48 kHz stream (one 10 ms packet per 10 ms, samples summed and
// clipped), paced by a leader context, instead of each context appending
// its own 10 ms to the same stream. Loads webxr_shim.js in Node against a
// fake audio graph (same style as urlbridge-audio-tap.test.mjs), drives the
// real AudioWorklet / ScriptProcessor taps, and decodes the type-0x03
// packets the shim sends. The fake clock advances 10 ms per delivered tick,
// matching real-time block delivery.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runShim } from './load-shim.mjs';


const realSetTimeout = globalThis.setTimeout;
const flush = () => new Promise((r) => realSetTimeout(r, 0));
let fakeNow = 0;

// ---- Fake Web Audio graph --------------------------------------------------
class FakeAudioNode {
  constructor(ctx, name, { numberOfOutputs = 1, numberOfInputs = 1 } = {}) {
    this.context = ctx;
    this.name = name || 'node';
    this.numberOfOutputs = numberOfOutputs;
    this.numberOfInputs = numberOfInputs;
    if (ctx) ctx._nodes.push(this);
  }
  connect(dst, output = 0, input = 0) {
    if (dst instanceof FakeAudioNode) {
      if (!Number.isInteger(output) || output < 0 || output >= this.numberOfOutputs) {
        throw new RangeError(`output ${output} out of range for ${this.name}`);
      }
      if (!Number.isInteger(input) || input < 0 || input >= dst.numberOfInputs) {
        throw new RangeError(`input ${input} out of range for ${dst.name}`);
      }
    }
    const edges = this.context._edges;
    if (!edges.some((e) => e.from === this && e.to === dst && e.output === output && e.input === input)) {
      edges.push({ from: this, to: dst, output, input });
    }
    return dst;
  }
  disconnect() {
    this.context._edges = this.context._edges.filter((e) => e.from !== this);
    return undefined;
  }
}
class FakeGainNode extends FakeAudioNode {
  constructor(ctx, name) { super(ctx, name); this.gain = { value: 1 }; }
}
class FakeOscillatorNode extends FakeAudioNode { start() { this.started = true; } }
class FakeScriptProcessorNode extends FakeAudioNode {
  constructor(ctx) { super(ctx, 'script-processor'); this.onaudioprocess = null; }
}
class FakeAudioWorkletNode extends FakeAudioNode {
  constructor(ctx, name) {
    super(ctx, name);
    this.port = { onmessage: null, postMessage() {} };
    if (ctx) ctx._workletNode = this;
  }
}
class FakeAudioContext {
  constructor({ worklet = true } = {}) {
    this.sampleRate = 48000;
    this.state = 'running';
    this._edges = [];
    this._nodes = [];
    this._workletNode = null;
    this._scriptNode = null;
    this._gainSeq = 0;
    this._oscSeq = 0;
    this.destination = new FakeAudioNode(this, 'destination', { numberOfOutputs: 0 });
    this.audioWorklet = worklet ? { addModule: async () => {} } : undefined;
  }
  addEventListener() {}
  resume() { return Promise.resolve(); }
  suspend() { return Promise.resolve(); }
  close() { this.state = 'closed'; return Promise.resolve(); }
  createGain() { return new FakeGainNode(this, `gain-${++this._gainSeq}`); }
  createOscillator() { return new FakeOscillatorNode(this, `osc-${++this._oscSeq}`); }
  createScriptProcessor() {
    this._scriptNode = new FakeScriptProcessorNode(this);
    return this._scriptNode;
  }
}

// ---- Browser stubs ---------------------------------------------------------
class FakeCanvas { getContext() { return null; } }
class FakePoint {
  constructor(x = 0, y = 0, z = 0, w = 1) { Object.assign(this, { x, y, z, w }); }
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
  send(data) { this.sent.push(data); }
  close() { this.readyState = 3; }
  static latest() { return FakeWebSocket.instances[FakeWebSocket.instances.length - 1]; }
}
class FakeMessageChannel {
  constructor() {
    const port1 = { onmessage: null };
    this.port1 = port1;
    this.port2 = { postMessage: () => realSetTimeout(() => port1.onmessage?.(), 0) };
  }
}
class FakeAudioData {
  constructor(init) {
    this.timestamp = init.timestamp;
    this.data = Float32Array.from(init.data);
    this.numberOfFrames = init.numberOfFrames;
  }
  close() {}
}
class FakeAudioEncoder {
  static instances = [];
  static encoded = [];
  static async isConfigSupported() { return { supported: true }; }
  constructor({ output }) {
    this._output = output;
    this.state = 'unconfigured';
    FakeAudioEncoder.instances.push(this);
  }
  configure() { this.state = 'configured'; }
  encode(ad) {
    FakeAudioEncoder.encoded.push({ timestamp: ad.timestamp, data: Float32Array.from(ad.data) });
    const payload = new Uint8Array([0xfc, 1, 2, 3, 4, 5, 6, 7]);
    this._output({
      byteLength: payload.length,
      timestamp: ad.timestamp,
      copyTo(dest) { dest.set(payload); },
    });
  }
  close() { this.state = 'closed'; }
}

// Prototype methods the shim hooks; restored before every (re)load so each
// test gets a fresh shim closure (fresh leader/queues/RTP clock).
const origCanvasGetContext = FakeCanvas.prototype.getContext;
const origNodeConnect = FakeAudioNode.prototype.connect;
const origNodeDisconnect = FakeAudioNode.prototype.disconnect;
const origCtxSuspend = FakeAudioContext.prototype.suspend;

async function loadShim({ opus = false } = {}) {
  delete globalThis.__opencloudxrShimInstalled;
  FakeCanvas.prototype.getContext = origCanvasGetContext;
  FakeAudioNode.prototype.connect = origNodeConnect;
  FakeAudioNode.prototype.disconnect = origNodeDisconnect;
  FakeAudioContext.prototype.suspend = origCtxSuspend;
  globalThis.window = globalThis;
  globalThis.HTMLCanvasElement = FakeCanvas;
  globalThis.DOMPointReadOnly = FakePoint;
  globalThis.AudioNode = FakeAudioNode;
  globalThis.AudioContext = FakeAudioContext;
  globalThis.AudioWorkletNode = FakeAudioWorkletNode;
  delete globalThis.HTMLMediaElement;
  if (opus) {
    globalThis.AudioEncoder = FakeAudioEncoder;
    globalThis.AudioData = FakeAudioData;
  } else {
    delete globalThis.AudioEncoder;
    delete globalThis.AudioData;
  }
  Object.defineProperty(globalThis, 'navigator', {
    value: { mediaDevices: { getUserMedia: async () => { throw new Error('unused'); } } },
    configurable: true, writable: true,
  });
  Object.defineProperty(globalThis, 'WebSocket', { value: FakeWebSocket, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'MessageChannel', { value: FakeMessageChannel, configurable: true, writable: true });
  globalThis.document = { addEventListener() {}, createElement: () => new FakeCanvas() };
  globalThis.location = { search: '' };
  window.__OPENCLOUDXR_BRIDGE_CFG = { wsUrl: 'ws://test.local/api/url-bridge' };
  FakeWebSocket.instances = [];
  FakeAudioEncoder.instances = [];
  FakeAudioEncoder.encoded = [];
  fakeNow = 0;
  runShim();
  const session = await navigator.xr.requestSession('immersive-vr');
  return { session, sock: FakeWebSocket.latest() };
}


let clock = 0;
let starts = [];
FakeAudioContext.prototype.createMediaStreamDestination = function () {
  return { stream: { getAudioTracks: () => [{ clone: () => ({}) }] } };
};
Object.defineProperty(FakeAudioContext.prototype, 'currentTime', { get: () => clock });
FakeAudioContext.prototype.createBuffer = (_, n, rate) => ({ duration: n / rate, copyToChannel() {} });
FakeAudioContext.prototype.createBufferSource = () => ({ connect() {}, disconnect() {},
  start(t) { starts.push({ t, duration: this.buffer.duration }); } });
globalThis.MediaStream = class { constructor() {} };
function packet(sock, quiet = false) {
  const b = new ArrayBuffer(972), v = new DataView(b);
  v.setUint8(0, 0x04); v.setUint8(1, 0); v.setUint16(4, 480, true);
  for (let i = 12; i < 972; i += 2) v.setInt16(i, quiet ? 0 : 1000, true);
  sock.onmessage({ data: b });
}
function ordered() {
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i].t >= starts[i-1].t + starts[i-1].duration - 1e-9);
}
test('mic pre-roll, bursts, cap, silence recovery and underrun', async () => {
  clock = 0; starts = [];
  const { sock } = await loadShim();
  for (let i = 0; i < 20; i++) packet(sock);
  await navigator.mediaDevices.getUserMedia({ audio: true });
  assert.equal(starts.length, 20); ordered();
  clock = 1; starts = [];
  for (let i = 0; i < 20; i++) packet(sock);
  assert.equal(starts.length, 20); ordered();
  for (let i = 0; i < 30; i++) packet(sock);
  assert.equal(starts.length, 20);
  for (let i = 0; i < 30; i++) { clock += 0.01; packet(sock, true); }
  packet(sock);
  assert.ok(starts.at(-1).t <= clock + 0.04 + 1e-9); ordered();
  clock = 3; packet(sock);
  assert.equal(starts.at(-1).t, 3.02);
});
