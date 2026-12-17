import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUDIO_CODEC,
  AUDIO_FLAG,
  encodeQ72A,
  encodeMuLawFromFloat32,
  PlayoutRing,
} from '../web/q72-audio.mjs';

const PULL = 128; // worklet quantum
const PUSH = 480; // 10 ms host packet

function mkBuf(n, seed = 0) {
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = Math.sin(seed + i * 0.05) * 0.4;
  return a;
}

function prime(ring, cap = 40) {
  for (let i = 0; i < cap && !ring.started; i++) {
    const s = mkBuf(PUSH, i);
    ring.push(s, s);
  }
  assert.equal(ring.started, true, 'ring should start after priming');
}

// Pull with no feed until the underrun counter increments once.
function drainToUnderrun(ring, maxPulls = 500) {
  const before = ring.underruns;
  const outL = new Float32Array(PULL);
  const outR = new Float32Array(PULL);
  for (let i = 0; i < maxPulls; i++) {
    ring.pull(outL, outR);
    if (ring.underruns > before) return i + 1;
  }
  throw new Error('drain did not underrun');
}

// Balanced clean feed: 15 pulls consume 1920 samples, 4 pushes supply 1920.
function cleanPulls(ring, pulls) {
  const outL = new Float32Array(PULL);
  const outR = new Float32Array(PULL);
  let sincePush = 0;
  for (let i = 0; i < pulls; i++) {
    ring.pull(outL, outR);
    assert.equal(ring.underruns, cleanPulls.base, 'clean feed must not underrun');
    if (++sincePush >= 15) {
      sincePush = 0;
      for (let p = 0; p < 4; p++) {
        const s = mkBuf(PUSH, i + p);
        ring.push(s, s);
      }
    }
  }
}

test('defaults preserve 45 ms clean-session latency and 40/110/180 ms tiers', () => {
  const ring = new PlayoutRing(48000);
  assert.equal(ring.targetFill, 2160);
  assert.equal(ring.minTarget, 1920);
  assert.equal(ring.maxTarget, 5280);
  assert.equal(ring.extMax, 8640);
  assert.equal(ring.sustainCount, 0);
  assert.equal(ring.pullsSinceUnderrun, 0);
});

test('clean 5 s session keeps 45 ms target with zero underruns', () => {
  const ring = new PlayoutRing(48000);
  prime(ring);
  cleanPulls.base = ring.underruns;
  cleanPulls(ring, 1875); // ~5 s
  assert.equal(ring.underruns, 0);
  assert.equal(ring.targetFill, 2160);
  const bufMs = (ring.avail / 48000) * 1000;
  assert.ok(bufMs >= 20 && bufMs <= 75, `steady buffer near 45 ms, got ${bufMs.toFixed(1)} ms`);
});

test('isolated underruns (long clean gaps) never exceed the 110 ms base cap', () => {
  const ring = new PlayoutRing(48000);
  for (let k = 0; k < 10; k++) {
    prime(ring);
    // Emulate >5 s of clean audio since the previous underrun.
    ring.cleanTicks = 3000;
    ring.pullsSinceUnderrun = 3000;
    ring.sustainCount = 0;
    drainToUnderrun(ring);
    assert.ok(
      ring.targetFill <= ring.maxTarget,
      `isolated underrun ${k}: target ${ring.targetFill} must stay <= 5280`,
    );
  }
  assert.equal(ring.targetFill, 5280);
});

test('sustained short-gap underruns extend toward 180 ms and cap there', () => {
  const ring = new PlayoutRing(48000);
  const outL = new Float32Array(PULL);
  const outR = new Float32Array(PULL);
  let extended = false;
  for (let k = 0; k < 30; k++) {
    prime(ring);
    // Only ~2 clean pulls (~5 ms) between stalls: a sustained burst regime.
    ring.pull(outL, outR);
    ring.pull(outL, outR);
    drainToUnderrun(ring);
    assert.ok(ring.targetFill <= 8640, `target must never exceed 180 ms, got ${ring.targetFill}`);
    if (ring.targetFill > 5280) extended = true;
  }
  assert.ok(extended, 'sustained underruns should push target past the 110 ms base cap');
  assert.equal(ring.targetFill, 8640);
  // Extra sustained stalls stay pinned at the cap.
  for (let k = 0; k < 5; k++) {
    prime(ring);
    ring.pull(outL, outL);
    drainToUnderrun(ring);
  }
  assert.equal(ring.targetFill, 8640);
});

test('extended buffer absorbs a 150 ms stall that would underrun the base cap', () => {
  // Extended ring driven to >=160 ms.
  const ext = new PlayoutRing(48000);
  const outL = new Float32Array(PULL);
  const outR = new Float32Array(PULL);
  for (let k = 0; k < 30 && ext.targetFill < 7680; k++) {
    prime(ext);
    ext.pull(outL, outR);
    ext.pull(outL, outR);
    drainToUnderrun(ext);
  }
  assert.ok(ext.targetFill >= 7680, `expected extended target, got ${ext.targetFill}`);
  prime(ext);
  // Top up slightly so the stall math has margin for PLL pull.
  for (let i = 0; i < 3; i++) {
    const s = mkBuf(PUSH, i);
    ext.push(s, s);
  }
  const before = ext.underruns;
  for (let i = 0; i < 56; i++) ext.pull(outL, outR); // 56*128 = 7168 samples ≈ 149 ms
  assert.equal(ext.underruns, before, 'extended buffer should ride through a 150 ms stall');

  // Base-cap ring primed to its max cannot survive the same stall.
  const base = new PlayoutRing(48000);
  base.targetFill = base.maxTarget;
  prime(base);
  const bBefore = base.underruns;
  for (let i = 0; i < 56; i++) base.pull(outL, outR);
  assert.ok(base.underruns > bBefore, '110 ms buffer should underrun on a 150 ms stall');
});

test('extended target decays quickly to 110 ms, then slowly toward the floor', () => {
  const ring = new PlayoutRing(48000);
  ring.targetFill = 8640;
  prime(ring);
  cleanPulls.base = ring.underruns;
  cleanPulls(ring, 3750); // ~10 s clean
  assert.equal(ring.targetFill, 8160, 'extended tier should decay -480 per 10 s');
  cleanPulls.base = ring.underruns;
  for (let i = 0; i < 6; i++) cleanPulls(ring, 3750);
  assert.equal(ring.targetFill, 5280, 'extended tier should settle back at the 110 ms base cap');
  cleanPulls.base = ring.underruns;
  cleanPulls(ring, 3750);
  assert.equal(ring.targetFill, 5160, 'base tier should decay slowly (-120 per 10 s)');
});

test('long quiet decay wrap then isolated stutter does not extend target', () => {
  const ring = new PlayoutRing(48000);
  ring.targetFill = 8640;
  ring.sustainCount = 1;
  prime(ring);
  cleanPulls.base = ring.underruns;
  // >21 s clean: wraps the 3750-pull decay counter twice (8640 -> 8160 -> 7680).
  cleanPulls(ring, 8000);
  assert.equal(ring.targetFill, 7680, `expected decay to 7680 after wrap, got ${ring.targetFill}`);
  assert.ok(
    ring.pullsSinceUnderrun >= 8000,
    `saturating gap must survive decay wraps, got ${ring.pullsSinceUnderrun}`,
  );
  const before = ring.targetFill;
  drainToUnderrun(ring);
  assert.equal(ring.sustainCount, 0, 'long gap must reset sustainCount');
  assert.equal(ring.targetFill, before, `isolated stutter must not extend target past ${before}`);
  assert.ok(ring.targetFill <= 8640, 'target must never exceed 180 ms');
});

test('anti-bloat trims stay bounded with and without extension; codec/packets unchanged', () => {
  const ring = new PlayoutRing(48000);
  prime(ring);
  for (let p = 0; p < 20; p++) {
    const s = mkBuf(PUSH, p);
    ring.push(s, s);
  }
  assert.ok(ring.trims >= 1);
  assert.equal(ring.overruns, 0);
  assert.ok((ring.avail / 48000) * 1000 <= 180, 'base burst latency bounded <= 180 ms');

  const ext = new PlayoutRing(48000);
  ext.targetFill = 8640;
  prime(ext);
  for (let p = 0; p < 8; p++) {
    const s = mkBuf(PUSH, 100 + p);
    ext.push(s, s);
  }
  assert.equal(ext.overruns, 0);
  assert.ok(ext.avail <= 11040, `extended burst avail bounded by trim threshold, got ${ext.avail}`);

  // No codec or packet-size change: 480-frame stereo mu-law is still 976 B, under MTU.
  const f32 = new Float32Array(960);
  for (let i = 0; i < f32.length; i++) f32[i] = Math.sin(i * 0.1) * 0.3;
  const pkt = encodeQ72A({
    seq: 1,
    rtpTs: 0,
    codec: AUDIO_CODEC.MULAW,
    flags: AUDIO_FLAG.STEREO,
    samplesPerCh: 480,
    payload: encodeMuLawFromFloat32(f32),
  });
  assert.equal(pkt.length, 976);
  assert.ok(pkt.length <= 1172);
});

test('worklet source carries the same sustained-extension policy', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(path.join(here, '..', 'web', 'q72-audio.mjs'), 'utf8');
  for (const needle of [
    'this.extMax = 8640',
    'this.sustainWindow = 1875',
    'this.sustainCount',
    'this.pullsSinceUnderrun',
    '_onUnderrun()',
    'this.targetFill = Math.min(this.extMax, this.targetFill + 480)',
  ]) {
    assert.ok(src.includes(needle), `worklet source should contain: ${needle}`);
  }
  const hits = src.match(/_onUnderrun\(\) \{/g) || [];
  assert.equal(hits.length, 2, 'both pure PlayoutRing and worklet should define _onUnderrun');
});
