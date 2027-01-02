// Media element capture must preserve the page’s sole source ownership slot.
// Loads internal/urlbridge/webxr_shim.js in Node against a fake audio graph
// (same loading style as urlbridge_shim.test.mjs), with globals installed
// before the shim so its AudioNode hook actually engages.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runShim } from './load-shim.mjs';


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


const claimed = new WeakSet();
class Element extends EventTarget {
  volume = 0.4; muted = false; captures = 0;
  play() { return Promise.resolve(); }
  captureStream() {
    this.captures++;
    const stream = new EventTarget();
    const track = { stop() { stream.stopped = true; } };
    stream.getAudioTracks = stream.getTracks = () => [track];
    this.stream = stream;
    return stream;
  }
}
globalThis.HTMLMediaElement = Element;
class Source extends FakeAudioNode {
  constructor(ctx, { mediaElement }) {
    if (claimed.has(mediaElement)) throw new DOMException('already claimed', 'InvalidStateError');
    super(ctx);
    claimed.add(mediaElement);
  }
}
globalThis.MediaElementAudioSourceNode = Source;
FakeAudioContext.prototype.createMediaElementSource = function(el) { return new Source(this, { mediaElement: el }); };
const captures = [];
FakeAudioContext.prototype.createMediaStreamSource = function(stream) {
  const source = new FakeAudioNode(this);
  captures.push(source);
  return source;
};
runShim();
for (const useConstructor of [false, true]) {
  test(`play then page source (${useConstructor ? 'constructor' : 'factory'})`, async () => {
    const el = new Element();
    await el.play();
    const capture = captures.at(-1);
    assert.equal(el.captures, 1);
    await el.play();
    el.src = 'replacement.wav';
    el.dispatchEvent(new Event('loadeddata'));
    assert.equal(el.captures, 1);
    const gain = capture.context._edges.find(e => e.from === capture).to;
    assert.equal(gain.gain.value, 0.4);
    el.muted = true;
    el.dispatchEvent(new Event('volumechange'));
    assert.equal(gain.gain.value, 0);
    const ctx = new AudioContext();
    const source = useConstructor ? new MediaElementAudioSourceNode(ctx, { mediaElement: el }) : ctx.createMediaElementSource(el);
    source.connect(ctx.destination);
    assert.equal(capture.context._edges.filter(e => e.from === capture || e.from === gain).length, 0);
    assert.equal(el.stream.stopped, true);
    await el.play();
    assert.equal(el.captures, 1);
    assert.throws(() => ctx.createMediaElementSource(el), { name: 'InvalidStateError' });
  });
}
test('source before play never captures the element', async () => {
  const el = new Element();
  new AudioContext().createMediaElementSource(el);
  await el.play();
  assert.equal(el.captures, 0);
});
