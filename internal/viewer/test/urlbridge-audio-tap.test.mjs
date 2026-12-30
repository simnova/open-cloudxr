// Parallel audio tap rewiring: the headset tap must stay in step with the
// page's connection to ctx.destination across disconnect() variants.
// Loads internal/urlbridge/webxr_shim.js in Node against a fake audio graph
// (same loading style as urlbridge_shim.test.mjs), with globals installed
// before the shim so its AudioNode hook actually engages.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const shimPath = path.resolve(here, '../../urlbridge/webxr_shim.js');

// ---- Fake Web Audio graph --------------------------------------------------
// connect(dst, output, input) records a directed edge and returns dst.
// disconnect() / disconnect(dst) / disconnect(dst, output) / disconnect(output)
// removes matching edges, mirroring the Web Audio signatures the shim hooks.
let nodeSeq = 0;

class FakeAudioNode {
  constructor(ctx, name, { numberOfOutputs = 1, numberOfInputs = 1 } = {}) {
    this.context = ctx;
    this.name = name || `node-${++nodeSeq}`;
    this.numberOfOutputs = numberOfOutputs;
    this.numberOfInputs = numberOfInputs;
    this._throwOnDisconnect = null;
    this._throwOnDisconnectTo = null;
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
    const dup = edges.some((e) => e.from === this && e.to === dst && e.output === output && e.input === input);
    if (!dup) edges.push({ from: this, to: dst, output, input });
    return dst;
  }

  disconnect(...args) {
    if (this._throwOnDisconnect) throw this._throwOnDisconnect;
    const isOutputForm = typeof args[0] === 'number';
    const dst = isOutputForm ? undefined : args[0];
    if (dst && dst === this._throwOnDisconnectTo) throw new Error('native tap disconnect boom');
    const output = isOutputForm ? args[0] : (args.length >= 2 ? args[1] : undefined);
    if (output !== undefined &&
        (!Number.isInteger(output) || output < 0 || output >= this.numberOfOutputs)) {
      throw new RangeError(`output ${output} out of range for ${this.name}`);
    }
    this.context._edges = this.context._edges.filter((e) => {
      if (e.from !== this) return true;
      if (args.length === 0) return false;
      if (isOutputForm) return e.output !== output;
      if (e.to !== dst) return true;
      return output !== undefined && e.output !== output;
    });
    return undefined;
  }
}

class FakeGainNode extends FakeAudioNode {
  constructor(ctx, name) {
    super(ctx, name);
    this.gain = { value: 1 };
  }
}

class FakeOscillatorNode extends FakeAudioNode {
  start() { this.started = true; }
}

// No audioWorklet and no createScriptProcessor: ensureContextTap still
// creates the tap bus gain, which is all these graph assertions need.
class FakeAudioContext {
  constructor() {
    this.sampleRate = 48000;
    this.state = 'running';
    this._edges = [];
    this._nodes = [];
    this._gainSeq = 0;
    this._oscSeq = 0;
    this._throwOnCreateGain = null;
    this.destination = new FakeAudioNode(this, 'destination', { numberOfOutputs: 0 });
  }
  addEventListener() {}
  resume() { return Promise.resolve(); }
  suspend() { return Promise.resolve(); }
  createGain() {
    if (this._throwOnCreateGain) throw this._throwOnCreateGain;
    return new FakeGainNode(this, `gain-${++this._gainSeq}`);
  }
  createOscillator() { return new FakeOscillatorNode(this, `osc-${++this._oscSeq}`); }
}

// ---- Browser stubs (installed before loading the shim) ---------------------
class FakeCanvas {
  getContext() { return null; }
}
class FakePoint {
  constructor(x = 0, y = 0, z = 0, w = 1) { Object.assign(this, { x, y, z, w }); }
}
class FakeWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  constructor() {
    this.readyState = FakeWebSocket.OPEN;
    this.bufferedAmount = 0;
    this.sent = [];
  }
  send(data) { this.sent.push(data); }
  close() { this.readyState = 3; }
}
// Timer-backed channel: Node's real MessagePort would keep the runner alive.
class FakeMessageChannel {
  constructor() {
    const port1 = { onmessage: null };
    this.port1 = port1;
    this.port2 = { postMessage: () => setTimeout(() => port1.onmessage?.(), 0) };
  }
}

globalThis.window = globalThis;
window.__OPENCLOUDXR_BRIDGE_CFG = { wsUrl: 'ws://test.local/api/url-bridge' };
Object.defineProperty(globalThis, 'navigator', {
  value: { mediaDevices: { getUserMedia: async () => { throw new Error('unused'); } } },
  configurable: true,
});
Object.defineProperty(globalThis, 'WebSocket', { value: FakeWebSocket, configurable: true, writable: true });
Object.defineProperty(globalThis, 'MessageChannel', { value: FakeMessageChannel, configurable: true, writable: true });
globalThis.HTMLCanvasElement = FakeCanvas;
globalThis.DOMPointReadOnly = FakePoint;
globalThis.AudioNode = FakeAudioNode;
globalThis.AudioContext = FakeAudioContext;
globalThis.document = {
  addEventListener() {},
  createElement() { return new FakeCanvas(); },
};

new Function(fs.readFileSync(shimPath, 'utf8'))();

// ---- Graph helpers ---------------------------------------------------------
function hasEdge(ctx, from, to, output) {
  return ctx._edges.some((e) => e.from === from && e.to === to && (output === undefined || e.output === output));
}
function tapEdges(ctx, src) {
  return ctx._tapBus ? ctx._edges.filter((e) => e.from === src && e.to === ctx._tapBus) : [];
}
function outputsTo(ctx, src, to) {
  return ctx._edges.filter((e) => e.from === src && e.to === to).map((e) => e.output).sort((a, b) => a - b);
}
// Connect src to ctx.destination and capture the tap bus from the one extra
// edge the hook adds (src -> bus).
function connectToDestination(src, ...rest) {
  const ctx = src.context;
  const before = new Set(ctx._edges);
  const ret = src.connect(ctx.destination, ...rest);
  const added = ctx._edges.filter((e) => !before.has(e) && e.from === src);
  const tap = added.find((e) => e.to !== ctx.destination);
  if (tap) ctx._tapBus = tap.to;
  return { ret, bus: ctx._tapBus };
}
// Number of distinct simple paths from `from` to `to` in the fake graph.
// gain->bus plus gain->filter->bus counts 2 (doubled sound).
function countPaths(ctx, from, to) {
  let count = 0;
  const walk = (node, seen) => {
    if (node === to) { count++; return; }
    if (seen.has(node)) return;
    seen.add(node);
    for (const e of ctx._edges.filter((x) => x.from === node)) walk(e.to, new Set(seen));
  };
  walk(from, new Set());
  return count;
}

// ---- Tests -----------------------------------------------------------------

test('disconnect(destination) removes the tap: a page mute is silent in the headset', () => {
  const ctx = new FakeAudioContext();
  const src = ctx.createGain();
  const { ret, bus } = connectToDestination(src);
  assert.equal(ret, ctx.destination, 'connect returns the native destination');
  assert.ok(bus, 'tap bus captured');
  assert.ok(hasEdge(ctx, src, ctx.destination), 'native edge to destination');
  assert.ok(hasEdge(ctx, src, bus, 0), 'tap edge present');
  assert.equal(countPaths(ctx, src, bus), 1);

  assert.equal(src.disconnect(ctx.destination), undefined, 'disconnect returns undefined');
  assert.ok(!hasEdge(ctx, src, ctx.destination), 'destination edge removed');
  assert.ok(!hasEdge(ctx, src, bus), 'tap edge removed with it');
  assert.equal(countPaths(ctx, src, bus), 0, 'nothing reaches the headset tap');
});

test('three.js setFilter rewiring leaves exactly one tap path (no doubling)', () => {
  const ctx = new FakeAudioContext();
  const gain = ctx.createGain();
  const filter = ctx.createGain();
  const { bus } = connectToDestination(gain);
  assert.ok(hasEdge(ctx, gain, bus));

  // AudioListener.setFilter(): detach from destination, insert the filter.
  gain.disconnect(ctx.destination);
  gain.connect(filter);
  filter.connect(ctx.destination);

  assert.ok(!hasEdge(ctx, gain, ctx.destination));
  assert.ok(!hasEdge(ctx, gain, bus), 'old direct tap removed');
  assert.ok(hasEdge(ctx, gain, filter), 'gain now feeds the filter');
  assert.ok(hasEdge(ctx, filter, ctx.destination));
  assert.ok(hasEdge(ctx, filter, bus), 'filter tapped instead');
  assert.equal(countPaths(ctx, gain, bus), 1, 'exactly one path to the headset');
});

test('disconnect() then reconnecting to destination restores the tap', () => {
  const ctx = new FakeAudioContext();
  const src = ctx.createGain();
  const other = ctx.createGain();
  src.connect(other);
  const { bus } = connectToDestination(src);
  assert.ok(hasEdge(ctx, src, bus));

  src.disconnect();
  assert.ok(!hasEdge(ctx, src, ctx.destination), 'disconnect() drops destination');
  assert.ok(!hasEdge(ctx, src, other), 'disconnect() drops unrelated edges too');
  assert.ok(!hasEdge(ctx, src, bus), 'disconnect() drops the tap');

  const { ret } = connectToDestination(src);
  assert.equal(ret, ctx.destination);
  assert.ok(hasEdge(ctx, src, ctx.destination), 'reconnected to destination');
  assert.ok(hasEdge(ctx, src, bus, 0), 'tap restored on reconnect');
  assert.equal(countPaths(ctx, src, bus), 1);
});

test('disconnect(otherNode) and disconnect(otherNode, output) leave the tap alone', () => {
  const ctx = new FakeAudioContext();
  const src = ctx.createGain();
  const other = ctx.createGain();
  const { bus } = connectToDestination(src);
  src.connect(other);

  src.disconnect(other);
  assert.ok(!hasEdge(ctx, src, other), 'unrelated edge removed');
  assert.ok(hasEdge(ctx, src, ctx.destination), 'destination edge untouched');
  assert.ok(hasEdge(ctx, src, bus, 0), 'tap untouched by unrelated disconnect');

  src.connect(other);
  src.disconnect(other, 0);
  assert.ok(!hasEdge(ctx, src, other));
  assert.ok(hasEdge(ctx, src, bus, 0), 'tap untouched by disconnect(other, output)');
  assert.equal(countPaths(ctx, src, bus), 1);
});

test('multi-output node: output index is passed to the tap and tracked per output', () => {
  const ctx = new FakeAudioContext();
  const src = new FakeAudioNode(ctx, 'multi', { numberOfOutputs: 2 });

  const { bus } = connectToDestination(src, 1);
  assert.ok(bus, 'tap bus captured');
  assert.deepEqual(outputsTo(ctx, src, ctx.destination), [1]);
  assert.deepEqual(outputsTo(ctx, src, bus), [1], 'tap carries output 1, not default 0');

  src.connect(ctx.destination, 0);
  assert.deepEqual(outputsTo(ctx, src, bus), [0, 1], 'both outputs tapped');

  src.disconnect(ctx.destination, 0);
  assert.deepEqual(outputsTo(ctx, src, ctx.destination), [1], 'output 0 destination dropped');
  assert.deepEqual(outputsTo(ctx, src, bus), [1], 'output 0 tap dropped, output 1 kept');

  src.disconnect(1);
  assert.deepEqual(outputsTo(ctx, src, ctx.destination), [], 'disconnect(output) drops destination');
  assert.deepEqual(outputsTo(ctx, src, bus), [], 'disconnect(output) drops the tap');

  // Reconnecting one output taps only that output; disconnect(destination)
  // then removes every output's tap.
  src.connect(ctx.destination, 1);
  assert.deepEqual(outputsTo(ctx, src, bus), [1]);
  src.connect(ctx.destination, 0);
  src.disconnect(ctx.destination);
  assert.deepEqual(outputsTo(ctx, src, ctx.destination), []);
  assert.deepEqual(outputsTo(ctx, src, bus), [], 'disconnect(destination) drops all output taps');
});

test('native exceptions propagate unchanged and do not disturb the tap', () => {
  const ctx = new FakeAudioContext();
  const src = ctx.createGain();
  const { bus } = connectToDestination(src);

  const boom = new Error('native disconnect boom');
  src._throwOnDisconnect = boom;
  let caught = null;
  try { src.disconnect(ctx.destination); } catch (e) { caught = e; }
  assert.equal(caught, boom, 'the exact native exception escapes');
  assert.ok(hasEdge(ctx, src, ctx.destination), 'failed native disconnect changed nothing');
  assert.ok(hasEdge(ctx, src, bus), 'tap sync must not run when the native call throws');

  src._throwOnDisconnect = null;
  src.disconnect(ctx.destination);
  assert.ok(!hasEdge(ctx, src, bus), 'tap sync runs once the native disconnect succeeds');

  const bad = new FakeAudioNode(ctx, 'single-out', { numberOfOutputs: 1 });
  assert.throws(() => bad.connect(ctx.destination, 5), RangeError);
  assert.ok(!hasEdge(ctx, bad, ctx.destination));
  assert.ok(!hasEdge(ctx, bad, bus), 'no tap edge when the native connect throws');
});

test('a tap failure never breaks page audio', () => {
  const ctx = new FakeAudioContext();
  const src = ctx.createGain();
  ctx._throwOnCreateGain = new Error('tap creation boom');
  let ret;
  assert.doesNotThrow(() => { ret = src.connect(ctx.destination); });
  assert.equal(ret, ctx.destination, 'native connect result preserved');
  assert.ok(hasEdge(ctx, src, ctx.destination), 'native destination edge still recorded');
  ctx._throwOnCreateGain = null;
});

test('a failing tap disconnect is swallowed and tracking still resets', () => {
  const ctx = new FakeAudioContext();
  const src = ctx.createGain();
  const { bus } = connectToDestination(src);
  assert.ok(hasEdge(ctx, src, bus));

  src._throwOnDisconnectTo = bus;
  let ret;
  assert.doesNotThrow(() => { ret = src.disconnect(ctx.destination); });
  assert.equal(ret, undefined, 'native disconnect result preserved');
  assert.ok(!hasEdge(ctx, src, ctx.destination), 'native disconnect applied');

  src._throwOnDisconnectTo = null;
  src.connect(ctx.destination);
  assert.ok(hasEdge(ctx, src, ctx.destination));
  assert.equal(tapEdges(ctx, src).length, 1, 'exactly one tap edge after reconnect');
  src.disconnect(ctx.destination);
  assert.ok(!hasEdge(ctx, src, bus), 'tap removed cleanly once it stops failing');
});
