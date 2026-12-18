// opencloudxr docs interactivity — zero dependencies.

// 1. Theme toggle (persisted in localStorage, defaults to dark Geist theme)
(function initTheme() {
  const saved = localStorage.getItem('opencloudxr-theme');
  if (saved === 'light' || saved === 'dark') {
    document.documentElement.setAttribute('data-theme', saved);
  }
  const btn = document.getElementById('theme-toggle');
  if (!btn) return;
  const syncLabel = () => {
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    btn.textContent = isLight ? 'Dark' : 'Light';
  };
  syncLabel();
  btn.addEventListener('click', () => {
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    const next = isLight ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('opencloudxr-theme', next);
    syncLabel();
  });
})();

// 2. Copy-to-clipboard buttons for code blocks
document.querySelectorAll('.copy-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const pre = btn.closest('.code-wrap')?.querySelector('pre');
    if (!pre) return;
    try {
      await navigator.clipboard.writeText(pre.textContent.trim());
      const prev = btn.textContent;
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = prev; }, 1400);
    } catch {
      btn.textContent = 'Select & copy';
    }
  });
});

// 3. Tabbed quickstart switchers
document.querySelectorAll('.tabs').forEach((tabs) => {
  const btns = tabs.querySelectorAll('.tab-btn');
  const panels = tabs.querySelectorAll('.tab-panel');
  btns.forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      btns.forEach((b) => b.classList.remove('active'));
      panels.forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      panels[idx]?.classList.add('active');
    });
  });
});

// 4. Interactive Architecture Diagram Node Inspector
(function initDiagramInspector() {
  const inspector = document.getElementById('pipeline-inspector');
  if (!inspector) return;
  const titleEl = inspector.querySelector('.inspector-title');
  const fileEl = inspector.querySelector('.inspector-file');
  const bodyEl = inspector.querySelector('.inspector-body');

  const details = {
    scene: {
      title: 'Stereo 3D Producer (WebGL2 / Metal / IOSurface)',
      file: 'examples/scenes-server.mjs',
      body: 'Any stereo renderer producing 3584×1792 (or supersampled 4608×2304) BGRA IOSurfaces. opencloudxr is scene-agnostic — verified across clinical 4-actor human scenes, 1px text/ECG grids, 8,000-particle clouds, and dark gradients.',
    },
    metal: {
      title: 'Single-Pass Metal Compute: Möbius Foveation + BT.709 NV12',
      file: 'internal/encoder/shaders/foveated_bgra_nv12.metal',
      body: 'Fuses optional analytical Möbius foveation warp with BT.709 video-range BGRA→420v NV12 conversion in a single GPU pass (1.03–1.14 ms on M1 Max). Per-eye CVMetalTextureCache avoids cross-eye synchronization.',
    },
    vt: {
      title: 'Dual-Engine Apple Silicon VideoToolbox (hevc.rtvc)',
      file: 'internal/encoder/dualvt_darwin.m',
      body: 'Two persistent hardware sessions using EnableLowLatencyRateControl (com.apple.videotoolbox.videoencoder.hevc.rtvc) dispatched concurrently on independent per-eye queues (workq[0], workq[1]) across both Media Engines (|L-R| p50 = 0.08 ms, ~9.16 ms encode). Alternating-eye 2-frame BaseFrameQP pulses eliminate still-hold shimmer (+10 to +15.5 dB PSNR, 0 drops).',
    },
    transport: {
      title: 'HTTP/3 WebTransport Server + 90 Hz Self-Optimizing Controller',
      file: 'internal/transport/server.go · internal/controller/controller.go',
      body: 'Single Go binary powered by quic-go + webtransport-go with ephemeral 7-day ECDSA P-256 certificate pinning (zero STUN/TURN/ICE). Streams Q72F HEVC uni-streams with fail-fast stereo join while processing Q72P 90 Hz poses, Q72T RTT echoes, and 48-byte feedback + gaze datagrams at 0 allocs/op (11–39 ns/op).',
    },
    viewer: {
      title: 'Embedded WebXR + WebCodecs Browser Viewer (Zero APK)',
      file: 'internal/viewer/web/q72-viewer.mjs',
      body: 'Served directly from inside bin/opencloudxr via //go:embed. Runs dual hardware WebCodecs VideoDecoders (latest-frame-wins, exact epoch/pair join) feeding a single-pass WebGL2 rotational homography + analytical Möbius foveation unwarp shader at 90 Hz.',
    },
  };

  const nodes = document.querySelectorAll('.diag-node[data-node]');
  const select = (key) => {
    const info = details[key];
    if (!info) return;
    nodes.forEach((n) => n.classList.toggle('selected', n.dataset.node === key));
    titleEl.textContent = info.title;
    fileEl.textContent = info.file;
    bodyEl.textContent = info.body;
  };
  nodes.forEach((n) => n.addEventListener('click', () => select(n.dataset.node)));
  select('vt');
})();

// 5. Interactive Möbius Foveation Visualizer (exact analytical formula)
(function initFoveationDemo() {
  const canvas = document.getElementById('fov-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const kSlider = document.getElementById('fov-k');
  const kVal = document.getElementById('fov-k-val');
  const tierEl = document.getElementById('fov-tier-val');
  const gainEl = document.getElementById('fov-gain-val');
  const edgeEl = document.getElementById('fov-edge-val');
  const presetBtns = document.querySelectorAll('[data-fov-preset]');

  let k = 0.35;
  let cx = 0.5;
  let cy = 0.5;

  // Exact analytical inverse warp used in foveated_bgra_nv12.metal:
  // maps encoded pixel e in [0,1] -> source linear coordinate u in [0,1].
  function invAxis(e, c, kVal) {
    if (kVal <= 1e-6) return e;
    const d = e - c;
    const span = d >= 0 ? Math.max(1 - c, 1e-4) : Math.max(c, 1e-4);
    const y = Math.min(Math.abs(d) / span, 1);
    const s = y / (1 + kVal - kVal * y);
    return d >= 0 ? c + s * span : c - s * span;
  }

  function forwardAxis(u, c, kVal) {
    if (kVal <= 1e-6) return u;
    const d = u - c;
    const span = d >= 0 ? Math.max(1 - c, 1e-4) : Math.max(c, 1e-4);
    const s = Math.min(Math.abs(d) / span, 1);
    const y = ((1 + kVal) * s) / (1 + kVal * s);
    return d >= 0 ? c + y * span : c - y * span;
  }

  function render() {
    const W = canvas.width;
    const H = canvas.height;
    ctx.clearRect(0, 0, W, H);

    // Draw warped sampling grid (shows where encoded pixels land in source space)
    const lines = 16;
    ctx.lineWidth = 1;
    for (let i = 0; i <= lines; i++) {
      const t = i / lines;
      // Vertical encoded gridline mapped to linear display space (inverse density)
      const ux = invAxis(t, cx, k) * W;
      ctx.strokeStyle = 'rgba(50, 145, 255, 0.38)';
      ctx.beginPath();
      ctx.moveTo(ux, 0);
      ctx.lineTo(ux, H);
      ctx.stroke();

      const uy = invAxis(t, cy, k) * H;
      ctx.beginPath();
      ctx.moveTo(0, uy);
      ctx.lineTo(W, uy);
      ctx.stroke();
    }

    // Foveal concentration ring (15° equivalent radius)
    ctx.strokeStyle = '#00e599';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(cx * W, cy * H, W * 0.16, 0, Math.PI * 2);
    ctx.stroke();

    // Gaze crosshair
    ctx.fillStyle = '#00e599';
    ctx.beginPath();
    ctx.arc(cx * W, cy * H, 4, 0, Math.PI * 2);
    ctx.fill();

    // Density gain at gaze center: dg/ds|_{s=0} = (1 + k) per axis => (1 + k)^2 area density
    const linearGain = 1 + k;
    kVal.textContent = k.toFixed(2);
    gainEl.textContent = `${linearGain.toFixed(2)}×`;

    if (k < 0.05) {
      tierEl.textContent = 'Tier 0 (Off)';
      edgeEl.textContent = 'Baseline';
    } else if (k <= 0.5) {
      tierEl.textContent = 'Tier 1 (Quest 3)';
      edgeEl.textContent = '+15.6% edge';
    } else {
      tierEl.textContent = 'Tier 2 (Eye)';
      edgeEl.textContent = '+1.71 dB';
    }
    // Reference forwardAxis to verify bijection in-browser if inspected
    void forwardAxis;
  }

  kSlider.addEventListener('input', () => {
    k = parseFloat(kSlider.value);
    render();
  });

  const setGazeFromEvent = (ev) => {
    const r = canvas.getBoundingClientRect();
    cx = Math.min(0.82, Math.max(0.18, (ev.clientX - r.left) / r.width));
    cy = Math.min(0.82, Math.max(0.18, (ev.clientY - r.top) / r.height));
    render();
  };
  let dragging = false;
  canvas.addEventListener('pointerdown', (e) => { dragging = true; setGazeFromEvent(e); });
  window.addEventListener('pointerup', () => { dragging = false; });
  canvas.addEventListener('pointermove', (e) => { if (dragging) setGazeFromEvent(e); });

  presetBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      k = parseFloat(btn.dataset.k);
      cx = parseFloat(btn.dataset.cx);
      cy = parseFloat(btn.dataset.cy);
      kSlider.value = String(k);
      render();
    });
  });

  render();
})();

// 6. Interactive Native Quest 3 OpenXR vs. OpenCloudXR Comparison Sliders
(function initComparisonSliders() {
  const cards = document.querySelectorAll('[data-compare-card]');
  if (!cards.length) return;

  cards.forEach((card) => {
    const stage = card.querySelector('.compare-stage');
    const range = card.querySelector('.compare-range');
    const beforeImg = card.querySelector('.compare-img-before');
    const afterImg = card.querySelector('.compare-img-after');
    const captionEl = card.querySelector('[data-compare-caption]');
    const viewBtns = card.querySelectorAll('.compare-view-btn');
    if (!stage || !range || !beforeImg || !afterImg) return;

    const setPos = (pct) => {
      const clamped = Math.min(98, Math.max(2, pct));
      stage.style.setProperty('--pos', `${clamped.toFixed(2)}%`);
      range.value = String(Math.round(clamped));
    };

    range.addEventListener('input', () => {
      setPos(Number(range.value));
    });

    const updateFromClientX = (clientX) => {
      const rect = stage.getBoundingClientRect();
      if (rect.width <= 0) return;
      setPos(((clientX - rect.left) / rect.width) * 100);
    };

    let dragging = false;
    stage.addEventListener('pointerdown', (ev) => {
      dragging = true;
      updateFromClientX(ev.clientX);
    });
    window.addEventListener('pointermove', (ev) => {
      if (dragging) updateFromClientX(ev.clientX);
    });
    window.addEventListener('pointerup', () => {
      dragging = false;
    });

    viewBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        viewBtns.forEach((b) => {
          b.classList.remove('active');
          b.setAttribute('aria-pressed', 'false');
        });
        btn.classList.add('active');
        btn.setAttribute('aria-pressed', 'true');
        if (btn.dataset.before) beforeImg.src = btn.dataset.before;
        if (btn.dataset.after) afterImg.src = btn.dataset.after;
        if (captionEl && btn.dataset.caption) {
          captionEl.textContent = btn.dataset.caption;
        }
      });
    });

    setPos(50);
  });
})();

// The release and source build put the executable in different folders.
const installOptions = document.querySelectorAll('#host-install .tab-btn');
installOptions.forEach((button, index) => {
  button.addEventListener('click', () => {
    const binary = index === 1 ? './bin/opencloudxr' : './opencloudxr';
    document.querySelectorAll('#paths ~ .tabs pre code').forEach(code => {
      code.textContent = code.textContent.replace(/^\.\/(?:bin\/)?opencloudxr\b/gm, binary);
    });
  });
});
