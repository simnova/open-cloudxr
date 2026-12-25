// viewer/q72-wgpu-live-probe.mjs — isolated no-XR WebGPU importExternalTexture
// upload-only live probe (no runtime adoption, no XR compositor).
//
// Scope: one OPTIONAL full-size alternative to the no-XR WebGL2 texImage2D
// per-eye upload arm, measured on the ACTUAL decoded VideoFrame pair
// (1792x1792 @90). Both eye imports plus identity texture_external sampled
// draws are submitted with ONE command encoder to persistent offscreen
// render targets in the SAME JS task while both VideoFrames are live.
// No per-frame pipeline/big-texture alloc, no readback, no copyTo, no
// synchronization/fence wait, no massive telemetry. No zero-copy or parity
// inference is made from this module (import may copy internally; exact
// shader color is explicitly NOT gated here).
//
// Reuse (read-only, same semantics as viewer/q72-webgpu.mjs): fullscreen
// triangle vertex mapping and textureSampleBaseClampToEdge sampling of a
// texture_external. This probe draws IDENTITY (no homography uniform) since
// it measures upload/issue cost, not reprojection correctness.
//
// Frame ownership: the caller owns both VideoFrames; this module never
// closes them (imports + draws complete before return). The caller closes
// exactly once afterwards (see Q72Viewer.present2DWebGpuUploadOnly path).
//
// Node-safe: no top-level browser access; all navigator/GPU use is inside
// methods and guarded, so node --check and the pure-logic unit tests keep
// passing without hardware.

export const WGPU_LIVE_EYE_W = 1792;
export const WGPU_LIVE_EYE_H = 1792;
export const WGPU_LIVE_FORMAT = 'rgba8unorm';

// Identity vertex mapping mirrors q72-webgpu.mjs WGPU_WGSL_VERT (same
// fullscreen-triangle + Y-flip UV convention; color fidelity not gated).
export const WGPU_LIVE_WGSL_VERT = /* wgsl */ `
struct VSOut { @builtin(position) pos : vec4f, @location(0) uv : vec2f };
@vertex fn vs(@location(0) p : vec2f) -> VSOut {
  var o : VSOut;
  o.pos = vec4f(p, 0.0, 1.0);
  o.uv = vec2f(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  return o;
}`;

// Identity fragment mirrors the q72-webgpu.mjs sampling primitive
// (textureSampleBaseClampToEdge on a texture_external). No homography, no
// output-transfer override: upload/issue cost only.
export const WGPU_LIVE_WGSL_FRAG = /* wgsl */ `
@group(0) @binding(0) var extTex : texture_external;
@group(0) @binding(1) var samp : sampler;
@fragment fn fs(@location(0) uv : vec2f) -> @location(0) vec4f {
  return textureSampleBaseClampToEdge(extTex, samp, uv);
}`;

export class WgpuLiveProbe {
  constructor() {
    this.ready = false;
    this.destroyed = false;
    this.adapter = null;
    this.device = null;
    this.adapterLabel = '';
    this.initMs = 0;
    this.targets = [null, null];
    this.views = [null, null];
    this.pipeline = null;
    this.bindLayout = null;
    this.sampler = null;
    this.vbo = null;
    this.validationErrors = 0; // async uncapturederror census only, never awaited
    this.lostCount = 0;        // device.lost resolutions (async, never awaited)
    this.lostReason = null;
    this.submitted = 0;        // successful submitPair calls (pairs issued)
    this.healthPending = false; // at most one outstanding queue observation
    this.healthN = 0;          // completed async queue health observations
  }

  // Pre-transport warm init: adapter/device + persistent 2x1792^2 targets,
  // pipeline, sampler, vertex buffer + one clear-only warm submit. Throws a
  // fail-closed Error('webgpu unsupported: ...') with an explicit reason
  // when the platform lacks WebGPU/importExternalTexture. Async (awaited
  // ONLY here, before the transport handshake — never in the upload path).
  async init(eyeW = WGPU_LIVE_EYE_W, eyeH = WGPU_LIVE_EYE_H) {
    if (this.ready) return;
    if (this.destroyed) throw new Error('webgpu unsupported: probe destroyed');
    const now = () => ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now());
    const t0 = now();
    const gpu = (typeof navigator !== 'undefined' && navigator.gpu) ? navigator.gpu : null;
    if (!gpu) throw new Error('webgpu unsupported: navigator.gpu unavailable');
    let adapter = null;
    try {
      adapter = await gpu.requestAdapter();
    } catch (e) {
      throw new Error('webgpu unsupported: requestAdapter threw: ' + ((e && e.message) || e));
    }
    if (!adapter) throw new Error('webgpu unsupported: requestAdapter returned null');
    try {
      const i = adapter.info || {};
      this.adapterLabel = [i.vendor, i.architecture, i.device, i.description].filter((s) => s).join(' | ');
    } catch {
      this.adapterLabel = 'adapter.info unreadable';
    }
    if (!this.adapterLabel) this.adapterLabel = 'webgpu-adapter';
    this.adapter = adapter;
    let device = null;
    try {
      device = await adapter.requestDevice();
    } catch (e) {
      throw new Error('webgpu unsupported: requestDevice threw: ' + ((e && e.message) || e));
    }
    if (!device) throw new Error('webgpu unsupported: requestDevice returned null');
    if (typeof device.importExternalTexture !== 'function') {
      try { device.destroy(); } catch { /* noop */ }
      throw new Error('webgpu unsupported: device.importExternalTexture missing');
    }
    this.device = device;
    // Async-only diagnostics: event/callback census, never awaited/blocking.
    try {
      if (typeof device.addEventListener === 'function') {
        device.addEventListener('uncapturederror', () => { this.validationErrors++; });
      } else if (typeof device.pushErrorScope === 'function') {
        device.pushErrorScope('validation');
        device.popErrorScope().then((err) => { if (err) this.validationErrors++; }).catch(() => {});
      }
    } catch { /* diagnostic only */ }
    try {
      if (device.lost != null) {
        Promise.resolve(device.lost).then(
          (info) => { this.lostCount++; this.lostReason = String((info && info.reason) || 'lost'); },
          () => { this.lostCount++; this.lostReason = 'lost-rejected'; },
        ).catch(() => {});
      }
    } catch { /* diagnostic only */ }
    try {
      const mod = device.createShaderModule({ code: WGPU_LIVE_WGSL_VERT + WGPU_LIVE_WGSL_FRAG });
      this.pipeline = device.createRenderPipeline({
        layout: 'auto',
        vertex: {
          module: mod, entryPoint: 'vs',
          buffers: [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] }],
        },
        fragment: {
          module: mod, entryPoint: 'fs',
          targets: [{ format: WGPU_LIVE_FORMAT }],
        },
        primitive: { topology: 'triangle-list' },
      });
      this.bindLayout = this.pipeline.getBindGroupLayout(0);
      this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
      this.vbo = device.createBuffer({ size: 24, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(this.vbo, 0, new Float32Array([-1, -1, 3, -1, -1, 3]));
      for (let eye = 0; eye < 2; eye++) {
        this.targets[eye] = device.createTexture({
          size: [eyeW, eyeH, 1], format: WGPU_LIVE_FORMAT, sampleCount: 1,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        });
        this.views[eye] = this.targets[eye].createView();
      }
      // Warmup: one clear-only submit over both persistent targets (warms
      // device/queue/pipeline without any VideoFrame; no readback).
      const enc = device.createCommandEncoder();
      for (let eye = 0; eye < 2; eye++) {
        const pass = enc.beginRenderPass({
          colorAttachments: [{
            view: this.views[eye], loadOp: 'clear', storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
          }],
        });
        pass.end();
      }
      device.queue.submit([enc.finish()]);
    } catch (e) {
      try { device.destroy(); } catch { /* noop */ }
      this.device = null;
      throw new Error('webgpu unsupported: warm init failed: ' + ((e && e.message) || e));
    }
    this.initMs = now() - t0;
    this.ready = true;
  }

  // Synchronous hot path: import BOTH live eye frames and draw both with ONE
  // command encoder while both VideoFrames are alive (caller holds them).
  // Returns synchronous issue ms. Throws (never partial-claims): the caller
  // counts success ONLY on return. Never allocates pipelines/big textures,
  // never reads back, never copies, never waits on fences/work-done.
  submitPair(frameL, frameR) {
    if (this.destroyed) throw new Error('webgpu probe destroyed');
    if (!this.ready || !this.device) throw new Error('webgpu unsupported: probe not ready');
    if (!frameL || !frameR) throw new Error('webgpu submit: both eye frames required live');
    const now = () => ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now());
    const t0 = now();
    const device = this.device;
    let extL = null, extR = null;
    try {
      extL = device.importExternalTexture({ source: frameL });
    } catch (e) {
      throw new Error('webgpu submit: importExternalTexture(L) threw: ' + ((e && e.message) || e));
    }
    try {
      extR = device.importExternalTexture({ source: frameR });
    } catch (e) {
      throw new Error('webgpu submit: importExternalTexture(R) threw: ' + ((e && e.message) || e));
    }
    const exts = [extL, extR];
    const enc = device.createCommandEncoder();
    for (let eye = 0; eye < 2; eye++) {
      // Small per-pair bind groups only (external texture + persistent
      // sampler); no pipeline/texture/view/buffer alloc here.
      const bind = device.createBindGroup({
        layout: this.bindLayout,
        entries: [
          { binding: 0, resource: exts[eye] },
          { binding: 1, resource: this.sampler },
        ],
      });
      const pass = enc.beginRenderPass({
        colorAttachments: [{
          view: this.views[eye], loadOp: 'clear', storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        }],
      });
      pass.setPipeline(this.pipeline);
      pass.setBindGroup(0, bind);
      pass.setVertexBuffer(0, this.vbo);
      pass.draw(3);
      pass.end();
    }
    device.queue.submit([enc.finish()]);
    this.submitted++;
    // Throttled async queue-health hook lives here (at most one
    // outstanding, never awaited); see maybeObserveHealth.
    if (this.submitted % 90 === 1) {
      try { this.maybeObserveHealth(); } catch { /* never gates path */ }
    }
    return now() - t0;
  }

  // Optional periodic queue-health observation: at most one outstanding
  // onSubmittedWorkDone at any time; async callback only, never awaited by
  // the upload path (fire-and-forget census).
  maybeObserveHealth() {
    if (this.healthPending || !this.device) return;
    const q = this.device.queue;
    if (!q || typeof q.onSubmittedWorkDone !== 'function') return;
    this.healthPending = true;
    try {
      q.onSubmittedWorkDone().then(
        () => { this.healthPending = false; this.healthN++; },
        () => { this.healthPending = false; },
      ).catch(() => { this.healthPending = false; });
    } catch {
      this.healthPending = false;
    }
  }

  // Owner-lifecycle teardown: destroy the device so later generations never
  // submit with a stale device. Idempotent; safe to call when never ready.
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.ready = false;
    try { if (this.vbo) this.vbo.destroy(); } catch { /* noop */ }
    this.vbo = null;
    for (let eye = 0; eye < 2; eye++) {
      try { if (this.targets[eye]) this.targets[eye].destroy(); } catch { /* noop */ }
      this.targets[eye] = null;
      this.views[eye] = null;
    }
    this.pipeline = null;
    this.bindLayout = null;
    this.sampler = null;
    try { if (this.device) this.device.destroy(); } catch { /* noop */ }
    this.device = null;
    this.adapter = null;
    this.healthPending = false;
  }
}
