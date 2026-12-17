// delivery-phase.test.mjs — deterministic DeliveryPhase tests: a synthetic
// pre-upload stream (frames every <=11 ms, stalls are >60 ms jumps) with
// periodic stall ends, jitter, skips, a spurious gap, an early outlier,
// false gaps, healthy cadence, expiry and backwards-clock reset.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DeliveryPhase } from '../web/delivery-phase.mjs';

function feeder(startMs = 10_000) {
  const d = new DeliveryPhase();
  let t = startMs;
  d.observe(t);
  const api = {
    d,
    get now() { return t; },
    run(ms) {
      let remain = ms;
      while (remain > 0) {
        const step = Math.min(11, remain);
        t += step;
        d.observe(t);
        remain -= step;
      }
      return t;
    },
    stall(ms = 120) { t += ms; d.observe(t); return t; },
    cycle(periodMs = 524, stallMs = 120) {
      api.run(periodMs - stallMs);
      return api.stall(stallMs);
    },
  };
  return api;
}

function lockPeriod(f, periodMs = 524) {
  f.stall();
  f.cycle(periodMs);
  return f.cycle(periodMs);
}

function approx(actual, expected, tol = 15) {
  assert.ok(Number.isFinite(actual), `expected finite, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= tol, `${actual} not within ${tol} of ${expected}`);
}

test('starts unlocked; healthy continuous cadence and 60 ms gaps never lock', () => {
  const f = feeder();
  assert.equal(f.d.until(f.now), Infinity);
  f.run(3000);
  assert.equal(f.d.until(f.now), Infinity);
  f.stall(60); // boundary: not >60, so not a gap-end event
  f.run(404); f.stall(60); f.run(404); f.stall(55);
  assert.equal(f.d.until(f.now), Infinity);
  f.run(3000);
  assert.equal(f.d.until(f.now), Infinity);
});

test('requires >=3 coherent gap ends before locking, then predicts cyclically', () => {
  const f = feeder();
  const e1 = f.stall();
  assert.equal(f.d.until(e1), Infinity);
  const e2 = f.cycle();
  assert.equal(f.d.until(e2), Infinity);
  const e3 = f.cycle();
  approx(f.d.until(e3), 0, 1);
  approx(f.d.until(e3 + 100), 424);
  approx(f.d.until(e3 + 262), 262);
  approx(f.d.until(e3 + 524), 0, 1);
  approx(f.d.until(e3 - 100), 100);
  for (const probe of [e3 + 1, e3 + 200, e3 + 523, e3 + 700]) {
    const v = f.d.until(probe);
    assert.ok(v >= 0 && v <= 524, `until in 0..period, got ${v}`);
  }
});

test('period is learned from observed intervals, not hardcoded to 524', () => {
  for (const periodMs of [500, 548]) {
    const f = feeder();
    const e3 = lockPeriod(f, periodMs);
    approx(f.d.until(e3 + periodMs - 37), 37);
    approx(f.d.until(e3 + 40), periodMs - 40);
  }
});

test('tracks ±6 ms jittered ends', () => {
  const f = feeder();
  const jitters = [6, -6, 3, -3, 6, -6];
  f.stall();
  let last = f.now;
  for (let i = 1; i < jitters.length; i++) {
    const delta = 524 + (jitters[i] - jitters[i - 1]);
    f.run(delta - 120);
    last = f.stall();
    if (i === 2) approx(f.d.until(last + 524 - 40), 40);
  }
  approx(f.d.until(last + 524 - 40), 40);
  approx(f.d.until(last + 60), 464);
});

test('one skipped cycle while locked stays locked and on phase', () => {
  const f = feeder();
  const last = lockPeriod(f);
  f.run(404 + 524); // skip the stall that would end at last+524
  approx(f.d.until(f.now), 120);
  const e = f.stall(); // ends at last+1048
  assert.equal(e, last + 1048);
  approx(f.d.until(e + 524 - 30), 30);
});

test('one spurious gap while locked does not shift the phase', () => {
  const f = feeder();
  const last = lockPeriod(f);
  f.run(80);
  const spurious = f.stall(); // last+200
  approx(f.d.until(spurious), 324);
  f.run(524 - 120 - 200);
  const e = f.stall(); // last+524
  approx(f.d.until(e + 524 - 25), 25);
});

test('two coherent ends plus a spurious gap still do not lock', () => {
  const f = feeder();
  f.stall();
  f.cycle();
  f.run(80);
  const spurious = f.stall();
  assert.equal(f.d.until(spurious), Infinity);
  f.run(524 - 120 - 200);
  const e3 = f.stall();
  approx(f.d.until(e3 + 524 - 40), 40);
});

test('early outlier (-50 ms) while locked is rejected; lock and phase retained', () => {
  const f = feeder();
  const last = lockPeriod(f);
  f.run(404 - 50);
  const outlier = f.stall(); // last+474
  approx(f.d.until(outlier), 50);
  f.run(524 + 50 - 120);
  const e = f.stall(); // last+1048
  approx(f.d.until(e + 524 - 10), 10);
});

test('early outlier before lock does not lock onto it; locks on 3 true ends', () => {
  const f = feeder();
  f.stall(); // 50 ms early relative to the true grid below
  f.run(454);
  const t1 = f.stall();
  assert.equal(f.d.until(t1), Infinity);
  f.run(404);
  const t2 = f.stall();
  assert.equal(f.d.until(t2), Infinity);
  f.run(404);
  const t3 = f.stall();
  approx(f.d.until(t3 + 524 - 40), 40);
});

test('false / irregular gaps alone never lock', () => {
  const f = feeder();
  f.stall(200);
  f.run(480); f.stall(200); // interval 680
  assert.equal(f.d.until(f.now), Infinity);
  f.run(620); f.stall(320); // interval 940
  assert.equal(f.d.until(f.now), Infinity);
  f.run(320); f.stall(150); // interval 470
  assert.equal(f.d.until(f.now), Infinity);
  f.run(2000);
  assert.equal(f.d.until(f.now), Infinity);
});

test('expires just after 1.2 s without a valid end, then can relock', () => {
  const f = feeder();
  const last = lockPeriod(f);
  assert.ok(Number.isFinite(f.d.until(last + 1150)));
  f.run(1201); // healthy frames past expiry
  assert.equal(f.d.until(f.now), Infinity);
  assert.equal(f.d.until(last + 1300), Infinity);
  f.stall();
  f.cycle();
  assert.equal(f.d.until(f.now), Infinity); // only 2 coherent ends
  const e3 = f.cycle();
  approx(f.d.until(e3 + 524 - 40), 40);
});

test('backwards observe resets and relearns; non-finite input is ignored', () => {
  const f = feeder();
  lockPeriod(f);
  f.d.observe(NaN);
  f.d.observe(Infinity);
  assert.ok(Number.isFinite(f.d.until(f.now)));
  f.d.observe(f.now - 5000); // clock went backwards
  assert.equal(f.d.until(f.now), Infinity);
  f.d.observe(20_000);
  f.d.observe(20_524);
  assert.equal(f.d.until(20_524), Infinity);
  f.d.observe(21_048);
  approx(f.d.until(21_048 + 500), 24);
});

test('reset() clears the lock', () => {
  const f = feeder();
  lockPeriod(f);
  f.d.reset();
  assert.equal(f.d.until(f.now), Infinity);
  assert.equal(f.d.until(NaN), Infinity);
});

test('until is Infinity for invalid probes while unlocked or locked', () => {
  const f = feeder();
  lockPeriod(f);
  assert.equal(f.d.until(NaN), Infinity);
  assert.equal(f.d.until(Infinity), Infinity);
  assert.ok(Number.isFinite(f.d.until(f.now)));
});
