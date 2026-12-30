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
import { decodeMuLawStereoToFloat32 } from '../web/q72-audio.mjs';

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

// Connect a source to the destination (engages the shim tap), then let the
// worklet-module / Opus-encoder promises settle.
async function tapContext(ctx) {
  const src = ctx.createGain();
  src.connect(ctx.destination);
  await flush(); await flush(); await flush();
  return src;
}

// ---- Delivery + packet helpers ---------------------------------------------
function withFakeNow(fn) {
  const saved = globalThis.performance;
  globalThis.performance = { now: () => fakeNow };
  try { return fn(); } finally { globalThis.performance = saved; }
}
function advance(ms) { fakeNow += ms; }
function deliverWorklet(ctx, vL, vR = vL) {
  const node = ctx._workletNode;
  assert.ok(node && node.port.onmessage, 'worklet tap ready');
  const l = new Float32Array(480).fill(vL);
  const r = new Float32Array(480).fill(vR);
  withFakeNow(() => node.port.onmessage({ data: { l, r } }));
}
function audioPackets(sock) {
  return sock.sent
    .filter((b) => new Uint8Array(b)[0] === 0x03)
    .map((b) => {
      const dv = new DataView(b);
      const l = new Float32Array(480);
      const r = new Float32Array(480);
      const codec = dv.getUint8(1);
      if (codec === 1) decodeMuLawStereoToFloat32(new Uint8Array(b, 12), l, r);
      return { codec, samples: dv.getUint16(4, true), rtp: dv.getUint32(8, true), l, r };
    });
}
function assertRtpSteps(pkts) {
  for (let i = 1; i < pkts.length; i++) {
    assert.equal(pkts[i].rtp - pkts[i - 1].rtp, 480, `packet ${i} rtp step`);
  }
}
function assertBlockApprox(pkt, expL, expR, tol = 0.02) {
  for (const i of [0, 240, 479]) {
    assert.ok(Math.abs(pkt.l[i] - expL) <= tol, `L[${i}]=${pkt.l[i]} want ~${expL}`);
    assert.ok(Math.abs(pkt.r[i] - expR) <= tol, `R[${i}]=${pkt.r[i]} want ~${expR}`);
  }
}
// One tick with follower B delivered just before leader A, as in real time
// when both contexts render the same 10 ms quantum.
function mixedTick(ctxA, ctxB, aL, aR, bL, bR = bL) {
  advance(10);
  deliverWorklet(ctxB, bL, bR);
  deliverWorklet(ctxA, aL, aR);
}

// ---- Tests -------------------------------------------------------------------
test('two contexts delivering 100 blocks each give 100 mixed packets, rtp +480', async () => {
  const { sock } = await loadShim();
  const ctxA = new FakeAudioContext();
  const ctxB = new FakeAudioContext();
  await tapContext(ctxA);
  await tapContext(ctxB);

  deliverWorklet(ctxA, 0); // first block elects the leader (startup packet)
  sock.sent.length = 0;
  for (let i = 0; i < 100; i++) mixedTick(ctxA, ctxB, 0.3, 0.1, 0.25, -0.2);

  const pkts = audioPackets(sock);
  assert.equal(pkts.length, 100, '100 blocks per context -> 100 packets, not 200');
  assert.equal(pkts[0].samples, 480);
  assertRtpSteps(pkts);
  for (const pkt of pkts) assertBlockApprox(pkt, 0.55, -0.1);
});

test('the summed samples are limited to [-1, 1]', async () => {
  const { sock } = await loadShim();
  const ctxA = new FakeAudioContext();
  const ctxB = new FakeAudioContext();
  await tapContext(ctxA);
  await tapContext(ctxB);

  deliverWorklet(ctxA, 0);
  sock.sent.length = 0;
  for (let i = 0; i < 5; i++) mixedTick(ctxA, ctxB, 0.8, -0.8, 0.8, -0.8);

  const pkts = audioPackets(sock);
  assert.equal(pkts.length, 5);
  for (const pkt of pkts) {
    assertBlockApprox(pkt, 1, -1, 0.03);
    for (let i = 0; i < 480; i++) {
      assert.ok(pkt.l[i] <= 1 && pkt.r[i] >= -1, 'clipped to [-1, 1]');
    }
  }
});

test('a single context gives exactly the same packets as before', async () => {
  const { sock } = await loadShim();
  const ctxA = new FakeAudioContext();
  await tapContext(ctxA);

  for (let i = 0; i < 20; i++) {
    advance(10);
    deliverWorklet(ctxA, -0.4 + i * 0.04, 0.1);
  }

  const pkts = audioPackets(sock);
  assert.equal(pkts.length, 20, 'no start-up loss, no extra packets');
  assert.equal(pkts[0].rtp, 0, 'stream starts at rtp 0 as before');
  assertRtpSteps(pkts);
  for (let i = 0; i < 20; i++) assertBlockApprox(pkts[i], -0.4 + i * 0.04, 0.1);
});

test('when the leader stops, the other context takes over (~30 ms handover)', async () => {
  const { sock } = await loadShim();
  const ctxA = new FakeAudioContext();
  const ctxB = new FakeAudioContext();
  await tapContext(ctxA);
  await tapContext(ctxB);
  const bVal = (i) => i * 0.03;

  deliverWorklet(ctxA, 0);
  sock.sent.length = 0;
  for (let i = 0; i < 10; i++) mixedTick(ctxA, ctxB, 0.1, 0, bVal(i), 0);
  let pkts = audioPackets(sock);
  assert.equal(pkts.length, 10);
  for (let i = 0; i < 10; i++) assertBlockApprox(pkts[i], 0.1 + bVal(i), 0);

  // Leader A stops delivering (its state stays 'running'). Follower blocks
  // at +10/+20 ms queue; at +30 ms B takes over and leads with its own block.
  sock.sent.length = 0;
  for (let i = 10; i < 20; i++) {
    advance(10);
    deliverWorklet(ctxB, bVal(i), 0);
  }
  pkts = audioPackets(sock);
  assert.equal(pkts.length, 8, 'B12..B19 sent; only the handover blocks are missing');
  assertRtpSteps(pkts);
  const seen = pkts.map((p) => p.l[0]);
  for (let k = 0; k < pkts.length; k++) assertBlockApprox(pkts[k], bVal(12 + k), 0);
  for (let k = 1; k < seen.length; k++) {
    assert.ok(seen[k] > seen[k - 1], 'no duplicated blocks after handover');
  }
});

test('a closed leader is dropped and its queue discarded', async () => {
  const { sock } = await loadShim();
  const ctxA = new FakeAudioContext();
  const ctxB = new FakeAudioContext();
  await tapContext(ctxA);
  await tapContext(ctxB);

  deliverWorklet(ctxA, 0);
  sock.sent.length = 0;
  for (let i = 0; i < 3; i++) mixedTick(ctxA, ctxB, 0.2, 0, 0.2, 0);
  let pkts = audioPackets(sock);
  assert.equal(pkts.length, 3);
  for (const pkt of pkts) assertBlockApprox(pkt, 0.4, 0);

  ctxA.state = 'closed';
  sock.sent.length = 0;
  deliverWorklet(ctxB, 0.3, 0); // no clock advance: closed is dropped at once
  pkts = audioPackets(sock);
  assert.equal(pkts.length, 1);
  assertBlockApprox(pkts[0], 0.3, 0);
});

test('a suspended leader is replaced by the delivering context', async () => {
  const { sock } = await loadShim();
  const ctxA = new FakeAudioContext();
  const ctxB = new FakeAudioContext();
  await tapContext(ctxA);
  await tapContext(ctxB);

  deliverWorklet(ctxA, 0);
  sock.sent.length = 0;
  for (let i = 0; i < 3; i++) mixedTick(ctxA, ctxB, 0.2, 0, 0.2, 0);
  assert.equal(audioPackets(sock).length, 3);

  ctxA.state = 'suspended';
  sock.sent.length = 0;
  deliverWorklet(ctxB, 0.3, 0);
  const pkts = audioPackets(sock);
  assert.equal(pkts.length, 1, 'follower leads at once instead of queuing behind a suspended leader');
  assertBlockApprox(pkts[0], 0.3, 0);
});

test('a faster follower never queues more than the limit (oldest dropped)', async () => {
  const { sock } = await loadShim();
  const ctxA = new FakeAudioContext();
  const ctxB = new FakeAudioContext();
  await tapContext(ctxA);
  await tapContext(ctxB);

  deliverWorklet(ctxA, 0); // leader at t=0
  sock.sent.length = 0;
  // Burst of 10 follower blocks at the same instant (ScriptProcessor-like):
  // only the newest 3 may survive in the queue.
  for (let i = 0; i < 10; i++) deliverWorklet(ctxB, i * 0.08, 0);
  for (let k = 0; k < 4; k++) {
    advance(10);
    deliverWorklet(ctxA, 0.1, 0);
  }

  const pkts = audioPackets(sock);
  assert.equal(pkts.length, 4);
  assertBlockApprox(pkts[0], 0.1 + 7 * 0.08, 0, 0.025);
  assertBlockApprox(pkts[1], 0.1 + 8 * 0.08, 0, 0.025);
  assertBlockApprox(pkts[2], 0.1 + 9 * 0.08, 0, 0.025);
  assertBlockApprox(pkts[3], 0.1, 0, 0.025); // queue drained, nothing stale
});

test('ScriptProcessor follower blocks are copied before its buffers are reused', async () => {
  const { sock } = await loadShim();
  const ctxA = new FakeAudioContext(); // worklet leader
  const ctxB = new FakeAudioContext({ worklet: false }); // ScriptProcessor follower
  await tapContext(ctxA);
  await tapContext(ctxB);
  assert.ok(ctxB._scriptNode && ctxB._scriptNode.onaudioprocess, 'ScriptProcessor tap installed');

  deliverWorklet(ctxA, 0);
  sock.sent.length = 0;
  // One burst callback carrying two blocks: 0.11 then 0.22. The shim copies
  // burst samples into its accumulator and reuses it for the second block,
  // so queued copies must not alias the accumulator.
  const inL = new Float32Array(960);
  inL.fill(0.11, 0, 480);
  inL.fill(0.22, 480);
  const inR = new Float32Array(960);
  withFakeNow(() => ctxB._scriptNode.onaudioprocess({
    inputBuffer: {
      numberOfChannels: 2,
      getChannelData: (ch) => (ch === 0 ? inL : inR),
    },
    outputBuffer: { getChannelData: () => new Float32Array(1024) },
  }));
  assert.equal(audioPackets(sock).length, 0, 'follower burst alone sends nothing');

  advance(10);
  deliverWorklet(ctxA, 0.3, 0);
  advance(10);
  deliverWorklet(ctxA, 0.3, 0);

  const pkts = audioPackets(sock);
  assert.equal(pkts.length, 2);
  assertBlockApprox(pkts[0], 0.3 + 0.11, 0, 0.025);
  assertBlockApprox(pkts[1], 0.3 + 0.22, 0, 0.025);
});

test('Opus path receives the same mixed, clipped sum with +10000 us timestamps', async () => {
  const { sock } = await loadShim({ opus: true });
  const ctxA = new FakeAudioContext();
  const ctxB = new FakeAudioContext();
  await tapContext(ctxA);
  await tapContext(ctxB);
  assert.equal(FakeAudioEncoder.instances.length, 1, 'Opus encoder configured');

  deliverWorklet(ctxA, 0); // startup block: timestamp 0
  FakeAudioEncoder.encoded.length = 0;
  sock.sent.length = 0;
  for (let i = 0; i < 5; i++) mixedTick(ctxA, ctxB, 0.8, -0.8, 0.8, -0.8);

  assert.equal(FakeAudioEncoder.encoded.length, 5, 'one Opus frame per tick');
  for (let k = 0; k < 5; k++) {
    const enc = FakeAudioEncoder.encoded[k];
    assert.equal(enc.timestamp, (k + 1) * 10000, 'timestamp rises by 480 samples (10000 us)');
    for (let i = 0; i < 480; i++) {
      assert.equal(enc.data[i], 1, 'L clipped at 1');
      assert.equal(enc.data[480 + i], -1, 'R clipped at -1');
    }
  }
  const pkts = audioPackets(sock);
  assert.equal(pkts.length, 5);
  assert.ok(pkts.every((p) => p.codec === 3), 'wire packets are Opus');
  assertRtpSteps(pkts);
});
