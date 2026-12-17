// Still-burst drain gate (pure, node-testable): a short burst of fresh
// pre-uploaded stereo pairs may be preserved and drained in order (the
// caller still shifts one entry per RAF) when the view is nearly
// stationary. Unlike shouldKeepQueuedPair in q72-viewer.mjs there
// is deliberately no bound on sampleMs gaps: after a network outage the
// surviving samples can be far apart, yet all still describe the same
// still view. Freshness is bounded only by the OLDEST entry (sample age
// and queue wait); stationarity is checked for EVERY entry against the
// current poses. No allocations, no mutation of the queue.

const MAX_ENTRIES = 6;
const MAX_OLDEST_SAMPLE_AGE_MS = 200;
const MAX_OLDEST_WAIT_MS = 67;
const MAX_TRANSLATION_M = 0.001; // 1 mm, Euclidean over indices 12..14
const MAX_ROTATION_COMPONENT_DELTA = 0.002; // max abs delta over the 3x3
// Absorbs double rounding at the exact decimal boundaries only.
const BOUNDARY_EPS = 1e-12;

// Column-major world C2W (q72-wire/q72-reproject layout): rotation columns
// at indices 0..2, 4..6, 8..10; translation at 12..14. Both poses must be
// present, exactly 16 elements, and fully finite.
export function poseStill(cap, cur) {
  if (!cap || !cur || cap.length !== 16 || cur.length !== 16) return false;
  for (let i = 0; i < 16; i++) {
    if (!Number.isFinite(cap[i]) || !Number.isFinite(cur[i])) return false;
  }
  const rotLimit = MAX_ROTATION_COMPONENT_DELTA + BOUNDARY_EPS;
  if (Math.abs(cap[0] - cur[0]) > rotLimit) return false;
  if (Math.abs(cap[1] - cur[1]) > rotLimit) return false;
  if (Math.abs(cap[2] - cur[2]) > rotLimit) return false;
  if (Math.abs(cap[4] - cur[4]) > rotLimit) return false;
  if (Math.abs(cap[5] - cur[5]) > rotLimit) return false;
  if (Math.abs(cap[6] - cur[6]) > rotLimit) return false;
  if (Math.abs(cap[8] - cur[8]) > rotLimit) return false;
  if (Math.abs(cap[9] - cur[9]) > rotLimit) return false;
  if (Math.abs(cap[10] - cur[10]) > rotLimit) return false;
  const dx = cap[12] - cur[12];
  const dy = cap[13] - cur[13];
  const dz = cap[14] - cur[14];
  return Math.sqrt(dx * dx + dy * dy + dz * dz) <= MAX_TRANSLATION_M + BOUNDARY_EPS;
}

export function canDrainStillBurst(queue, now, slots, currentLeft, currentRight, pacing = false) {
  if (!queue || !Number.isFinite(now)) return false;
  const len = queue.length;
  if (!Number.isInteger(len) || len < (pacing ? 1 : 2) || len > MAX_ENTRIES) return false;
  if (!Number.isInteger(slots) || len >= slots) return false;

  let epoch = 0;
  let prevPoseSeq = 0;
  let prevSampleMs = 0;
  let prevQueuedAtMs = 0;
  let oldestSampleMs = 0;
  let oldestQueuedAtMs = 0;

  for (let i = 0; i < len; i++) {
    const e = queue[i];
    if (!e) return false;
    const slot = e.preUploadedSlot;
    if (!Number.isInteger(slot) || slot < 0 || slot >= slots) return false;
    for (let j = 0; j < i; j++) {
      if (queue[j].preUploadedSlot === slot) return false;
    }
    if (!Number.isInteger(e.epoch)) return false;
    if (i === 0) epoch = e.epoch;
    else if (e.epoch !== epoch) return false;
    if (!Number.isInteger(e.poseSeq)) return false;
    if (i > 0 && !(e.poseSeq > prevPoseSeq)) return false;
    const sampleMs = e.sampleMs;
    const queuedAtMs = e.queuedAtMs;
    if (!Number.isFinite(sampleMs) || !Number.isFinite(queuedAtMs)) return false;
    if (!(sampleMs > 0 && sampleMs <= queuedAtMs && queuedAtMs <= now)) return false;
    if (i > 0 && (sampleMs < prevSampleMs || queuedAtMs < prevQueuedAtMs)) return false;
    if (!poseStill(e.capC2W_L, currentLeft) || !poseStill(e.capC2W_R, currentRight)) return false;
    if (i === 0) {
      oldestSampleMs = sampleMs;
      oldestQueuedAtMs = queuedAtMs;
    }
    prevPoseSeq = e.poseSeq;
    prevSampleMs = sampleMs;
    prevQueuedAtMs = queuedAtMs;
  }
  return now - oldestSampleMs <= MAX_OLDEST_SAMPLE_AGE_MS &&
    now - oldestQueuedAtMs <= (pacing ? 100 : MAX_OLDEST_WAIT_MS);
}
