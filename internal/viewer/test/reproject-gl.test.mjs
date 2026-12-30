// buildReprojectGL: the draw program and its once-per-session uniforms.
import assert from 'node:assert/strict';
import test from 'node:test';
import { linkProgram, Q72Viewer, useStreamFoveation } from '../web/q72-viewer.mjs';

// Records calls; constants and unlisted methods answer with something truthy.
function fakeGL(overrides = {}) {
  const calls = [];
  const gl = new Proxy({}, {
    get: (_, name) => {
      if (name in overrides) return overrides[name];
      if (/^[A-Z]/.test(name)) return name;
      return (...args) => {
        calls.push([name, ...args]);
        return name === 'getUniformLocation' ? args[1] : { name };
      };
    },
    has: () => false,
  });
  return { gl, calls };
}

const build = (opts) => {
  const v = new Q72Viewer(opts);
  const { gl, calls } = fakeGL();
  v.gl = gl;
  v.buildReprojectGL();
  return { v, calls };
};

test('sharpening is set once, from the option', () => {
  const { v, calls } = build({ sharpen: 0.2 });
  assert.equal(v.glReady, true);
  assert.deepEqual(calls.filter(([n]) => n === 'uniform1f'), [['uniform1f', 'uSharpen', 0.2]]);
});

test('a Metal scene leaves sharpening at 0, the single-tap draw', () => {
  const { calls } = build({});
  assert.equal(calls.filter(([n]) => n === 'uniform1f').length, 0);
});

test('a shader that does not compile names itself and is deleted', () => {
  const { gl, calls } = fakeGL({ getShaderParameter: () => false, getShaderInfoLog: () => 'bad' });
  assert.throws(() => linkProgram(gl, 'v', 'f', 'hud'), /hud shader compile: bad/);
  assert.equal(calls.filter(([n]) => n === 'deleteShader').length, 1);
});

test('a program that does not link names itself', () => {
  const { gl } = fakeGL({ getProgramParameter: () => false, getProgramInfoLog: () => 'no' });
  assert.throws(() => linkProgram(gl, 'v', 'f', 'reproject'), /reproject program link: no/);
});

test('the unwarp follows the connected server unless the link fixes it', () => {
  const had = Object.getOwnPropertyDescriptor(globalThis, 'window');
  globalThis.window = {};
  try {
    useStreamFoveation(null);
    assert.equal(window.__q72Fov, undefined);
    useStreamFoveation(0.4);
    assert.equal(window.__q72Fov.kx, 0.4);
    useStreamFoveation(0);
    assert.equal(window.__q72Fov.ky, 0);
    window.__q72Fov = { kx: 0.2, ky: 0.2, fixed: true };
    useStreamFoveation(0.4);
    assert.equal(window.__q72Fov.kx, 0.2);
  } finally {
    if (had) Object.defineProperty(globalThis, 'window', had);
    else delete globalThis.window;
  }
});
