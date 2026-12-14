// watchdog_reconnect.test.mjs — Phase 3 (Track 3): pure watchdog policy for the
// bulletproof viewer auto-reconnect. Locks down takeover detection, the
// deterministic backoff curve, and the 2-strike 2.5 s ingress freeze decision.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isReplacedClose,
  nextReconnectDelayMs,
  evalFreezeWatchdog,
} from '../web/q72-viewer.mjs';

test('isReplacedClose: close code 1 is a session takeover', () => {
  assert.equal(isReplacedClose({ closeCode: 1, reason: '' }), true);
  assert.equal(isReplacedClose({ closeCode: 1, reason: 'anything' }), true);
});

test('isReplacedClose: "replaced by newer client" reason is a takeover', () => {
  assert.equal(isReplacedClose({ closeCode: 0, reason: 'replaced by newer client' }), true);
  assert.equal(isReplacedClose({ reason: 'REPLACED' }), true);
  assert.equal(isReplacedClose({ closeCode: 42, reason: 'session replaced' }), true);
});

test('isReplacedClose: normal network errors are NOT takeovers', () => {
  assert.equal(isReplacedClose({ closeCode: 0, reason: 'network error' }), false);
  assert.equal(isReplacedClose({ closeCode: 2, reason: 'going away' }), false);
  assert.equal(isReplacedClose(new Error('connection lost')), false);
  assert.equal(isReplacedClose(undefined), false);
  assert.equal(isReplacedClose(null), false);
});

test('nextReconnectDelayMs: 250 -> 500 -> 1000 -> 2000 -> 5000 cap', () => {
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6, 99].map(nextReconnectDelayMs),
    [250, 500, 1000, 2000, 5000, 5000, 5000, 5000],
  );
  // Defensive: negative / non-finite attempts start at the base delay.
  assert.equal(nextReconnectDelayMs(-1), 250);
  assert.equal(nextReconnectDelayMs(NaN), 250);
});

const base = {
  running: true,
  pairedCount: 5,
  nowMs: 10000,
  lastReceiptMs: 7000,
  hidden: false,
  xrVisible: true,
  strikes: 0,
};

test('evalFreezeWatchdog: inactive when not running / hidden / XR not visible (sleep)', () => {
  assert.equal(evalFreezeWatchdog({ ...base, running: false }), 'none');
  assert.equal(evalFreezeWatchdog({ ...base, hidden: true }), 'none');
  assert.equal(evalFreezeWatchdog({ ...base, xrVisible: false }), 'none');
});

test('evalFreezeWatchdog: inactive before the first paired frame or receipt clock', () => {
  assert.equal(evalFreezeWatchdog({ ...base, pairedCount: 0 }), 'none');
  assert.equal(evalFreezeWatchdog({ ...base, lastReceiptMs: 0 }), 'none');
});

test('evalFreezeWatchdog: healthy ingress under the 2.5 s threshold stays quiet', () => {
  assert.equal(evalFreezeWatchdog({ ...base, nowMs: 9000 }), 'none'); // 2.0 s
  assert.equal(evalFreezeWatchdog({ ...base, nowMs: 9499 }), 'none'); // 2.499 s
});

test('evalFreezeWatchdog: strike 1 at 2.5 s requests an IDR probe', () => {
  assert.equal(evalFreezeWatchdog({ ...base, nowMs: 9500 }), 'probe_idr'); // exactly 2.5 s
  assert.equal(evalFreezeWatchdog({ ...base, nowMs: 12000 }), 'probe_idr');
});

test('evalFreezeWatchdog: strike 2 after the probe reconnects the transport', () => {
  assert.equal(evalFreezeWatchdog({ ...base, nowMs: 9500, strikes: 1 }), 'reconnect');
  assert.equal(evalFreezeWatchdog({ ...base, nowMs: 12000, strikes: 2 }), 'reconnect');
});

test('evalFreezeWatchdog: hidden/sleeping suppresses strike 2 as well', () => {
  assert.equal(evalFreezeWatchdog({ ...base, nowMs: 12000, strikes: 1, hidden: true }), 'none');
  assert.equal(evalFreezeWatchdog({ ...base, nowMs: 12000, strikes: 1, xrVisible: false }), 'none');
});

test('evalFreezeWatchdog: custom threshold is honored', () => {
  assert.equal(evalFreezeWatchdog({ ...base, nowMs: 7500, thresholdMs: 500 }), 'probe_idr');
  assert.equal(evalFreezeWatchdog({ ...base, nowMs: 7500, thresholdMs: 500, strikes: 1 }), 'reconnect');
});
