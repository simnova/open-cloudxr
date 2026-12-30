// The --url page script warps each stereo picture to the encoded size.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runShim } from './load-shim.mjs';
import { fovInv1D } from '../web/foveated-unwarp.mjs';

const EYE = 2176;
const ENC = 1792;

function fakeGL(calls, linked) {
  return new Proxy({}, {
    get: (_, name) => {
      if (name === 'isContextLost') return () => false;
      if (name === 'getProgramParameter') return () => linked;
      if (/^[A-Z]/.test(name)) return name;
      return (...args) => {
        calls.push([name, ...args]);
        return name === 'getUniformLocation' ? args[1] : {};
      };
    },
  });
}

// Loads the script, starts a session and sends `poses` head poses.
async function run({ fovK, encW, linked = true, poses = 2 }) {
  const out = { gl: [], frames: [], configs: [], errors: [], canvases: [] };
  class Canvas {
    constructor() { this.width = 0; this.height = 0; this.style = {}; out.canvases.push(this); }
    getContext(kind) {
      if (kind === 'webgl2') return fakeGL(out.gl, linked);
      return { drawImage() {} };
    }
  }
  let socket;
  const stubs = {
    HTMLCanvasElement: Canvas,
    DOMPointReadOnly: class { constructor(x = 0, y = 0, z = 0, w = 1) { Object.assign(this, { x, y, z, w }); } },
    MediaStream: class {},
    VideoEncoder: class {
      state = 'configured';
      encodeQueueSize = 0;
      configure(c) { out.configs.push(c); }
      encode() {}
      close() {}
    },
    VideoFrame: class {
      constructor(source, options) { out.frames.push({ source, ...options }); }
      close() {}
    },
    WebSocket: class {
      static OPEN = 1;
      readyState = 1;
      bufferedAmount = 0;
      constructor() { socket = this; }
      send() {}
      close() {}
    },
    // A real channel would keep the test process alive.
    MessageChannel: class {
      port1 = {};
      port2 = { postMessage: () => setTimeout(() => this.port1.onmessage?.(), 0) };
    },
    navigator: { mediaDevices: { getUserMedia: async () => { throw new Error('unused'); } } },
    document: { addEventListener() {}, createElement: () => new Canvas() },
    location: { search: '' },
    window: globalThis,
    __OPENCLOUDXR_BRIDGE_CFG: { wsUrl: 'ws://test.local/', eyeW: EYE, eyeH: EYE, encW, encH: encW, fovK },
  };
  for (const [name, value] of Object.entries(stubs)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  delete globalThis.__opencloudxrShimInstalled;
  const realError = console.error;
  console.error = (...args) => out.errors.push(args.join(' '));
  try {
    runShim();
    const session = await navigator.xr.requestSession('immersive-vr');
    out.page = { width: EYE * 2, height: EYE };
    new globalThis.XRWebGLLayer(session, { canvas: out.page });
    const draw = () => session.requestAnimationFrame(draw);
    draw();
    for (let i = 1; i <= poses; i++) {
      const pose = new DataView(new ArrayBuffer(280));
      pose.setUint8(0, 1);
      pose.setBigUint64(8, BigInt(i), true);
      pose.setUint32(16, i, true);
      socket.onmessage({ data: pose.buffer });
      await new Promise((r) => setTimeout(r, 30));
    }
    await session.end();
  } finally {
    console.error = realError;
  }
  return out;
}

test('with foveation the encoder gets the warped canvas at the encoded size', async () => {
  const r = await run({ fovK: 0.4, encW: ENC });
  assert.ok(r.frames.length >= 2);
  const [left, right] = r.frames;
  assert.notEqual(left.source, r.page);
  assert.deepEqual([left.source.width, left.source.height], [ENC * 2, ENC]);
  assert.deepEqual(left.visibleRect, { x: 0, y: 0, width: ENC, height: ENC });
  assert.deepEqual(right.visibleRect, { x: ENC, y: 0, width: ENC, height: ENC });
  assert.deepEqual([r.configs[0].width, r.configs[0].height], [ENC, ENC]);
  const uniforms = Object.fromEntries(r.gl.filter(([n]) => n.startsWith('uniform')).map(([, k, ...v]) => [k, v]));
  assert.deepEqual(uniforms, { uEnc: [ENC, ENC], uK: [0.4], uPage: [EYE * 2, EYE], uEye: [EYE, EYE] });
  assert.deepEqual(r.gl.filter(([n]) => n === 'pixelStorei'), [['pixelStorei', 'UNPACK_PREMULTIPLY_ALPHA_WEBGL', true]]);
  // One program for the whole session.
  assert.equal(r.gl.filter(([n]) => n === 'linkProgram').length, 1);
});

test('without foveation the page canvas goes to the encoder untouched', async () => {
  const r = await run({ fovK: 0, encW: EYE });
  assert.equal(r.frames[0].source, r.page);
  assert.deepEqual(r.frames[1].visibleRect, { x: EYE, y: 0, width: EYE, height: EYE });
  assert.equal(r.gl.length, 0);
});

test('a warp that cannot be built sends no pictures and is not retried on every frame', async () => {
  const r = await run({ fovK: 0.4, encW: ENC, linked: false, poses: 4 });
  assert.equal(r.frames.length, 0);
  assert.equal(r.errors.filter((e) => e.includes('warp failed')).length, 1);
});

test("the shader's formula is the inverse the viewer expects", () => {
  // at = 0.5 + sign(d) * 0.5 * e / (1 + k - k * e), as in WARP_FS.
  for (const x of [0, 0.2, 0.5, 0.71, 1]) {
    const e = Math.abs(x - 0.5) * 2;
    const at = 0.5 + Math.sign(x - 0.5) * 0.5 * e / (1.4 - 0.4 * e);
    assert.ok(Math.abs(at - fovInv1D(x, 0.5, 0.4)) < 1e-9);
  }
});
