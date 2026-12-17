// test/quest-movie.mjs — opt-in CDP movie capture for the physical-Quest
// voice E2E (see test/quest-voice-e2e.mjs for the CDP client shape).
//
// WHAT: records one stereo WebM in the Quest viewer tab: the side-by-side
// XR snapshot surface (1280x670) as video, plus the synthetic mic stream
// and the decoded playout voice as the audio track. Adapted from the
// proven film capture, shortened to the parts the caller still uses:
// timed pan events and a frame counter go into the returned metadata.
//
// MOVIE MODES (saveMovie() returns metadata.mode, durationMs and
// frameIntervalsMs plus mean/min/max interval and fps summaries):
//   - 'blit' (smooth, preferred): the host swap texture is drawn with
//     the same full-screen-triangle shader captureSnapshot uses. In
//     production the host canvas is resized to 1280x670 first, so when
//     its drawing buffer is then exactly 1280x670 and the context is
//     live, the shader renders directly into the default framebuffer
//     (no FBO/texture allocation and no blit pass). When the drawing
//     buffer is not exact, a persistent 1280x670 FBO fallback renders
//     first and is blitted (blitFramebuffer) from that 1280x670 source
//     to the real drawingBufferWidth/Height instead (NEAREST at the
//     same size, LINEAR when scaling; an undefined dimension assumes
//     the movie size). A zero-sized/lost buffer, or missing
//     blitFramebuffer/checkFramebufferStatus, fails that tick before
//     any drawing, recording or FBO allocation. Either way the host
//     canvas is captured with captureStream().
//     No readPixels and no JS pixel flipping on the hot path: an 8ms
//     interval timer polls the host's submittedFrames counter and paces
//     blits to 30fps against an anchored schedule. The anchor advances
//     by one frame interval per blit, so ordinary poll lateness is
//     compensated (bounded drift) instead of accumulating; if the
//     schedule falls more than one interval behind, missed slots are
//     dropped and it resyncs to now+interval, so there is no catch-up
//     burst. (Animation-frame callbacks freeze while immersive on the
//     physical Quest -- stuck at a single frame forever --
//     whereas timers keep firing, so the timer is the pacing source.)
//     A not-yet-due poll only skips; the latest submitted frame is
//     drawn when the slot comes due. The host canvas is resized to
//     1280x670 for the recording and restored on stop (original size
//     when it is still at the movie size); every GL draw saves and
//     restores the surrounding GL state, and vertex-attrib state is
//     isolated in a dedicated movie VAO (the previously bound VAO is
//     restored afterwards), so stills (captureSnapshot) and the viewer
//     keep working. A start-time probe exercises the whole path once
//     before the recorder starts. A recording that stalls (<2 frames
//     over a nontrivial duration) is rejected instead of saved.
//   - 'legacy' (fallback): the original path — 175ms polling of
//     captureSnapshot into a 2D canvas, captureStream(6). Used whenever
//     any smooth prerequisite fails the probe (no usable direct/FBO
//     path, no host canvas captureStream, failed shader, lost context).
//     Audio wiring, pans, labels and the public API are identical.
//
// CALLER CONTRACT (the caller owns the session lifecycle):
//   1. Inject VP_PRELUDE (synthetic mic + playout tap) and the host
//      inject patched with instrumentHost() below, navigate, Start, and
//      wait until the prelude is fully ready (synthetic mic stream
//      acquired, a q72-playout node exists).
//   2. await startMovie(cdp) once, before the first turn.
//   3. await panMovie(cdp, q, label, ms) before each turn (smooth
//      gaze move; label is recorded as a timed event), and once more
//      for the ending monitor pan.
//   4. await saveMovie(cdp, outDir) after the final monitor pan; it
//      stops the recorder and writes <outDir>/capture.webm.
//   5. Reload/navigate the tab in a finally block: the recorder and
//      the in-page movie object live until the next navigation.
//
// CAMERA-ONLY MODE (startCameraOnly): installs the same window.__vpMovie
// clock/pan surface (time(), mark, events, pan) without any recording —
// no GL, canvas or media capture, and no instrumentHost patch needed.
// panMovie and caller metrics read the same clock and events there. The
// pan/clock implementation lives once in CLOCK_PAN_SCRIPT below and is
// embedded verbatim in both START_SCRIPT and CAMERA_ONLY_SCRIPT.
//
// The only page global this module creates is window.__vpMovie
// (it only reads the prelude's __iwerHost/__vpMicStream/__vpPlayNodes).
import fs from 'node:fs';
import path from 'node:path';

const MOVIE_WIDTH = 1280;
const MOVIE_HEIGHT = 670;
const MOVIE_FPS = 30;
const SMOOTH_POLL_MS = 8; // blit timer poll; timers fire while immersive, rAF does not
// A movie with <2 frames spanning at least this long is a stall (frozen
// capture), not a short recording: at 30fps even 1s should hold ~30 frames.
export const STALLED_MOVIE_MIN_DURATION_MS = 1000;
const CHUNK_BYTES = 393216; // 384 KiB per CDP read; page slice matches
const HOST_NEEDLE = "dataUrl: cvs.toDataURL('image/png')";
const HOST_REPLACEMENT =
  "...(outW===1280 && outH===670 ? {surface:cvs} : {dataUrl:cvs.toDataURL('image/png')})";

// Patch the IWER host inject so captureSnapshot also returns the raw
// canvas surface (paintable into the movie canvas without a PNG round
// trip) and skips the PNG encode at exactly the movie dimensions. Any other
// size keeps the original dataUrl behavior. Fails closed when the
// expected site is absent or ambiguous (incompatible inject).
// The smooth 'blit' path does not need this patch (it reads host.state
// directly); it is kept for the legacy fallback and for stills.
export function instrumentHost(source) {
  const src = typeof source === 'string' ? source : '';
  const count = src.split(HOST_NEEDLE).length - 1;
  if (count !== 1) {
    throw new Error(
      'incompatible host inject: expected exactly one ' +
        JSON.stringify(HOST_NEEDLE) + ' site, found ' + count,
    );
  }
  return src.replace(HOST_NEEDLE, HOST_REPLACEMENT);
}

function assertCdp(cdp) {
  if (!cdp || typeof cdp.evalJS !== 'function') {
    throw new TypeError('expected a CDP client with an evalJS(expression) method');
  }
}

function assertQuaternion(q) {
  if (
    !Array.isArray(q) ||
    q.length !== 4 ||
    q.some((v) => typeof v !== 'number' || !Number.isFinite(v))
  ) {
    throw new TypeError('q must be an array of 4 finite numbers');
  }
  if (!(Math.hypot(...q) > 0)) {
    throw new TypeError('q must be a nonzero quaternion');
  }
}

// Pure summary of per-frame intervals (ms). Non-finite/negative entries are
// dropped. Empty input yields null statistics (never NaN/0 fps claims).
export function frameIntervalStats(intervals) {
  const values = (Array.isArray(intervals) ? intervals : []).filter(
    (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0,
  );
  if (values.length === 0) {
    return { count: 0, meanMs: null, minMs: null, maxMs: null };
  }
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return {
    count: values.length,
    meanMs: Math.round((sum / values.length) * 10) / 10,
    minMs: min,
    maxMs: max,
  };
}

// Shared in-page clock + gaze pan, embedded verbatim in both the Quest
// recorder (START_SCRIPT) and the camera-only installer
// (CAMERA_ONLY_SCRIPT) so the two surfaces cannot drift.
// attachClockAndPan stamps t0 from performance.now(), wires time()/mark()
// onto the given movie object, and installs pan() with the original Quest
// semantics: validate + normalize the target, flip it for the shortest
// arc against the live gaze, mark the label, then smoothstep-write both
// eye slots until done. The host is resolved at pan time (the host
// captured at attach time when it carries defaultViews, else the live
// window.__iwerHost), so camera-only use needs no capture hook at start.
export const CLOCK_PAN_SCRIPT = `function attachClockAndPan(movie, host) {
  movie.events = [];
  movie.panning = false;
  movie.t0 = performance.now();
  movie.time = () => Math.round(performance.now() - movie.t0);
  movie.mark = (name) => { movie.events.push([String(name), movie.time()]); };
  movie.pan = async (q, label, ms) => {
    if (movie.panning) throw new Error('a movie pan is already in progress');
    if (!Array.isArray(q) || q.length !== 4 || q.some((v) => !Number.isFinite(v))) {
      throw new Error('pan target must be a quaternion [x, y, z, w]');
    }
    const targetNorm = Math.hypot(q[0], q[1], q[2], q[3]);
    if (!(targetNorm > 0)) throw new Error('pan target quaternion is zero');
    let target = q.map((v) => v / targetNorm);
    const liveHost = typeof window !== 'undefined' ? window.__iwerHost : null;
    const effectiveHost = host && host.state && host.state.defaultViews ? host : liveHost;
    const dv = effectiveHost && effectiveHost.state ? effectiveHost.state.defaultViews : undefined;
    if (!dv) throw new Error('current gaze quaternion is not readable');
    let base = [dv[3], dv[4], dv[5], dv[6]];
    if (base.some((v) => !Number.isFinite(v))) {
      throw new Error('current gaze quaternion is not readable');
    }
    const baseNorm = Math.hypot(base[0], base[1], base[2], base[3]);
    if (!(baseNorm > 0)) throw new Error('current gaze quaternion is zero');
    base = base.map((v) => v / baseNorm);
    // Shortest arc: flip the target when it points the other way round.
    if (base[0] * target[0] + base[1] * target[1] +
        base[2] * target[2] + base[3] * target[3] < 0) {
      target = target.map((v) => -v);
    }
    if (label != null) movie.mark(label);
    movie.panning = true;
    try {
      const start = performance.now();
      for (;;) {
        const t = ms > 0 ? Math.min(1, (performance.now() - start) / ms) : 1;
        const u = t * t * (3 - 2 * t); // smoothstep easing
        const pose = target.map((x, i) => x * u + base[i] * (1 - u));
        const n = Math.hypot(pose[0], pose[1], pose[2], pose[3]) || 1;
        for (let i = 0; i < 4; i++) {
          const v = pose[i] / n;
          dv[3 + i] = v; // left eye slot
          dv[14 + i] = v; // right eye slot
        }
        // The Mac-recorded IWSDK rig turns around the midpoint of the
        // eyes. The first column of the quaternion rotation is head-right.
        if (movie.mode === 'camera-only') {
          const x=dv[3], y=dv[4], z=dv[5], w=dv[6];
          const dx=.0315*(1-2*(y*y+z*z));
          const dy=.063*(x*y+w*z);
          const dz=.063*(x*z-w*y);
          dv[0]=-dx; dv[1]=1.6-dy; dv[2]=-dz;
          dv[11]=dx; dv[12]=1.6+dy; dv[13]=dz;
        }
        if (t === 1) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      return true;
    } finally {
      movie.panning = false;
    }
  };
  return movie;
}`;

// In-page recorder. Runs once per page load; everything except
// window.__vpMovie stays inside this closure.
export const START_SCRIPT = `(() => {
  if (window.__vpMovie) {
    throw new Error('movie already started; reload the page before starting another');
  }
  const host = window.__iwerHost;
  if (!host || typeof host.captureSnapshot !== 'function') {
    throw new Error('no __iwerHost.captureSnapshot (host inject not ready)');
  }
  const views = host.state && host.state.defaultViews;
  if (!views || ![3, 4, 5, 6].every((i) => Number.isFinite(views[i]))) {
    throw new Error('no usable defaultViews (host not started)');
  }
  const playNodes = Array.isArray(window.__vpPlayNodes) ? window.__vpPlayNodes : [];
  const play = playNodes[playNodes.length - 1];
  if (!play || !play.context) {
    throw new Error('no decoded-voice playout node (prelude not ready)');
  }
  if (!window.__vpMicStream) {
    throw new Error('no synthetic mic stream (prelude not ready)');
  }
  if (typeof MediaRecorder !== 'function') {
    throw new Error('MediaRecorder unavailable in this browser');
  }
  const ctx = play.context;
  const canvas = document.createElement('canvas');
  canvas.width = ${MOVIE_WIDTH};
  canvas.height = ${MOVIE_HEIGHT};
  const brush = canvas.getContext('2d', { alpha: false });

  // ---- smooth 'blit' path setup (probe at start; legacy on any failure) ----
  const state = host.state || {};
  const gl = state.gl || null;
  const hostCanvas = typeof document.getElementById === 'function'
    ? document.getElementById('q72gl') : null;
  const smoothRes = { prog: null, tex: null, fbo: null, fboReady: false, buf: null, vao: null, locP: -1, locT: null };
  let smoothProbeError = null;
  let origHostW = 0;
  let origHostH = 0;
  let hostResized = false;
  const cleanupSmoothRes = () => {
    if (gl) {
      // VAO first: it references the vertex buffer, so drop it before the buffer.
      try {
        if (smoothRes.vao && typeof gl.deleteVertexArray === 'function') gl.deleteVertexArray(smoothRes.vao);
      } catch {}
      try { if (smoothRes.tex) gl.deleteTexture(smoothRes.tex); } catch {}
      try { if (smoothRes.fbo) gl.deleteFramebuffer(smoothRes.fbo); } catch {}
      try { if (smoothRes.prog) gl.deleteProgram(smoothRes.prog); } catch {}
      try { if (smoothRes.buf) gl.deleteBuffer(smoothRes.buf); } catch {}
    }
    smoothRes.tex = null;
    smoothRes.fbo = null;
    smoothRes.fboReady = false;
    smoothRes.prog = null;
    smoothRes.buf = null;
    smoothRes.vao = null;
    smoothRes.locP = -1;
    smoothRes.locT = null;
  };
  const resizeHost = () => {
    if (!hostCanvas || hostResized) return;
    origHostW = hostCanvas.width;
    origHostH = hostCanvas.height;
    hostCanvas.width = ${MOVIE_WIDTH};
    hostCanvas.height = ${MOVIE_HEIGHT};
    hostResized = true;
  };
  const restoreHost = () => {
    if (!hostCanvas || !hostResized) return;
    hostResized = false;
    // Only stomp back our own size; if the viewer resized meanwhile, keep its size.
    if (hostCanvas.width === ${MOVIE_WIDTH} && hostCanvas.height === ${MOVIE_HEIGHT}) {
      hostCanvas.width = origHostW;
      hostCanvas.height = origHostH;
    }
  };
  const saveGLState = () => {
    const activeTex = gl.getParameter(gl.ACTIVE_TEXTURE);
    gl.activeTexture(gl.TEXTURE0);
    return {
      readFBO: gl.getParameter(gl.READ_FRAMEBUFFER_BINDING),
      drawFBO: gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING),
      prog: gl.getParameter(gl.CURRENT_PROGRAM),
      vp: gl.getParameter(gl.VIEWPORT),
      flags: [gl.SCISSOR_TEST, gl.BLEND, gl.DEPTH_TEST, gl.CULL_FACE].map(cap => [cap, gl.isEnabled(cap)]),
      buf: gl.getParameter(gl.ARRAY_BUFFER_BINDING),
      activeTex,
      tex0: gl.getParameter(gl.TEXTURE_BINDING_2D),
      vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING),
    };
  };
  const restoreGLState = (s) => {
    // Restore the caller's VAO first so no later restore step can be
    // captured into (or leak through) the movie VAO's attrib state.
    if (typeof gl.bindVertexArray === 'function') gl.bindVertexArray(s.vao || null);
    gl.bindTexture(gl.TEXTURE_2D, s.tex0);
    gl.activeTexture(s.activeTex);
    gl.bindBuffer(gl.ARRAY_BUFFER, s.buf);
    gl.useProgram(s.prog);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, s.readFBO);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, s.drawFBO);
    if (s.vp && s.vp.length === 4) gl.viewport(s.vp[0], s.vp[1], s.vp[2], s.vp[3]);
    for (const [cap, enabled] of s.flags) enabled ? gl.enable(cap) : gl.disable(cap);
  };
  // Direct-to-default is safe only at the exact movie size with a live
  // context: the fixed 1280x670 viewport/draw would otherwise clip or
  // misplace the frame (the fallback blits to the real drawing-buffer
  // size instead). Checked at probe time (after resizeHost, so
  // production qualifies) and again per frame, so a later
  // drawing-buffer change falls back instead of drawing at the
  // wrong size.
  const hasExactDrawingBuffer = () =>
    gl.drawingBufferWidth === ${MOVIE_WIDTH} &&
    gl.drawingBufferHeight === ${MOVIE_HEIGHT} &&
    hostCanvas.width === ${MOVIE_WIDTH} &&
    hostCanvas.height === ${MOVIE_HEIGHT} &&
    !glContextLost();
  const glContextLost = () =>
    typeof gl.isContextLost === 'function' && gl.isContextLost();
  // Fallback blit destination: the real drawing buffer, so a 999-wide
  // or 2560x1340 buffer gets the whole frame scaled instead of a
  // cropped/partial 1280x670 rectangle. An undefined dimension
  // (legacy mock) assumes the movie size for that dimension.
  const fallbackDestSize = () => ({
    width: gl.drawingBufferWidth ?? ${MOVIE_WIDTH},
    height: gl.drawingBufferHeight ?? ${MOVIE_HEIGHT},
  });
  // Persistent movie FBO for the non-exact fallback. Created at probe
  // time in that case; created lazily if a direct recording's drawing
  // buffer stops being exact. Throws on an incomplete framebuffer.
  const ensureSmoothFbo = () => {
    if (smoothRes.fboReady) return true;
    if (smoothRes.tex) { try { gl.deleteTexture(smoothRes.tex); } catch {} smoothRes.tex = null; }
    if (smoothRes.fbo) { try { gl.deleteFramebuffer(smoothRes.fbo); } catch {} smoothRes.fbo = null; }
    gl.activeTexture(gl.TEXTURE0);
    const tex = gl.createTexture();
    smoothRes.tex = tex;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, ${MOVIE_WIDTH}, ${MOVIE_HEIGHT}, 0,
      gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fbo = gl.createFramebuffer();
    smoothRes.fbo = fbo;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error('movie framebuffer incomplete');
    }
    smoothRes.fboReady = true;
    return true;
  };
  // One smooth frame: sample the whole side-by-side swap texture (same
  // identity vertex map as captureSnapshot, so stereo layout and
  // orientation match the stills). Direct path: draw straight into the
  // host canvas default framebuffer. Fallback: draw into the persistent
  // movie FBO, then blit its 1280x670 source to the real
  // drawingBufferWidth/Height (undefined dimension = movie size) with
  // LINEAR when scaling and NEAREST at the same size, so non-exact
  // buffers are neither cropped nor partial (both bottom-up GL
  // surfaces; the browser presents/captures the canvas upright,
  // exactly as the still path flips its rows into a top-down 2D
  // canvas). The fragment shader and texture filtering are identical
  // on both paths, so orientation and colours do not change. A
  // zero-sized/lost buffer or missing blitFramebuffer/
  // checkFramebufferStatus throws before any draw/allocation, so the
  // tick fails without recording a frame.
  let directFrames = 0;
  const drawAndBlit = (probe = false) => {
    const saved = saveGLState();
    let ok = false;
    try {
      gl.getError();
      for (const [cap, enabled] of saved.flags) if (enabled) gl.disable(cap);
      const direct = hasExactDrawingBuffer();
      let destW = ${MOVIE_WIDTH};
      let destH = ${MOVIE_HEIGHT};
      let blitFilter = gl.NEAREST;
      if (direct) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      } else {
        // Preflight before ensureSmoothFbo/draw: a lost/zero buffer or
        // missing blit/status must fail this tick with no allocation
        // and no recorded frame (the catch below returns false).
        if (glContextLost()) throw new Error('movie GL context lost');
        if (typeof gl.blitFramebuffer !== 'function' ||
            typeof gl.checkFramebufferStatus !== 'function') {
          throw new Error('no WebGL2 blitFramebuffer');
        }
        const dest = fallbackDestSize();
        destW = dest.width;
        destH = dest.height;
        if (!(destW > 0) || !(destH > 0)) {
          throw new Error('movie drawing buffer has zero size');
        }
        blitFilter = destW === ${MOVIE_WIDTH} && destH === ${MOVIE_HEIGHT}
          ? gl.NEAREST : gl.LINEAR;
        ensureSmoothFbo();
        gl.bindFramebuffer(gl.FRAMEBUFFER, smoothRes.fbo);
      }
      gl.viewport(0, 0, ${MOVIE_WIDTH}, ${MOVIE_HEIGHT});
      gl.useProgram(smoothRes.prog);
      // Dedicated movie VAO carries locP's enable/pointer (configured once
      // at probe time); binding it here leaves the caller's VAO attribs
      // untouched, and restoreGLState rebinds the caller's VAO afterwards.
      if (smoothRes.vao && typeof gl.bindVertexArray === 'function') gl.bindVertexArray(smoothRes.vao);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, state.swapTex);
      const prevMin = gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER);
      const prevMag = gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER);
      try {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.uniform1i(smoothRes.locT, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      } finally {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, prevMin == null ? gl.NEAREST : prevMin);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, prevMag == null ? gl.NEAREST : prevMag);
      }
      if (!direct) {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, smoothRes.fbo);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
        gl.blitFramebuffer(0, 0, ${MOVIE_WIDTH}, ${MOVIE_HEIGHT},
          0, 0, destW, destH, gl.COLOR_BUFFER_BIT, blitFilter);
      }
      if (typeof gl.flush === 'function') gl.flush();
      ok = gl.getError() === gl.NO_ERROR;
      if (ok && direct && !probe) directFrames++;
    } catch (error) {
      if (probe) throw error;
      ok = false;
    } finally {
      try { restoreGLState(saved); } catch {}
    }
    return ok;
  };
  const trySmooth = () => {
    const fail = (reason) => { smoothProbeError = reason; return false; };
    if (!gl || !state.swapTex || !hostCanvas || gl.canvas !== hostCanvas) {
      return fail('no host WebGL2 context on #q72gl (or no swap texture)');
    }
    // blitFramebuffer/checkFramebufferStatus are only required by the
    // non-exact FBO fallback; they are checked after resizeHost below,
    // once hasExactDrawingBuffer() has decided which path applies.
    if (typeof hostCanvas.captureStream !== 'function') return fail('#q72gl has no captureStream');
    if (typeof gl.createVertexArray !== 'function' ||
        typeof gl.bindVertexArray !== 'function' ||
        typeof gl.deleteVertexArray !== 'function') {
      return fail('no WebGL2 vertex array object (cannot isolate attrib state)');
    }
    if (typeof setInterval !== 'function' || typeof clearInterval !== 'function') {
      return fail('no interval timer for smooth polling');
    }
    if (typeof gl.isContextLost === 'function' && gl.isContextLost()) return fail('host GL context lost');
    const probeShaders = [];
    const saved = saveGLState();
    try {
      gl.getError();
      const nl = String.fromCharCode(10);
      const vsSrc = ['#version 300 es', 'precision highp float;', 'in vec2 p;', 'out vec2 vUV;',
        'void main(){ vUV = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }'].join(nl);
      const fsSrc = ['#version 300 es', 'precision highp float;', 'in vec2 vUV;',
        'uniform sampler2D uTex;', 'out vec4 c;',
        'void main(){ c = texture(uTex, vUV); }'].join(nl);
      const compileShader = (type, src) => {
        const sh = gl.createShader(type);
        probeShaders.push(sh);
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
          throw new Error('movie shader compile failed');
        }
        return sh;
      };
      const vs = compileShader(gl.VERTEX_SHADER, vsSrc);
      const fs = compileShader(gl.FRAGMENT_SHADER, fsSrc);
      const prog = gl.createProgram();
      smoothRes.prog = prog;
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        throw new Error('movie shader link failed');
      }
      probeShaders.forEach((sh) => { try { gl.deleteShader(sh); } catch {} });
      probeShaders.length = 0;
      smoothRes.locP = gl.getAttribLocation(prog, 'p');
      smoothRes.locT = gl.getUniformLocation(prog, 'uTex');
      if (!(smoothRes.locP >= 0) || !smoothRes.locT) throw new Error('movie shader locations missing');
      const buf = gl.createBuffer();
      smoothRes.buf = buf;
      // Configure locP once, into the dedicated movie VAO only. Without a
      // VAO, enableVertexAttribArray/vertexAttribPointer would overwrite
      // the viewer's bound-VAO attrib state (restoring the buffer binding
      // alone does not undo that).
      const vao = gl.createVertexArray();
      if (!vao) throw new Error('movie vertex array creation failed');
      smoothRes.vao = vao;
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(smoothRes.locP);
      gl.vertexAttribPointer(smoothRes.locP, 2, gl.FLOAT, false, 0, 0);
      resizeHost();
      // Probe the actual recording path after resizing the drawing buffer.
      const direct = hasExactDrawingBuffer();
      if (!drawAndBlit(true)) {
        throw new Error(direct ? 'movie probe draw failed' : 'movie probe blit failed');
      }
      return true;
    } catch (e) {
      smoothProbeError = e && e.message ? String(e.message) : 'smooth probe failed';
      cleanupSmoothRes();
      restoreHost();
      return false;
    } finally {
      probeShaders.forEach((sh) => { try { gl.deleteShader(sh); } catch {} });
      try { restoreGLState(saved); } catch {}
    }
  };
  let smoothOk = false;
  try { smoothOk = trySmooth(); } catch { cleanupSmoothRes(); restoreHost(); }
  if (!smoothOk && (!brush || typeof canvas.captureStream !== 'function')) {
    throw new Error('canvas capture unavailable in this browser');
  }
  const submittedFrame = () => {
    const n = Number(state.submittedFrames);
    if (Number.isFinite(n)) return n;
    const f = Number(state.frameIdx);
    return Number.isFinite(f) ? f : -1;
  };
  let lastSubmitted = -1;
  let lastBlitAt = -Infinity;
  let blitFailures = 0;
  const FRAME_INTERVAL_MS = 1000 / ${MOVIE_FPS};
  // Anchored pacing: nextBlitAt is the scheduled slot of the next blit.
  // advanceBlitSchedule adds one interval to that slot (not to the actual
  // blit time), so poll lateness is compensated rather than accumulating
  // into drift. The compensation is bounded: if the schedule is more
  // than one interval behind when a slot is consumed, the missed slots
  // are dropped and the schedule resyncs to now+interval -- after a
  // stall the next blit is one full interval away, never a burst of
  // catch-up blits on consecutive 8ms polls. When the lag is within one
  // interval, the next slot lands in [now, now+interval], allowing at
  // most one gentle early catch-up frame, then spacing normalises.
  let nextBlitAt = 0;
  let smoothStopped = false;
  const advanceBlitSchedule = (now, due) => {
    if (!Number.isFinite(due) || now - due > FRAME_INTERVAL_MS) {
      nextBlitAt = now + FRAME_INTERVAL_MS;
    } else {
      nextBlitAt = due + FRAME_INTERVAL_MS;
    }
  };

  const dest = ctx.createMediaStreamDestination();
  const input = ctx.createMediaStreamSource(window.__vpMicStream);
  let stream = null;
  if (smoothOk) {
    try {
      // Let the paced draws be the clock. A second 30 Hz sampler
      // missed closely spaced frames on Quest even at steady 30 Hz input.
      stream = hostCanvas.captureStream();
      if (!stream) throw new Error('host canvas captureStream returned nothing');
      if (typeof stream.getVideoTracks === 'function' && !stream.getVideoTracks().length) {
        throw new Error('host canvas captureStream has no video track');
      }
    } catch (e) {
      smoothOk = false;
      smoothProbeError = e && e.message ? String(e.message) : 'host captureStream failed';
      cleanupSmoothRes();
      restoreHost();
      stream = null;
    }
  }
  if (!stream) stream = canvas.captureStream(6);
  const audioTrack = dest.stream.getAudioTracks()[0];
  if (!audioTrack) throw new Error('decoded-voice destination has no audio track');
  stream.addTrack(audioTrack);
  const rec = new MediaRecorder(stream, {
    mimeType: 'video/webm;codecs=vp8,opus',
    videoBitsPerSecond: 3600000,
  });
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  // Decoded voice (playout node) and synthetic mic both feed the recording.
  play.connect(dest);
  input.connect(dest);
  const movie = {
    rec,
    chunks,
    input,
    play,
    dest,
    stream,
    canvas,
    ctx,
    blob: null,
    timer: 0,
    frames: 0,
    frameTimes: [],
    mode: smoothOk ? 'blit' : 'legacy',
    probeError: smoothOk ? null : smoothProbeError,
  };
  ${CLOCK_PAN_SCRIPT}
  attachClockAndPan(movie, host);
  movie.recordFrame = (now) => {
    movie.frameTimes.push(now);
    movie.frames = movie.frameTimes.length;
  };
  movie.frame = () => {
    try {
      const snap = host.captureSnapshot(${MOVIE_WIDTH}, ${MOVIE_HEIGHT});
      if (!snap || !snap.surface) return false;
      brush.drawImage(snap.surface, 0, 0);
      movie.recordFrame(performance.now());
      return true;
    } catch {
      return false; // no XR frame yet; the interval keeps retrying
    }
  };
  // One timer poll (the 8ms interval below drives this; it does not
  // reschedule itself). Draws only for a newly submitted host frame and
  // only once the anchored slot is due. Returns true iff a frame drew.
  movie.smoothTick = (nowArg) => {
    if (smoothStopped) return false;
    try {
      const sub = submittedFrame();
      if (sub < 0 || sub === lastSubmitted) return false;
      const now = typeof nowArg === 'number' && Number.isFinite(nowArg)
        ? nowArg : performance.now();
      if (now < nextBlitAt) return false;
      const due = nextBlitAt;
      if (drawAndBlit()) {
        lastSubmitted = sub;
        lastBlitAt = now;
        blitFailures = 0;
        movie.recordFrame(now);
        advanceBlitSchedule(now, due);
        return true;
      }
      blitFailures += 1; // keep last good frame; slot consumed, retry next slot
      advanceBlitSchedule(now, due);
      return false;
    } catch {
      blitFailures += 1;
      return false;
    }
  };
  const teardownSmooth = () => {
    smoothStopped = true; // any late/external tick after this is a no-op
    if (movie.timer) {
      try { clearInterval(movie.timer); } catch {}
      movie.timer = 0;
    }
    cleanupSmoothRes();
    restoreHost();
  };
  // movie.pan/time/mark installed above by attachClockAndPan (shared).
  movie.stop = async () => {
    smoothStopped = true;
    if (movie.timer) { clearInterval(movie.timer); movie.timer = 0; }
    try {
      if (rec.state !== 'inactive') {
        await new Promise((resolve) => { rec.onstop = resolve; rec.stop(); });
      }
      stream.getTracks().forEach((track) => track.stop());
      try { input.disconnect(); } catch {}
      try { play.disconnect(dest); } catch {}
    } finally {
      teardownSmooth();
    }
    if (window.__vpPlayNodes.at(-1) !== play) throw new Error("playout changed during recording");
    // Reject a stalled (frozen) capture instead of handing back a 1-frame
    // movie with a full-length audio track. Teardown above has already
    // run (timer/GL/canvas), and saveMovie also guards this host-side.
    const durationMs = movie.time();
    if (movie.frames < 2 && durationMs >= ${STALLED_MOVIE_MIN_DURATION_MS}) {
      throw new Error(
        'stalled movie: only ' + movie.frames + ' frame(s) recorded over ' +
        durationMs + 'ms (expected 30fps); refusing to save a frozen capture');
    }
    movie.blob = new Blob(chunks, { type: 'video/webm' });
    const frameIntervalsMs = [];
    for (let i = 1; i < movie.frameTimes.length; i++) {
      frameIntervalsMs.push(Math.round(movie.frameTimes[i] - movie.frameTimes[i - 1]));
    }
    return {
      size: movie.blob.size,
      events: movie.events,
      frames: movie.frames,
      directFrames,
      mode: movie.mode,
      probeError: movie.probeError,
      durationMs,
      frameIntervalsMs,
    };
  };
  movie.read = async (offset) => {
    if (!movie.blob) throw new Error('movie not stopped yet; no blob to read');
    const slice = movie.blob.slice(offset, offset + ${CHUNK_BYTES});
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error('movie chunk read failed'));
      reader.readAsDataURL(slice);
    });
    return String(dataUrl).split(',')[1] || '';
  };
  window.__vpMovie = movie;
  rec.start(500);
  if (movie.mode === 'blit') {
    try {
      if (drawAndBlit()) {
        lastSubmitted = submittedFrame();
        lastBlitAt = performance.now();
        movie.recordFrame(lastBlitAt);
        nextBlitAt = lastBlitAt + FRAME_INTERVAL_MS;
      } else {
        nextBlitAt = performance.now(); // due at the first poll with a new frame
      }
    } catch {
      nextBlitAt = performance.now();
    }
    movie.timer = setInterval(movie.smoothTick, ${SMOOTH_POLL_MS});
  } else {
    movie.frame();
    movie.timer = setInterval(movie.frame, 175);
  }
  return true;
})()`;

// Camera-only installer: same clock/pan surface, no recording surface.
// It touches no host capture hook and no drawing or recorder object; the
// shared pan resolves its host lazily at pan time.
export const CAMERA_ONLY_SCRIPT = `(() => {
  if (window.__vpMovie) {
    throw new Error('movie already started; reload the page before starting another');
  }
  ${CLOCK_PAN_SCRIPT}
  const movie = { mode: 'camera-only' };
  attachClockAndPan(movie, window.__iwerHost || null);
  window.__vpMovie = movie;
  return true;
})()`;
export const START_CAMERA_ONLY_SCRIPT = CAMERA_ONLY_SCRIPT;

export async function startMovie(cdp) {
  assertCdp(cdp);
  const started = await cdp.evalJS(START_SCRIPT);
  if (started !== true) {
    throw new Error('movie did not start (got ' + JSON.stringify(started) + ')');
  }
  return true;
}

export async function startCameraOnly(cdp) {
  assertCdp(cdp);
  const started = await cdp.evalJS(CAMERA_ONLY_SCRIPT);
  if (started !== true) {
    throw new Error(
      'camera-only movie did not start (got ' + JSON.stringify(started) + ')',
    );
  }
  return true;
}

export async function panMovie(cdp, q, label, ms = 1250) {
  assertCdp(cdp);
  assertQuaternion(q);
  if (label !== null && label !== undefined && typeof label !== 'string') {
    throw new TypeError('label must be a string (or null/undefined to skip the event)');
  }
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    throw new TypeError('ms must be a finite number >= 0');
  }
  const result = await cdp.evalJS(
    '(() => { const m = window.__vpMovie; if (!m) ' +
      "throw new Error('movie not started; call startMovie first'); " +
      'return m.pan(' + JSON.stringify(q) + ', ' + JSON.stringify(label ?? null) +
      ', ' + JSON.stringify(ms) + '); })()',
  );
  if (result !== true) {
    throw new Error('movie pan did not complete (got ' + JSON.stringify(result) + ')');
  }
  return true;
}

export async function saveMovie(cdp, outDir) {
  assertCdp(cdp);
  if (typeof outDir !== 'string' || !outDir.trim()) {
    throw new TypeError('outDir must be a non-empty string');
  }
  fs.mkdirSync(outDir, { recursive: true });
  const info = await cdp.evalJS(
    '(() => { const m = window.__vpMovie; if (!m) ' +
      "throw new Error('movie not started; call startMovie first'); " +
      'return m.stop(); })()',
  );
  if (!info || typeof info !== 'object') {
    throw new Error('movie stop returned no metadata');
  }
  if (!Number.isInteger(info.size) || info.size <= 0) {
    throw new Error('movie blob is empty (size ' + info.size + '); refusing to save');
  }
  if (!Array.isArray(info.events)) {
    throw new Error('movie stop returned no events array');
  }
  if (!Number.isInteger(info.frames) || info.frames <= 0) {
    throw new Error('movie stop returned no usable frames');
  }
  // Smooth-capture metadata (lenient for older in-page recorders: defaults
  // to mode 'unknown' / null duration+stats rather than rejecting the movie).
  const mode = typeof info.mode === 'string' && info.mode ? info.mode : 'unknown';
  const probeError = typeof info.probeError === 'string' && info.probeError ? info.probeError : null;
  const durationMs =
    typeof info.durationMs === 'number' && Number.isFinite(info.durationMs) && info.durationMs >= 0
      ? Math.round(info.durationMs)
      : null;
  const frameIntervalsMs = (Array.isArray(info.frameIntervalsMs) ? info.frameIntervalsMs : []).filter(
    (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0,
  );
  const stats = frameIntervalStats(frameIntervalsMs);
  const fps = durationMs > 0 ? Math.round((info.frames * 1000 / durationMs) * 10) / 10 : null;
  // Reject a stalled (frozen) capture before writing anything: <2 frames
  // over a nontrivial duration means the pacer never advanced (the old
  // immersive freeze saved exactly this). Unknown duration (older
  // recorder) stays lenient above; the in-page stop() guards the same
  // condition for current recorders.
  if (info.frames < 2 && durationMs !== null && durationMs >= STALLED_MOVIE_MIN_DURATION_MS) {
    throw new Error(
      'stalled movie: only ' + info.frames + ' frame(s) recorded over ' +
      durationMs + 'ms (expected 30fps); refusing to save a frozen capture',
    );
  }
  const finalPath = path.join(outDir, 'capture.webm');
  const tmpPath = path.join(
    outDir,
    '.capture.webm.tmp-' + process.pid + '-' + Date.now(),
  );
  let fd;
  try {
    fd = fs.openSync(tmpPath, 'wx');
    for (let offset = 0; offset < info.size; offset += CHUNK_BYTES) {
      const b64 = await cdp.evalJS('window.__vpMovie.read(' + offset + ')');
      if (typeof b64 !== 'string' || b64.length === 0) {
        throw new Error('empty movie chunk at offset ' + offset);
      }
      const buf = Buffer.from(b64, 'base64');
      if (buf.length === 0) {
        throw new Error('undecodable movie chunk at offset ' + offset);
      }
      fs.writeSync(fd, buf);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    const written = fs.statSync(tmpPath).size;
    if (!(written > 0) || written !== info.size) {
      throw new Error(
        'movie size mismatch: wrote ' + written + ' of ' + info.size + ' bytes',
      );
    }
    fs.renameSync(tmpPath, finalPath); // atomic on the same filesystem
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
  const finalSize = fs.statSync(finalPath).size;
  if (!(finalSize > 0) || finalSize !== info.size) {
    throw new Error('saved capture.webm failed verification (size ' + finalSize + ')');
  }
  return {
    events: info.events,
    frames: info.frames,
    directFrames: info.directFrames ?? null,
    size: info.size,
    mode,
    probeError,
    durationMs,
    frameIntervalsMs,
    meanFrameIntervalMs: stats.meanMs,
    minFrameIntervalMs: stats.minMs,
    maxFrameIntervalMs: stats.maxMs,
    fps,
  };
}
