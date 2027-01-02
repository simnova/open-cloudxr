// webxr_shim.js — Injected Virtual WebXR 1.0 Runtime + Dual Hardware HEVC Bridge
// Runs inside host Chromium (Apple M1-M5 Metal / NVENC / VA-API) BEFORE any page
// script executes, letting any external WebXR URL render on the host desktop GPU
// and stream stereo HEVC frames to Meta Quest 3 with 90 Hz rotational reprojection.
(() => {
  if (window.__opencloudxrShimInstalled) return;
  window.__opencloudxrShimInstalled = true;

  const cfg = window.__OPENCLOUDXR_BRIDGE_CFG || {};
  const WS_URL = cfg.wsUrl || 'ws://127.0.0.1:8080/api/url-bridge';
  const EYE_W = Number(cfg.eyeW) || 1792;
  const EYE_H = Number(cfg.eyeH) || 1792;
  // Encoded size per eye. With FOV_K > 0 the page's picture is warped to it: the
  // centre keeps its detail and the edges give theirs up. The viewer undoes the warp.
  const ENC_W = Number(cfg.encW) || EYE_W;
  const ENC_H = Number(cfg.encH) || EYE_H;
  const FOV_K = Number(cfg.fovK) || 0;
  const BITRATE_BPS = Number(cfg.bitrateBps) || 35_000_000;
  // Long 60 s safety GOP (matches dualvt_darwin.m) so steady-state WebXR scenes
  // never suffer a rhythmic 3-second metronome IDR spike; recovery IDRs remain instant.
  const GOP_FRAMES = 5400;

  // Optional host pacing: ?ocxrHostHz=72|60 evenly paces pose-driven pumpNextFrame.
  // Default (absent/invalid) is 0 = untouched immediate coalesced 90 Hz pump.
  function readHostHz() {
    try {
      const search = (typeof window !== 'undefined' && window.location && typeof window.location.search === 'string')
        ? window.location.search : '';
      const v = new URLSearchParams(search || '').get('ocxrHostHz');
      if (v === '72' || v === '60') return Number(v);
    } catch { /* noop */ }
    const c = Number(cfg.hostHz);
    if (c === 72 || c === 60) return c;
    return 0;
  }
  const HOST_HZ = readHostHz();
  const HOST_PERIOD_MS = HOST_HZ > 0 ? 1000 / HOST_HZ : 0;
  // Extra headroom: busy+inference drops 36 Hz -> 24 Hz only under heavy
  // encoder-gate backpressure measured at the recent nonbusy cadence.
  const HEADROOM_BUSY_MS = 1000 / 36;
  const HEADROOM_EXTRA_MS = 1000 / 24;
  const HEADROOM_HEAVY_RATIO = 0.12;
  const HEADROOM_STARTUP_MS = 1000;
  const HEADROOM_IDLE_MS = 2000;
  let hostNextAt = 0;
  let encoderBlockedAt = null; // when the encoder last held up a pose, until one renders
  let hostTimer = null;

  // ---- 1. Hook WebGL context creation so stereo canvas stays high-performance & XR-compatible ----
  const origGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function hookedGetContext(type, attrs) {
    let nextAttrs = attrs;
    if (type === 'webgl2' || type === 'webgl' || type === 'experimental-webgl') {
      nextAttrs = Object.assign({}, attrs || {}, {
        powerPreference: 'high-performance',
      });
    }
    const ctx = origGetContext.call(this, type, nextAttrs);
    if (ctx && (type === 'webgl2' || type === 'webgl' || type === 'experimental-webgl')) {
      ctx.makeXRCompatible = () => Promise.resolve();
    }
    return ctx;
  };

  // ---- 2. Minimal exact 3D math for XRRigidTransform ----
  function mat4ToPosQuat(m) {
    const px = m[12], py = m[13], pz = m[14];
    const m00 = m[0], m10 = m[1], m20 = m[2];
    const m01 = m[4], m11 = m[5], m21 = m[6];
    const m02 = m[8], m12 = m[9], m22 = m[10];
    const tr = m00 + m11 + m22;
    let qx = 0, qy = 0, qz = 0, qw = 1;
    if (tr > 0) {
      const s = Math.sqrt(tr + 1.0) * 2.0;
      qw = 0.25 * s;
      qx = (m21 - m12) / s;
      qy = (m02 - m20) / s;
      qz = (m10 - m01) / s;
    } else if (m00 > m11 && m00 > m22) {
      const s = Math.sqrt(1.0 + m00 - m11 - m22) * 2.0;
      qw = (m21 - m12) / s;
      qx = 0.25 * s;
      qy = (m01 + m10) / s;
      qz = (m02 + m20) / s;
    } else if (m11 > m22) {
      const s = Math.sqrt(1.0 + m11 - m00 - m22) * 2.0;
      qw = (m02 - m20) / s;
      qx = (m01 + m10) / s;
      qy = 0.25 * s;
      qz = (m12 + m21) / s;
    } else {
      const s = Math.sqrt(1.0 + m22 - m00 - m11) * 2.0;
      qw = (m10 - m01) / s;
      qx = (m02 + m20) / s;
      qy = (m12 + m21) / s;
      qz = 0.25 * s;
    }
    return {
      pos: { x: px, y: py, z: pz, w: 1 },
      ori: { x: qx, y: qy, z: qz, w: qw },
    };
  }

  function posQuatToMat4(pos, ori) {
    const x = ori?.x || 0, y = ori?.y || 0, z = ori?.z || 0, w = ori?.w ?? 1;
    const n = Math.hypot(x, y, z, w) || 1;
    const nx = x / n, ny = y / n, nz = z / n, nw = w / n;
    const xx = nx * nx, yy = ny * ny, zz = nz * nz;
    const xy = nx * ny, xz = nx * nz, yz = ny * nz;
    const wx = nw * nx, wy = nw * ny, wz = nw * nz;
    const m = new Float32Array(16);
    m[0] = 1 - 2 * (yy + zz); m[1] = 2 * (xy + wz);     m[2] = 2 * (xz - wy);     m[3] = 0;
    m[4] = 2 * (xy - wz);     m[5] = 1 - 2 * (xx + zz); m[6] = 2 * (yz + wx);     m[7] = 0;
    m[8] = 2 * (xz + wy);     m[9] = 2 * (yz - wx);     m[10] = 1 - 2 * (xx + yy); m[11] = 0;
    m[12] = pos?.x || 0;      m[13] = pos?.y || 0;      m[14] = pos?.z || 0;      m[15] = 1;
    return m;
  }

  function invertRigidMat4(m) {
    const out = new Float32Array(16);
    out[0] = m[0]; out[1] = m[4]; out[2] = m[8];  out[3] = 0;
    out[4] = m[1]; out[5] = m[5]; out[6] = m[9];  out[7] = 0;
    out[8] = m[2]; out[9] = m[6]; out[10] = m[10]; out[11] = 0;
    const tx = m[12], ty = m[13], tz = m[14];
    out[12] = -(out[0] * tx + out[4] * ty + out[8] * tz);
    out[13] = -(out[1] * tx + out[5] * ty + out[9] * tz);
    out[14] = -(out[2] * tx + out[6] * ty + out[10] * tz);
    out[15] = 1;
    return out;
  }

  function mulMat4(a, b) {
    const out = new Float32Array(16);
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        out[c * 4 + r] =
          a[0 * 4 + r] * b[c * 4 + 0] +
          a[1 * 4 + r] * b[c * 4 + 1] +
          a[2 * 4 + r] * b[c * 4 + 2] +
          a[3 * 4 + r] * b[c * 4 + 3];
      }
    }
    return out;
  }

  const IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

  // Yaw-only origin for the 'local' reference space: keep the position and
  // the heading (horizontal part of the back/Z column), drop pitch and roll.
  // When the head looks straight up/down that column is vertical, so recover
  // the heading from the X column instead (Zx=-Xz, Zz=Xx for a yaw rotation).
  function yawOnlyMat4(m) {
    let zx = m[8], zz = m[10];
    if (Math.hypot(zx, zz) < 1e-6) { zx = -m[2]; zz = m[0]; }
    const zl = Math.hypot(zx, zz) || 1;
    zx /= zl; zz /= zl;
    return new Float32Array([
      zz, 0, -zx, 0,
      0, 1, 0, 0,
      zx, 0, zz, 0,
      m[12], m[13], m[14], 1,
    ]);
  }

  // Per-space basis preserves continuity at the poles.
  const lastPoseBasis = new Map();

  // Build a right-handed orthonormal basis from a position and aim direction.
  // key (e.g. 'ray-0', 'joint-1-tip-2') selects the continuity cache; without a
  // previous basis we seed from world +Y, or +Z near the poles (never collinear).
  function lookMat4(pos, dir, key) {
    let dx = dir[0], dy = dir[1], dz = dir[2];
    let dl = Math.hypot(dx, dy, dz);
    if (!(dl > 1e-8)) { dx = 0; dy = 0; dz = -1; dl = 1; }
    dx /= dl; dy /= dl; dz /= dl;
    // Camera-style Z column points backwards along the aim ray.
    const zx = -dx, zy = -dy, zz = -dz;

    const project = (v) => {
      const d = v[0] * zx + v[1] * zy + v[2] * zz;
      const px = v[0] - d * zx, py = v[1] - d * zy, pz = v[2] - d * zz;
      const pl = Math.hypot(px, py, pz);
      return pl > 1e-5 ? [px / pl, py / pl, pz / pl] : null;
    };

    let right = null;
    const prev = key ? lastPoseBasis.get(key) : null;
    if (prev) {
      right = project(prev.r) || project(prev.u);
    }
    // Wire input contains position and aim only, so actual wrist roll is unavailable.
    // Carry within 18 degrees of either pole (|Y| >= .95). Outside that
    // band, ease toward world-up by at most .12 radians/frame; snap the final
    // remainder. Thus even a half-turn recovers within 27 frames outside it.
    const horizontal = Math.hypot(zx, zz);
    const level = horizontal > 1e-5 ? [zz / horizontal, 0, -zx / horizontal] : null;
    if (!right) right = level || project([1, 0, 0]) || [0, 0, 1];
    if (level && Math.abs(zy) < 0.95) {
      const cross = [
        right[1] * level[2] - right[2] * level[1],
        right[2] * level[0] - right[0] * level[2],
        right[0] * level[1] - right[1] * level[0],
      ];
      const angle = Math.atan2(cross[0] * zx + cross[1] * zy + cross[2] * zz,
        right[0] * level[0] + right[1] * level[1] + right[2] * level[2]);
      if (Math.abs(angle) <= 0.12) right = level;
      else {
        const t = Math.sign(angle) * 0.12, c = Math.cos(t), s = Math.sin(t);
        right = [
          right[0] * c + (zy * right[2] - zz * right[1]) * s,
          right[1] * c + (zz * right[0] - zx * right[2]) * s,
          right[2] * c + (zx * right[1] - zy * right[0]) * s,
        ];
      }
    }
    const [rx, ry, rz] = right;
    // up = z x right guarantees a strictly right-handed basis (det = +1).
    const ux = zy * rz - zz * ry;
    const uy = zz * rx - zx * rz;
    const uz = zx * ry - zy * rx;
    if (key) lastPoseBasis.set(key, { r: right, u: [ux, uy, uz] });
    return new Float32Array([
      rx, ry, rz, 0,
      ux, uy, uz, 0,
      zx, zy, zz, 0,
      pos[0], pos[1], pos[2], 1,
    ]);
  }

  class VirtualXRRigidTransform {
    constructor(posOrMat, ori) {
      if (posOrMat instanceof Float32Array && posOrMat.length === 16) {
        this._matrix = new Float32Array(posOrMat);
        const pq = mat4ToPosQuat(this._matrix);
        this.position = new DOMPointReadOnly(pq.pos.x, pq.pos.y, pq.pos.z, 1);
        this.orientation = new DOMPointReadOnly(pq.ori.x, pq.ori.y, pq.ori.z, pq.ori.w);
      } else {
        const p = posOrMat || { x: 0, y: 0, z: 0, w: 1 };
        const o = ori || { x: 0, y: 0, z: 0, w: 1 };
        this.position = new DOMPointReadOnly(p.x || 0, p.y || 0, p.z || 0, 1);
        this.orientation = new DOMPointReadOnly(o.x || 0, o.y || 0, o.z || 0, o.w ?? 1);
        this._matrix = posQuatToMat4(this.position, this.orientation);
      }
      this._inverse = null;
    }
    get matrix() { return this._matrix; }
    get inverse() {
      if (!this._inverse) {
        this._inverse = new VirtualXRRigidTransform(invertRigidMat4(this._matrix));
        this._inverse._inverse = this;
      }
      return this._inverse;
    }
  }

  class VirtualXRSpace extends EventTarget {
    constructor(kind, offsetMat = null) {
      super();
      this._kind = kind;
      this._offsetMat = offsetMat;
    }
  }

  class VirtualXRReferenceSpace extends VirtualXRSpace {
    constructor(type, offsetMat = null) {
      super(type, offsetMat);
      this._type = type;
    }
    getOffsetReferenceSpace(originOffset) {
      const m = originOffset?.matrix || new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);
      const combined = this._offsetMat ? mulMat4(this._offsetMat, m) : new Float32Array(m);
      return new VirtualXRReferenceSpace(this._type, combined);
    }
  }

  // ---- 3. Bridge State + Dual Hardware WebCodecs HEVC Encoders ----
  let activeSession = null;
  let activeLayer = null;
  let ws = null;
  let encoders = [null, null];
  let lastHvcc = [null, null];
  let frameCounters = [0, 0];
  let pendingKey = [true, true];
  let codecEpoch = 1;
  let renderedFrames = 0;
  let encodedFrames = [0, 0];
  let skippedQueue = 0;
  let skippedSize = 0;
  let encodeCalls = 0;
  const tsToPair = new Map();
  // Encode-time performance.now() (ms) per stereo pair, keyed by the same
  // artificial encoder timestamp as tsToPair and pruned identically (<=128).
  const tsToRenderMs = new Map();
  const tsToTiming = new Map(); // encode timestamp -> steps of that pair, see sendPageTiming
  let poseRxAt = 0; // when the pending pose arrived
  let stepStartedAt = 0;
  let stepWaitMs = 0;
  // Optional host-only tap: window.__ocxrMovieTap(buf, renderMs) after ws.send.
  // Absent/throwing taps must never affect streaming (see sendEncodedChunk).
  window.__ocxrMovieKeyframe = () => { pendingKey[0] = true; pendingKey[1] = true; };
  let statsT0 = performance.now();

  const defaultProj = new Float32Array([
    0.92, 0, 0, 0,
    0, 0.92, 0, 0,
    0, 0, -1.001, -1,
    0, 0, -0.10005, 0,
  ]);
  const state = {
    pairID: 1n,
    poseSeq: 1,
    leftC2W: new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, -0.032,1.6,0,1]),
    leftProj: new Float32Array(defaultProj),
    rightC2W: new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0.032,1.6,0,1]),
    rightProj: new Float32Array(defaultProj),
    hands: [
      { mode: 0, grip: [-0.25, 1.2, -0.4], aim: [0, 0, -1], trigger: 0, squeeze: 0, stick: [0, 0], buttons: 0, tips: [[0,0,0,0],[0,0,0,0],[0,0,0,0],[0,0,0,0],[0,0,0,0]] },
      { mode: 0, grip: [0.25, 1.2, -0.4], aim: [0, 0, -1], trigger: 0, squeeze: 0, stick: [0, 0], buttons: 0, tips: [[0,0,0,0],[0,0,0,0],[0,0,0,0],[0,0,0,0],[0,0,0,0]] },
    ],
    prevTrigger: [false, false],
    prevSqueeze: [false, false],
  };

  let currentBitrateBps = BITRATE_BPS;
  let pendingBitrateBps = 0;
  let pendingBitrateOperator = false;
  // Once configureForcesKey is known, a reconfigure forces an IDR, so only
  // apply increases that are >=20% over current and >=5 s after the last
  // applied change; deferred targets are remembered (latest wins) instead.
  // A final step smaller than 20% may stay unapplied.
  const BITRATE_UP_MIN_RATIO = 1.20;
  const BITRATE_UP_MIN_INTERVAL_MS = 5000;
  let lastBitrateAppliedAt = null;
  let deferredBitrateBps = 0;
  let deferredBitrateTimer = null;
  let renderScalePct = 100;
  let pendingScalePct = 0;
  let renderW = EYE_W;
  let renderH = EYE_H;
  let skipEncodeAfterResize = false;
  let drsCanvas = null;
  let drsCtx = null;
  let lastCtrlSeq = 0;
  // Closed-loop Auto-DRS (host GPU only). Sliding 1s window — never
  // renderedFrames/totalTime. One ladder rung per step, applied only via
  // pendingScalePct so VideoEncoder size/bitrate never changes.
  // 0x05 flags bit2 (value 4) validates byte 14: 0=off, 1=on, 2=paused.
  // Down: fps<72 AND gpu p50>11.1ms, OR gpu p90>15ms. Up only if fps>=86 and
  // the next rung's fill growth (scale^2) still predicts p50<=9.5 and p90<=12.5
  // — under the down gates, so a step cannot immediately reverse. Fast-down
  // (p50>20ms) is still one rung / 1s.
  const DRS_LADDER = [60, 70, 80, 90, 100];
  const DRS_WIN_MS = 1000;
  const DRS_FAST_WIN_MS = 400;
  const DRS_MIN_N = 8;
  const DRS_EVAL_MS = 500;
  const DRS_SETTLE_MS = 400;
  const DRS_DOWN_FPS = 72;
  const DRS_DOWN_P50_MS = 11.1;
  const DRS_DOWN_P90_MS = 15;
  const DRS_UP_FPS = 86;
  const DRS_UP_PRED_P50_MS = 9.5; // must stay under DRS_DOWN_P50_MS (11.1)
  const DRS_UP_PRED_P90_MS = 12.5; // must stay under DRS_DOWN_P90_MS (15)
  const DRS_FAST_P50_MS = 20;
  const DRS_COOLDOWN_DOWN_MS = 2500;
  const DRS_COOLDOWN_FAST_MS = 1000;
  const DRS_COOLDOWN_UP_MS = 5000;
  const DRS_OSC_WIN_MS = 15000;
  const DRS_OSC_FLIPS = 3;
  const DRS_OSC_LOCK_MS = 10000;
  const DRS_MASK = 255;
  const drsTs = new Float64Array(256);
  const drsGpu = new Float32Array(256);
  const drsScratch = new Float32Array(256);
  let drsHead = 0;
  let drsCount = 0;
  let drsLastEnd = 0;
  let drsGapInvalid = false;
  let drsSettleUntil = 0;
  let drsLastEval = 0;
  let drsLastStep = 0;
  let drsLastDown = 0;
  let drsOscLockUntil = 0;
  let drsLastDir = 0;
  const drsFlipTimes = [];
  let autoDRS = 0; // 0 off, 1 on, 2 paused
  let drsLastFPS = 0;
  let drsLastP50 = 0;
  let drsLastP90 = 0;
  let drsTelAt = 0;

  function clearDRSWindow() {
    drsCount = 0;
    drsLastEnd = 0;
    drsGapInvalid = true;
    drsLastFPS = 0;
    drsLastP50 = 0;
    drsLastP90 = 0;
  }

  function armDRSSettle(now) {
    clearDRSWindow();
    drsSettleUntil = now + DRS_SETTLE_MS;
  }

  function noteDRSFrame(t0, t1) {
    const gapOk = !drsGapInvalid && t1 >= drsSettleUntil && drsLastEnd > 0;
    drsGapInvalid = false;
    drsLastEnd = t1;
    if (!gapOk) return;
    drsTs[drsHead] = t1;
    drsGpu[drsHead] = t1 - t0;
    drsHead = (drsHead + 1) & DRS_MASK;
    if (drsCount < 256) drsCount++;
  }

  // Exact inter-arrival rate of samples still inside the window.
  // fps = (n-1)*1000/(newest-oldest). Old samples fall out; no lifetime average.
  function windowStats(now, winMs) {
    let n = 0;
    let oldest = 0;
    let newest = 0;
    for (let i = 1; i <= drsCount; i++) {
      const t = drsTs[(drsHead - i) & DRS_MASK];
      if (now - t > winMs) break;
      if (n === 0) newest = t;
      oldest = t;
      drsScratch[n++] = drsGpu[(drsHead - i) & DRS_MASK];
    }
    if (n < 2 || newest <= oldest) return null;
    for (let i = 1; i < n; i++) {
      const v = drsScratch[i];
      let j = i - 1;
      while (j >= 0 && drsScratch[j] > v) {
        drsScratch[j + 1] = drsScratch[j];
        j--;
      }
      drsScratch[j + 1] = v;
    }
    return {
      n,
      span: newest - oldest,
      fps: (n - 1) * 1000 / (newest - oldest),
      p50: drsScratch[Math.floor((n - 1) * 0.5)],
      p90: drsScratch[Math.min(n - 1, Math.ceil(n * 0.9) - 1)],
    };
  }

  function nextRung(pct, dir) {
    if (dir < 0) {
      for (let i = DRS_LADDER.length - 1; i >= 0; i--) {
        if (DRS_LADDER[i] < pct) return DRS_LADDER[i];
      }
      return 0;
    }
    for (let i = 0; i < DRS_LADDER.length; i++) {
      if (DRS_LADDER[i] > pct) return DRS_LADDER[i];
    }
    return 0;
  }

  function noteDRSDir(now, dir) {
    if (drsLastDir !== 0 && dir !== drsLastDir) drsFlipTimes.push(now);
    drsLastDir = dir;
    let w = 0;
    for (let i = 0; i < drsFlipTimes.length; i++) {
      if (now - drsFlipTimes[i] <= DRS_OSC_WIN_MS) drsFlipTimes[w++] = drsFlipTimes[i];
    }
    drsFlipTimes.length = w;
    if (drsFlipTimes.length >= DRS_OSC_FLIPS) {
      drsOscLockUntil = now + DRS_OSC_LOCK_MS;
      drsFlipTimes.length = 0;
      drsLastDir = 0;
    }
  }

  // Predicted GPU time after one up-rung must stay inside the down dead-zone.
  // 60→70 is the worst step (×1.36 fill); 90→100 is ×1.23.
  function upAffordable(pct, p50, p90) {
    const next = nextRung(pct, 1);
    if (!next) return false;
    const grow = (next / pct) * (next / pct);
    return p50 * grow <= DRS_UP_PRED_P50_MS && p90 * grow <= DRS_UP_PRED_P90_MS;
  }

  function requestAutoScale(pct, now, dir) {
    if (!(pct >= 60 && pct <= 100) || pct === renderScalePct || pct === pendingScalePct) return false;
    pendingScalePct = pct;
    drsLastStep = now;
    if (dir < 0) drsLastDown = now;
    noteDRSDir(now, dir);
    return true;
  }

  function evalAutoDRS(now) {
    if (now < drsSettleUntil || now - drsLastEval < DRS_EVAL_MS) return;
    drsLastEval = now;
    const full = windowStats(now, DRS_WIN_MS);
    if (full && full.span >= DRS_WIN_MS - 80 && full.n >= DRS_MIN_N) {
      drsLastFPS = full.fps;
      drsLastP50 = full.p50;
      drsLastP90 = full.p90;
    }
    if (autoDRS !== 1 || pendingScalePct > 0 || now < drsOscLockUntil) return;
    const fast = windowStats(now, DRS_FAST_WIN_MS);
    // WebGL2 GPU work is asynchronous: JS submit p50 can stay <1 ms even when the
    // GPU process is fill-bound at 10-40 FPS, so gate on both sliding FPS and JS p50.
    const severe = fast && fast.n >= 3 && fast.span >= 200 &&
      (fast.p50 > DRS_FAST_P50_MS || fast.fps < 45);
    if (severe && now - drsLastStep >= DRS_COOLDOWN_FAST_MS) {
      const pct = nextRung(renderScalePct, -1);
      if (pct && requestAutoScale(pct, now, -1)) return;
    }
    if (!full || full.span < DRS_WIN_MS - 80 || full.n < Math.min(DRS_MIN_N, 5)) return;
    // Paced host cadence (72/60 Hz) is an operator choice, not GPU distress:
    // scale the FPS gates to the target so a healthy paced stream neither
    // ratchets down nor gets stuck (up gate must stay reachable). True FPS
    // telemetry (drsLastFPS) is untouched.
    const downFps = HOST_HZ > 0 ? HOST_HZ * 0.85 : DRS_DOWN_FPS;
    const upFps = HOST_HZ > 0 ? HOST_HZ * 0.96 : DRS_UP_FPS;
    const wantDown = full.fps < downFps || full.p90 > DRS_DOWN_P90_MS;
    if (wantDown && now - drsLastStep >= DRS_COOLDOWN_DOWN_MS) {
      const pct = nextRung(renderScalePct, -1);
      if (pct && requestAutoScale(pct, now, -1)) return;
    }
    const wantUp = full.fps >= upFps && upAffordable(renderScalePct, full.p50, full.p90);
    if (wantUp && now - drsLastStep >= DRS_COOLDOWN_UP_MS && now - drsLastDown >= DRS_COOLDOWN_UP_MS) {
      const pct = nextRung(renderScalePct, 1);
      if (pct) requestAutoScale(pct, now, 1);
    }
  }

  function sendDRSTelemetry(now, force) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (!force && now - drsTelAt < 500) return;
    drsTelAt = now;
    const buf = new ArrayBuffer(12);
    const dv = new DataView(buf);
    dv.setUint8(0, 0x07);
    dv.setUint8(1, 1);
    dv.setUint8(2, renderScalePct & 0xff);
    dv.setUint8(3, autoDRS & 0xff);
    dv.setUint16(4, Math.max(0, Math.min(0xffff, Math.round(drsLastFPS * 10))), true);
    dv.setUint16(6, Math.max(0, Math.min(0xffff, Math.round(drsLastP50 * 10))), true);
    dv.setUint16(8, Math.max(0, Math.min(0xffff, Math.round(drsLastP90 * 10))), true);
    dv.setUint16(10, 0, true);
    ws.send(buf);
  }

  function snapshotWindowFPS(now) {
    const w = windowStats(now, DRS_WIN_MS);
    if (w && w.span >= DRS_WIN_MS - 80 && w.n >= DRS_MIN_N) {
      drsLastFPS = w.fps;
      drsLastP50 = w.p50;
      drsLastP90 = w.p90;
    } else if (drsLastEnd > 0 && now - drsLastEnd > DRS_WIN_MS) {
      drsLastFPS = 0;
    }
    return drsLastFPS;
  }

  let probeBitrateReconfig = false;
  let configureForcesKey = false;
  let hapticSeq = 0;
  const baseEncCfg = {
    codec: 'hvc1.1.6.L153.B0',
    width: ENC_W,
    height: ENC_H,
    bitrate: BITRATE_BPS,
    framerate: 90,
    hardwareAcceleration: 'prefer-hardware',
    latencyMode: 'realtime',
    hevc: { format: 'hevc' },
  };

  function sendEncodedChunk(eye, chunk, meta) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (probeBitrateReconfig && eye === 0) {
      probeBitrateReconfig = false;
      if (chunk.type === 'key') configureForcesKey = true;
    }
    if (meta?.decoderConfig?.description) {
      const desc = meta.decoderConfig.description;
      lastHvcc[eye] = desc instanceof ArrayBuffer
        ? new Uint8Array(desc.slice(0))
        : new Uint8Array(desc.buffer.slice(desc.byteOffset, desc.byteOffset + desc.byteLength));
    }
    const isKey = chunk.type === 'key';
    const hvcc = isKey && lastHvcc[eye] ? lastHvcc[eye] : null;
    const hvccLen = hvcc ? hvcc.byteLength : 0;
    const auLen = chunk.byteLength;
    const buf = new ArrayBuffer(28 + hvccLen + auLen);
    const dv = new DataView(buf);
    const u8 = new Uint8Array(buf);
    dv.setUint8(0, 0x02); // message type: encoded eye frame
    dv.setUint8(1, eye);
    dv.setUint8(2, isKey ? 1 : 0);
    dv.setUint8(3, 0);
    dv.setUint16(4, hvccLen, true);
    dv.setUint16(6, 0, true);
    const tsKey = Math.round(chunk.timestamp);
    const pairIDFromTs = tsToPair.get(tsKey);
    if (pairIDFromTs === undefined) {
      // Never fabricate a guessed pairID if encode stalled >128 frames; request clean IDR.
      pendingKey[eye] = true;
      return;
    }
    dv.setBigUint64(8, pairIDFromTs, true);
    dv.setBigInt64(16, BigInt(Math.max(0, Math.round(chunk.timestamp))), true);
    dv.setUint32(24, codecEpoch, true);
    if (hvccLen > 0) u8.set(hvcc, 28);
    chunk.copyTo(u8.subarray(28 + hvccLen));
    if (ws.bufferedAmount > 4 * 1024 * 1024) {
      // Never drop an encoded frame silently and advance DPB without forcing a clean IDR.
      pendingKey[eye] = true;
      return;
    }
    ws.send(buf);
    sendPageTiming(eye, pairIDFromTs, tsToTiming.get(tsKey));
    try {
      const tap = window.__ocxrMovieTap;
      const renderMs = tsToRenderMs.get(tsKey);
      if (typeof tap === 'function' && Number.isFinite(renderMs)) tap(buf, renderMs);
    } catch { /* host movie tap must never break streaming */ }
    encodedFrames[eye]++;
    // Wakes a pose the encoder held up. A paced pose that is only waiting to be
    // replaced by the next one must not be woken: it is already old.
    if (activeSession && pendingPairID !== 0n && (!HOST_HZ || encoderBlockedAt !== null)) {
      schedulePump();
    }
  }

  // 0x09: this pair's steps in ms, for the latency log.
  function sendPageTiming(eye, pairID, timing) {
    if (!timing) return;
    const buf = new ArrayBuffer(28);
    const dv = new DataView(buf);
    dv.setUint8(0, 0x09);
    dv.setUint8(1, eye);
    dv.setUint8(2, Math.min(255, timing.queued));
    dv.setBigUint64(8, pairID, true);
    dv.setFloat32(16, timing.waitMs, true);
    dv.setFloat32(20, timing.renderMs, true);
    dv.setFloat32(24, performance.now() - timing.encodeAt, true);
    ws.send(buf);
  }

  function initEncoders() {
    if (encoders[0] && encoders[1] && encoders[0].state !== 'closed' && encoders[1].state !== 'closed') return;
    for (let eye = 0; eye < 2; eye++) {
      if (encoders[eye] && encoders[eye].state !== 'closed') continue;
      const enc = new VideoEncoder({
        output: (chunk, meta) => sendEncodedChunk(eye, chunk, meta),
        error: (err) => {
          console.error('[opencloudxr-urlbridge] encoder error eye=' + eye, err);
          try { encoders[eye]?.close(); } catch { /* noop */ }
          encoders[eye] = null;
          pendingKey[eye] = true;
        },
      });
      enc.configure({ ...baseEncCfg, bitrate: currentBitrateBps });
      encoders[eye] = enc;
      pendingKey[eye] = true;
      frameCounters[eye] = 0;
    }
    console.log('[opencloudxr-urlbridge] Dual hardware HEVC VideoEncoders ready:', ENC_W + 'x' + ENC_H, (BITRATE_BPS / 1e6).toFixed(0) + ' Mbps/eye');
  }

  function ensureDRSCanvas() {
    if (!drsCanvas) {
      drsCanvas = document.createElement('canvas');
      drsCanvas.width = EYE_W * 2;
      drsCanvas.height = EYE_H;
      drsCtx = drsCanvas.getContext('2d', { alpha: false });
      if (drsCtx) {
        drsCtx.imageSmoothingEnabled = true;
        drsCtx.imageSmoothingQuality = 'low';
      }
    }
    return drsCanvas;
  }

  // Same warp as internal/encoder's foveated_bgra_nv12.metal. Where the encoder keeps
  // the page's pixels it sharpens, to make up for the resampling; towards the edges,
  // where several page pixels share one, it averages them so that they do not shimmer.
  const WARP_VS = `#version 300 es
    in vec2 p; out vec2 v;
    void main() { v = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }`;
  const WARP_FS = `#version 300 es
    precision highp float;
    in vec2 v; out vec4 color;
    uniform sampler2D t;
    uniform vec2 uPage;   // page canvas size in pixels
    uniform vec2 uEye;    // drawn size of one eye in pixels
    uniform vec2 uEnc;    // encoded size of one eye in pixels
    uniform float uK;
    void main() {
      float eye = step(0.5, v.x);
      vec2 d = vec2(v.x * 2.0 - eye, 1.0 - v.y) - 0.5;
      vec2 e = abs(d) * 2.0;
      vec2 den = 1.0 + uK - uK * e;
      vec2 at = (0.5 + sign(d) * 0.5 * e / den) * uEye;
      vec2 perPixel = uEye / uEnc * (1.0 + uK) / (den * den);
      vec2 lo = vec2(eye * uEye.x + 0.5, 0.5), hi = lo + uEye - 1.0;
      at.x += eye * uEye.x;
      vec3 c = texture(t, clamp(at, lo, hi) / uPage).rgb;
      vec3 l = texture(t, clamp(at - vec2(1.0, 0.0), lo, hi) / uPage).rgb;
      vec3 r = texture(t, clamp(at + vec2(1.0, 0.0), lo, hi) / uPage).rgb;
      vec3 a = texture(t, clamp(at - vec2(0.0, 1.0), lo, hi) / uPage).rgb;
      vec3 b = texture(t, clamp(at + vec2(0.0, 1.0), lo, hi) / uPage).rgb;
      vec3 mn = min(c, min(min(l, r), min(a, b))), mx = max(c, max(max(l, r), max(a, b)));
      vec3 sharpen = -0.2 * sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3(1e-4)), 0.0, 1.0));
      vec3 w = mix(sharpen, vec3(0.15), clamp((max(perPixel.x, perPixel.y) - 1.0) * 1.4, 0.0, 1.0));
      color = vec4(clamp((c + (l + r + a + b) * w) / (1.0 + 4.0 * w), 0.0, 1.0), 1.0);
    }`;
  let warp = null;
  let warpRetryAt = 0;

  // The viewer expects a warped picture, so without the warp nothing is sent.
  function warpFailure(reason) {
    // A lost GPU context can come back, so try again, but not on every frame.
    warpRetryAt = performance.now() + 1000;
    console.error('[opencloudxr-urlbridge] no picture, the warp failed:', reason);
    return null;
  }

  function ensureWarp() {
    if (warp && !warp.gl.isContextLost()) return warp;
    warp = null;
    if (performance.now() < warpRetryAt) return null;
    const canvas = document.createElement('canvas');
    canvas.width = ENC_W * 2;
    canvas.height = ENC_H;
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance' });
    if (!gl) return warpFailure('no WebGL2');
    const program = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, WARP_VS], [gl.FRAGMENT_SHADER, WARP_FS]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, src);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      return warpFailure(gl.getProgramInfoLog(program));
    }
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const p = gl.getAttribLocation(program, 'p');
    gl.enableVertexAttribArray(p);
    gl.vertexAttribPointer(p, 2, gl.FLOAT, false, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // Keep a transparent page's colours as drawn, not divided by their alpha.
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.viewport(0, 0, ENC_W * 2, ENC_H);
    gl.uniform2f(gl.getUniformLocation(program, 'uEnc'), ENC_W, ENC_H);
    gl.uniform1f(gl.getUniformLocation(program, 'uK'), FOV_K);
    warp = { canvas, gl, uPage: gl.getUniformLocation(program, 'uPage'), uEye: gl.getUniformLocation(program, 'uEye') };
    return warp;
  }

  function warpForEncoder(page) {
    const w = ensureWarp();
    if (!w) return null;
    const { gl } = w;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, page);
    gl.uniform2f(w.uPage, page.width, page.height);
    gl.uniform2f(w.uEye, renderW, renderH);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return w.canvas;
  }

  function captureAndEncodeStereo(pairID, overrideRenderMs) {
    if (!activeLayer || !activeLayer._gl) return;
    if (skipEncodeAfterResize) {
      skipEncodeAfterResize = false;
      return;
    }
    initEncoders();
    const srcCanvas = activeLayer._gl.canvas;
    if (!srcCanvas || srcCanvas.width < renderW * 2 || srcCanvas.height < renderH) {
      skippedSize++;
      return;
    }
    if (encoders[0].encodeQueueSize >= 3 || encoders[1].encodeQueueSize >= 3) {
      skippedQueue++;
      return;
    }

    let encSource = srcCanvas;
    if (FOV_K > 0) {
      encSource = warpForEncoder(srcCanvas);
      if (!encSource) return;
    } else if (renderScalePct !== 100 || srcCanvas.width !== EYE_W * 2 || srcCanvas.height !== EYE_H) {
      const dst = ensureDRSCanvas();
      if (!drsCtx) return;
      drsCtx.drawImage(srcCanvas, 0, 0, renderW * 2, renderH, 0, 0, EYE_W * 2, EYE_H);
      encSource = dst;
    }

    encodeCalls++;
    // Captured once per stereo pair at encode time; shared by both eyes.
    // A movie-camera override supplies its step-start time instead, so the
    // tap timestamp matches the motion the camera hook actually rendered.
    const renderMs = Number.isFinite(overrideRenderMs) ? overrideRenderMs : performance.now();
    const ts = encodeCalls * 11111;
    tsToPair.set(ts, pairID);
    tsToRenderMs.set(ts, renderMs);
    const encodeAt = performance.now();
    tsToTiming.set(ts, {
      waitMs: stepWaitMs,
      renderMs: encodeAt - stepStartedAt,
      encodeAt,
      queued: Math.max(encoders[0].encodeQueueSize, encoders[1].encodeQueueSize),
    });
    if (tsToTiming.size > 128) tsToTiming.delete(tsToTiming.keys().next().value);
    if (tsToPair.size > 128) tsToPair.delete(tsToPair.keys().next().value);
    if (tsToRenderMs.size > 128) tsToRenderMs.delete(tsToRenderMs.keys().next().value);
    for (let eye = 0; eye < 2; eye++) {
      const isKey = pendingKey[eye] || (frameCounters[eye] % GOP_FRAMES === 0);
      pendingKey[eye] = false;
      frameCounters[eye]++;
      // Zero-copy GPU VideoFrame directly at 100% scale, or bilinear-blitted fixed
      // canvas during live DRS (zero VideoEncoder reconfigure/IDR).
      const vf = new VideoFrame(encSource, {
        timestamp: ts,
        duration: 11111,
        visibleRect: { x: eye * ENC_W, y: 0, width: ENC_W, height: ENC_H },
      });
      try {
        encoders[eye].encode(vf, { keyFrame: isKey });
      } finally {
        vf.close();
      }
    }
  }

  // ---- 4. Virtual XRWebGLLayer + XRSession + XRFrame ----
  class VirtualXRWebGLLayer {
    constructor(session, gl, opts = {}) {
      this._session = session;
      this._gl = gl;
      this.antialias = opts.antialias ?? true;
      this.ignoreDepthValues = opts.ignoreDepthValues ?? false;
      this.framebuffer = null;
      this.fixedFoveation = 0;
      if (session._mode !== 'inline' && gl && gl.canvas) {
        gl.canvas.width = renderW * 2;
        gl.canvas.height = renderH;
        if (gl.canvas.style) {
          gl.canvas.style.width = '100vw';
          gl.canvas.style.height = '100vh';
        }
      }
      if (session._mode !== 'inline') activeLayer = this;
    }
    get framebufferWidth() { return this._session._mode === 'inline' ? this._gl.canvas.width : renderW * 2; }
    get framebufferHeight() { return this._session._mode === 'inline' ? this._gl.canvas.height : renderH; }
    getViewport(view) {
      if (this._session._mode === 'inline') return { x: 0, y: 0, width: this.framebufferWidth, height: this.framebufferHeight };
      const right = view && view.eye === 'right';
      return { x: right ? renderW : 0, y: 0, width: renderW, height: renderH };
    }
    static getNativeFramebufferScaleFactor() { return 1.0; }
  }

  function sendHapticPulse(hand, strength, durationMs, flags = 1) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const buf = new ArrayBuffer(12);
    const dv = new DataView(buf);
    dv.setUint8(0, 0x06);
    dv.setUint8(1, hand & 1);
    dv.setUint8(2, Math.max(0, Math.min(255, Math.round((strength || 0) * 255))));
    dv.setUint8(3, flags & 0xff);
    dv.setUint32(4, Math.max(1, Math.min(4000, Math.round(durationMs || 25))), true);
    dv.setUint32(8, ++hapticSeq, true);
    ws.send(buf);
  }

  const TIP_NAMES = [
    'thumb-tip',
    'index-finger-tip',
    'middle-finger-tip',
    'ring-finger-tip',
    'pinky-finger-tip',
  ];

  function makeInputSource(idx) {
    const handedness = idx === 0 ? 'left' : 'right';
    const gripSpace = new VirtualXRSpace('grip-' + idx);
    const targetRaySpace = new VirtualXRSpace('ray-' + idx);
    const axes = new Float32Array(4);
    const buttons = [
      { pressed: false, touched: false, value: 0 }, // 0: trigger
      { pressed: false, touched: false, value: 0 }, // 1: squeeze
      { pressed: false, touched: false, value: 0 }, // 2: unused touchpad
      { pressed: false, touched: false, value: 0 }, // 3: thumbstick
      { pressed: false, touched: false, value: 0 }, // 4: X / A
      { pressed: false, touched: false, value: 0 }, // 5: Y / B
    ];
    const hapticActuators = [{
      type: 'vibration',
      pulse(val, dur) {
        sendHapticPulse(idx, val, dur, 1);
        return Promise.resolve(true);
      },
    }];
    const vibrationActuator = {
      type: 'dual-rumble',
      playEffect(_type, params = {}) {
        const mag = Math.max(params.strongMagnitude || 0, params.weakMagnitude || 0);
        const flags = (params.strongMagnitude || 0) >= (params.weakMagnitude || 0) ? 1 : 2;
        sendHapticPulse(idx, mag, params.duration || 25, flags);
        return Promise.resolve('complete');
      },
      reset() { return Promise.resolve('complete'); },
    };
    const gamepad = {
      id: 'opencloudxr-' + handedness,
      index: idx,
      connected: true,
      mapping: 'xr-standard',
      axes,
      buttons,
      hapticActuators,
      vibrationActuator,
    };
    const handMap = new Map();
    const jointNames = ['wrist'];
    for (const finger of ['thumb', 'index-finger', 'middle-finger', 'ring-finger', 'pinky-finger']) {
      jointNames.push(finger + '-metacarpal');
      if (finger !== 'thumb') jointNames.push(finger + '-phalanx-proximal');
      jointNames.push(finger + (finger === 'thumb' ? '-phalanx-proximal' : '-phalanx-intermediate'));
      jointNames.push(finger + '-phalanx-distal', finger + '-tip');
    }
    for (const jointName of jointNames) {
      const tip = TIP_NAMES.indexOf(jointName);
      const kind = jointName === 'wrist' ? 'wrist' : tip >= 0 ? 'tip-' + tip : 'untracked';
      const space = new VirtualXRSpace('joint-' + idx + '-' + kind);
      space.jointName = jointName;
      handMap.set(jointName, space);
    }
    const syncGamepad = () => {
      const h = state.hands[idx];
      axes[0] = 0; axes[1] = 0;
      axes[2] = h.stick[0]; axes[3] = h.stick[1];
      buttons[0].value = h.trigger; buttons[0].pressed = h.trigger > 0.5; buttons[0].touched = h.trigger > 0.1;
      buttons[1].value = h.squeeze; buttons[1].pressed = h.squeeze > 0.5; buttons[1].touched = h.squeeze > 0.1;
      const m = h.buttons | 0;
      buttons[3].pressed = (m & 1) !== 0; buttons[3].value = buttons[3].pressed ? 1 : 0; buttons[3].touched = (m & 8) !== 0 || buttons[3].pressed;
      buttons[4].pressed = (m & 2) !== 0; buttons[4].value = buttons[4].pressed ? 1 : 0; buttons[4].touched = (m & 16) !== 0 || buttons[4].pressed;
      buttons[5].pressed = (m & 4) !== 0; buttons[5].value = buttons[5].pressed ? 1 : 0; buttons[5].touched = (m & 32) !== 0 || buttons[5].pressed;
    };
    return {
      handedness,
      targetRayMode: 'tracked-pointer',
      targetRaySpace,
      gripSpace,
      get profiles() {
        return state.hands[idx].mode === 2
          ? ['generic-hand-select-grasp', 'generic-hand']
          : ['oculus-touch-v3', 'generic-trigger-squeeze-thumbstick', 'generic-trigger-squeeze'];
      },
      get hand() {
        return state.hands[idx].mode === 2 ? handMap : null;
      },
      get gamepad() {
        syncGamepad();
        return gamepad;
      },
      _syncGamepad: syncGamepad,
    };
  }

  class VirtualXRSession extends EventTarget {
    // Opt-in compute headroom for local inference. Only change the host
    // deadline, never the headset clock, eye dimensions or stereo pairing.
    // setHostComputeBusy(busy): busy stretches paced host Hz to 36 Hz.
    // setHostComputeBusy(true, true): additionally stretches to 24 Hz, but
    // only while heavy pressure held from the recent nonbusy block applies.
    setHostComputeBusy(busy, inference = false) {
      if (this !== activeSession || !HOST_HZ) return;
      const nextBusy = busy === true;
      const nextInference = nextBusy && inference === true;
      if ((this._computeBusy === true) === nextBusy &&
          (this._computeInference === true) === nextInference) return;
      if (nextInference && !this._computeInference) this._inferenceUntil = performance.now() + 2000;
      this._computeBusy = nextBusy;
      this._computeInference = nextInference;
      // Pause the current block during speech. Discarding partial blocks
      // could keep the pressure flag set across rapid back-to-back turns.
      // Restore the shorter deadline immediately when the hint relaxes
      // (busy off, or inference off) during a frame or while awaiting a pose.
      restoreHostDeadline(hostPeriodMs(this));
    }

    constructor(mode) {
      super();
      this._mode = mode;
      this.visibilityState = 'visible';
      this.environmentBlendMode = 'opaque';
      this.interactionMode = 'world-space';
      this.frameRate = 90;
      this.supportedFrameRates = new Float32Array([90]);
      this.renderState = { depthNear: 0.05, depthFar: 1000.0, baseLayer: null, inlineVerticalFieldOfView: Math.PI / 2 };
      this._rafId = 1;
      this._rafQueue = new Map();
      this._ended = false;
      // 'local' reference-space origin in local-floor world coordinates,
      // captured from the first pose rendered in this session (see _stepFrame).
      this._localOriginMat = null;
      // Session-local extra-headroom state (see notePressureOpportunity).
      this._computeBusy = false;
      this._computeInference = false;
      this._pressureHeavy = false;
      this._pressureOpp = 0;
      this._pressureSkip = 0;
      this._pressureStartedAt = null;
      this._inferenceUntil = 0;
      this._pressureLastAt = 0;
      this._inputs = [makeInputSource(0), makeInputSource(1)];
      // Last announced per-hand source/mode, so 'inputsourceschange' fires on
      // connect, disconnect, and controller<->hand transitions exactly once.
      this._announcedInputs = [null, null];
      this._announcedModes = [0, 0];
      this.onend = null;
      this.onselect = null;
      this.onselectstart = null;
      this.onselectend = null;
      this.onsqueeze = null;
      this.onsqueezestart = null;
      this.onsqueezeend = null;
      this.oninputsourceschange = null;
      if (mode === 'inline') return;
      activeSession = this;
      // Paced mode: first pose after (re)connect renders immediately.
      resetHostPacing();
      connectBridge();
    }
    get inputSources() {
      if (this._mode === 'inline') return [];
      const out = [];
      for (let i = 0; i < 2; i++) if (state.hands[i].mode !== 0) out.push(this._inputs[i]);
      return out;
    }
    _fireXR(type, frame, inputSource) {
      const ev = Object.assign(new Event(type), { frame, inputSource });
      this.dispatchEvent(ev);
      const handler = this['on' + type];
      if (typeof handler === 'function') {
        try { handler.call(this, ev); } catch (e) { console.error('[opencloudxr-urlbridge] ' + type + ' handler:', e); }
      }
    }
    _syncInputSources(frame) {
      const added = [];
      const removed = [];
      for (let i = 0; i < 2; i++) {
        const mode = state.hands[i].mode | 0;
        const prev = this._announcedInputs[i];
        if (mode === 0) {
          if (prev) { removed.push(prev); this._announcedInputs[i] = null; }
        } else if (!prev || mode !== this._announcedModes[i]) {
          // First activation, or a controller<->hand switch on the same slot:
          // frameworks rebuild their controller model from removed+added.
          if (prev) removed.push(prev);
          added.push(this._inputs[i]);
          this._announcedInputs[i] = this._inputs[i];
        }
        this._announcedModes[i] = mode;
      }
      if (added.length === 0 && removed.length === 0) return;
      const ev = Object.assign(new Event('inputsourceschange'), { session: this, added, removed });
      this.dispatchEvent(ev);
      const handler = this.oninputsourceschange;
      if (typeof handler === 'function') {
        try { handler.call(this, ev); } catch (e) { console.error('[opencloudxr-urlbridge] inputsourceschange handler:', e); }
      }
    }
    updateTargetFrameRate() { return Promise.resolve(); }
    updateRenderState(next) {
      const merged = Object.assign({}, this.renderState, next || {});
      if (next && ('depthNear' in next || 'depthFar' in next)) {
        const near = merged.depthNear, far = merged.depthFar;
        if (Number.isFinite(near) && near >= 0 &&
            (Number.isFinite(far) || far === Infinity) && far > near) {
          const a = far === Infinity ? -1 : (far + near) / (near - far);
          const b = far === Infinity ? -2 * near : 2 * near * (far / (near - far));
          if (Number.isFinite(Math.fround(a)) && Number.isFinite(Math.fround(b))) {
            this._depthTerms = [a, b];
          } else {
            merged.depthNear = this.renderState.depthNear;
            merged.depthFar = this.renderState.depthFar;
          }
        } else {
          merged.depthNear = this.renderState.depthNear;
          merged.depthFar = this.renderState.depthFar;
        }
      }
      this.renderState = merged;
      if (this._mode !== 'inline' && next?.baseLayer) activeLayer = next.baseLayer;
    }
    requestReferenceSpace(type) {
      return Promise.resolve(new VirtualXRReferenceSpace(type || 'local-floor'));
    }
    requestAnimationFrame(cb) {
      const id = this._rafId++;
      this._rafQueue.set(id, cb);
      if (this._mode === 'inline') this._scheduleInlineFrame();
      return id;
    }
    _scheduleInlineFrame() {
      if (this._inlineRAF || this._ended || !this._rafQueue.size) return;
      this._inlineRAF = window.requestAnimationFrame(time => {
        this._inlineRAF = null;
        if (this._ended) return;
        if (!activeSession) {
          const layer = this.renderState.baseLayer;
          const aspect = layer ? layer.framebufferWidth / layer.framebufferHeight : 1;
          const { depthNear: near, depthFar: far, inlineVerticalFieldOfView: fov } = this.renderState;
          const f = 1 / Math.tan(fov / 2);
          const [depthScale, depthOffset] = this._depthTerms ?? [(far + near) / (near - far), 2 * far * near / (near - far)];
          const projectionMatrix = new Float32Array([f / aspect,0,0,0, 0,f,0,0, 0,0,depthScale,-1, 0,0,depthOffset,0]);
          const transform = new VirtualXRRigidTransform(IDENTITY_MAT4);
          const frame = { session: this, getViewerPose: () => ({ transform, emulatedPosition: true,
            views: [{ eye: 'none', projectionMatrix, transform, recommendedViewportScale: 1 }] }),
            getPose: () => ({ transform, emulatedPosition: true }) };
          const callbacks = [...this._rafQueue.values()];
          this._rafQueue.clear();
          for (const cb of callbacks) {
            try { cb(time, frame); } catch (e) { console.error(e); }
          }
        }
        this._scheduleInlineFrame();
      });
    }
    cancelAnimationFrame(id) {
      this._rafQueue.delete(id);
    }
    end() {
      if (this._ended) return Promise.resolve();
      this._ended = true;
      this._computeBusy = false;
      this._computeInference = false;
      resetPressureState(this);
      this._rafQueue.clear();
      if (this._inlineRAF) window.cancelAnimationFrame(this._inlineRAF);
      if (activeSession === this) {
        activeSession = null;
        // Paced mode: drop the deadline timer and any coalesced pose at session end.
        pendingPairID = 0n;
        resetHostPacing();
      }
      const ev = new Event('end');
      this.dispatchEvent(ev);
      if (typeof this.onend === 'function') this.onend(ev);
      return Promise.resolve();
    }
    _stepFrame(pairID) {
      if (this._ended || this._rafQueue.size === 0) return;
      if (activeLayer && activeLayer._gl && activeLayer._gl.canvas) {
        const cvs = activeLayer._gl.canvas;
        if (cvs.width !== renderW * 2 || cvs.height !== renderH) {
          cvs.width = renderW * 2;
          cvs.height = renderH;
        }
      }
      // Build XRFrame with exact overscanned Quest 3 stereo views
      const c2wL = new Float32Array(state.leftC2W);
      const projL = new Float32Array(state.leftProj);
      const c2wR = new Float32Array(state.rightC2W);
      const projR = new Float32Array(state.rightProj);
      // Optional movie camera: only in movie mode (both host hooks present)
      // may a local hook rewrite these per-frame copies (never `state`).
      // A `true` return sends the exact rewritten matrices to Go (0x08)
      // before any video for this pair is encoded, and reuses this
      // step-start renderMs as the tap timestamp (see captureAndEncodeStereo).
      let cameraOverrideMs;
      if (typeof window.__ocxrMovieTap === 'function' && typeof window.__ocxrMovieCamera === 'function') {
        const bak = [c2wL.slice(), projL.slice(), c2wR.slice(), projR.slice()];
        const restore = () => { c2wL.set(bak[0]); projL.set(bak[1]); c2wR.set(bak[2]); projR.set(bak[3]); };
        try {
          const mMs = performance.now();
          if (window.__ocxrMovieCamera(mMs, c2wL, projL, c2wR, projR) === true) {
            if (ws && ws.readyState === WebSocket.OPEN) {
                const buf = new ArrayBuffer(272);
                const dv = new DataView(buf);
                dv.setUint8(0, 0x08);
                dv.setUint8(1, 1);
                dv.setBigUint64(8, typeof pairID === 'bigint' ? pairID : BigInt(pairID), true);
                let off = 16;
                for (const m of [c2wL, projL, c2wR, projR]) {
                  for (let i = 0; i < 16; i++) { dv.setFloat32(off, m[i], true); off += 4; }
                }
                ws.send(buf);
                cameraOverrideMs = mMs;
            } else restore();
          } else {
            restore();
          }
        } catch { restore(); cameraOverrideMs = undefined; }
      }
      // Apply page clipping after the movie hook has sent its original 0x08 data.
      if (this._depthTerms) {
        projL[10] = projR[10] = this._depthTerms[0];
        projL[14] = projR[14] = this._depthTerms[1];
      }
      const midC2W = new Float32Array(c2wL);
      midC2W[12] = 0.5 * (c2wL[12] + c2wR[12]);
      midC2W[13] = 0.5 * (c2wL[13] + c2wR[13]);
      midC2W[14] = 0.5 * (c2wL[14] + c2wR[14]);

      const session = this;
      // The 'local' origin is fixed per session from the first pose rendered
      // in it: midpoint head position, yaw only. Spaces requested before
      // that first pose resolve through this field when a frame reads them.
      if (!session._localOriginMat) session._localOriginMat = yawOnlyMat4(midC2W);

      // Resolve a space to its matrix in incoming local-floor world
      // coordinates: IDENTITY_MAT4 for the floor identity, or null when a
      // grip/ray/joint space is not tracked this frame. Reference spaces
      // resolve by type -- local-floor/bounded-floor/unbounded are the floor
      // identity, 'local' is the captured session origin above, and 'viewer'
      // is this frame's mid-eye head pose -- with getOffsetReferenceSpace
      // offsets composing after the root (world = root * offset) for
      // every type.
      const spaceWorldMatrix = (space) => {
        if (!space) return null;
        if (typeof space._type === 'string') {
          let root = null;
          if (space._type === 'viewer') root = midC2W;
          else if (space._type === 'local') root = session._localOriginMat;
          if (!space._offsetMat) return root || IDENTITY_MAT4;
          return root ? mulMat4(root, space._offsetMat) : space._offsetMat;
        }
        if (space._kind === 'grip-0' || space._kind === 'ray-0') {
          if (state.hands[0].mode === 0) return null;
          return lookMat4(state.hands[0].grip, state.hands[0].aim, space._kind);
        }
        if (space._kind === 'grip-1' || space._kind === 'ray-1') {
          if (state.hands[1].mode === 0) return null;
          return lookMat4(state.hands[1].grip, state.hands[1].aim, space._kind);
        }
        if (typeof space._kind === 'string' && space._kind.startsWith('joint-')) {
          const parts = space._kind.split('-');
          const h = state.hands[Number(parts[1])];
          if (!h || h.mode !== 2) return null;
          if (parts[2] === 'untracked') return null;
          let pos = h.grip;
          if (parts[2] === 'tip') {
            const tip = h.tips[Number(parts[3])];
            if (!tip || tip[3] < 0.5) return null;
            pos = [tip[0], tip[1], tip[2]];
          }
          return lookMat4(pos, h.aim, space._kind);
        }
        return midC2W;
      };

      const frame = {
        session,
        getViewerPose(refSpace) {
          const refWorld = refSpace ? spaceWorldMatrix(refSpace) : null;
          const invRef = refWorld && refWorld !== IDENTITY_MAT4 ? invertRigidMat4(refWorld) : null;
          const mL = invRef ? mulMat4(invRef, c2wL) : c2wL;
          const mR = invRef ? mulMat4(invRef, c2wR) : c2wR;
          const mH = invRef ? mulMat4(invRef, midC2W) : midC2W;
          return {
            transform: new VirtualXRRigidTransform(mH),
            emulatedPosition: false,
            views: [
              { eye: 'left', projectionMatrix: projL, transform: new VirtualXRRigidTransform(mL), recommendedViewportScale: 1.0 },
              { eye: 'right', projectionMatrix: projR, transform: new VirtualXRRigidTransform(mR), recommendedViewportScale: 1.0 },
            ],
          };
        },
        getPose(space, baseSpace) {
          if (!space) return null;
          let m = spaceWorldMatrix(space);
          if (!m) return null;
          const baseWorld = baseSpace ? spaceWorldMatrix(baseSpace) : null;
          if (baseWorld && baseWorld !== IDENTITY_MAT4) m = mulMat4(invertRigidMat4(baseWorld), m);
          return { transform: new VirtualXRRigidTransform(m), emulatedPosition: false };
        },
        fillPoses(spaces, baseSpace, transforms) {
          const list = Array.from(spaces);
          if (transforms.length < list.length * 16) throw new TypeError('Transform array too small');
          let complete = true;
          list.forEach((space, i) => {
            const pose = this.getPose(space, baseSpace);
            if (pose) transforms.set(pose.transform.matrix, i * 16);
            else { transforms.fill(NaN, i * 16, (i + 1) * 16); complete = false; }
          });
          return complete;
        },
        fillJointRadii(spaces, radii) {
          const list = Array.from(spaces);
          if (radii.length < list.length) throw new TypeError('Radius array too small');
          let complete = true;
          list.forEach((space, i) => {
            const pose = this.getJointPose(space);
            radii[i] = pose ? pose.radius : NaN;
            if (!pose) complete = false;
          });
          return complete;
        },
        getJointPose(jointSpace, baseSpace) {
          if (!jointSpace || typeof jointSpace._kind !== 'string' || !jointSpace._kind.startsWith('joint-')) return null;
          let m = spaceWorldMatrix(jointSpace);
          if (!m) return null;
          const baseWorld = baseSpace ? spaceWorldMatrix(baseSpace) : null;
          if (baseWorld && baseWorld !== IDENTITY_MAT4) m = mulMat4(invertRigidMat4(baseWorld), m);
          return { transform: new VirtualXRRigidTransform(m), radius: 0.008, emulatedPosition: false };
        },
      };

      // Sync stable gamepad axes/buttons in place before rAF callbacks read cached refs
      for (let i = 0; i < 2; i++) this._inputs[i]._syncGamepad();

      // Release held buttons before announcing a removal: consumers such as
      // three.js drop the source's slot on inputsourceschange and then ignore
      // its events, so a later selectend/squeezeend would be lost and a held
      // object would stay grabbed. A dropout is a cancelled action, so no
      // select/squeeze follows. Clearing prev* here lets a still-pressed new
      // source (controller<->hand switch) fire selectstart after the change.
      for (let i = 0; i < 2; i++) {
        const removedSrc = this._announcedInputs[i];
        if (!removedSrc) continue;
        const mode = state.hands[i].mode | 0;
        if (mode !== 0 && mode === this._announcedModes[i]) continue;
        if (state.prevTrigger[i]) {
          state.prevTrigger[i] = false;
          this._fireXR('selectend', frame, removedSrc);
        }
        if (state.prevSqueeze[i]) {
          state.prevSqueeze[i] = false;
          this._fireXR('squeezeend', frame, removedSrc);
        }
      }

      // Announce connected/disconnected controllers and hands. Three.js
      // XRControllerModelFactory and A-Frame attach their models from this event,
      // so it must fire on the first active Q72I input, not only on later changes.
      this._syncInputSources(frame);

      // Dispatch select (trigger) and squeeze (grip) events on edge transitions,
      // matching the WebXR spec event names for both primary and squeeze actions.
      for (let i = 0; i < 2; i++) {
        const active = state.hands[i].mode !== 0;
        const src = this._inputs[i];
        const triggerDown = active && state.hands[i].trigger > 0.5;
        if (triggerDown !== state.prevTrigger[i]) {
          state.prevTrigger[i] = triggerDown;
          if (!triggerDown && active) this._fireXR('select', frame, src);
          this._fireXR(triggerDown ? 'selectstart' : 'selectend', frame, src);
        }
        const squeezeDown = active && state.hands[i].squeeze > 0.5;
        if (squeezeDown !== state.prevSqueeze[i]) {
          state.prevSqueeze[i] = squeezeDown;
          if (!squeezeDown && active) this._fireXR('squeeze', frame, src);
          this._fireXR(squeezeDown ? 'squeezestart' : 'squeezeend', frame, src);
        }
      }

      const cbs = Array.from(this._rafQueue.values());
      this._rafQueue.clear();
      const now = performance.now();
      for (const cb of cbs) {
        try { cb(now, frame); } catch (e) { console.error('[opencloudxr-urlbridge] rAF error:', e); }
      }
      renderedFrames++;
      captureAndEncodeStereo(pairID, cameraOverrideMs);
    }
  }

  // Expose standard WebXR constructors + navigator.xr
  // Disable native XRWebGLBinding so Three.js / Babylon.js use our XRWebGLLayer cleanly.
  window.XRRigidTransform = VirtualXRRigidTransform;
  window.XRWebGLLayer = VirtualXRWebGLLayer;
  window.XRSpace = VirtualXRSpace;
  window.XRReferenceSpace = VirtualXRReferenceSpace;
  window.XRSession = VirtualXRSession;
  try { Object.defineProperty(window, 'XRWebGLBinding', { value: undefined, configurable: true }); } catch { /* noop */ }

  const xrSystem = Object.assign(new EventTarget(), {
    isSessionSupported(mode) {
      return Promise.resolve(mode === 'immersive-vr' || mode === 'immersive-ar' || mode === 'inline');
    },
    requestSession(mode) {
      console.log('[opencloudxr-urlbridge] requestSession:', mode);
      return Promise.resolve(new VirtualXRSession(mode || 'immersive-vr'));
    },
  });
  Object.defineProperty(navigator, 'xr', { value: xrSystem, configurable: true });

  // ---- 5. Localhost Binary WebSocket Bridge to Go Server ----
  // Coalesce incoming 90 Hz poses (latest-pose-wins) so Chrome's main thread and
  // VideoEncoder output callbacks are never starved if a heavy scene takes >11 ms.
  let pendingPairID = 0n;
  let pumpScheduled = false;
  let pumpChannel = null;
  // Pressure blocks are session-local and counted only at nonbusy paced pump
  // opportunities in pumpNextFrame (gate-pass or gate-skip per paced tick);
  // captureAndEncodeStereo skips are deliberately not counted, avoiding
  // double-counting the same backpressure episode.
  function resetPressureBlock(session, clearHeavy) {
    if (!session) return;
    session._pressureOpp = 0;
    session._pressureSkip = 0;
    if (clearHeavy) session._pressureHeavy = false;
  }
  function resetPressureState(session) {
    resetPressureBlock(session, true);
    if (!session) return;
    session._pressureLastAt = 0;
    session._pressureStartedAt = null;
  }
  function isExtraHeadroom(session) {
    return !!(HOST_HZ && session && session === activeSession &&
      session._computeBusy && session._computeInference &&
      session._pressureHeavy && !autoDRS && performance.now() < session._inferenceUntil);
  }
  function hostPeriodMs(session) {
    if (!HOST_HZ || !session || !session._computeBusy || autoDRS) return HOST_PERIOD_MS;
    if (isExtraHeadroom(session)) return Math.max(HOST_PERIOD_MS, HEADROOM_EXTRA_MS);
    return Math.max(HOST_PERIOD_MS, HEADROOM_BUSY_MS);
  }
  function restoreHostDeadline(periodMs) {
    if (!HOST_HZ || !activeSession) return;
    const now = performance.now();
    if (hostNextAt > now + periodMs) {
      resetHostPacing();
      hostNextAt = now + periodMs;
      schedulePacedPump();
    }
  }
  function notePressureOpportunity(session, skipped, now) {
    if (!session || !HOST_HZ) return;
    // A long gap between paced opportunities is idle/reconnect: stale.
    if (session._pressureLastAt && now - session._pressureLastAt > HEADROOM_IDLE_MS) {
      resetPressureState(session);
    }
    session._pressureStartedAt ??= now;
    session._pressureLastAt = now;
    if (autoDRS) { resetPressureBlock(session, true); return; }
    if (session._computeBusy) return; // hold heavy through the busy turn
    if (now - session._pressureStartedAt < HEADROOM_STARTUP_MS) return;
    session._pressureOpp++;
    if (skipped) session._pressureSkip++;
    if (session._pressureOpp < HOST_HZ) return;
    session._pressureHeavy =
      session._pressureSkip / session._pressureOpp >= HEADROOM_HEAVY_RATIO;
    resetPressureBlock(session, false);
  }
  function resetHostPacing() {
    hostNextAt = 0;
    encoderBlockedAt = null;
    clearHostTimer();
  }
  function schedulePumpImmediate() {
    if (pumpScheduled) return;
    pumpScheduled = true;
    if (!pumpChannel && typeof MessageChannel === 'function') {
      pumpChannel = new MessageChannel();
      pumpChannel.port1.onmessage = () => pumpNextFrame();
    }
    if (pumpChannel) {
      pumpChannel.port2.postMessage(null);
    } else {
      setTimeout(pumpNextFrame, 0);
    }
  }
  // Paced path (?ocxrHostHz=72|60): deadline scheduling against HOST_PERIOD_MS.
  // A pose within half a period of the deadline is rendered as it arrives. An
  // earlier one waits for the next pose to replace it, not for the deadline: a pose
  // that sleeps is an older picture. At 90 poses and 72 pictures a second this
  // renders four poses in five, the rhythm in which the display shows them. The
  // timer only catches a last pose that nothing replaces.
  function schedulePacedPump() {
    if (!activeSession) return;
    if (pendingPairID === 0n && pendingScalePct === 0 && pendingBitrateBps === 0) return;
    if (pumpScheduled) return;
    const slack = hostPeriodMs(activeSession) / 2;
    if (hostNextAt === 0 || performance.now() >= hostNextAt - slack) {
      clearHostTimer();
      schedulePumpImmediate();
      return;
    }
    armHostTimer(hostNextAt + 2 * slack); // later than a late replacement
  }
  function clearHostTimer() {
    if (hostTimer !== null) clearTimeout(hostTimer);
    hostTimer = null;
  }
  function armHostTimer(at) {
    if (hostTimer !== null) return;
    hostTimer = setTimeout(() => {
      hostTimer = null;
      if (!pumpScheduled) pumpNextFrame();
    }, Math.max(0, at - performance.now()));
  }
  function schedulePump() {
    if (HOST_HZ > 0) {
      schedulePacedPump();
      return;
    }
    schedulePumpImmediate();
  }

  function clearDeferredBitrate() {
    deferredBitrateBps = 0;
    if (deferredBitrateTimer !== null) {
      try { clearTimeout(deferredBitrateTimer); } catch { /* noop */ }
      deferredBitrateTimer = null;
    }
  }

  // Single one-shot wakeup at last-applied + interval. Frame pumping
  // continues meanwhile; the callback only promotes the remembered target
  // to pending so pumpNextFrame revalidates it in the usual place.
  function scheduleDeferredBitrate() {
    if (!deferredBitrateBps || deferredBitrateTimer !== null || lastBitrateAppliedAt === null) return;
    const delay = Math.max(0, lastBitrateAppliedAt + BITRATE_UP_MIN_INTERVAL_MS - performance.now());
    deferredBitrateTimer = setTimeout(() => {
      deferredBitrateTimer = null;
      if (!deferredBitrateBps) return;
      // A still-unprocessed pending target arrived after the deferred one
      // and is newer, so it wins; otherwise promote the deferred target.
      if (!pendingBitrateBps) pendingBitrateBps = deferredBitrateBps;
      deferredBitrateBps = 0;
      schedulePump();
    }, delay);
  }

  // A pose the encoder holds up for a moment still makes its picture. Only a hold of
  // about a whole period costs one, so only that counts as a skip.
  function noteEncoderHold(now, period) {
    if (!HOST_HZ || encoderBlockedAt === null || now - encoderBlockedAt < 0.9 * period) return;
    encoderBlockedAt = now;
    skippedQueue++;
    notePressureOpportunity(activeSession, true, now);
  }

  function pumpNextFrame() {
    pumpScheduled = false;
    if (!activeSession) return;
    // Apply pending live DRS render scale cleanly at the pump boundary without
    // touching the HEVC VideoEncoder (skip 1 encode tick so cleared GL buffer isn't sent).
    if (pendingScalePct > 0) {
      const nextPct = pendingScalePct;
      pendingScalePct = 0;
      if (nextPct !== renderScalePct) {
        const nextW = Math.max(256, Math.round((EYE_W * nextPct) / 100) & ~1);
        const nextH = Math.max(256, Math.round((EYE_H * nextPct) / 100) & ~1);
        renderScalePct = nextPct;
        if (nextW !== renderW || nextH !== renderH) {
          renderW = nextW;
          renderH = nextH;
          skipEncodeAfterResize = true;
          armDRSSettle(performance.now());
        }
        sendDRSTelemetry(performance.now(), true);
      }
    }
    // Apply pending AIMD bitrate reconfigure cleanly between frames (never inside output cb
    // and never in the same tick as encode()).
    if (pendingBitrateBps > 0 && encoders[0] && encoders[1]) {
      const nextBps = pendingBitrateBps;
      const operator = pendingBitrateOperator;
      pendingBitrateOperator = false;
      if (operator) clearDeferredBitrate();
      pendingBitrateBps = 0;
      const ratio = nextBps / Math.max(1, currentBitrateBps);
      const now = performance.now();
      let shouldApply = operator ? nextBps !== currentBitrateBps : !configureForcesKey || ratio <= 0.85;
      if (!operator && !shouldApply && ratio >= BITRATE_UP_MIN_RATIO) {
        if (lastBitrateAppliedAt === null || now - lastBitrateAppliedAt >= BITRATE_UP_MIN_INTERVAL_MS) {
          shouldApply = true;
        } else {
          // Defer without stalling this pump: remember the latest target
          // (a newer one replaces it) and wake once at the 5 s deadline.
          deferredBitrateBps = nextBps;
          scheduleDeferredBitrate();
        }
      } else if (!operator && !shouldApply && deferredBitrateBps > 0) {
        // A newer sub-threshold target supersedes a deferred increase; it
        // is revalidated at wakeup and may stay unapplied if still <20% up.
        deferredBitrateBps = nextBps;
        scheduleDeferredBitrate();
      }
      // Otherwise: a small step (0.85 < ratio < 1.20) is discarded for now;
      // a final step smaller than 20% may stay unapplied.
      if (shouldApply && encoders[0].state === 'configured' && encoders[1].state === 'configured') {
        currentBitrateBps = nextBps;
        lastBitrateAppliedAt = now;
        clearDeferredBitrate();
        probeBitrateReconfig = !configureForcesKey;
        try {
          encoders[0].configure({ ...baseEncCfg, bitrate: nextBps });
          encoders[1].configure({ ...baseEncCfg, bitrate: nextBps });
          pendingKey[0] = true;
          pendingKey[1] = true;
        } catch { /* keep existing session */ }
        // Skip encoding this tick so VideoToolbox finishes parameter update cleanly
        clearDRSWindow();
        if (pendingPairID !== 0n && !pumpScheduled) {
          pumpScheduled = true;
          setTimeout(pumpNextFrame, 4);
        }
        return;
      }
    }
    if (pendingPairID === 0n) return;
    // Auto-DRS measures achieved FPS and owns pacing when enabled.
    const period = hostPeriodMs(activeSession);
    // Gate WebGL rendering on VideoEncoder queue depth so heavy scenes never
    // starve Chromium's GPU process from draining hardware VideoToolbox frames!
    // Encoder backpressure is NOT a GPU-fill signal — clear the window
    // so Auto-DRS does not downscale a VideoToolbox stall.
    if ((encoders[0] && encoders[1] && (encoders[0].encodeQueueSize >= 2 || encoders[1].encodeQueueSize >= 2)) ||
        (ws && ws.bufferedAmount > 4 * 1024 * 1024)) {
      const now = performance.now();
      if (HOST_HZ > 0) noteEncoderHold(now, period);
      else skippedQueue++;
      encoderBlockedAt ??= now;
      clearDRSWindow();
      // Paced mode: the next pose or finished picture tries again; the timer is for
      // when neither comes. Never an immediate pump, which would spin.
      if (HOST_HZ > 0) armHostTimer(now + period);
      return;
    }
    const pid = pendingPairID;
    pendingPairID = 0n;
    const t0 = performance.now();
    noteEncoderHold(t0, period);
    encoderBlockedAt = null;
    stepStartedAt = t0;
    stepWaitMs = Math.max(0, t0 - poseRxAt);
    notePressureOpportunity(activeSession, false, t0);
    if (HOST_HZ > 0) {
      // Advance the deadline once per rendered frame. If we fell behind by a
      // full period (or the clock jumped), re-anchor instead of bursting.
      if (hostNextAt === 0 || t0 >= hostNextAt + period || hostNextAt > t0 + period) {
        hostNextAt = t0 + period;
      } else {
        hostNextAt += period;
      }
    }
    activeSession._stepFrame(pid);
    const t1 = performance.now();
    noteDRSFrame(t0, t1);
    evalAutoDRS(t1);
    sendDRSTelemetry(t1, false);
    // A newer pose may have arrived mid-render: arm the next deadline.
    if (HOST_HZ > 0 && pendingPairID !== 0n) schedulePacedPump();
  }

  function handleControlMessage(buf) {
    if (buf.byteLength < 12) return;
    const dv = new DataView(buf);
    const eyeMask = dv.getUint8(2);
    const flags = dv.getUint8(3);
    const seq = dv.getUint32(4, true);
    const bps = dv.getUint32(8, true);
    if (seq > 0 && seq <= lastCtrlSeq) return;
    if (seq > 0) lastCtrlSeq = seq;
    if (eyeMask & 1) pendingKey[0] = true;
    if (eyeMask & 2) pendingKey[1] = true;
    if ((flags & 1) && bps >= 4_000_000 && bps <= 100_000_000) {
      pendingBitrateBps = bps;
      pendingBitrateOperator ||= (flags & 8) !== 0;
    }
    // flags bit2 (value 4): byte 14 is a valid Auto-DRS mode. Absent bit leaves
    // mode unchanged so legacy scale/bitrate packets cannot disable the loop.
    let mode = -1;
    if ((flags & 4) && buf.byteLength >= 15) {
      const raw = dv.getUint8(14);
      if (raw <= 2) mode = raw;
    }
    if (mode >= 0 && mode !== autoDRS) {
      autoDRS = mode;
      drsLastEval = 0;
      clearDRSWindow();
      if (mode === 1) {
        drsLastDown = performance.now(); // block up only; down may run once the window fills
      } else if ((flags & 2) === 0) {
        pendingScalePct = 0; // drop an uncommitted auto step; no canvas touch
      }
      sendDRSTelemetry(performance.now(), true);
    } else if ((mode === 0 || mode === 2) && (flags & 2) === 0) {
      pendingScalePct = 0;
    }
    if ((flags & 2) && buf.byteLength >= 14) {
      const rawPct = dv.getUint16(12, true);
      const clamped = Math.max(50, Math.min(125, rawPct));
      if (clamped !== renderScalePct) pendingScalePct = clamped;
      // Scale without explicit auto=on is an operator grab: pause, don't disable.
      if (autoDRS === 1 && mode !== 1) {
        autoDRS = 2;
        drsLastEval = 0;
        sendDRSTelemetry(performance.now(), true);
      }
    }
    // Flush operator scale/bitrate even with no pose pending so it takes
    // effect without waiting for the next pose.
    if ((pendingScalePct > 0 || pendingBitrateBps > 0) && activeSession) schedulePump();
  }

  function handlePoseMessage(buf) {
    if (buf.byteLength < 280) return;
    const dv = new DataView(buf);
    if (dv.getUint8(0) !== 0x01) return;
    const pairID = dv.getBigUint64(8, true);
    const poseSeq = dv.getUint32(16, true);
    const flags = dv.getUint32(20, true);
    state.pairID = pairID;
    state.poseSeq = poseSeq;
    poseRxAt = performance.now();
    if (flags & 1) {
      pendingKey[0] = true;
      pendingKey[1] = true;
    }
    const f32 = new Float32Array(buf, 24, 64);
    state.leftC2W.set(f32.subarray(0, 16));
    state.leftProj.set(f32.subarray(16, 32));
    state.rightC2W.set(f32.subarray(32, 48));
    state.rightProj.set(f32.subarray(48, 64));

    // Optional compact controller state appended at byte 280 (2 hands * 36B = 72B -> 352B)
    if (buf.byteLength >= 352) {
      let off = 280;
      for (let i = 0; i < 2; i++) {
        const h = state.hands[i];
        h.mode = dv.getUint32(off, true); off += 4;
        h.grip[0] = dv.getFloat32(off, true); h.grip[1] = dv.getFloat32(off + 4, true); h.grip[2] = dv.getFloat32(off + 8, true); off += 12;
        h.aim[0] = dv.getFloat32(off, true); h.aim[1] = dv.getFloat32(off + 4, true); h.aim[2] = dv.getFloat32(off + 8, true); off += 12;
        h.trigger = dv.getFloat32(off, true); h.squeeze = dv.getFloat32(off + 4, true); off += 8;
      }
    }
    // Extended Touch v3 thumbstick + buttons (2 * 12B = 24B @ 352..376)
    if (buf.byteLength >= 376) {
      let off = 352;
      for (let i = 0; i < 2; i++) {
        const h = state.hands[i];
        h.stick[0] = dv.getFloat32(off, true); h.stick[1] = dv.getFloat32(off + 4, true);
        h.buttons = dv.getUint32(off + 8, true) & 0xff;
        off += 12;
      }
    }
    // Articulated hand fingertips (2 * 5 * 16B = 160B @ 376..536)
    if (buf.byteLength >= 536) {
      let off = 376;
      for (let i = 0; i < 2; i++) {
        for (let f = 0; f < 5; f++) {
          const tip = state.hands[i].tips[f];
          tip[0] = dv.getFloat32(off, true); tip[1] = dv.getFloat32(off + 4, true);
          tip[2] = dv.getFloat32(off + 8, true); tip[3] = dv.getFloat32(off + 12, true);
          off += 16;
        }
      }
    }

    pendingPairID = pairID;
    if (activeSession) {
      schedulePump();
    }
  }

  // ---- 6. Bidirectional WebXR Audio Bridge (Page Speaker Tap 0x03 + Quest Mic Inject 0x04) ----
  let audioTxPackets = 0;
  let audioMicRxPackets = 0;
  let audioRtpTs = 0;
  let audioEnc = null;
  let audioUseOpus = false;
  let audioEncInit = false;
  const tappedContexts = new WeakMap();
  // Every tapped context feeds one shared 48 kHz stream. A single leader
  // context paces emission: on each leader block we mix in one queued block
  // from each other context (if any) and encode once, so N contexts produce
  // one 10 ms packet per 10 ms instead of N. Queues are short and drop the
  // oldest so clock skew never builds up delay. If the leader stops for
  // ~30 ms (or closes), the next delivering context takes over.
  const audioMixEntries = new Set();
  let audioMixLeader = null;
  const AUDIO_MIX_QUEUE_MAX = 3;
  const AUDIO_MIX_LEADER_TIMEOUT_MS = 30;

  // Compact G.711 u-law tables for zero-config fallback when AudioEncoder/AudioDecoder lacks opus
  const ulawToLin = new Int16Array(256);
  const linToUlaw = new Uint8Array(8192);
  (() => {
    const bias = 0x84, clip = 32635;
    for (let u = 0; u < 256; u++) {
      const v = ~u & 0xff, sign = v & 0x80, exp = (v >> 4) & 7, mant = v & 0x0f;
      let s = (((mant << 3) + bias) << exp) - bias;
      if (sign) s = -s;
      ulawToLin[u] = s;
    }
    for (let i = 0; i < 8192; i++) {
      let mag = Math.min(i << 2, clip) + bias;
      let exp = 7;
      for (let mask = 0x4000; (mag & mask) === 0 && exp > 0; mask >>= 1) exp--;
      linToUlaw[i] = (exp << 4) | ((mag >> (exp + 3)) & 0x0f);
    }
  })();

  function floatToUlaw(v) {
    const s = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
    const sign = s < 0 ? 0x80 : 0;
    const mag = s < 0 ? -s : s;
    return ~(sign | linToUlaw[Math.min(mag >> 2, 8191)]) & 0xff;
  }

  function sendPageAudio(codec, flags, samplesPerCh, payload, explicitRtpTs) {
    if (!ws || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 4 * 1024 * 1024 || !payload || payload.byteLength === 0) return;
    const buf = new ArrayBuffer(12 + payload.byteLength);
    const dv = new DataView(buf);
    const rtp = explicitRtpTs !== undefined ? (explicitRtpTs >>> 0) : (audioRtpTs >>> 0);
    dv.setUint8(0, 0x03);
    dv.setUint8(1, codec);
    dv.setUint8(2, flags);
    dv.setUint16(4, samplesPerCh, true);
    dv.setUint32(8, rtp, true);
    new Uint8Array(buf, 12).set(payload);
    if (explicitRtpTs === undefined) audioRtpTs = (audioRtpTs + samplesPerCh) >>> 0;
    audioTxPackets++;
    ws.send(buf);
  }

  async function ensurePageAudioEncoder() {
    if (audioEncInit) return;
    audioEncInit = true;
    if (typeof AudioEncoder !== 'function') return;
    try {
      const sup = await AudioEncoder.isConfigSupported({
        codec: 'opus', sampleRate: 48000, numberOfChannels: 2, bitrate: 64000,
      });
      if (sup && sup.supported) {
        audioEnc = new AudioEncoder({
          output: (chunk) => {
            const p = new Uint8Array(chunk.byteLength);
            chunk.copyTo(p);
            const rtp = Math.round((chunk.timestamp * 48000) / 1_000_000) >>> 0;
            sendPageAudio(3, 3, 480, p, rtp); // codec=OPUS, flags=STEREO|PLC_OK
          },
          error: () => { audioUseOpus = false; },
        });
        audioEnc.configure({
          codec: 'opus', sampleRate: 48000, numberOfChannels: 2, bitrate: 64000,
          opus: { frameDuration: 10000 },
        });
        audioUseOpus = true;
      }
    } catch { audioUseOpus = false; }
  }

  const TAP_WORKLET_SRC = `
    class OcxrTap extends AudioWorkletProcessor {
      constructor(opts) {
        super();
        const sr = (opts && opts.processorOptions && opts.processorOptions.sampleRate) || sampleRate || 48000;
        this.blk = Math.max(128, Math.round(sr * 0.01));
        this.l = new Float32Array(this.blk);
        this.r = new Float32Array(this.blk);
        this.p = 0;
      }
      process(inputs, outputs) {
        const out = outputs[0];
        if (out) { for (let c = 0; c < out.length; c++) out[c].fill(0); }
        const inp = inputs[0];
        if (!inp || !inp[0]) return true;
        const c0 = inp[0], c1 = inp[1] || inp[0];
        for (let i = 0; i < c0.length; i++) {
          this.l[this.p] = c0[i]; this.r[this.p] = c1[i]; this.p++;
          if (this.p >= this.blk) {
            const l = this.l.slice(0), r = this.r.slice(0);
            this.port.postMessage({ l, r }, [l.buffer, r.buffer]);
            this.p = 0;
          }
        }
        return true;
      }
    }
    registerProcessor('ocxr-audio-tap', OcxrTap);
  `;

  function resampleTo48k(src, srcRate) {
    if (!srcRate || srcRate === 48000) return src;
    const dstLen = 480;
    const out = new Float32Array(dstLen);
    const ratio = (src.length - 1) / Math.max(1, dstLen - 1);
    for (let i = 0; i < dstLen; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = src[idx] || 0;
      const b = src[Math.min(idx + 1, src.length - 1)] || a;
      out[i] = a + (b - a) * frac;
    }
    return out;
  }

  function pruneClosedMixEntries() {
    for (const e of Array.from(audioMixEntries)) {
      let closed = false;
      try { closed = !!e.ctx && e.ctx.state === 'closed'; } catch { closed = false; }
      if (!closed) continue;
      audioMixEntries.delete(e);
      if (Array.isArray(e.queue)) e.queue.length = 0;
      if (audioMixLeader === e) audioMixLeader = null;
    }
  }

  // Encode one already-mixed 480-sample stereo block (Opus, else mu-law).
  function encodeMixedBlock(l, r) {
    if (audioUseOpus && audioEnc && audioEnc.state === 'configured') {
      const tsUs = Math.round((audioRtpTs * 1_000_000) / 48000);
      audioRtpTs = (audioRtpTs + 480) >>> 0;
      const planar = new Float32Array(960);
      planar.set(l, 0); planar.set(r, 480);
      let ad = null;
      try {
        ad = new AudioData({
          format: 'f32-planar', sampleRate: 48000,
          numberOfFrames: 480, numberOfChannels: 2,
          timestamp: tsUs, data: planar,
        });
        audioEnc.encode(ad);
        return;
      } catch {
        audioUseOpus = false;
      } finally {
        if (ad) try { ad.close(); } catch { /* noop */ }
      }
    }
    const ulaw = new Uint8Array(960);
    for (let i = 0; i < 480; i++) {
      ulaw[i * 2] = floatToUlaw(l[i]);
      ulaw[i * 2 + 1] = floatToUlaw(r[i]);
    }
    sendPageAudio(1, 3, 480, ulaw); // codec=MULAW, flags=STEREO|PLC_OK
  }

  // Entry point for both taps (AudioWorklet and ScriptProcessor). Resamples
  // to 48 kHz, then either queues the block (follower) or mixes and encodes
  // (leader). Queued blocks are copied: ScriptProcessor reuses its buffers.
  // Never throws: a tap failure must not break page audio.
  function emitTappedBlock(lRaw, rRaw, srcRate, entry) {
    try {
      if (!lRaw || !rRaw || !ws || ws.readyState !== WebSocket.OPEN) return;
      const l = (srcRate && srcRate !== 48000) || lRaw.length !== 480 ? resampleTo48k(lRaw, srcRate || 48000) : lRaw;
      const r = (srcRate && srcRate !== 48000) || rRaw.length !== 480 ? resampleTo48k(rRaw, srcRate || 48000) : rRaw;
      if (!entry || !audioMixEntries.has(entry)) { encodeMixedBlock(l, r); return; }
      pruneClosedMixEntries();
      if (!audioMixEntries.has(entry)) return; // this context closed
      const now = performance.now();
      entry.lastAt = now;
      if (audioMixLeader !== entry) {
        if (!audioMixLeader || !audioMixEntries.has(audioMixLeader)) {
          audioMixLeader = entry;
        } else {
          const leader = audioMixLeader;
          let leaderStopped = false;
          try {
            const st = leader.ctx && leader.ctx.state;
            leaderStopped = st === 'closed' || st === 'suspended';
          } catch { leaderStopped = false; }
          if (leaderStopped || now - (leader.lastAt || 0) >= AUDIO_MIX_LEADER_TIMEOUT_MS) {
            audioMixLeader = entry;
          }
        }
      }
      if (audioMixLeader !== entry) {
        if (!Array.isArray(entry.queue)) entry.queue = [];
        entry.queue.push({ l: Float32Array.from(l), r: Float32Array.from(r) });
        while (entry.queue.length > AUDIO_MIX_QUEUE_MAX) entry.queue.shift();
        return;
      }
      // Leader: discard blocks queued while this context was a follower
      // (stale by up to the handover window), mix one queued block from
      // each other context, clamp the sum, and encode exactly once. With
      // a single context this is the block itself, sent immediately.
      if (Array.isArray(entry.queue)) entry.queue.length = 0;
      const mixL = Float32Array.from(l);
      const mixR = Float32Array.from(r);
      for (const other of audioMixEntries) {
        if (other === entry || !Array.isArray(other.queue) || other.queue.length === 0) continue;
        const b = other.queue.shift();
        for (let i = 0; i < 480; i++) {
          mixL[i] += b.l[i] || 0;
          mixR[i] += b.r[i] || 0;
        }
      }
      for (let i = 0; i < 480; i++) {
        mixL[i] = Math.max(-1, Math.min(1, mixL[i]));
        mixR[i] = Math.max(-1, Math.min(1, mixR[i]));
      }
      encodeMixedBlock(mixL, mixR);
    } catch { /* never break page audio */ }
  }

  const origNodeConnect = (typeof AudioNode !== 'undefined' && AudioNode.prototype?.connect)
    ? AudioNode.prototype.connect : null;
  const origNodeDisconnect = (typeof AudioNode !== 'undefined' && AudioNode.prototype?.disconnect)
    ? AudioNode.prototype.disconnect : null;

  function pinRunning(ctx) {
    if (!ctx || ctx.__ocxrPinned) return;
    ctx.__ocxrPinned = true;
    const kick = () => { if (ctx.state !== 'running') ctx.resume?.().catch(() => {}); };
    try { ctx.addEventListener('statechange', kick); } catch { /* noop */ }
    kick();
  }

  function keepAlive(ctx) {
    if (!ctx || ctx.__ocxrInternal || ctx.__ocxrKeep) return;
    try {
      const osc = ctx.createOscillator();
      const z = ctx.createGain();
      z.gain.value = 0;
      if (origNodeConnect) {
        origNodeConnect.call(osc, z);
        origNodeConnect.call(z, ctx.destination);
      } else {
        osc.connect(z); z.connect(ctx.destination);
      }
      osc.start();
      ctx.__ocxrKeep = { osc, z };
      pinRunning(ctx);
    } catch { /* noop */ }
  }

  function installScriptProcessorFallback(ctx, entry) {
    if (entry.ready || typeof ctx.createScriptProcessor !== 'function') return;
    try {
      const sp = ctx.createScriptProcessor(1024, 2, 1);
      const z = ctx.createGain();
      z.gain.value = 0;
      let accL = new Float32Array(480), accR = new Float32Array(480), pos = 0;
      const blkN = Math.max(128, Math.round((ctx.sampleRate || 48000) * 0.01));
      if (blkN !== 480) { accL = new Float32Array(blkN); accR = new Float32Array(blkN); }
      sp.onaudioprocess = (ev) => {
        const inp = ev.inputBuffer;
        const c0 = inp.getChannelData(0);
        const c1 = inp.numberOfChannels > 1 ? inp.getChannelData(1) : c0;
        for (let i = 0; i < c0.length; i++) {
          accL[pos] = c0[i]; accR[pos] = c1[i]; pos++;
          if (pos >= blkN) {
            emitTappedBlock(accL, accR, ctx.sampleRate || 48000, entry);
            pos = 0;
          }
        }
        ev.outputBuffer.getChannelData(0).fill(0);
      };
      if (origNodeConnect) {
        origNodeConnect.call(entry.bus, sp);
        origNodeConnect.call(sp, z);
        origNodeConnect.call(z, ctx.destination);
      } else {
        entry.bus.connect(sp); sp.connect(z); z.connect(ctx.destination);
      }
      entry.node = sp;
      entry.sink = z;
      entry.ready = true;
    } catch { /* noop */ }
  }

  function ensureContextTap(ctx) {
    if (!ctx || ctx.__ocxrInternal) return null;
    if (tappedContexts.has(ctx)) return tappedContexts.get(ctx);
    keepAlive(ctx);
    const entry = { bus: ctx.createGain(), node: null, sink: null, ready: false, ctx, queue: [], lastAt: 0 };
    entry.bus.gain.value = 1.0;
    tappedContexts.set(ctx, entry);
    audioMixEntries.add(entry);
    ensurePageAudioEncoder().catch(() => {});
    const sr = ctx.sampleRate || 48000;
    if (ctx.audioWorklet) {
      const url = URL.createObjectURL(new Blob([TAP_WORKLET_SRC], { type: 'application/javascript' }));
      ctx.audioWorklet.addModule(url).then(() => {
        URL.revokeObjectURL(url);
        const node = new AudioWorkletNode(ctx, 'ocxr-audio-tap', {
          numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2,
          processorOptions: { sampleRate: sr },
        });
        const z = ctx.createGain();
        z.gain.value = 0;
        node.port.onmessage = (ev) => {
          const { l, r } = ev.data || {};
          emitTappedBlock(l, r, sr, entry);
        };
        if (origNodeConnect) {
          origNodeConnect.call(entry.bus, node);
          origNodeConnect.call(node, z);
          origNodeConnect.call(z, ctx.destination);
        } else {
          entry.bus.connect(node); node.connect(z); z.connect(ctx.destination);
        }
        entry.node = node;
        entry.sink = z;
        entry.ready = true;
      }).catch(() => {
        URL.revokeObjectURL(url);
        installScriptProcessorFallback(ctx, entry);
      });
    } else {
      installScriptProcessorFallback(ctx, entry);
    }
    return entry;
  }

  // Keep page AudioContexts alive in headless Chromium (no-op suspend on tapped contexts)
  if (typeof AudioContext !== 'undefined' && AudioContext.prototype?.suspend) {
    const origSuspend = AudioContext.prototype.suspend;
    AudioContext.prototype.suspend = function hookedSuspend() {
      if (tappedContexts.has(this)) return Promise.resolve();
      return origSuspend.call(this);
    };
  }

  // Parallel-tap any Web Audio node that connects to ctx.destination, and
  // keep that tap in step when the page rewires its graph. A disconnect from
  // the destination (in any of its forms) drops the matching tapped outputs,
  // so mutes stay muted, setFilter-style rewiring cannot double the tap, and
  // a node that disconnects then reconnects is tapped again. Tracking is per
  // output: connect(destination, output) taps that output on to the bus, and
  // a disconnect naming some other node never touches the tap.
  const tappedOutputs = new WeakMap(); // node -> Set of tapped output indexes
  function normalizeOutput(output) {
    return output === undefined ? 0 : (output >>> 0);
  }
  if (origNodeConnect) {
    AudioNode.prototype.connect = function hookedConnect(dst, ...rest) {
      const res = origNodeConnect.call(this, dst, ...rest);
      try {
        const ctx = this.context;
        if (ctx && !ctx.__ocxrInternal && dst === ctx.destination) {
          const tap = ensureContextTap(ctx);
          if (tap && this !== tap.bus && this !== tap.sink && (!ctx.__ocxrKeep || this !== ctx.__ocxrKeep.z)) {
            const output = normalizeOutput(rest[0]);
            let tapped = tappedOutputs.get(this);
            if (!tapped) {
              tapped = new Set();
              tappedOutputs.set(this, tapped);
            }
            if (!tapped.has(output)) {
              origNodeConnect.call(this, tap.bus, output);
              tapped.add(output);
            }
          }
        }
      } catch { /* never break page audio */ }
      return res;
    };
  }

  if (origNodeDisconnect) {
    AudioNode.prototype.disconnect = function hookedDisconnect(...args) {
      // Native first: its return value and any exception pass through
      // unchanged, and the tap is only synced after a successful disconnect.
      const res = origNodeDisconnect.call(this, ...args);
      try {
        const ctx = this.context;
        const tapped = (ctx && !ctx.__ocxrInternal) ? tappedOutputs.get(this) : null;
        if (!tapped || tapped.size === 0) return res;
        const tap = tappedContexts.get(ctx);
        if (!tap || !tap.bus) return res;
        const dropTap = (output) => {
          try { origNodeDisconnect.call(this, tap.bus, output); } catch { /* never break page audio */ }
          tapped.delete(output);
        };
        const dropAllTaps = () => { for (const output of Array.from(tapped)) dropTap(output); };
        if (args.length === 0 || args[0] === undefined) {
          dropAllTaps();
        } else if (typeof args[0] === 'number') {
          // disconnect(output): native drops that output everywhere, tap included.
          const output = normalizeOutput(args[0]);
          if (tapped.has(output)) dropTap(output);
        } else if (args[0] === ctx.destination) {
          if (args.length >= 2 && args[1] !== undefined) {
            const output = normalizeOutput(args[1]);
            if (tapped.has(output)) dropTap(output);
          } else {
            dropAllTaps();
          }
        }
        // disconnect(otherNode[, output]) leaves the tap alone.
        if (tapped.size === 0) tappedOutputs.delete(this);
      } catch { /* never break page audio */ }
      return res;
    };
  }

  // captureStream does not claim the element's sole Web Audio source slot.
  // Chromium captures pre-volume samples, so apply element controls explicitly.
  let mediaElCtx = null;
  const mediaElementTaps = new WeakMap();
  const pageMediaElements = new WeakSet();
  function pageOwnsMediaElement(el) {
    pageMediaElements.add(el);
    const tap = mediaElementTaps.get(el);
    if (tap) {
      tap.source?.disconnect();
      tap.gain?.disconnect();
      tap.stream.getTracks().forEach(track => track.stop());
      tap.cleanup();
      mediaElementTaps.delete(el);
    }
  }
  const AC = window.AudioContext || window.webkitAudioContext;
  if (AC?.prototype.createMediaElementSource) {
    const original = AC.prototype.createMediaElementSource;
    AC.prototype.createMediaElementSource = function(el) {
      const source = original.call(this, el);
      pageOwnsMediaElement(el);
      return source;
    };
  }
  if (typeof window.MediaElementAudioSourceNode === 'function') {
    const Original = window.MediaElementAudioSourceNode;
    window.MediaElementAudioSourceNode = new Proxy(Original, {
      construct(target, args, newTarget) {
        const source = Reflect.construct(target, args, newTarget);
        pageOwnsMediaElement(args[1].mediaElement);
        return source;
      },
    });
  }
  function tapMediaElement(el) {
    if (!(el instanceof HTMLMediaElement) || pageMediaElements.has(el) || mediaElementTaps.has(el)) return;
    try {
      if (!AC || typeof el.captureStream !== 'function') return;
      if (!mediaElCtx) mediaElCtx = new AC({ sampleRate: 48000 });
      pinRunning(mediaElCtx);
      const stream = el.captureStream();
      const tap = { stream, source: null, gain: null, cleanup: null };
      const volume = () => { if (tap.gain) tap.gain.gain.value = el.muted ? 0 : el.volume; };
      const attach = () => {
        if (tap.source || pageMediaElements.has(el) || !stream.getAudioTracks().length) return;
        try {
          tap.source = mediaElCtx.createMediaStreamSource(stream);
          tap.gain = mediaElCtx.createGain();
          volume();
          tap.source.connect(tap.gain);
          // Only feed the capture bus: the element already plays locally.
          const entry = ensureContextTap(mediaElCtx);
          tap.gain.connect(entry.bus);
        } catch { /* retry when media becomes available */ }
      };
      tap.cleanup = () => {
        stream.removeEventListener('addtrack', attach);
        el.removeEventListener('loadeddata', attach);
        el.removeEventListener('volumechange', volume);
      };
      mediaElementTaps.set(el, tap);
      stream.addEventListener('addtrack', attach);
      el.addEventListener('loadeddata', attach);
      el.addEventListener('volumechange', volume);
      attach();
    } catch { /* unsupported capture / CORS */ }
  }
  document.addEventListener('play', (ev) => tapMediaElement(ev.target), true);
  if (typeof HTMLMediaElement !== 'undefined' && HTMLMediaElement.prototype?.play) {
    const origPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function hookedPlay() {
      tapMediaElement(this);
      if (mediaElCtx) pinRunning(mediaElCtx);
      return origPlay.apply(this, arguments);
    };
  }

  // Quest 3 Microphone Injection -> hooked navigator.mediaDevices.getUserMedia
  let micCtx = null;
  let micDst = null;
  let micDec = null;
  let micSchedTime = 0;
  // ~200 ms pre-roll (20 x 10 ms Q72M packets) captured before the page calls
  // getUserMedia(), so the first spoken utterance is never clipped. FIFO,
  // drop-oldest: bounded memory and the freshest audio wins.
  const MIC_PREROLL_MAX = 20;
  const micPreRoll = [];

  function pushMicPreRoll(codec, sp, rtpTs, payload) {
    micPreRoll.push({ codec, sp, rtpTs, payload: payload.slice() });
    while (micPreRoll.length > MIC_PREROLL_MAX) micPreRoll.shift();
  }

  function ensureMicInjector() {
    if (micDst) return micDst;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    micCtx = new AC({ sampleRate: 48000 });
    micCtx.__ocxrInternal = true;
    micDst = micCtx.createMediaStreamDestination();
    if (typeof AudioDecoder === 'function') {
      try {
        micDec = new AudioDecoder({
          output: (ad) => {
            try {
              const f = new Float32Array(ad.numberOfFrames);
              ad.copyTo(f, { planeIndex: 0, format: 'f32-planar' });
              scheduleMicPCM(f);
            } finally { ad.close(); }
          },
          error: () => {},
        });
        micDec.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 });
      } catch { micDec = null; }
    }
    // The virtual mic source is now attached: drain the pre-roll in arrival order.
    flushMicPreRoll();
    return micDst;
  }

  function scheduleMicPCM(f32) {
    if (!micCtx || !micDst || !f32 || f32.length === 0) return;
    if (micCtx.state === 'suspended') micCtx.resume().catch(() => {});
    const now = micCtx.currentTime;
    const duration = f32.length / 48000;
    if (micSchedTime < now + 0.005) micSchedTime = now + 0.02;
    // Keep 200 ms bursts intact; drop excess instead of rewinding over queued
    // speech. Skip quiet blocks while delayed so latency drains between words.
    if (micSchedTime + duration > now + 0.22 + 1e-9) return;
    if (micSchedTime > now + 0.03 && f32.every((v) => Math.abs(v) < 0.001)) return;
    const ab = micCtx.createBuffer(1, f32.length, 48000);
    ab.copyToChannel(f32, 0);
    const src = micCtx.createBufferSource();
    src.buffer = ab;
    src.connect(micDst);
    src.onended = () => { try { src.disconnect(); } catch { /* noop */ } };
    src.start(micSchedTime);
    micSchedTime += f32.length / 48000;
  }

  function decodeMicPacket(codec, sp, rtpTs, payload) {
    if (!micDst) return;
    if (codec === 1) {
      const f = new Float32Array(payload.length);
      for (let i = 0; i < payload.length; i++) f[i] = ulawToLin[payload[i]] * (1 / 32768);
      scheduleMicPCM(f);
    } else if (codec === 0) {
      const n = payload.byteLength >> 1;
      const f = new Float32Array(n);
      const pdv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      for (let i = 0; i < n; i++) f[i] = pdv.getInt16(i * 2, true) * (1 / 32768);
      scheduleMicPCM(f);
    } else if (codec === 3 && micDec && micDec.state === 'configured') {
      try {
        micDec.decode(new EncodedAudioChunk({
          type: 'key',
          timestamp: Math.round((rtpTs * 1_000_000) / 48000),
          duration: Math.round((sp * 1_000_000) / 48000),
          data: payload,
        }));
      } catch { /* ignore */ }
    }
  }

  function flushMicPreRoll() {
    if (!micDst || micPreRoll.length === 0) return;
    const pending = micPreRoll.splice(0, micPreRoll.length);
    for (const p of pending) decodeMicPacket(p.codec, p.sp, p.rtpTs, p.payload);
  }

  function handleMicAudioMessage(buf) {
    if (buf.byteLength <= 12) return;
    const dv = new DataView(buf);
    const codec = dv.getUint8(1);
    const sp = dv.getUint16(4, true);
    const rtpTs = dv.getUint32(8, true);
    const payload = new Uint8Array(buf, 12);
    audioMicRxPackets++;
    // Lazy: hold the last ~200 ms until the page requests mic via getUserMedia,
    // then flush it into the virtual source instead of discarding it.
    if (!micDst) { pushMicPreRoll(codec, sp, rtpTs, payload); return; }
    decodeMicPacket(codec, sp, rtpTs, payload);
  }

  if (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
    const origGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async function hookedGUM(constraints) {
      if (constraints && constraints.audio && !constraints.video) {
        const dst = ensureMicInjector();
        if (dst) return new MediaStream(dst.stream.getAudioTracks().map((t) => t.clone()));
      }
      return origGUM(constraints);
    };
  }

  let wsGen = 0;
  let reconnectTimer = null;

  function closeBridgeWS() {
    wsGen++;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (ws) {
      const old = ws;
      ws = null;
      old.onopen = old.onmessage = old.onclose = old.onerror = null;
      try { old.close(); } catch { /* noop */ }
    }
  }

  function connectBridge() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    closeBridgeWS();
    const gen = ++wsGen;
    const sock = new WebSocket(WS_URL);
    sock.binaryType = 'arraybuffer';
    ws = sock;
    sock.onopen = () => {
      if (gen !== wsGen) return;
      resetPressureState(activeSession);
      console.log('[opencloudxr-urlbridge] connected to Go bridge:', WS_URL);
    };
    sock.onmessage = (ev) => {
      if (gen !== wsGen) return;
      if (!(ev.data instanceof ArrayBuffer) || ev.data.byteLength < 1) return;
      const typ = new Uint8Array(ev.data, 0, 1)[0];
      if (typ === 0x01) handlePoseMessage(ev.data);
      else if (typ === 0x04) handleMicAudioMessage(ev.data);
      else if (typ === 0x05) handleControlMessage(ev.data);
    };
    sock.onclose = () => {
      if (gen !== wsGen) return;
      sock.onopen = sock.onmessage = sock.onclose = sock.onerror = null;
      if (ws === sock) ws = null;
      if (activeSession && !reconnectTimer) {
        reconnectTimer = setTimeout(() => { reconnectTimer = null; connectBridge(); }, 500);
      }
    };
    sock.onerror = () => { /* onclose retries */ };
  }

  // Expose live diagnostics for benchmarking & CDP inspection
  window.__opencloudxrBridgeStats = () => {
    const dt = Math.max(0.001, (performance.now() - statsT0) / 1000);
    return {
      sessionActive: !!activeSession,
      hasLayer: !!activeLayer,
      eyeW: EYE_W,
      eyeH: EYE_H,
      renderedFrames,
      encodeCalls,
      skippedQueue,
      skippedSize,
      encQueue: [encoders[0]?.encodeQueueSize ?? -1, encoders[1]?.encodeQueueSize ?? -1],
      srcSize: [activeLayer?._gl?.canvas?.width ?? 0, activeLayer?._gl?.canvas?.height ?? 0],
      encodedL: encodedFrames[0],
      encodedR: encodedFrames[1],
      achievedFPS: +snapshotWindowFPS(performance.now()).toFixed(1),
      windowFPS: +drsLastFPS.toFixed(1),
      lifetimeFPS: +(renderedFrames / dt).toFixed(1),
      encodedFPS: +(encodedFrames[0] / dt).toFixed(1),
      audioTxPackets,
      audioMicRxPackets,
      currentBitrateMbps: +(currentBitrateBps / 1e6).toFixed(1),
      renderScalePct,
      autoDRS: autoDRS === 1 ? 'on' : autoDRS === 2 ? 'paused' : 'off',
      gpuMsP50: +drsLastP50.toFixed(2),
      gpuMsP90: +drsLastP90.toFixed(2),
      renderW,
      renderH,
      configureForcesKey,
      wsReady: ws ? ws.readyState === WebSocket.OPEN : false,
      hostHz: HOST_HZ,
      computeBusy: !!activeSession?._computeBusy,
      extraHeadroom: isExtraHeadroom(activeSession),
    };
  };
})();
