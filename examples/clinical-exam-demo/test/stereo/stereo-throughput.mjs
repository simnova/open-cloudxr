// Batched GPU-throughput collector for the fixed clinical stereo workload
// (companion to stereo-throughput.html; inject any renderPair to reuse).
// No rAF pacing, no timer-query waits: each batch renders N stereo pairs
// back-to-back, then ONE readPixels retires the batch, so batch wall time
// is CPU+GPU combined throughput. Requires renderer.info.autoReset=false
// with info reset once per pair (calls then sum both eyes).

import { summarize } from "./stats.mjs";

export const PAIRS_PER_BATCH = 8;
export const WARMUP_BATCHES = 3;
export const MEASURED_BATCHES = 15;
export const RT_WIDTH = 3584;
export const RT_HEIGHT = 1792;
export const RT_SAMPLES = 4;

export function pairsPerSecond(pairs, ms) {
  return Number.isFinite(ms) && ms > 0 ? (pairs * 1000) / ms : null;
}

export function validateThroughputConfig(c = {}) {
  const errors = [];
  for (const [k, min] of [["pairsPerBatch", 1], ["warmupBatches", 0], ["measuredBatches", 1]]) {
    if (!Number.isInteger(c[k]) || c[k] < min) errors.push(`${k} must be an integer >= ${min}`);
  }
  if (Number.isInteger(c.pairsPerBatch) && c.pairsPerBatch > 64) errors.push("pairsPerBatch must be <= 64");
  return errors;
}

export function glActuals(gl) {
  const p = (name) => {
    try { return gl.getParameter(gl[name]); } catch { return null; }
  };
  let rendererStr = null;
  try {
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    rendererStr = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  } catch { rendererStr = null; }
  return {
    redBits: p("RED_BITS"), greenBits: p("GREEN_BITS"), blueBits: p("BLUE_BITS"), alphaBits: p("ALPHA_BITS"),
    depthBits: p("DEPTH_BITS"), stencilBits: p("STENCIL_BITS"), samples: p("SAMPLES"), sampleBuffers: p("SAMPLE_BUFFERS"),
    version: (() => { try { return gl.getParameter(gl.VERSION); } catch { return null; } })(),
    renderer: rendererStr,
  };
}

export async function collectThroughput(opts = {}) {
  const {
    renderPair, renderer, gl, target,
    pairsPerBatch = PAIRS_PER_BATCH,
    warmupBatches = WARMUP_BATCHES,
    measuredBatches = MEASURED_BATCHES,
    onProgress = null,
  } = opts;
  if (typeof renderPair !== "function") throw new Error("collectThroughput: renderPair required");
  if (!renderer || !gl || !target) throw new Error("collectThroughput: renderer, gl and target required");
  const cfgErrors = validateThroughputConfig({ pairsPerBatch, warmupBatches, measuredBatches });
  if (cfgErrors.length) throw new Error("invalid throughput config: " + cfgErrors.join("; "));
  if (target.width !== RT_WIDTH || target.height !== RT_HEIGHT || target.samples !== RT_SAMPLES) {
    throw new Error(`collectThroughput: target must be ${RT_WIDTH}x${RT_HEIGHT} samples=${RT_SAMPLES}`);
  }

  const batchMs = [], pairCalls = [], pairTris = [];
  const syncPixel = new Uint8Array(4);
  let pairIndex = 0, measuredPairs = 0;
  const batches = warmupBatches + measuredBatches;
  for (let b = 0; b < batches; b++) {
    const t0 = performance.now();
    for (let k = 0; k < pairsPerBatch; k++) {
      renderPair(pairIndex++);
      pairCalls.push(renderer.info.render.calls);
      pairTris.push(renderer.info.render.triangles);
    }
    // Sole GPU sync per batch: one readPixels blocks until all pairs retire.
    renderer.readRenderTargetPixels(target, 0, 0, 1, 1, syncPixel);
    const gerr=gl.getError(); if(gerr)throw Error("GL error "+gerr+" batch "+b);
    if (gl.isContextLost()) throw new Error("collectThroughput: WebGL context lost");
    const dt = performance.now() - t0;
    if (b >= warmupBatches) { batchMs.push(dt); measuredPairs += pairsPerBatch; }
    if (typeof onProgress === "function") { try { onProgress({ batch: b, batches }); } catch { /* best-effort */ } }
  }

  // Inspect resolved output after timing. A blank framebuffer or a single
  // duplicated viewport must not count as a successful stereo workload.
  const eyeWidth = target.width / 2;
  const strips = [0, 1].map(eye => {
    const pixels = new Uint8Array(eyeWidth * 4);
    renderer.readRenderTargetPixels(target, eye * eyeWidth, target.height / 2, eyeWidth, 1, pixels);
    return pixels;
  });
  const shades = strips.map(row => new Set(row.filter((_, i) => i % 4 === 1)).size);
  let different = 0;
  for (let i = 0; i < strips[0].length; i += 4) {
    if (Math.abs(strips[0][i+1] - strips[1][i+1]) > 2) different++;
  }
  if (gl.getError() !== gl.NO_ERROR || Math.min(...shades)<8 || different<10)
    throw Error("Empty or identical eye views");
  const totalSec = batchMs.reduce((a, b) => a + b, 0) / 1000;
  return {
    eyeCheck: { distinctGreenValues: shades, differentPixels: different },
    config: { pairsPerBatch, warmupBatches, measuredBatches },
    samples: { batchMs, pairCalls, pairTris },
    summary: {
      batchMs: summarize(batchMs),
      perPairMs: summarize(batchMs.map((ms) => ms / pairsPerBatch)),
      pairsPerSec: summarize(batchMs.map((ms) => pairsPerSecond(pairsPerBatch, ms))),
      drawCalls: summarize(pairCalls),
      triangles: summarize(pairTris),
    },
    throughput: {
      measuredPairs, measuredBatches: batchMs.length, secondsTotal: totalSec,
      pairsPerSecAvg: totalSec > 0 ? measuredPairs / totalSec : null,
    },
    renderer: {
      callsAvg: pairCalls.length ? pairCalls.reduce((a, b) => a + b, 0) / pairCalls.length : null,
      trianglesAvg: pairTris.length ? pairTris.reduce((a, b) => a + b, 0) / pairTris.length : null,
      geometries: renderer.info.memory.geometries,
      textures: renderer.info.memory.textures,
      programs: renderer.info.programs ? renderer.info.programs.length : null,
    },
    gl: {
      requestedSamples: RT_SAMPLES,
      target: { width: target.width, height: target.height, samples: target.samples, depthBuffer: !!target.depthBuffer },
    },
    gpu: { method: "batch wall incl. readPixels sync (CPU+GPU combined)", timerQuery: "not used by design" },
  };
}
