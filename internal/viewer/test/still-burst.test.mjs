// still-burst.test.mjs — canDrainStillBurst: 2..6 fresh pre-uploaded
// stereo entries at a nearly stationary view may drain in order even
// when sampleMs gaps are large (network outage). Pure logic only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canDrainStillBurst } from '../web/still-burst.mjs';

const NOW = 10_000;
const SAMPLES = [9820, 9880, 9940, 9995];
const QUEUED = [9960, 9970, 9980, 9995];

function identityPose() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function entry(i, over = {}) {
  return {
    preUploadedSlot: i + 1,
    epoch: 7,
    poseSeq: 100 + i,
    sampleMs: SAMPLES[i] ?? 9995,
    queuedAtMs: QUEUED[i] ?? 9995,
    capC2W_L: identityPose(),
    capC2W_R: identityPose(),
    ...over,
  };
}

function burst(n = 3, mutate) {
  const q = Array.from({ length: n }, (_, i) => entry(i));
  if (mutate) mutate(q);
  return q;
}

const cur = () => identityPose();
const can = (q, slots = 5, now = NOW, cl = cur(), cr = cur()) =>
  canDrainStillBurst(q, now, slots, cl, cr);

test('accepts 2..6 entries when queue.length < slots (slots = len+1 is enough)', () => {
  assert.equal(can(burst(2), 3), true);
  assert.equal(can(burst(3), 4), true);
  assert.equal(can(burst(4), 5), true);
  assert.equal(can(burst(4), 8), true);
  assert.equal(can(burst(6), 7), true);
});

test('rejects lengths outside 2..6 and queue.length >= slots', () => {
  assert.equal(can(burst(0), 5), false);
  assert.equal(can(burst(1), 5), false);
  assert.equal(can(burst(7), 10), false);
  assert.equal(can(burst(2), 2), false);
  assert.equal(can(burst(3), 3), false);
  assert.equal(can(burst(4), 4), false, '4 entries require slots >= 5');
  assert.equal(can(null), false);
  assert.equal(can(undefined), false);
});

test('slots must be an integer', () => {
  for (const slots of [2.5, NaN, Infinity, '5', null, undefined]) {
    assert.equal(canDrainStillBurst(burst(2), NOW, slots, cur(), cur()), false, `slots=${slots}`);
  }
});

test('large sampleMs gaps are allowed (no gap/span bound)', () => {
  const q = burst(2, (entries) => {
    entries[0].sampleMs = 9850; // oldest age 150 ms
    entries[0].queuedAtMs = 9960; // oldest wait 40 ms
    entries[1].sampleMs = 9990; // 140 ms gap (outage), age 10 ms
    entries[1].queuedAtMs = 9995;
  });
  assert.equal(can(q), true);
});

test('slot order in the queue does not matter, but slots must be valid and distinct', () => {
  assert.equal(can(burst(3, (q) => {
    q[0].preUploadedSlot = 3; q[1].preUploadedSlot = 1; q[2].preUploadedSlot = 2;
  })), true);
  assert.equal(can(burst(3, (q) => { q[2].preUploadedSlot = q[0].preUploadedSlot; })), false, 'duplicate');
  assert.equal(can(burst(2, (q) => { q[0].preUploadedSlot = 5; })), false, 'slot == slots');
  assert.equal(can(burst(2, (q) => { q[0].preUploadedSlot = -1; })), false, 'negative');
  assert.equal(can(burst(2, (q) => { q[0].preUploadedSlot = 1.5; })), false, 'non-integer');
  assert.equal(can(burst(2, (q) => { q[0].preUploadedSlot = '1'; })), false, 'string');
  assert.equal(can(burst(2, (q) => { delete q[1].preUploadedSlot; })), false, 'missing');
});

test('epoch must be one shared integer', () => {
  assert.equal(can(burst(3, (q) => { q[1].epoch = 8; })), false, 'mismatch');
  assert.equal(can(burst(2, (q) => { q[0].epoch = 7.5; })), false, 'non-integer');
  assert.equal(can(burst(2, (q) => { q[1].epoch = '7'; })), false, 'string');
  assert.equal(can(burst(2, (q) => { q[0].epoch = NaN; })), false, 'NaN');
});

test('poseSeq must be strictly increasing integers (large jumps allowed)', () => {
  assert.equal(can(burst(3, (q) => { q[1].poseSeq = 9999; q[2].poseSeq = 10000; })), true);
  assert.equal(can(burst(2, (q) => { q[1].poseSeq = q[0].poseSeq; })), false, 'equal');
  assert.equal(can(burst(2, (q) => { q[1].poseSeq = q[0].poseSeq - 1; })), false, 'decreasing');
  assert.equal(can(burst(2, (q) => { q[1].poseSeq = 100.5; })), false, 'non-integer');
  assert.equal(can(burst(2, (q) => { delete q[0].poseSeq; })), false, 'missing');
});

test('timestamps: finite, 0 < sampleMs <= queuedAtMs <= now, nondecreasing across entries', () => {
  assert.equal(can(burst(2, (q) => { q[0].sampleMs = 0; })), false, 'sampleMs 0');
  assert.equal(can(burst(2, (q) => { q[0].sampleMs = q[0].queuedAtMs + 1; })), false, 'sample after queue');
  assert.equal(can(burst(2, (q) => { q[1].queuedAtMs = NOW + 1; })), false, 'queued after now');
  for (const bad of [NaN, Infinity, -Infinity, '9820', undefined]) {
    assert.equal(can(burst(2, (q) => { q[0].sampleMs = bad; })), false, `sampleMs=${bad}`);
    assert.equal(can(burst(2, (q) => { q[0].queuedAtMs = bad; })), false, `queuedAtMs=${bad}`);
  }
  assert.equal(can(burst(2, (q) => { q[1].sampleMs = q[0].sampleMs - 1; })), false, 'sampleMs decreases');
  assert.equal(can(burst(2, (q) => { q[1].queuedAtMs = q[0].queuedAtMs - 1; })), false, 'queuedAtMs decreases');
  assert.equal(can(burst(2), 5, NaN), false, 'now NaN');
  assert.equal(can(burst(2), 5, Infinity), false, 'now Infinity');
});

test('equal timestamps across entries are allowed (nondecreasing, not strict)', () => {
  const q = burst(2, (entries) => {
    entries[1].sampleMs = entries[0].sampleMs;
    entries[1].queuedAtMs = entries[0].queuedAtMs;
  });
  assert.equal(can(q), true);
});

test('oldest sample age boundary: 200 ms passes, 201 ms fails', () => {
  assert.equal(can(burst(2, (q) => { q[0].sampleMs = NOW - 200; })), true);
  assert.equal(can(burst(2, (q) => { q[0].sampleMs = NOW - 201; })), false);
});

test('oldest wait boundary: 67 ms passes, 68 ms fails', () => {
  assert.equal(can(burst(2, (q) => { q[0].queuedAtMs = NOW - 67; })), true);
  assert.equal(can(burst(2, (q) => { q[0].queuedAtMs = NOW - 68; })), false);
});

test('translation: Euclidean distance to current pose within 1 mm, both eyes, every entry', () => {
  // Exactly 1 mm on one axis (each sign, each eye).
  for (const idx of [12, 13, 14]) {
    for (const sign of [1, -1]) {
      assert.equal(can(burst(2, (q) => { q[0].capC2W_L[idx] += sign * 0.001; })), true, `L idx${idx} ${sign}mm`);
      assert.equal(can(burst(2, (q) => { q[1].capC2W_R[idx] += sign * 0.001; })), true, `R idx${idx} ${sign}mm`);
    }
  }
  // 0.6/0.8 mm components combine to exactly 1 mm; adding z pushes over.
  assert.equal(can(burst(3, (q) => {
    q[2].capC2W_L[12] = 0.0006; q[2].capC2W_L[13] = 0.0008;
  })), true, 'combined 1 mm on last entry');
  assert.equal(can(burst(2, (q) => {
    q[0].capC2W_L[12] = 0.0006; q[0].capC2W_L[13] = 0.0008; q[0].capC2W_L[14] = 0.0001;
  })), false, 'combined over 1 mm');
  assert.equal(can(burst(2, (q) => { q[0].capC2W_R[12] += 0.0011; })), false, '1.1 mm');
});

test('rotation: max abs component delta 0.002 across all nine 3x3 indices, both eyes', () => {
  for (const idx of [0, 1, 2, 4, 5, 6, 8, 9, 10]) {
    assert.equal(can(burst(2, (q) => { q[1].capC2W_R[idx] += 0.002; })), true, `idx${idx} at limit`);
    assert.equal(can(burst(2, (q) => { q[0].capC2W_L[idx] += 0.0021; })), false, `idx${idx} over limit`);
    assert.equal(can(burst(2, (q) => { q[0].capC2W_L[idx] -= 0.002; })), true, `idx${idx} at -limit`);
  }
});

test('only the 3x3 rotation and translation are compared (bottom row ignored)', () => {
  const q = burst(2, (entries) => {
    entries[0].capC2W_L[3] = 0.5;
    entries[0].capC2W_R[15] = 9;
    entries[1].capC2W_L[11] = -3;
  });
  assert.equal(can(q), true);
});

test('missing poses and non-16-element poses are rejected', () => {
  assert.equal(can(burst(2, (q) => { q[0].capC2W_L = null; })), false, 'cap L null');
  assert.equal(can(burst(2, (q) => { q[1].capC2W_R = undefined; })), false, 'cap R missing');
  assert.equal(can(burst(2), 5, NOW, null), false, 'current L null');
  assert.equal(canDrainStillBurst(burst(2), NOW, 5, cur(), undefined), false, 'current R missing');
  assert.equal(can(burst(2, (q) => { q[0].capC2W_L = q[0].capC2W_L.slice(0, 15); })), false, 'cap 15');
  assert.equal(can(burst(2, (q) => { q[0].capC2W_R.push(0); })), false, 'cap 17');
  assert.equal(can(burst(2), 5, NOW, cur().slice(0, 15)), false, 'current 15');
  const long = cur(); long.push(1);
  assert.equal(can(burst(2), 5, NOW, cur(), long), false, 'current 17');
});

test('nonfinite pose elements are rejected anywhere in either matrix', () => {
  assert.equal(can(burst(2, (q) => { q[0].capC2W_L[0] = NaN; })), false, 'cap rotation NaN');
  assert.equal(can(burst(2, (q) => { q[1].capC2W_R[12] = Infinity; })), false, 'cap translation Infinity');
  assert.equal(can(burst(2, (q) => { q[0].capC2W_L[15] = NaN; })), false, 'cap bottom-row NaN');
  assert.equal(can(burst(2, (q) => { q[0].capC2W_L[5] = '0'; })), false, 'cap string element');
  const badCurrent = cur(); badCurrent[6] = -Infinity;
  assert.equal(can(burst(2), 5, NOW, badCurrent), false, 'current NaN');
});

test('null entries are rejected', () => {
  assert.equal(can(burst(2, (q) => { q[1] = null; })), false);
  assert.equal(can([burst(1)[0], undefined]), false);
});

test('pure: frozen queue, entries and poses are accepted and not mutated', () => {
  const q = burst(3);
  for (const e of q) {
    Object.freeze(e.capC2W_L);
    Object.freeze(e.capC2W_R);
    Object.freeze(e);
  }
  Object.freeze(q);
  const cl = Object.freeze(cur());
  const cr = Object.freeze(cur());
  assert.equal(canDrainStillBurst(q, NOW, 5, cl, cr), true);
});
