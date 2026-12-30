import test from 'node:test';
import assert from 'node:assert/strict';
import { StandingQueue } from '../web/standing-queue.mjs';

// Draws at 72 Hz for `seconds`, one pair arriving per draw, and returns the final depth.
function run(depthAt, seconds = 3) {
  const q = new StandingQueue();
  let skipped = 0;
  for (let i = 0; i < seconds * 72; i++) {
    const depth = Math.max(1, depthAt(i) - skipped);
    skipped += q.excess(depth, 1000 + (i * 1000) / 72);
  }
  return skipped;
}

test('pairs that no late delivery ever used are skipped once', () => {
  assert.equal(run(() => 4), 3);
  assert.equal(run(() => 2), 1);
});

test('a spare pair that late deliveries do use is kept', () => {
  assert.equal(run((i) => (i % 30 === 0 ? 1 : 2)), 0);
  assert.equal(run(() => 1), 0);
});

test('a short burst drains by itself', () => {
  assert.equal(run((i) => (i >= 40 && i < 50 ? 5 : 1)), 0);
});

test('a pause or reset forgets the old window', () => {
  const q = new StandingQueue();
  for (let t = 0; t < 450; t += 14) q.excess(4, t);
  assert.equal(q.excess(4, 5000), 0, 'nothing was drawn for seconds, so the queue is new');
  for (let t = 5000; t < 5450; t += 14) q.excess(4, t);
  q.reset();
  assert.equal(q.excess(4, 5510), 0);
});

test('never skips the last pair', () => {
  const q = new StandingQueue();
  for (let t = 0; t <= 490; t += 14) q.excess(6, t);
  assert.equal(q.excess(2, 510), 1);
});

test('?displayHz picks only a rate the headset offers', async () => {
  const { displayHz } = await import('../web/q72-viewer.mjs');
  const rates = new Float32Array([72, 80, 90, 120]);
  assert.equal(displayHz('?displayHz=72', rates), 72);
  for (const q of ['', '?displayHz=75', '?displayHz=x', '?displayHz=-72']) assert.equal(displayHz(q, rates), 90, q);
  assert.equal(displayHz('?displayHz=72', undefined), 90);
});
