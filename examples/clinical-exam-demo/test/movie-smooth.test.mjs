// test/movie-smooth.test.mjs — offline tests for the smooth 'blit' movie
// path in quest-movie.mjs. Executes the real in-page START_SCRIPT in a vm
// against a fake host/GL/canvas/MediaRecorder page, so no Quest/browser is
// needed: it proves pacing (the actual registered 8ms timer polling
// submittedFrames, anchored 30fps slots with bounded drift compensation
// and no catch-up burst), the direct-to-default-framebuffer draw when
// the drawing buffer is exactly the movie size (no FBO/blit pass) with
// the FBO+blit fallback kept for any other size (source blitted to the
// real drawing-buffer size, LINEAR/NEAREST; undefined = movie size;
// zero/lost/missing-blit ticks fail without recording/allocation),
// GPU result instead of
// pixel readback, dedicated-VAO isolation plus GL-state/canvas-size
// restoration, recorder wiring, stalled-movie rejection, and the
// legacy fallback when smooth prerequisites are missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  START_SCRIPT,
  STALLED_MOVIE_MIN_DURATION_MS,
  frameIntervalStats,
  instrumentHost,
  saveMovie,
  startMovie,
} from './quest-movie.mjs';

// ---- fake WebGL2 context -------------------------------------------------
const GLC = {
  FRAMEBUFFER: 36160, READ_FRAMEBUFFER: 36008, DRAW_FRAMEBUFFER: 36009,
  FRAMEBUFFER_BINDING: 36006, READ_FRAMEBUFFER_BINDING: 36010,
  DRAW_FRAMEBUFFER_BINDING: 36011, FRAMEBUFFER_COMPLETE: 36053,
  CURRENT_PROGRAM: 35741, VIEWPORT: 2978, SCISSOR_TEST: 3089,
  ARRAY_BUFFER_BINDING: 34964, ACTIVE_TEXTURE: 34016,
  TEXTURE0: 33984, TEXTURE1: 33985, TEXTURE_BINDING_2D: 34067,
  TEXTURE_2D: 3553, TEXTURE_MIN_FILTER: 10241, TEXTURE_MAG_FILTER: 10240,
  LINEAR: 9729, NEAREST: 9728, CLAMP_TO_EDGE: 33071,
  RGBA8: 32856, RGBA: 6408, UNSIGNED_BYTE: 5121, COLOR_ATTACHMENT0: 36064,
  VERTEX_SHADER: 35633, FRAGMENT_SHADER: 35632, COMPILE_STATUS: 35713,
  LINK_STATUS: 35717, ARRAY_BUFFER: 34962, STATIC_DRAW: 35044, FLOAT: 5126,
  TRIANGLES: 4, COLOR_BUFFER_BIT: 16384, NO_ERROR: 0, INVALID_OPERATION: 1282,
  VERTEX_ARRAY_BINDING: 36179,
};

function makeFakeGL(overrides = {}) {
  const calls = {
    readPixels: 0, blit: [], drawArrays: 0, deletes: [], creates: [], flush: 0,
    boundTextures: [], drawArraysBoundTex: null, drawArraysDrawFbo: undefined,
    drawArraysDrawFboTex: null, createdTextures: [], createdFramebuffers: [],
    drawArraysViewport: null,
    attribPointer: [], drawArraysBoundVao: undefined, drawArraysAttrib0: null,
  };
  // The viewer's VAO, bound before the movie starts, with its own loc-0
  // attrib state. The movie must never overwrite it: a movie VAO is a
  // different object, and prevVao is restored after every blit.
  const prevVao = {
    kind: 'prevVao',
    attribs: { 0: { enabled: true, buffer: 'prevBuf', size: 3 } },
  };
  const defaultVao = { kind: 'defaultVao', attribs: {} };
  const current = {
    readFbo: 'prevReadFbo', drawFbo: 'prevDrawFbo', prog: 'prevProg',
    vp: [0, 0, 111, 222], buf: 'prevBuf', activeTex: GLC.TEXTURE1,
    scissor: true, err: 0, vao: prevVao,
  };
  const boundVaoObj = () => current.vao || defaultVao;
  const texBindings = { [GLC.TEXTURE0]: 'prevTex0', [GLC.TEXTURE1]: 'prevTex1' };
  let nextId = 0;
  const obj = (kind) => ({ kind, id: ++nextId });
  const gl = {
    ...GLC,
    canvas: null,
    getParameter(p) {
      if (p === GLC.VIEWPORT) return current.vp.slice();
      if (p === GLC.ACTIVE_TEXTURE) return current.activeTex;
      if (p === GLC.TEXTURE_BINDING_2D) return texBindings[current.activeTex];
      if (p === GLC.READ_FRAMEBUFFER_BINDING) return current.readFbo;
      if (p === GLC.DRAW_FRAMEBUFFER_BINDING || p === GLC.FRAMEBUFFER_BINDING) return current.drawFbo;
      if (p === GLC.CURRENT_PROGRAM) return current.prog;
      if (p === GLC.ARRAY_BUFFER_BINDING) return current.buf;
      if (p === GLC.VERTEX_ARRAY_BINDING) return current.vao;
      return null;
    },
    isEnabled(p) { return p === GLC.SCISSOR_TEST ? current.scissor : false; },
    enable(p) { if (p === GLC.SCISSOR_TEST) current.scissor = true; },
    disable(p) { if (p === GLC.SCISSOR_TEST) current.scissor = false; },
    getError() { const e = current.err; current.err = 0; return e; },
    isContextLost() { return !!overrides.contextLost; },
    createShader: () => obj('shader'),
    shaderSource() {}, compileShader() {},
    getShaderParameter() { return !overrides.shaderFail; },
    getShaderInfoLog: () => '',
    createProgram: () => obj('program'),
    attachShader() {}, linkProgram() {},
    getProgramParameter() { return !overrides.shaderFail; },
    getProgramInfoLog: () => '',
    deleteShader() { calls.deletes.push('shader'); },
    deleteProgram() { calls.deletes.push('program'); },
    createTexture: () => {
      calls.creates.push('texture');
      const tex = obj('texture');
      calls.createdTextures.push(tex);
      return tex;
    },
    deleteTexture() { calls.deletes.push('texture'); },
    createFramebuffer: () => {
      calls.creates.push('framebuffer');
      const fbo = obj('framebuffer');
      calls.createdFramebuffers.push(fbo);
      return fbo;
    },
    deleteFramebuffer() { calls.deletes.push('framebuffer'); },
    createBuffer: () => obj('buffer'),
    deleteBuffer() { calls.deletes.push('buffer'); },
    createVertexArray() { const v = obj('vertexarray'); v.attribs = {}; return v; },
    deleteVertexArray(v) { calls.deletes.push('vertexarray'); if (v) v.deleted = true; },
    bindVertexArray(v) { current.vao = v || null; },
    bindTexture(_t, tex) { texBindings[current.activeTex] = tex; calls.boundTextures.push(tex); },
    texParameteri() {}, texImage2D() {},
    getTexParameter() { return GLC.NEAREST; },
    bindFramebuffer(target, fbo) {
      if (target === GLC.READ_FRAMEBUFFER) current.readFbo = fbo;
      else current.drawFbo = fbo;
    },
    framebufferTexture2D(_target, _attachment, _texTarget, tex) {
      if (current.drawFbo && current.drawFbo.kind === 'framebuffer') current.drawFbo.tex = tex;
    },
    checkFramebufferStatus() {
      return overrides.incompleteFBO ? 36061 : GLC.FRAMEBUFFER_COMPLETE;
    },
    viewport(x, y, w, h) { current.vp = [x, y, w, h]; },
    useProgram(p) { current.prog = p; },
    bindBuffer(_t, b) { current.buf = b; },
    bufferData() {},
    enableVertexAttribArray(loc) {
      const vao = boundVaoObj();
      vao.attribs[loc] = { ...(vao.attribs[loc] || {}), enabled: true };
    },
    disableVertexAttribArray(loc) {
      const vao = boundVaoObj();
      if (vao.attribs[loc]) vao.attribs[loc].enabled = false;
    },
    vertexAttribPointer(loc, size) {
      calls.attribPointer.push(loc);
      const vao = boundVaoObj();
      vao.attribs[loc] = {
        enabled: !!(vao.attribs[loc] && vao.attribs[loc].enabled),
        buffer: current.buf, size,
      };
    },
    activeTexture(t) { current.activeTex = t; },
    getAttribLocation: () => 0,
    getUniformLocation: () => ({ kind: 'uniform' }),
    uniform1i() {},
    drawArrays() {
      calls.drawArrays++;
      calls.drawArraysBoundTex = texBindings[current.activeTex];
      calls.drawArraysBoundVao = current.vao;
      calls.drawArraysDrawFbo = current.drawFbo;
      calls.drawArraysDrawFboTex =
        current.drawFbo && current.drawFbo.kind === 'framebuffer'
          ? current.drawFbo.tex || null
          : null;
      calls.drawArraysViewport = current.vp.slice();
      calls.drawArraysAttrib0 = { ...(boundVaoObj().attribs[0] || {}) };
      if (overrides.failDraw) current.err = GLC.INVALID_OPERATION;
    },
    blitFramebuffer(...args) {
      calls.blit.push(args);
      if (overrides.failBlit) current.err = GLC.INVALID_OPERATION;
    },
    flush() { calls.flush++; },
    readPixels() { calls.readPixels++; },
  };
  return { gl, calls, current, C: GLC, prevVao, defaultVao, boundVaoObj, overrides };
}

// ---- fake page ------------------------------------------------------------
function makeVideoStream() {
  const tracks = [{ kind: 'video', stopped: false, stop() { this.stopped = true; } }];
  return {
    tracks,
    addTrack(t) { tracks.push(t); },
    getTracks: () => tracks.slice(),
    getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
    getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
  };
}

function makeCanvas(w, h) {
  const c = {
    width: w, height: h, captureStreamCalls: [], brush: null,
    getContext(type) {
      if (type !== '2d') return null;
      if (!c.brush) {
        c.brush = { drawImageCalls: [], drawImage(...a) { this.drawImageCalls.push(a); } };
      }
      return c.brush;
    },
    captureStream(fps) {
      c.captureStreamCalls.push(fps);
      return makeVideoStream();
    },
  };
  return c;
}

function setupPage(overrides = {}) {
  let now = 1000;
  const glInfo = overrides.noGL ? null : makeFakeGL(overrides);
  const hostCanvas = makeCanvas(1600, 900);
  if (overrides.noHostCaptureStream) delete hostCanvas.captureStream;
  if (glInfo) glInfo.gl.canvas = hostCanvas;
  if (glInfo && overrides.drawingBufferWidth !== undefined) {
    glInfo.gl.drawingBufferWidth = overrides.drawingBufferWidth;
  }
  if (glInfo && overrides.drawingBufferHeight !== undefined) {
    glInfo.gl.drawingBufferHeight = overrides.drawingBufferHeight;
  }
  // Production shape: the drawing buffer follows canvas.width/height, so
  // it is inexact at the preview size and exact only after the movie
  // resizes the host canvas to 1280x670.
  if (glInfo && overrides.drawingBufferTracksCanvas) {
    Object.defineProperties(glInfo.gl, {
      drawingBufferWidth: { configurable: true, get: () => hostCanvas.width },
      drawingBufferHeight: { configurable: true, get: () => hostCanvas.height },
    });
  }
  if (overrides.missingBlit && glInfo) delete glInfo.gl.blitFramebuffer;
  if (overrides.noVAO && glInfo) delete glInfo.gl.createVertexArray;

  const swapTex = { kind: 'swapTex' };
  const surface = { kind: 'snapshotSurface' };
  const snapshotCalls = [];
  const defaultViews = new Array(22).fill(0);
  defaultViews[6] = 1;
  defaultViews[17] = 1;
  const state = {
    defaultViews, gl: glInfo ? glInfo.gl : null, swapTex,
    swapW: 3584, swapH: 1792, submittedFrames: 0, frameIdx: 0,
  };
  const audioTrack = { kind: 'audio', stopped: false, stop() { this.stopped = true; } };
  const destStream = {
    getAudioTracks: () => [audioTrack],
    getTracks: () => [audioTrack],
    getVideoTracks: () => [],
    addTrack() {},
  };
  const audioCtx = {
    createMediaStreamDestination: () => ({ stream: destStream, connect() {} }),
    createMediaStreamSource: () => ({
      connectCalls: [], connect(d) { this.connectCalls.push(d); }, disconnect() {},
    }),
  };
  const playNode = {
    context: audioCtx, connectCalls: [], disconnectCalls: [],
    connect(d) { this.connectCalls.push(d); },
    disconnect(d) { this.disconnectCalls.push(d); },
  };
  const recorders = [];
  class FakeMediaRecorder {
    constructor(stream, options) {
      this.stream = stream; this.options = options; this.state = 'inactive';
      recorders.push(this);
    }
    start(t) { this.startedWith = t; this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      const cb = this.onstop;
      if (cb) queueMicrotask(() => cb());
    }
  }
  const createdCanvases = [];
  const documentFake = {
    createElement: () => { const c = makeCanvas(0, 0); createdCanvases.push(c); return c; },
    getElementById: (id) => (id === 'q72gl' ? hostCanvas : null),
  };
  const pendingRaf = new Map();
  let rafSeq = 0;
  let rafCallCount = 0;
  const intervals = [];
  let intervalSeq = 0;
  const sandbox = {
    console,
    performance: { now: () => now },
    document: documentFake,
    MediaRecorder: FakeMediaRecorder,
    // Kept only as a tripwire: the blit path must never schedule through
    // it (it freezes while immersive on the physical Quest).
    requestAnimationFrame: (cb) => {
      rafCallCount++;
      const id = ++rafSeq; pendingRaf.set(id, cb); return id;
    },
    cancelAnimationFrame: (id) => { pendingRaf.delete(id); },
    setInterval: (cb, ms) => {
      const entry = { id: ++intervalSeq, cb, ms, cleared: false };
      intervals.push(entry);
      return entry.id;
    },
    clearInterval: (id) => {
      const e = intervals.find((x) => x.id === id);
      if (e) e.cleared = true;
    },
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    Blob: globalThis.Blob,
    FileReader: class { readAsDataURL() { this.result = 'data:;base64,'; this.onload && this.onload(); } },
  };
  sandbox.window = sandbox;
  sandbox.__iwerHost = {
    state,
    captureSnapshot: (w, h) => { snapshotCalls.push([w, h]); return { surface }; },
  };
  sandbox.__vpPlayNodes = [playNode];
  sandbox.__vpMicStream = { kind: 'micStream' };
  const context = vm.createContext(sandbox);
  return {
    sandbox, context, state, hostCanvas, glInfo, playNode, recorders,
    createdCanvases, intervals, pendingRaf, snapshotCalls, surface, swapTex,
    run: () => vm.runInContext(START_SCRIPT, context),
    advance: (ms) => { now += ms; },
    now: () => now,
    rafCallCount: () => rafCallCount,
    bumpSubmitted: (n = 1) => { state.submittedFrames += n; },
    // Fire the actually-registered interval callbacks (the blit path's
    // 8ms poll, or legacy's 175ms poll) -- never a pending rAF.
    tickIntervals: () => {
      for (const e of intervals) if (!e.cleared) e.cb();
    },
    tickTimer: (ms) => {
      for (const e of intervals) if (!e.cleared && e.ms === ms) e.cb();
    },
  };
}

// ---- script shape ---------------------------------------------------------
test('start script gates the direct draw on exact drawing-buffer size, keeps FBO blit fallback + legacy, and has no pixel readback in-page', () => {
  assert.match(START_SCRIPT, /drawingBufferWidth/);
  assert.match(START_SCRIPT, /drawingBufferHeight/);
  assert.match(START_SCRIPT, /bindFramebuffer\(gl\.FRAMEBUFFER, null\)/); // direct-to-default target
  assert.match(START_SCRIPT, /blitFramebuffer/); // non-exact fallback preserved
  assert.match(START_SCRIPT, /captureStream\(\)/);
  assert.match(START_SCRIPT, /captureStream\(6\)/); // legacy fallback preserved
  assert.match(START_SCRIPT, /setInterval\(movie\.frame, 175\)/); // legacy polling preserved
  assert.ok(!START_SCRIPT.includes('readPixels'), 'in-page recorder must not read pixels back');
  // Same identity vertex map as captureSnapshot (stereo + orientation parity).
  assert.match(START_SCRIPT, /vUV = p \* 0\.5 \+ 0\.5/);
  // Timer-paced, never animation-frame-paced (rAF freezes while immersive).
  assert.match(START_SCRIPT, /setInterval\(movie\.smoothTick, 8\)/);
  assert.ok(!START_SCRIPT.includes('requestAnimationFrame'), 'blit pacing must not use rAF');
  assert.ok(!START_SCRIPT.includes('cancelAnimationFrame'), 'blit pacing must not use rAF');
  // Dedicated VAO isolates vertex-attrib state; previous VAO restored.
  assert.match(START_SCRIPT, /createVertexArray/);
  assert.match(START_SCRIPT, /bindVertexArray/);
  assert.match(START_SCRIPT, /deleteVertexArray/);
  assert.match(START_SCRIPT, /VERTEX_ARRAY_BINDING/);
  // Stalled-capture guards (in-page threshold comes from the exported constant).
  assert.match(START_SCRIPT, /stalled movie/);
  assert.ok(START_SCRIPT.includes('>= ' + STALLED_MOVIE_MIN_DURATION_MS));
});

test('instrumentHost still fails closed on absent/ambiguous hook', () => {
  const hook = "dataUrl: cvs.toDataURL('image/png')";
  assert.throws(() => instrumentHost(''));
  assert.throws(() => instrumentHost(hook + hook));
  assert.match(instrumentHost(hook), /surface:cvs/);
});

test('startMovie passes the in-page script through unchanged', async () => {
  let seen = null;
  const ok = await startMovie({ evalJS: async (expr) => { seen = expr; return true; } });
  assert.equal(ok, true);
  assert.equal(seen, START_SCRIPT);
});

// ---- smooth path ----------------------------------------------------------
test('blit mode: 8ms-timer-paced blits to host canvas, VAO isolated, GL state and canvas size restored, no readback', async () => {
  const page = setupPage();
  assert.equal(page.run(), true);
  const movie = page.sandbox.__vpMovie;
  const { gl, calls, current, C, prevVao } = page.glInfo;
  assert.equal(movie.mode, 'blit');
  assert.equal(page.hostCanvas.width, 1280);
  assert.equal(page.hostCanvas.height, 670);
  assert.deepEqual(page.hostCanvas.captureStreamCalls, [undefined]);
  assert.deepEqual(page.createdCanvases[0].captureStreamCalls, []);
  assert.equal(page.recorders[0].options.mimeType, 'video/webm;codecs=vp8,opus');
  assert.equal(page.recorders[0].startedWith, 500);
  assert.equal(page.recorders[0].stream.getAudioTracks().length, 1);
  assert.equal(page.playNode.connectCalls.length, 1);
  assert.equal(movie.frames, 1); // one synchronous presented frame at start
  assert.equal(page.snapshotCalls.length, 0);
  assert.equal(calls.readPixels, 0);
  assert.ok(calls.blit.length >= 2, 'probe blit + initial blit');
  assert.equal(calls.drawArraysBoundTex, page.swapTex); // samples whole swap texture
  // Pacing source is the registered 8ms interval driving smoothTick -- the
  // very callback the fake timer fires below. No rAF was ever scheduled.
  assert.deepEqual(page.intervals.map((e) => e.ms), [8]);
  assert.equal(page.intervals[0].cb, movie.smoothTick);
  assert.equal(page.rafCallCount(), 0);
  assert.equal(page.pendingRaf.size, 0);
  assert.equal(movie.rafId, undefined);

  // This mock defines no drawingBuffer dims: undefined assumes 1280x670.
  const expectBlit = [0, 0, 1280, 670, 0, 0, 1280, 670, C.COLOR_BUFFER_BIT, C.NEAREST];
  for (const args of calls.blit) assert.deepEqual(args, expectBlit);

  // VAO isolation: draws ran on a dedicated movie VAO (loc 0 configured
  // there, once), and the viewer's VAO attrib state is intact.
  assert.equal(calls.drawArraysBoundVao.kind, 'vertexarray');
  assert.notEqual(calls.drawArraysBoundVao, prevVao);
  assert.equal(calls.drawArraysAttrib0.enabled, true);
  assert.equal(calls.drawArraysAttrib0.buffer.kind, 'buffer');
  assert.equal(calls.drawArraysAttrib0.size, 2);
  assert.deepEqual(calls.attribPointer, [0]); // configured once at probe, not per frame
  assert.deepEqual(prevVao.attribs[0], { enabled: true, buffer: 'prevBuf', size: 3 });

  // Pacing via the real timer callback: due slot + new submitted frame -> blit.
  page.advance(34); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 2);
  page.advance(34); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 3);
  // Viewer rebinds its own VAO between movie frames; a not-yet-due poll
  // must not blit, and the next due blit must restore that VAO afterwards.
  gl.bindVertexArray(prevVao);
  page.advance(10); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 3); // slot not due yet: paced out
  assert.equal(current.vao, prevVao);
  page.advance(30); page.tickTimer(8); // submitted already advanced; slot now due
  assert.equal(movie.frames, 4);
  assert.equal(current.vao, prevVao); // restored after the blit
  assert.deepEqual(prevVao.attribs[0], { enabled: true, buffer: 'prevBuf', size: 3 });
  assert.deepEqual(calls.attribPointer, [0]); // still only the probe-time setup
  // No new submitted frame: no blit however much time passes.
  page.advance(34); page.tickTimer(8);
  assert.equal(movie.frames, 4);
  page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 5);
  assert.equal(calls.readPixels, 0);
  assert.equal(page.snapshotCalls.length, 0);
  assert.equal(page.rafCallCount(), 0);

  // GL state restored after every blit.
  assert.equal(current.readFbo, 'prevReadFbo');
  assert.equal(current.drawFbo, 'prevDrawFbo');
  assert.equal(current.prog, 'prevProg');
  assert.equal(current.buf, 'prevBuf');
  assert.equal(current.activeTex, C.TEXTURE1);
  assert.equal(current.vao, prevVao);
  gl.activeTexture(C.TEXTURE0);
  assert.equal(gl.getParameter(C.TEXTURE_BINDING_2D), 'prevTex0');
  assert.deepEqual(current.vp, [0, 0, 111, 222]);
  assert.equal(current.scissor, true);

  const blitsBeforeStop = calls.blit.length;
  const info = await movie.stop();
  assert.equal(info.mode, 'blit');
  assert.equal(info.probeError, null);
  assert.equal(info.frames, 5);
  assert.ok(info.durationMs >= 142);
  assert.equal(info.frameIntervalsMs.length, 4);
  assert.ok(info.frameIntervalsMs.every((v) => v >= 33), JSON.stringify(info.frameIntervalsMs));
  assert.equal(info.events.length, 0); // (vm-realm array: avoid prototype-strict deepEqual)
  // Canvas size restored for the normal preview; GL resources freed; timer gone.
  assert.equal(page.hostCanvas.width, 1600);
  assert.equal(page.hostCanvas.height, 900);
  assert.equal(page.pendingRaf.size, 0);
  assert.ok(page.intervals[0].cleared);
  for (const kind of ['texture', 'framebuffer', 'program', 'buffer', 'vertexarray']) {
    assert.ok(calls.deletes.includes(kind), 'deleted ' + kind);
  }
  assert.ok(page.recorders[0].stream.getTracks().every((t) => t.stopped));
  // A late tick (interval cleared, stopped guard) cannot blit after stop.
  page.advance(100); page.bumpSubmitted();
  page.tickTimer(8);
  assert.equal(movie.smoothTick(), false);
  assert.equal(movie.frames, 5);
  assert.equal(calls.blit.length, blitsBeforeStop);
});

// ---- direct-to-default path (production: exact drawing buffer) ----------
test('direct mode: exact post-resize drawing buffer renders straight to the default framebuffer (no FBO, no blit), state restored', async () => {
  const page = setupPage({ drawingBufferTracksCanvas: true });
  const { gl, calls, current, C, prevVao } = page.glInfo;
  // Before the movie resizes the host canvas the buffer is not exact, so
  // this proves eligibility is decided after that resize (production).
  assert.equal(gl.drawingBufferWidth, 1600);
  assert.equal(page.run(), true);
  const movie = page.sandbox.__vpMovie;
  assert.equal(movie.mode, 'blit'); // public mode name preserved for callers
  assert.equal(page.hostCanvas.width, 1280);
  assert.equal(page.hostCanvas.height, 670);
  assert.equal(gl.drawingBufferWidth, 1280);
  assert.equal(gl.drawingBufferHeight, 670);
  assert.deepEqual(page.hostCanvas.captureStreamCalls, [undefined]);
  assert.deepEqual(page.createdCanvases[0].captureStreamCalls, []);
  assert.equal(page.recorders[0].options.mimeType, 'video/webm;codecs=vp8,opus');
  assert.equal(page.recorders[0].options.videoBitsPerSecond, 3600000);
  assert.equal(page.recorders[0].startedWith, 500);
  assert.equal(movie.frames, 1); // one synchronous presented frame at start
  assert.equal(page.snapshotCalls.length, 0);
  assert.equal(calls.readPixels, 0);
  assert.equal(calls.blit.length, 0); // the extra pass is gone, probe included
  assert.ok(!calls.creates.includes('texture'), 'no movie FBO texture allocated');
  assert.ok(!calls.creates.includes('framebuffer'), 'no movie FBO allocated');
  assert.equal(calls.drawArrays, 2); // probe draw + initial presented frame
  assert.equal(calls.drawArraysDrawFbo, null); // drew into the default framebuffer
  assert.deepEqual(calls.drawArraysViewport, [0, 0, 1280, 670]);
  assert.equal(calls.drawArraysBoundTex, page.swapTex); // same shader input as stills
  assert.deepEqual(page.intervals.map((e) => e.ms), [8]);
  assert.equal(page.rafCallCount(), 0);

  // VAO isolation holds on the direct path too.
  assert.equal(calls.drawArraysBoundVao.kind, 'vertexarray');
  assert.notEqual(calls.drawArraysBoundVao, prevVao);
  assert.equal(calls.drawArraysAttrib0.enabled, true);
  assert.equal(calls.drawArraysAttrib0.buffer.kind, 'buffer');
  assert.equal(calls.drawArraysAttrib0.size, 2);
  assert.deepEqual(calls.attribPointer, [0]);
  assert.deepEqual(prevVao.attribs[0], { enabled: true, buffer: 'prevBuf', size: 3 });

  // Pacing is unchanged: due slot + new submitted frame -> one draw.
  page.advance(34); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 2);
  page.advance(10); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 2); // slot not due yet: paced out
  page.advance(30); page.tickTimer(8); // submitted already advanced; slot now due
  assert.equal(movie.frames, 3);
  assert.equal(calls.blit.length, 0);
  assert.equal(calls.drawArraysDrawFbo, null);
  assert.equal(page.snapshotCalls.length, 0);
  assert.equal(calls.readPixels, 0);

  // GL state restored after every direct draw.
  assert.equal(current.readFbo, 'prevReadFbo');
  assert.equal(current.drawFbo, 'prevDrawFbo');
  assert.equal(current.prog, 'prevProg');
  assert.equal(current.buf, 'prevBuf');
  assert.equal(current.activeTex, C.TEXTURE1);
  assert.equal(current.vao, prevVao);
  gl.activeTexture(C.TEXTURE0);
  assert.equal(gl.getParameter(C.TEXTURE_BINDING_2D), 'prevTex0');
  assert.deepEqual(current.vp, [0, 0, 111, 222]);
  assert.equal(current.scissor, true);

  const drawsBeforeStop = calls.drawArrays;
  const info = await movie.stop();
  assert.equal(info.mode, 'blit');
  assert.equal(info.probeError, null);
  assert.equal(info.frames, 3);
  assert.equal(info.directFrames, 3); // initial + 2 paced; probe draw excluded
  assert.deepEqual([...info.frameIntervalsMs], [34, 40]);
  assert.equal(page.hostCanvas.width, 1600); // preview size restored
  assert.equal(page.hostCanvas.height, 900);
  assert.ok(page.intervals[0].cleared);
  for (const kind of ['program', 'buffer', 'vertexarray']) {
    assert.ok(calls.deletes.includes(kind), 'deleted ' + kind);
  }
  assert.ok(!calls.deletes.includes('texture'), 'no FBO texture to delete');
  assert.ok(!calls.deletes.includes('framebuffer'), 'no FBO to delete');
  assert.ok(page.recorders[0].stream.getTracks().every((t) => t.stopped));
  // A late tick after stop cannot draw.
  page.advance(100); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.smoothTick(), false);
  assert.equal(movie.frames, 3);
  assert.equal(calls.drawArrays, drawsBeforeStop);
  assert.equal(calls.blit.length, 0);
});

test('direct mode: blitFramebuffer is not required when the drawing buffer is exact', async () => {
  const page = setupPage({ drawingBufferWidth: 1280, drawingBufferHeight: 670, missingBlit: true });
  assert.equal(typeof page.glInfo.gl.blitFramebuffer, 'undefined');
  assert.equal(page.run(), true);
  const movie = page.sandbox.__vpMovie;
  assert.equal(movie.mode, 'blit');
  assert.equal(movie.frames, 1);
  assert.ok(!page.glInfo.calls.creates.includes('framebuffer'));
  page.advance(34); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 2);
  const info = await movie.stop();
  assert.equal(info.mode, 'blit');
  assert.equal(info.probeError, null);
  assert.equal(info.frames, 2);
});

test('smooth fallback: a non-exact drawing buffer keeps the persistent FBO + blit path', async () => {
  const page = setupPage({ drawingBufferWidth: 2560, drawingBufferHeight: 1340 });
  const { calls, C } = page.glInfo;
  assert.equal(page.run(), true);
  const movie = page.sandbox.__vpMovie;
  assert.equal(movie.mode, 'blit');
  assert.ok(calls.creates.includes('texture'));
  assert.ok(calls.creates.includes('framebuffer'));
  assert.ok(calls.blit.length >= 2, 'probe blit + initial blit');
  // 1280x670 source scaled to the real 2560x1340 buffer, not cropped 1:1.
  const expectBlit = [0, 0, 1280, 670, 0, 0, 2560, 1340, C.COLOR_BUFFER_BIT, C.LINEAR];
  for (const args of calls.blit) assert.deepEqual(args, expectBlit);
  assert.equal(calls.drawArraysDrawFbo.kind, 'framebuffer'); // drew into the movie FBO
  page.advance(34); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 2);
  const info = await movie.stop();
  assert.equal(info.mode, 'blit');
  assert.equal(info.frames, 2);
  assert.equal(info.directFrames, 0); // probe + both frames took the FBO path
  for (const kind of ['texture', 'framebuffer', 'program', 'buffer', 'vertexarray']) {
    assert.ok(calls.deletes.includes(kind), 'deleted ' + kind);
  }
});

test('direct mode: 8ms early poll, non-exact fallback reuses one texture/FBO, exact recovery draws direct again with no allocations', async () => {
  const page = setupPage({ drawingBufferTracksCanvas: true });
  const { gl, calls, C } = page.glInfo;
  assert.equal(page.run(), true);
  const movie = page.sandbox.__vpMovie;
  assert.equal(movie.frames, 1);
  assert.equal(calls.blit.length, 0);
  assert.equal(calls.drawArrays, 2); // probe draw + initial presented frame
  assert.equal(calls.createdTextures.length, 0);
  assert.equal(calls.createdFramebuffers.length, 0);

  // One due direct frame, then a poll only 8ms later: the 8ms timer fires
  // but the anchored 30fps slot is not due, so nothing draws or allocates.
  page.advance(34); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 2);
  assert.equal(calls.drawArraysDrawFbo, null);
  const drawsAfterDirect = calls.drawArrays;
  page.advance(8); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 2); // early poll paced out
  assert.equal(calls.drawArrays, drawsAfterDirect);
  assert.equal(calls.blit.length, 0);
  assert.equal(calls.createdTextures.length, 0);
  assert.equal(calls.createdFramebuffers.length, 0);
  page.advance(25); page.tickTimer(8); // submitted already advanced; slot now due
  assert.equal(movie.frames, 3);
  assert.equal(calls.drawArraysDrawFbo, null);
  assert.equal(calls.blit.length, 0);

  // Drawing buffer stops being exact: fallback renders into a lazily
  // created FBO and blits the 1280x670 source to the real 999x670
  // buffer with LINEAR (not a cropped 1280-wide rectangle).
  Object.defineProperty(gl, 'drawingBufferWidth', { configurable: true, value: 999 });
  page.advance(34); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 4); // recorded via the fallback, not clipped
  const expectBlit = [0, 0, 1280, 670, 0, 0, 999, 670, C.COLOR_BUFFER_BIT, C.LINEAR];
  assert.equal(calls.blit.length, 1);
  assert.deepEqual(calls.blit[0], expectBlit);
  assert.equal(calls.createdTextures.length, 1);
  assert.equal(calls.createdFramebuffers.length, 1);
  const fallbackFbo = calls.drawArraysDrawFbo;
  const fallbackTex = calls.drawArraysDrawFboTex;
  assert.equal(fallbackFbo, calls.createdFramebuffers[0]);
  assert.equal(fallbackTex, calls.createdTextures[0]);
  assert.deepEqual(calls.drawArraysViewport, [0, 0, 1280, 670]);
  assert.equal(calls.drawArraysBoundTex, page.swapTex);

  // A second non-exact frame reuses that same texture and FBO.
  page.advance(34); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 5);
  assert.equal(calls.blit.length, 2);
  assert.deepEqual(calls.blit[1], expectBlit);
  assert.equal(calls.drawArraysDrawFbo, fallbackFbo); // same FBO object
  assert.equal(calls.drawArraysDrawFboTex, fallbackTex); // same attached texture
  assert.equal(calls.createdTextures.length, 1); // no second allocation
  assert.equal(calls.createdFramebuffers.length, 1);
  assert.equal(calls.drawArraysBoundTex, page.swapTex);

  // An 8ms early poll during the fallback also draws/blits/allocates nothing.
  const drawsAfterFallback = calls.drawArrays;
  page.advance(8); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 5);
  assert.equal(calls.drawArrays, drawsAfterFallback);
  assert.equal(calls.blit.length, 2);
  assert.equal(calls.createdTextures.length, 1);
  assert.equal(calls.createdFramebuffers.length, 1);

  // Exact size returns: the next due frame draws direct again, with no
  // blit and no new texture/FBO allocation (the fallback pair is retained
  // only so cleanup can free it once, below).
  Object.defineProperty(gl, 'drawingBufferWidth', { configurable: true, value: 1280 });
  page.advance(26); page.tickTimer(8); // submitted already advanced; slot due
  assert.equal(movie.frames, 6);
  assert.equal(calls.blit.length, 2);
  assert.equal(calls.drawArraysDrawFbo, null);
  assert.equal(calls.drawArraysDrawFboTex, null);
  assert.deepEqual(calls.drawArraysViewport, [0, 0, 1280, 670]);
  assert.equal(calls.createdTextures.length, 1);
  assert.equal(calls.createdFramebuffers.length, 1);

  page.advance(34); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 7);
  assert.equal(calls.blit.length, 2);
  assert.equal(calls.drawArraysDrawFbo, null);
  assert.equal(calls.createdTextures.length, 1);
  assert.equal(calls.createdFramebuffers.length, 1);
  assert.equal(calls.drawArraysBoundTex, page.swapTex);
  assert.equal(calls.readPixels, 0);
  assert.equal(page.snapshotCalls.length, 0);

  const drawsBeforeStop = calls.drawArrays;
  const blitsBeforeStop = calls.blit.length;
  const info = await movie.stop();
  assert.equal(info.mode, 'blit');
  assert.equal(info.probeError, null);
  assert.equal(info.frames, 7);
  // Initial frame + 2 pre-fallback + 2 recovered = 5 direct frames; the
  // probe draw and both fallback frames are excluded.
  assert.equal(info.directFrames, 5);
  // Cleanup frees the single reused texture/FBO exactly once, plus the
  // program/buffer/VAO, clears the timer and restores the preview canvas.
  assert.equal(calls.deletes.filter((k) => k === 'texture').length, 1);
  assert.equal(calls.deletes.filter((k) => k === 'framebuffer').length, 1);
  for (const kind of ['program', 'buffer', 'vertexarray']) {
    assert.ok(calls.deletes.includes(kind), 'deleted ' + kind);
  }
  assert.ok(page.intervals[0].cleared);
  assert.equal(page.hostCanvas.width, 1600);
  assert.equal(page.hostCanvas.height, 900);
  assert.ok(page.recorders[0].stream.getTracks().every((t) => t.stopped));
  // A late tick after stop cannot draw, blit or allocate.
  page.advance(100); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.smoothTick(), false);
  assert.equal(movie.frames, 7);
  assert.equal(calls.drawArrays, drawsBeforeStop);
  assert.equal(calls.blit.length, blitsBeforeStop);
  assert.equal(calls.createdTextures.length, 1);
  assert.equal(calls.createdFramebuffers.length, 1);
});

test('fallback tick: zero/lost/missing blit-or-status fails without recording or allocation, then scaled recovery', async () => {
  const page = setupPage({ drawingBufferTracksCanvas: true });
  const { gl, calls, C, overrides } = page.glInfo;
  assert.equal(page.run(), true);
  const movie = page.sandbox.__vpMovie;
  assert.equal(movie.mode, 'blit');
  assert.equal(movie.frames, 1);
  assert.equal(calls.createdTextures.length, 0);
  assert.equal(calls.createdFramebuffers.length, 0);
  const origBlit = gl.blitFramebuffer;
  const origStatus = gl.checkFramebufferStatus;
  const failedTick = () => {
    const frames = movie.frames;
    const draws = calls.drawArrays;
    const blits = calls.blit.length;
    page.advance(34); page.bumpSubmitted(); page.tickTimer(8);
    assert.equal(movie.frames, frames); // nothing recorded
    assert.equal(calls.drawArrays, draws); // nothing drawn
    assert.equal(calls.blit.length, blits);
    assert.equal(calls.createdTextures.length, 0); // nothing allocated
    assert.equal(calls.createdFramebuffers.length, 0);
  };
  Object.defineProperty(gl, 'drawingBufferWidth', { configurable: true, value: 0 });
  failedTick(); // zero width
  Object.defineProperty(gl, 'drawingBufferWidth', { configurable: true, value: 999 });
  Object.defineProperty(gl, 'drawingBufferHeight', { configurable: true, value: 0 });
  failedTick(); // zero height
  Object.defineProperty(gl, 'drawingBufferHeight', {
    configurable: true, get: () => page.hostCanvas.height,
  });
  overrides.contextLost = true;
  failedTick(); // lost context (valid 999x670 buffer)
  overrides.contextLost = false;
  delete gl.blitFramebuffer;
  failedTick(); // missing blitFramebuffer at runtime
  gl.blitFramebuffer = origBlit;
  delete gl.checkFramebufferStatus;
  failedTick(); // missing checkFramebufferStatus at runtime
  gl.checkFramebufferStatus = origStatus;
  // Recovery: fallback allocates once and records the scaled blit.
  page.advance(34); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 2);
  assert.deepEqual(calls.blit[0], [0, 0, 1280, 670, 0, 0, 999, 670, C.COLOR_BUFFER_BIT, C.LINEAR]);
  assert.equal(calls.createdTextures.length, 1);
  assert.equal(calls.createdFramebuffers.length, 1);
  const info = await movie.stop();
  assert.equal(info.mode, 'blit');
  assert.equal(info.frames, 2);
});

test('direct pacing: a failed direct draw consumes its slot instead of retrying every poll', async () => {
  const page = setupPage({ drawingBufferTracksCanvas: true });
  assert.equal(page.run(), true);
  const movie = page.sandbox.__vpMovie;
  const { calls, overrides } = page.glInfo;
  const drawsAtStart = calls.drawArrays;
  overrides.failDraw = true;
  page.advance(34); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 1);
  assert.equal(calls.drawArrays, drawsAtStart + 1); // one attempt for the slot
  page.advance(8); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(calls.drawArrays, drawsAtStart + 1); // no 8ms retry hammering
  assert.equal(movie.frames, 1);
  overrides.failDraw = false;
  page.advance(26); page.tickTimer(8); // next slot comes due; GL healthy again
  assert.equal(movie.frames, 2);
  assert.equal(calls.blit.length, 0);
  const info = await movie.stop();
  assert.equal(info.frames, 2);
});

test('blit pacing: anchored slots compensate small lateness (bounded drift)', async () => {
  const page = setupPage();
  assert.equal(page.run(), true);
  const movie = page.sandbox.__vpMovie;
  // Blit 40ms in (slot was due at ~33ms). Anchored scheduling puts the next
  // slot at ~67ms, not lastBlit+33 (~73ms), so a poll at 27ms lands a frame
  // 27ms after the previous one -- lateness compensated, not accumulated.
  page.advance(40); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 2);
  page.advance(27); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 3);
  page.advance(34); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 4);
  const info = await movie.stop();
  assert.deepEqual([...info.frameIntervalsMs], [40, 27, 34]);
});

test('blit pacing: no catch-up burst after a long stall', async () => {
  const page = setupPage();
  assert.equal(page.run(), true);
  const movie = page.sandbox.__vpMovie;
  page.advance(34); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 2);
  // 500ms with no polls (stall), then the host has many newer frames queued.
  page.advance(500); page.bumpSubmitted(10); page.tickTimer(8);
  assert.equal(movie.frames, 3); // exactly one blit, however stale the slot was
  // New host frames arriving on every 8ms poll must not produce an 8ms
  // catch-up burst: the resynced slot is a full interval away.
  for (let i = 0; i < 4; i++) {
    page.advance(8); page.bumpSubmitted(); page.tickTimer(8);
    assert.equal(movie.frames, 3);
  }
  page.advance(8); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 4);
  const info = await movie.stop();
  assert.deepEqual([...info.frameIntervalsMs], [34, 500, 40]);
});

test('blit pacing: a failed blit consumes its slot instead of retrying every poll', async () => {
  const page = setupPage();
  assert.equal(page.run(), true);
  const movie = page.sandbox.__vpMovie;
  const { calls, overrides } = page.glInfo;
  const blitsAtStart = calls.blit.length;
  overrides.failBlit = true;
  page.advance(34); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(movie.frames, 1);
  assert.equal(calls.blit.length, blitsAtStart + 1); // one attempt for the slot
  page.advance(8); page.bumpSubmitted(); page.tickTimer(8);
  assert.equal(calls.blit.length, blitsAtStart + 1); // no 8ms retry hammering
  assert.equal(movie.frames, 1);
  overrides.failBlit = false;
  page.advance(26); page.tickTimer(8); // next slot comes due; GL healthy again
  assert.equal(movie.frames, 2); // (submitted already advanced past last blit)
  const info = await movie.stop();
  assert.equal(info.frames, 2);
});

test('stalled movie rejected in-page: 1 frame over a nontrivial duration', async () => {
  const page = setupPage();
  assert.equal(page.run(), true);
  const movie = page.sandbox.__vpMovie;
  // The immersive freeze: timer polls, submittedFrames never advances a
  // blit, frames stuck at 1 while seconds pass.
  page.advance(6000); page.tickTimer(8); page.tickTimer(8);
  assert.equal(movie.frames, 1);
  await assert.rejects(movie.stop(), /stalled movie: only 1 frame/);
  // Rejection still tore everything down: timer cleared, GL freed, canvas
  // restored, recorder/audio tracks stopped.
  assert.ok(page.intervals[0].cleared);
  assert.equal(page.hostCanvas.width, 1600);
  assert.equal(page.hostCanvas.height, 900);
  for (const kind of ['texture', 'framebuffer', 'program', 'buffer', 'vertexarray']) {
    assert.ok(page.glInfo.calls.deletes.includes(kind), 'deleted ' + kind);
  }
  assert.ok(page.recorders[0].stream.getTracks().every((t) => t.stopped));
});

test('stalled guard boundary: 1 frame under the threshold is a short movie, at it rejects', async () => {
  const short = setupPage();
  assert.equal(short.run(), true);
  short.advance(STALLED_MOVIE_MIN_DURATION_MS - 1);
  const info = await short.sandbox.__vpMovie.stop();
  assert.equal(info.frames, 1);
  assert.equal(info.durationMs, STALLED_MOVIE_MIN_DURATION_MS - 1);

  const stalled = setupPage();
  assert.equal(stalled.run(), true);
  stalled.advance(STALLED_MOVIE_MIN_DURATION_MS);
  await assert.rejects(stalled.sandbox.__vpMovie.stop(), /stalled movie/);
});

// ---- legacy fallback ------------------------------------------------------
test('legacy mode when there is no host GL context', async () => {
  const page = setupPage({ noGL: true });
  assert.equal(page.run(), true);
  const movie = page.sandbox.__vpMovie;
  assert.equal(movie.mode, 'legacy');
  assert.equal(page.hostCanvas.width, 1600); // preview canvas untouched
  assert.deepEqual(page.hostCanvas.captureStreamCalls, []);
  assert.deepEqual(page.createdCanvases[0].captureStreamCalls, [6]);
  assert.deepEqual(page.intervals.map((e) => e.ms), [175]);
  assert.equal(movie.frames, 1); // initial synchronous snapshot drawn
  assert.deepEqual(page.snapshotCalls, [[1280, 670]]);
  assert.equal(page.createdCanvases[0].brush.drawImageCalls.length, 1);
  assert.equal(page.createdCanvases[0].brush.drawImageCalls[0][0], page.surface);

  page.advance(175);
  page.tickIntervals();
  assert.equal(movie.frames, 2);

  const info = await movie.stop();
  assert.equal(info.mode, 'legacy');
  assert.deepEqual([...info.frameIntervalsMs], [175]);
  assert.ok(page.intervals[0].cleared);
  assert.equal(page.hostCanvas.width, 1600);
});

for (const [name, overrides] of [
  ['blitFramebuffer missing', { missingBlit: true }],
  ['incomplete movie framebuffer', { incompleteFBO: true }],
  ['host canvas has no captureStream', { noHostCaptureStream: true }],
  ['probe blit returns a GL error', { failBlit: true }],
  ['GL context already lost', { contextLost: true }],
  ['no vertex array object', { noVAO: true }],
]) {
  test('legacy fallback: ' + name, async () => {
    const page = setupPage(overrides);
    assert.equal(page.run(), true);
    const movie = page.sandbox.__vpMovie;
    assert.equal(movie.mode, 'legacy');
    assert.deepEqual(page.hostCanvas.captureStreamCalls, []);
    assert.equal(page.hostCanvas.width, 1600); // probe left preview size alone
    assert.deepEqual(page.createdCanvases[0].captureStreamCalls, [6]);
    assert.deepEqual(page.intervals.map((e) => e.ms), [175]); // legacy poll only, no 8ms blit timer
    const info = await movie.stop();
    assert.equal(info.mode, 'legacy');
    assert.equal(typeof info.probeError, 'string');
    if (name.includes('framebuffer')) assert.equal(info.probeError, 'movie framebuffer incomplete');
    if (name.includes('vertex array')) assert.match(info.probeError, /vertex array/);
    assert.ok(info.frames >= 1);
  });
}

// ---- metadata helpers / saveMovie -----------------------------------------
test('frameIntervalStats summarizes and sanitizes', () => {
  assert.deepEqual(frameIntervalStats([]), { count: 0, meanMs: null, minMs: null, maxMs: null });
  assert.deepEqual(frameIntervalStats([33, 34, 33.5]), { count: 3, meanMs: 33.5, minMs: 33, maxMs: 34 });
  assert.deepEqual(
    frameIntervalStats([33, NaN, -1, 'x', Infinity, 67]),
    { count: 2, meanMs: 50, minMs: 33, maxMs: 67 },
  );
  assert.deepEqual(frameIntervalStats(null), { count: 0, meanMs: null, minMs: null, maxMs: null });
});

test('saveMovie returns mode/duration/interval metadata and writes the webm bytes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'movie-smooth-'));
  try {
    const payload = Buffer.from('0123456789');
    const cdp = {
      evalJS: async (expr) => {
        if (expr.includes('m.stop()')) {
          return {
            size: payload.length, events: [['patient', 5]], frames: 3,
            mode: 'blit', durationMs: 1000, frameIntervalsMs: [33, 34],
          };
        }
        if (expr.includes('__vpMovie.read(')) return payload.toString('base64');
        throw new Error('unexpected eval: ' + expr);
      },
    };
    const info = await saveMovie(cdp, dir);
    assert.equal(info.mode, 'blit');
    assert.equal(info.durationMs, 1000);
    assert.deepEqual(info.frameIntervalsMs, [33, 34]);
    assert.equal(info.meanFrameIntervalMs, 33.5);
    assert.equal(info.minFrameIntervalMs, 33);
    assert.equal(info.maxFrameIntervalMs, 34);
    assert.equal(info.fps, 3);
    assert.equal(info.frames, 3);
    assert.deepEqual(info.events, [['patient', 5]]);
    assert.equal(fs.readFileSync(path.join(dir, 'capture.webm'), 'utf8'), '0123456789');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('saveMovie rejects a stalled movie (<2 frames over a nontrivial duration) and writes nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'movie-smooth-'));
  try {
    let reads = 0;
    const cdp = {
      evalJS: async (expr) => {
        if (expr.includes('m.stop()')) {
          return {
            size: 3, events: [], frames: 1,
            mode: 'blit', durationMs: 12000, frameIntervalsMs: [],
          };
        }
        if (expr.includes('__vpMovie.read(')) { reads++; return 'abc'; }
        throw new Error('unexpected eval: ' + expr);
      },
    };
    await assert.rejects(saveMovie(cdp, dir), /stalled movie: only 1 frame/);
    assert.equal(reads, 0); // rejected before any chunk was pulled/written
    assert.equal(fs.existsSync(path.join(dir, 'capture.webm')), false);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('saveMovie tolerates missing smooth metadata (older in-page recorder)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'movie-smooth-'));
  try {
    const payload = Buffer.from('abc');
    const cdp = {
      evalJS: async (expr) => {
        if (expr.includes('m.stop()')) return { size: payload.length, events: [], frames: 1 };
        if (expr.includes('__vpMovie.read(')) return payload.toString('base64');
        throw new Error('unexpected eval: ' + expr);
      },
    };
    const info = await saveMovie(cdp, dir);
    assert.equal(info.mode, 'unknown');
    assert.equal(info.probeError, null);
    assert.equal(info.durationMs, null);
    assert.equal(info.fps, null);
    assert.deepEqual(info.frameIntervalsMs, []);
    assert.equal(info.meanFrameIntervalMs, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
