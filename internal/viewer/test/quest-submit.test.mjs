// quest-submit.test.mjs — Quest XR draw path (drawEye) deferred stereo pass:
// eye 1 immediately follows eye 0 with no intervening GL call in
// drawTrackedPair, so pass-start state (FBO bind, program, VAO, texture
// unit, depth, sampler + program-global FOV uniforms) is issued once for
// eye 0 only. Per-eye state (viewport, colorTexture attach, texture bind,
// uFlipY, homography) and all validation/GL-error handling are preserved,
// as is the full standalone (!deferHud) path. Mock GL only; no XR/browser.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Q72Viewer } from '../web/q72-viewer.mjs';

const H = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);

function makeMockGl() {
  const calls = [];
  const rec = (name) => (...args) => { calls.push({ name, args }); };
  const gl = {
    FRAMEBUFFER: 'FRAMEBUFFER', COLOR_ATTACHMENT0: 'COLOR_ATTACHMENT0',
    TEXTURE_2D: 'TEXTURE_2D', TEXTURE0: 'TEXTURE0', DEPTH_TEST: 'DEPTH_TEST',
    ARRAY_BUFFER: 'ARRAY_BUFFER', FLOAT: 'FLOAT', TRIANGLES: 'TRIANGLES',
    FRAMEBUFFER_COMPLETE: 'COMPLETE', NO_ERROR: 0,
    bindFramebuffer: rec('bindFramebuffer'),
    framebufferTexture2D: rec('framebufferTexture2D'),
    viewport: rec('viewport'),
    disable: rec('disable'),
    useProgram: rec('useProgram'),
    bindVertexArray: rec('bindVertexArray'),
    bindBuffer: rec('bindBuffer'),
    enableVertexAttribArray: rec('enableVertexAttribArray'),
    vertexAttribPointer: rec('vertexAttribPointer'),
    activeTexture: rec('activeTexture'),
    bindTexture: rec('bindTexture'),
    uniform1i: rec('uniform1i'),
    uniform2f: rec('uniform2f'),
    uniform1f: rec('uniform1f'),
    uniformMatrix3fv: rec('uniformMatrix3fv'),
    drawArrays: rec('drawArrays'),
    checkFramebufferStatus: rec('checkFramebufferStatus'),
    getError: rec('getError'),
  };
  // checkFramebufferStatus must return gl.FRAMEBUFFER_COMPLETE (record + return).
  gl.checkFramebufferStatus = (...args) => {
    calls.push({ name: 'checkFramebufferStatus', args });
    return gl.FRAMEBUFFER_COMPLETE;
  };
  gl.getError = (...args) => { calls.push({ name: 'getError', args }); return gl.NO_ERROR; };
  return { gl, calls };
}

const byName = (calls, name) => calls.filter((c) => c.name === name);

function makeView(colorTexture, vp) {
  return { __sub: { colorTexture, viewport: vp } };
}

function makeViewer() {
  const { gl, calls } = makeMockGl();
  const v = new Q72Viewer({
    url: 'https://127.0.0.1:4433/q72b',
    certHashHex: '00'.repeat(32),
    audioEngine: { start: async () => {}, stop: async () => {}, summary: () => null },
  });
  const texL = { id: 'xrTexL' }, texR = { id: 'xrTexR' };
  v.gl = gl;
  v.xrBinding = { getViewSubImage: (_layer, view) => view.__sub };
  v.projLayer = {};
  v.xrFBO = { id: 'xrFBO' };
  v.rprog = { id: 'rprog' };
  v.rvao = { id: 'rvao' };
  v.rquad = { id: 'rquad' };
  v.rloc = {
    t: 'locT', H: 'locH', p: 0,
    uFovCenter: 'locFovCenter', uFovK: 'locFovK', uFlipY: 'locFlipY',
  };
  v.rtexRing = [[{ id: 'srcL0' }, { id: 'srcR0' }], [{}, {}], [{}, {}]];
  v.activeTexSlot = 0;
  v.rtex = v.rtexRing[0];
  v.texTopDown = [false, true]; // per-eye: eye 1 flip differs, must still issue
  v.enableHud = false;
  v._boundXrColorTex = null;
  v._glCheckedDraws = 99; // skip first-draw verify except where a test opts in
  const views = [
    makeView(texL, { x: 0, y: 0, width: 2176, height: 2176 }),
    makeView(texR, { x: 2176, y: 0, width: 2176, height: 2176 }),
  ];
  return { v, calls, views, texL, texR };
}

test('deferred stereo pair: pass-start GL state issued once, per-eye state twice', () => {
  const { v, calls, views, texL, texR } = makeViewer();
  v.drawEye(0, views[0], H, views, true);
  v.drawEye(1, views[1], H, views, true);

  // Pass-start state: exactly once (eye 0), not re-issued for eye 1.
  assert.equal(byName(calls, 'bindFramebuffer').length, 1, 'FBO bind once per stereo pass');
  assert.equal(byName(calls, 'bindVertexArray').length, 1, 'VAO bind once per stereo pass');
  assert.equal(byName(calls, 'useProgram').length, 1);
  assert.equal(byName(calls, 'activeTexture').length, 1);
  assert.equal(byName(calls, 'disable').length, 1, 'depth disable once');
  assert.equal(byName(calls, 'uniform1i').length, 1, 'sampler uniform once');
  const fov = byName(calls, 'uniform2f');
  assert.equal(fov.length, 2, 'FOV center+K uploaded once, not per eye');
  assert.deepEqual(fov[0].args, ['locFovCenter', 0.5, 0.5]);
  assert.deepEqual(fov[1].args, ['locFovK', 0, 0]);

  // Per-eye state: still issued for both eyes, with each eye's own values.
  assert.equal(byName(calls, 'viewport').length, 2);
  assert.deepEqual(byName(calls, 'viewport')[1].args, [glViewportX(views), 0, 2176, 2176]);
  const attaches = byName(calls, 'framebufferTexture2D');
  assert.equal(attaches.length, 2, 'distinct per-eye colorTextures still attach');
  assert.equal(attaches[0].args[3], texL);
  assert.equal(attaches[1].args[3], texR);
  const binds = byName(calls, 'bindTexture');
  assert.equal(binds.length, 2);
  assert.equal(binds[0].args[1], v.rtexRing[0][0]);
  assert.equal(binds[1].args[1], v.rtexRing[0][1]);
  const flips = byName(calls, 'uniform1f');
  assert.equal(flips.length, 2, 'uFlipY is per-eye');
  assert.deepEqual(flips.map((c) => c.args), [['locFlipY', 0], ['locFlipY', 1]]);
  assert.equal(byName(calls, 'uniformMatrix3fv').length, 2, 'homography per eye');
  assert.equal(byName(calls, 'drawArrays').length, 2, 'one draw per eye');
});

function glViewportX(views) { return views[1].__sub.viewport.x; }

test('standalone eye (!deferHud) still issues the full pass-start state', () => {
  const { v, calls, views } = makeViewer();
  v.drawEye(1, views[1], H, views, false);
  assert.equal(byName(calls, 'bindFramebuffer').length, 1);
  assert.equal(byName(calls, 'bindVertexArray').length, 1);
  assert.equal(byName(calls, 'useProgram').length, 1);
  assert.equal(byName(calls, 'uniform2f').length, 2);
  assert.equal(byName(calls, 'drawArrays').length, 1);
});

test('new XR frame re-binds FBO and re-attaches (skip is per-pass, not forever)', () => {
  const { v, calls, views } = makeViewer();
  const pair = () => {
    v.drawEye(0, views[0], H, views, true);
    v.drawEye(1, views[1], H, views, true);
  };
  pair();
  v._boundXrColorTex = null; // drawTrackedPair does this per new XR frame
  pair();
  assert.equal(byName(calls, 'bindFramebuffer').length, 2, 'once per frame/pass');
  assert.equal(byName(calls, 'framebufferTexture2D').length, 4, 'attach re-issued after reset');
  assert.equal(byName(calls, 'drawArrays').length, 4);
});

test('first-draw GL verification retained: one status check + getError, then skipped', () => {
  const { v, calls, views } = makeViewer();
  v._glCheckedDraws = 0;
  v.drawEye(0, views[0], H, views, true);
  v.drawEye(1, views[1], H, views, true);
  assert.equal(byName(calls, 'checkFramebufferStatus').length, 1);
  assert.equal(byName(calls, 'getError').length, 1);
  assert.equal(v._glCheckedDraws, 2);
});

test('error handling preserved: non-finite homography throws before any draw', () => {
  const { v, calls, views } = makeViewer();
  const bad = new Float32Array(9); bad[8] = 1; bad[4] = NaN;
  assert.throws(() => v.drawEye(0, views[0], bad, views, true), /homography non-finite/);
  assert.equal(byName(calls, 'drawArrays').length, 0);
});

test('missing XR sub-image throws and draws nothing', () => {
  const { v, calls } = makeViewer();
  assert.throws(() => v.drawEye(0, { __sub: {} }, H, null, true), /missing XR sub-image/);
  assert.equal(byName(calls, 'drawArrays').length, 0);
  assert.equal(byName(calls, 'bindFramebuffer').length, 0);
});
