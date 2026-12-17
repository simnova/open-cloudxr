// iwer_quest_host_inject.js — Installs Meta IWER 2.9.2 in Host Mode on Meta Quest 3
// Browser so Q72Viewer runs its real unmodified mode=xr WebXR Layers + WebGL2 +
// WebTransport + HW HEVC + IWSDK Touch Plus pipeline under programmatic 90 Hz control.
(() => {
  if (window.__iwerHostInstalled) {
    try { window.__iwerHost?.stopLoop?.(); } catch {}
    try { window.__iwerHost?.device?.uninstallRuntime?.(); } catch {}
  }
  const IWER = window.IWER;
  if (!IWER || !IWER.XRDevice) {
    throw new Error('window.IWER not found; inject iwer.min.js first');
  }

  const {
    XRDevice,
    metaQuest3,
    XRHostInputMode,
    XRReferenceSpaceEvent,
    XRRigidTransform,
  } = IWER;

  // Math helpers for rigid transforms (column-major mat4, [x,y,z, qx,qy,qz,qw])
  function quatMul(a, b) {
    const ax = a[0], ay = a[1], az = a[2], aw = a[3];
    const bx = b[0], by = b[1], bz = b[2], bw = b[3];
    return [
      aw * bx + ax * bw + ay * bz - az * by,
      aw * by - ax * bz + ay * bw + az * bx,
      aw * bz + ax * by - ay * bx + az * bw,
      aw * bw - ax * bx - ay * by - az * bz,
    ];
  }
  function quatConj(q) { return [-q[0], -q[1], -q[2], q[3]]; }
  function quatRotateVec(q, v) {
    const qx = q[0], qy = q[1], qz = q[2], qw = q[3];
    const vx = v[0], vy = v[1], vz = v[2];
    const tx = 2 * (qy * vz - qz * vy);
    const ty = 2 * (qz * vx - qx * vz);
    const tz = 2 * (qx * vy - qy * vx);
    return [
      vx + qw * tx + (qy * tz - qz * ty),
      vy + qw * ty + (qz * tx - qx * tz),
      vz + qw * tz + (qx * ty - qy * tx),
    ];
  }
  // Compose rigid transform A * B where each is { p:[x,y,z], q:[qx,qy,qz,qw] }
  function rigidMul(A, B) {
    const rp = quatRotateVec(A.q, B.p);
    return {
      p: [A.p[0] + rp[0], A.p[1] + rp[1], A.p[2] + rp[2]],
      q: quatMul(A.q, B.q),
    };
  }
  function rigidInv(A) {
    const iq = quatConj(A.q);
    const ip = quatRotateVec(iq, [-A.p[0], -A.p[1], -A.p[2]]);
    return { p: ip, q: iq };
  }
  function yawQuat(deg) {
    const h = (deg * Math.PI / 180) * 0.5;
    return [0, Math.sin(h), 0, Math.cos(h)];
  }

  // Host state
  const state = {
    eyeW: 1792,
    eyeH: 1792,
    gl: null,
    swapTex: null,
    swapW: 0,
    swapH: 0,
    probeFBO: null,
    probeTex: null,
    probeProg: null,
    probeQuad: null,
    probeBuf: new Uint8Array(64 * 36 * 4),
    prevInterior: null,
    probeEvery: 3, // 30 Hz GPU pixel audit (every single frame during reset window)
    forceProbeFrames: 0,
    frameIdx: 0,
    submittedFrames: 0,
    running: false,
    timerId: null,
    targetHz: 90,
    loopStartMs: 0,
    traceFrames: [], // array of Float32Array(23): [tMs, L(11), R(11)]
    traceDurationMs: 0,
    traceIdx: 0,
    traceLoop: true,
    // Accumulated reference-space shift applied to host poses (so local = inv(refShift) * world)
    // When a WebXR reset occurs with transform T (mapping new->old), refShift_new = refShift_old * T,
    // so new local poses are inv(refShift_new) * world = inv(T) * old_local!
    refShift: { p: [0, 0, 0], q: [0, 0, 0, 1] },
    capturedRefSpaces: [],
    errors: [],
    // Pixel probe stats
    pixel: {
      samples: 0,
      nonBlackFrames: 0,
      blankFrames: 0,
      borderClipFrames: 0,
      maxBorderBlackFrac: 0,
      sumBorderBlackFrac: 0,
      sumLumaL: 0,
      sumLumaR: 0,
      maxStereoLumaDiff: 0,
      lastSad: 0,
      maxNormalSad: 0,
      sumNormalSad: 0,
      normalSadCount: 0,
      lastBorderBlackL: 0,
      lastBorderBlackR: 0,
      lastLumaL: 0,
      lastLumaR: 0,
      borderClipEvents: [], // up to 30 snapshots
    },
    resetEvents: [],
    pendingResetProbe: null,
    // Default standing pose at origin (Quest 3 asymmetric FOV)
    defaultViews: new Float32Array([
      // Left eye: pos, quat, angleL, angleR, angleU, angleD
      -0.0315, 1.60, 0.0, 0, 0, 0, 1, -0.94, 0.72, 0.80, -0.94,
      // Right eye
       0.0315, 1.60, 0.0, 0, 0, 0, 1, -0.72, 0.94, 0.80, -0.94,
    ]),
    hostFrame: {
      predictedDisplayTime: 0,
      shouldRender: true,
      viewCount: 2,
      views: new Float32Array(22),
      localPose: new Float32Array([0, 0, 0, 0, 0, 0, 1]),
      baseIsStage: true,
      colorTexture: 1,
      frameRate: 90,
    },
  };

  function buildProbeGL(gl) {
    // 64x36 probe texture:
    //   y in [0..31]: 32x32 uniform interior grid for Left eye (x 0..31) & Right eye (x 32..63)
    //   y == 32: top edge (v=0.995)   y == 33: bottom edge (v=0.005)
    //   y == 34: left edge (u=0.005)  y == 35: right edge (u=0.995)
    const vs = `#version 300 es
      precision highp float;
      in vec2 p;
      out vec2 vUV;
      void main() {
        vUV = p * 0.5 + 0.5;
        gl_Position = vec4(p, 0.0, 1.0);
      }`;
    const fs = `#version 300 es
      precision highp float;
      in vec2 vUV;
      uniform sampler2D uTex;
      out vec4 fragColor;
      void main() {
        vec2 px = floor(vUV * vec2(64.0, 36.0));
        float eye = step(32.0, px.x);
        float lx = (mod(px.x, 32.0) + 0.5) / 32.0;
        vec2 euv;
        if (px.y < 32.0) {
          float ly = (px.y + 0.5) / 32.0;
          euv = vec2(mix(0.02, 0.98, lx), mix(0.02, 0.98, ly));
        } else if (px.y < 33.0) {
          euv = vec2(mix(0.01, 0.99, lx), 0.996);
        } else if (px.y < 34.0) {
          euv = vec2(mix(0.01, 0.99, lx), 0.004);
        } else if (px.y < 35.0) {
          euv = vec2(0.004, mix(0.01, 0.99, lx));
        } else {
          euv = vec2(0.996, mix(0.01, 0.99, lx));
        }
        vec2 suv = vec2((eye + euv.x) * 0.5, euv.y);
        fragColor = texture(uTex, suv);
      }`;
    const comp = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        throw new Error('probe shader: ' + gl.getShaderInfoLog(sh));
      }
      return sh;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, comp(gl.VERTEX_SHADER, vs));
    gl.attachShader(prog, comp(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error('probe link: ' + gl.getProgramInfoLog(prog));
    }
    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);

    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 64, 36, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    state.probeProg = prog;
    state.probeLocP = gl.getAttribLocation(prog, 'p');
    state.probeLocTex = gl.getUniformLocation(prog, 'uTex');
    state.probeQuad = quad;
    state.probeTex = tex;
    state.probeFBO = fbo;
  }

  function runPixelProbe() {
    const gl = state.gl;
    if (!gl || !state.swapTex || !state.probeFBO) return;

    // Save GL state completely so Q72Viewer is unaffected
    const prevFBO = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    const prevProg = gl.getParameter(gl.CURRENT_PROGRAM);
    const prevVP = gl.getParameter(gl.VIEWPORT);
    const prevScissor = gl.isEnabled(gl.SCISSOR_TEST);
    const prevActiveTex = gl.getParameter(gl.ACTIVE_TEXTURE);
    const prevBuf = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
    gl.activeTexture(gl.TEXTURE0);
    const prevTex0 = gl.getParameter(gl.TEXTURE_BINDING_2D);

    try {
      gl.disable(gl.SCISSOR_TEST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, state.probeFBO);
      gl.viewport(0, 0, 64, 36);
      gl.useProgram(state.probeProg);
      gl.bindBuffer(gl.ARRAY_BUFFER, state.probeQuad);
      gl.enableVertexAttribArray(state.probeLocP);
      gl.vertexAttribPointer(state.probeLocP, 2, gl.FLOAT, false, 0, 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, state.swapTex);
      gl.uniform1i(state.probeLocTex, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.readPixels(0, 0, 64, 36, gl.RGBA, gl.UNSIGNED_BYTE, state.probeBuf);
    } finally {
      gl.bindTexture(gl.TEXTURE_2D, prevTex0);
      gl.activeTexture(prevActiveTex);
      gl.bindBuffer(gl.ARRAY_BUFFER, prevBuf);
      gl.useProgram(prevProg);
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFBO);
      gl.viewport(prevVP[0], prevVP[1], prevVP[2], prevVP[3]);
      if (prevScissor) gl.enable(gl.SCISSOR_TEST);
    }

    const buf = state.probeBuf;
    let sumL = 0, sumR = 0;
    const interior = new Uint8Array(64 * 32);
    let idx = 0;
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 64; x++) {
        const off = (y * 64 + x) * 4;
        const lum = (buf[off] * 77 + buf[off + 1] * 150 + buf[off + 2] * 29) >> 8;
        interior[idx++] = lum;
        if (x < 32) sumL += lum; else sumR += lum;
      }
    }
    const meanL = sumL / 1024;
    const meanR = sumR / 1024;

    // Border pure-black count (R==0 && G==0 && B==0) across top/bottom/left/right
    // Note: Q72Viewer's out-of-frustum shader writes exact vec4(0,0,0,1).
    let blackL = 0, totalL = 0, blackR = 0, totalR = 0;
    let edgeMaxRunL = 0, edgeMaxRunR = 0;
    for (let row = 32; row < 36; row++) {
      let runL = 0, runR = 0;
      for (let i = 0; i < 32; i++) {
        // Left eye
        const offL = (row * 64 + i) * 4;
        totalL++;
        if (buf[offL] === 0 && buf[offL + 1] === 0 && buf[offL + 2] === 0) {
          blackL++; runL++; if (runL > edgeMaxRunL) edgeMaxRunL = runL;
        } else { runL = 0; }
        // Right eye
        const offR = (row * 64 + 32 + i) * 4;
        totalR++;
        if (buf[offR] === 0 && buf[offR + 1] === 0 && buf[offR + 2] === 0) {
          blackR++; runR++; if (runR > edgeMaxRunR) edgeMaxRunR = runR;
        } else { runR = 0; }
      }
    }
    const fracL = blackL / totalL;
    const fracR = blackR / totalR;
    const maxFrac = Math.max(fracL, fracR);

    let sad = 0;
    if (state.prevInterior) {
      for (let i = 0; i < interior.length; i++) {
        sad += Math.abs(interior[i] - state.prevInterior[i]);
      }
      sad /= interior.length;
    }
    state.prevInterior = interior;

    const px = state.pixel;
    px.samples++;
    px.lastLumaL = meanL;
    px.lastLumaR = meanR;
    px.lastBorderBlackL = fracL;
    px.lastBorderBlackR = fracR;
    px.lastSad = sad;

    // Detect loading screen vs real rendered scene: loading screen is solid dark blue (R~4,G~10,B~18)
    const isBlank = meanL < 2.0 && meanR < 2.0;
    if (isBlank) {
      px.blankFrames++;
    } else {
      px.nonBlackFrames++;
      px.sumLumaL += meanL;
      px.sumLumaR += meanR;
      const sdiff = Math.abs(meanL - meanR);
      if (sdiff > px.maxStereoLumaDiff) px.maxStereoLumaDiff = sdiff;
      px.sumBorderBlackFrac += maxFrac;
      if (maxFrac > px.maxBorderBlackFrac) px.maxBorderBlackFrac = maxFrac;
      // Continuous run of >= 6 pure-black samples on any edge = definite visible black border clip
      if (edgeMaxRunL >= 6 || edgeMaxRunR >= 6) {
        px.borderClipFrames++;
        if (px.borderClipEvents.length < 30) {
          px.borderClipEvents.push({
            frame: state.frameIdx,
            traceIdx: state.traceIdx,
            fracL: +fracL.toFixed(3),
            fracR: +fracR.toFixed(3),
            runL: edgeMaxRunL,
            runR: edgeMaxRunR,
          });
        }
      }
      if (!state.pendingResetProbe && px.samples > 2) {
        px.sumNormalSad += sad;
        px.normalSadCount++;
        if (sad > px.maxNormalSad) px.maxNormalSad = sad;
      }
    }

    if (state.pendingResetProbe) {
      const rp = state.pendingResetProbe;
      rp.framesAfter.push({
        dtFrames: state.frameIdx - rp.atFrame,
        sad: +sad.toFixed(2),
        lumaL: +meanL.toFixed(1),
        lumaR: +meanR.toFixed(1),
        borderBlack: +maxFrac.toFixed(3),
        blank: isBlank,
      });
      if (rp.framesAfter.length >= 12) {
        state.resetEvents.push(rp);
        state.pendingResetProbe = null;
      }
    }
  }

  const backend = {
    beginSwapchain(options) {
      const canvas = document.getElementById('q72gl');
      const gl = canvas ? canvas.getContext('webgl2') : null;
      if (!gl) {
        state.errors.push('beginSwapchain: webgl2 context not found');
        return null;
      }
      state.gl = gl;
      const scale = options.scale > 0 ? options.scale : 1.0;
      // Match Quest 3 eye resolution (1434 * 1.25 = 1792 per eye)
      const eyeW = Math.min(state.eyeW, Math.round(1434 * scale));
      const eyeH = Math.min(state.eyeH, Math.round(1434 * scale));
      const w = eyeW * 2;
      const h = eyeH;
      state.swapW = w;
      state.swapH = h;

      const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D);
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindTexture(gl.TEXTURE_2D, prevTex);
      state.swapTex = tex;
      buildProbeGL(gl);

      return {
        width: w,
        height: h,
        arraySize: 1,
        rates: [72, 80, 90, 120],
        rate: 90,
        hasStage: true,
        stageWidth: 4.0,
        stageDepth: 4.0,
      };
    },
    getOpaqueColorTexture() {
      return state.swapTex;
    },
    requestFrameRate(rate) {
      state.targetHz = rate > 0 ? rate : 90;
      return true;
    },
    submitLayers() {
      state.submittedFrames++;
      if (state.forceProbeFrames > 0) {
        state.forceProbeFrames--;
        runPixelProbe();
      } else if (state.probeEvery > 0 && (state.submittedFrames % state.probeEvery) === 0) {
        runPixelProbe();
      }
    },
    endSession() {
      stopLoop();
      if (state.gl) {
        try { if (state.swapTex) state.gl.deleteTexture(state.swapTex); } catch {}
        try { if (state.probeTex) state.gl.deleteTexture(state.probeTex); } catch {}
        try { if (state.probeFBO) state.gl.deleteFramebuffer(state.probeFBO); } catch {}
        try { if (state.probeProg) state.gl.deleteProgram(state.probeProg); } catch {}
        try { if (state.probeQuad) state.gl.deleteBuffer(state.probeQuad); } catch {}
      }
      state.swapTex = null;
    },
    reportError(err, src) {
      state.errors.push(`${src}: ${err && err.message ? err.message : String(err)}`);
    },
  };

  const q3Config = {
    ...metaQuest3,
    supportedFeatures: [...metaQuest3.supportedFeatures, 'layers'],
  };

  const device = new XRDevice(q3Config, { host: backend });
  device.installRuntime({ forceInstall: true });
  const hostInput = device.enableHostInput();

  // Capture XRReferenceSpace instances returned to Q72Viewer so we can fire exact spec resets
  const origReqRef = IWER.XRSession.prototype.requestReferenceSpace;
  IWER.XRSession.prototype.requestReferenceSpace = async function (type) {
    const sp = await origReqRef.call(this, type);
    state.capturedRefSpaces.push({ type, space: sp });
    return sp;
  };

  function writePoseIntoHostFrame(nowMs) {
    const hf = state.hostFrame;
    hf.predictedDisplayTime = nowMs;
    hf.shouldRender = true;
    hf.viewCount = 2;
    hf.frameRate = state.targetHz;

    let src = state.defaultViews;
    let srcOff = 0;
    if (state.traceFrames.length > 0) {
      const elapsed = nowMs - state.loopStartMs;
      const dur = state.traceDurationMs;
      const tTarget = dur > 0 ? (state.traceLoop ? (elapsed % dur) : Math.min(elapsed, dur)) : 0;
      // Advance index monotonically (with wraparound)
      if (tTarget < state.traceFrames[state.traceIdx][0]) state.traceIdx = 0;
      while (state.traceIdx + 1 < state.traceFrames.length && state.traceFrames[state.traceIdx + 1][0] <= tTarget) {
        state.traceIdx++;
      }
      src = state.traceFrames[state.traceIdx];
      srcOff = 1; // index 0 is tMs
    }

    // Apply inv(refShift) to both eyes so after a WebXR reset by T, local poses shift by T^-1
    const invShift = rigidInv(state.refShift);
    for (let eye = 0; eye < 2; eye++) {
      const so = srcOff + eye * 11;
      const doff = eye * 11;
      const eyePose = {
        p: [src[so], src[so + 1], src[so + 2]],
        q: [src[so + 3], src[so + 4], src[so + 5], src[so + 6]],
      };
      const localEye = rigidMul(invShift, eyePose);
      hf.views[doff]     = localEye.p[0];
      hf.views[doff + 1] = localEye.p[1];
      hf.views[doff + 2] = localEye.p[2];
      hf.views[doff + 3] = localEye.q[0];
      hf.views[doff + 4] = localEye.q[1];
      hf.views[doff + 5] = localEye.q[2];
      hf.views[doff + 6] = localEye.q[3];
      hf.views[doff + 7] = src[so + 7];
      hf.views[doff + 8] = src[so + 8];
      hf.views[doff + 9] = src[so + 9];
      hf.views[doff + 10] = src[so + 10];
    }
    // localPose is the fixed origin of OpenXR LOCAL space in the stage/base space (identity).
    // Moving it with the head would cancel out head rotation & XZ motion in local-floor!
    hf.localPose[0] = 0; hf.localPose[1] = 0; hf.localPose[2] = 0;
    hf.localPose[3] = 0; hf.localPose[4] = 0; hf.localPose[5] = 0; hf.localPose[6] = 1;
  }

  let nextDueMs = 0;
  function stepLoop() {
    if (!state.running) return;
    const now = performance.now();
    if (now + 0.5 < nextDueMs) {
      state.timerId = setTimeout(stepLoop, Math.max(1, Math.floor(nextDueMs - now)));
      return;
    }
    const period = 1000 / state.targetHz;
    nextDueMs += period;
    if (now - nextDueMs > period * 3) nextDueMs = now + period;
    if (device.activeSession) {
      state.frameIdx++;
      writePoseIntoHostFrame(now);
      device.runHostFrame(state.hostFrame);
    }
    const rem = nextDueMs - performance.now();
    state.timerId = setTimeout(stepLoop, rem > 1.5 ? Math.floor(rem) : 0);
  }

  function startLoop(hz = 90) {
    stopLoop();
    state.targetHz = hz;
    state.running = true;
    state.loopStartMs = performance.now();
    nextDueMs = state.loopStartMs;
    stepLoop();
  }

  function stopLoop() {
    state.running = false;
    if (state.timerId !== null) {
      clearTimeout(state.timerId);
      state.timerId = null;
    }
  }

  // Expose full control API for Node CDP orchestrator
  window.__iwerHostInstalled = true;
  window.__iwerHost = {
    device,
    hostInput,
    state,
    startLoop,
    stopLoop,
    setEyeRes(w, h) { state.eyeW = w; state.eyeH = h; },
    setProbeEvery(n) { state.probeEvery = n; },
    clearTrace() {
      state.traceFrames = [];
      state.traceDurationMs = 0;
      state.traceIdx = 0;
      state.refShift = { p: [0, 0, 0], q: [0, 0, 0, 1] };
    },
    appendTraceChunk(flatArr) {
      // flatArr is N * 23 numbers: [tMs, L(11), R(11)]
      const n = Math.floor(flatArr.length / 23);
      for (let i = 0; i < n; i++) {
        const f = new Float32Array(23);
        const base = i * 23;
        for (let k = 0; k < 23; k++) f[k] = flatArr[base + k];
        state.traceFrames.push(f);
      }
      if (state.traceFrames.length > 0) {
        state.traceDurationMs = state.traceFrames[state.traceFrames.length - 1][0];
      }
      return state.traceFrames.length;
    },
    resetTraceClock() {
      state.traceIdx = 0;
      state.loopStartMs = performance.now();
    },
    resetPixelStats() {
      state.prevInterior = null;
      state.pixel = {
        samples: 0, nonBlackFrames: 0, blankFrames: 0, borderClipFrames: 0,
        maxBorderBlackFrac: 0, sumBorderBlackFrac: 0,
        sumLumaL: 0, sumLumaR: 0, maxStereoLumaDiff: 0,
        lastSad: 0, maxNormalSad: 0, sumNormalSad: 0, normalSadCount: 0,
        lastBorderBlackL: 0, lastBorderBlackR: 0, lastLumaL: 0, lastLumaR: 0,
        borderClipEvents: [],
      };
      state.resetEvents = [];
      state.pendingResetProbe = null;
    },
    // Simulate a WebXR sitting <-> standing reference space reset with spec XRRigidTransform T
    // T maps coordinates from new reference space -> old reference space.
    triggerResetWithTransform(dy, yawDeg, dx = 0, dz = 0) {
      const q = yawQuat(yawDeg);
      const T = { p: [dx, dy, dz], q };
      state.refShift = rigidMul(state.refShift, T);
      const xform = new XRRigidTransform(
        { x: dx, y: dy, z: dz, w: 1 },
        { x: q[0], y: q[1], z: q[2], w: q[3] },
      );
      state.forceProbeFrames = 14;
      state.pendingResetProbe = {
        kind: 'transform',
        dy, yawDeg,
        atFrame: state.frameIdx,
        preLumaL: +state.pixel.lastLumaL.toFixed(1),
        preLumaR: +state.pixel.lastLumaR.toFixed(1),
        framesAfter: [],
      };
      let fired = 0;
      for (const entry of state.capturedRefSpaces) {
        if (entry.type === 'local-floor' || entry.type === 'local') {
          entry.space.dispatchEvent(new XRReferenceSpaceEvent('reset', {
            referenceSpace: entry.space,
            transform: xform,
          }));
          fired++;
        }
      }
      return { fired, refShift: state.refShift };
    },
    // Simulate a Guardian recalibration reset with vertical floor jump + horizon roll/pitch tilt
    // (reproduces the exact v9 floor-desync failure if viewer ever absorbs ev.transform).
    triggerTiltedFloorReset(dy = -0.65, yawDeg = 20, rollDeg = 18, pitchDeg = 8) {
      const d2r = Math.PI / 180;
      const hy = (yawDeg * d2r) * 0.5, hp = (pitchDeg * d2r) * 0.5, hr = (rollDeg * d2r) * 0.5;
      const qYaw = [0, Math.sin(hy), 0, Math.cos(hy)];
      const qPitch = [Math.sin(hp), 0, 0, Math.cos(hp)];
      const qRoll = [0, 0, Math.sin(hr), Math.cos(hr)];
      const q = quatMul(quatMul(qYaw, qPitch), qRoll);
      const xform = new XRRigidTransform(
        { x: 0, y: dy, z: 0, w: 1 },
        { x: q[0], y: q[1], z: q[2], w: q[3] },
      );
      state.forceProbeFrames = 14;
      state.pendingResetProbe = {
        kind: 'tilted-floor',
        dy, yawDeg, rollDeg, pitchDeg,
        atFrame: state.frameIdx,
        preLumaL: +state.pixel.lastLumaL.toFixed(1),
        preLumaR: +state.pixel.lastLumaR.toFixed(1),
        framesAfter: [],
      };
      let fired = 0;
      for (const entry of state.capturedRefSpaces) {
        if (entry.type === 'local-floor' || entry.type === 'local') {
          entry.space.dispatchEvent(new XRReferenceSpaceEvent('reset', {
            referenceSpace: entry.space,
            transform: xform,
          }));
          fired++;
        }
      }
      return { fired };
    },
    resetRefShift() {
      state.refShift = { p: [0, 0, 0], q: [0, 0, 0, 1] };
    },
    // Simulate a null-transform reset via IWER host event + visibility cycle
    triggerResetNullTransform() {
      state.forceProbeFrames = 14;
      state.pendingResetProbe = {
        kind: 'null-transform',
        atFrame: state.frameIdx,
        preLumaL: +state.pixel.lastLumaL.toFixed(1),
        preLumaR: +state.pixel.lastLumaR.toFixed(1),
        framesAfter: [],
      };
      device.dispatchHostEvent({ type: 'referencespacereset' });
      return { ok: true };
    },
    triggerVisibilityCycle() {
      device.dispatchHostEvent({ type: 'visibilitychange', visible: false, focused: false });
      setTimeout(() => {
        device.dispatchHostEvent({ type: 'visibilitychange', visible: true, focused: true });
      }, 60);
      return { ok: true };
    },
    // Drive Meta Quest Touch Plus controllers via IWER XRHostInput
    setController(handedness, cfg) {
      const side = hostInput.get(handedness);
      if (!cfg || cfg.enabled === false) {
        side.mode = XRHostInputMode.None;
        return;
      }
      side.mode = XRHostInputMode.Controller;
      const p = cfg.pos || (handedness === 'left' ? [-0.25, 1.15, -0.35] : [0.25, 1.15, -0.35]);
      const q = cfg.quat || [0, 0, 0, 1];
      side.grip.set([p[0], p[1], p[2], q[0], q[1], q[2], q[3]]);
      side.gripValid = true;
      side.targetRay.set([p[0], p[1], p[2], q[0], q[1], q[2], q[3]]);
      side.targetRayValid = true;
      // Axes: [0, 0, thumbstickX, thumbstickY]
      side.axes[0] = 0;
      side.axes[1] = 0;
      side.axes[2] = cfg.stickX || 0;
      side.axes[3] = cfg.stickY || 0;
      // Buttons: 0=trigger, 1=squeeze, 3=thumbstick, 4=X/A, 5=Y/B
      const trig = cfg.trigger || 0;
      const grip = cfg.grip || 0;
      side.buttonValues[0] = trig; side.buttonPressed[0] = trig > 0.5 ? 1 : 0; side.buttonTouched[0] = trig > 0.1 ? 1 : 0;
      side.buttonValues[1] = grip; side.buttonPressed[1] = grip > 0.5 ? 1 : 0; side.buttonTouched[1] = grip > 0.1 ? 1 : 0;
    },
    getReport() {
      const px = state.pixel;
      const nb = Math.max(1, px.nonBlackFrames);
      return {
        frameIdx: state.frameIdx,
        submittedFrames: state.submittedFrames,
        swapSize: [state.swapW, state.swapH],
        traceFrames: state.traceFrames.length,
        traceIdx: state.traceIdx,
        errors: state.errors.slice(-20),
        pixel: {
          samples: px.samples,
          nonBlackFrames: px.nonBlackFrames,
          blankFrames: px.blankFrames,
          borderClipFrames: px.borderClipFrames,
          borderClipPct: +(100 * px.borderClipFrames / nb).toFixed(2),
          meanBorderBlackFrac: +(px.sumBorderBlackFrac / nb).toFixed(4),
          maxBorderBlackFrac: +px.maxBorderBlackFrac.toFixed(4),
          meanLumaL: +(px.sumLumaL / nb).toFixed(1),
          meanLumaR: +(px.sumLumaR / nb).toFixed(1),
          maxStereoLumaDiff: +px.maxStereoLumaDiff.toFixed(1),
          meanNormalSad: +(px.normalSadCount > 0 ? px.sumNormalSad / px.normalSadCount : 0).toFixed(2),
          maxNormalSad: +px.maxNormalSad.toFixed(2),
          borderClipEvents: px.borderClipEvents,
        },
        resetEvents: state.resetEvents,
      };
    },
    // Capture a full side-by-side stereo PNG snapshot directly from Quest 3's
    // live XRProjectionLayer SRGB8_ALPHA8 swapchain texture (non-destructive).
    captureSnapshot(outW = 1024, outH = 512) {
      const gl = state.gl;
      if (!gl || !state.swapTex) return null;
      const prevFBO = gl.getParameter(gl.FRAMEBUFFER_BINDING);
      const prevProg = gl.getParameter(gl.CURRENT_PROGRAM);
      const prevVP = gl.getParameter(gl.VIEWPORT);
      const prevScissor = gl.isEnabled(gl.SCISSOR_TEST);
      const prevActiveTex = gl.getParameter(gl.ACTIVE_TEXTURE);
      const prevBuf = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
      gl.activeTexture(gl.TEXTURE0);
      const prevTex0 = gl.getParameter(gl.TEXTURE_BINDING_2D);

      if (!state.snapProg) {
        const vs = `#version 300 es
          precision highp float; in vec2 p; out vec2 vUV;
          void main(){ vUV = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }`;
        const fs = `#version 300 es
          precision highp float; in vec2 vUV; uniform sampler2D uTex; out vec4 c;
          void main(){ c = texture(uTex, vUV); }`;
        const comp = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); return o; };
        const pr = gl.createProgram();
        gl.attachShader(pr, comp(gl.VERTEX_SHADER, vs));
        gl.attachShader(pr, comp(gl.FRAGMENT_SHADER, fs));
        gl.linkProgram(pr);
        state.snapProg = pr;
        state.snapLocP = gl.getAttribLocation(pr, 'p');
        state.snapLocT = gl.getUniformLocation(pr, 'uTex');
      }

      const snapTex = gl.createTexture();
      const snapFBO = gl.createFramebuffer();
      const pixels = new Uint8Array(outW * outH * 4);
      try {
        gl.disable(gl.SCISSOR_TEST);
        gl.bindTexture(gl.TEXTURE_2D, snapTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, outW, outH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, snapFBO);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, snapTex, 0);
        gl.viewport(0, 0, outW, outH);
        gl.useProgram(state.snapProg);
        gl.bindBuffer(gl.ARRAY_BUFFER, state.probeQuad);
        gl.enableVertexAttribArray(state.snapLocP);
        gl.vertexAttribPointer(state.snapLocP, 2, gl.FLOAT, false, 0, 0);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, state.swapTex);
        // Temporarily linear-filter swapTex for crisp downsample
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.uniform1i(state.snapLocT, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.readPixels(0, 0, outW, outH, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      } finally {
        gl.bindTexture(gl.TEXTURE_2D, prevTex0);
        gl.activeTexture(prevActiveTex);
        gl.bindBuffer(gl.ARRAY_BUFFER, prevBuf);
        gl.useProgram(prevProg);
        gl.bindFramebuffer(gl.FRAMEBUFFER, prevFBO);
        gl.viewport(prevVP[0], prevVP[1], prevVP[2], prevVP[3]);
        if (prevScissor) gl.enable(gl.SCISSOR_TEST);
        gl.deleteFramebuffer(snapFBO);
        gl.deleteTexture(snapTex);
      }

      // Flip Y (WebGL bottom-up -> PNG top-down) into 2D canvas and encode PNG
      const cvs = document.createElement('canvas');
      cvs.width = outW; cvs.height = outH;
      const ctx = cvs.getContext('2d');
      const img = ctx.createImageData(outW, outH);
      const rowBytes = outW * 4;
      for (let y = 0; y < outH; y++) {
        const srcOff = (outH - 1 - y) * rowBytes;
        const dstOff = y * rowBytes;
        img.data.set(pixels.subarray(srcOff, srcOff + rowBytes), dstOff);
      }
      ctx.putImageData(img, 0, 0);
      return {
        frameIdx: state.frameIdx,
        traceIdx: state.traceIdx,
        dataUrl: cvs.toDataURL('image/png'),
      };
    },
  };
})();
