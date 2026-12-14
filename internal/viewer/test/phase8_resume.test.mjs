// phase8_resume.test.mjs -- Phase 8 (Wave 2): the one-shot stop notification
// that powers the one-tap Resume VR affordance after Quest sleep, Oculus
// button exit, or a newer-client takeover. It must fire exactly once per run
// and never re-fire from a racing second stop (e.g. pagehide).
import assert from 'node:assert/strict';
import test from 'node:test';
import { Q72Viewer } from '../web/q72-viewer.mjs';

function makeViewer(stops) {
  return new Q72Viewer({
    url: 'https://127.0.0.1:4433/q72b',
    certHashHex: '00'.repeat(32),
    audioEngine: { start: async () => {}, stop: async () => {} },
    onStopped: (reason) => stops.push(reason),
  });
}

test('Q72Viewer.stop("xr-end") invokes onStopped exactly once', async () => {
  const stops = [];
  const v = makeViewer(stops);
  await v.stop('xr-end');
  assert.deepEqual(stops, ['xr-end']);
  // Racing second stop (pagehide, duplicate XR end): never re-fires.
  await v.stop('stopped');
  assert.deepEqual(stops, ['xr-end']);
});

test('Q72Viewer.stop() defaults to "stopped" for an explicit Stop click', async () => {
  const stops = [];
  const v = makeViewer(stops);
  await v.stop();
  assert.deepEqual(stops, ['stopped']);
});

test('Q72Viewer onStopped is optional and never breaks teardown', async () => {
  const v = new Q72Viewer({
    url: 'https://127.0.0.1:4433/q72b',
    certHashHex: '00'.repeat(32),
    audioEngine: { start: async () => {}, stop: async () => {} },
  });
  await v.stop('xr-end'); // no callback configured: must resolve cleanly
  assert.equal(v.running, false);
});

test('Q72Viewer onStopped throwing never rejects stop()', async () => {
  const v = new Q72Viewer({
    url: 'https://127.0.0.1:4433/q72b',
    certHashHex: '00'.repeat(32),
    audioEngine: { start: async () => {}, stop: async () => {} },
    onStopped: () => { throw new Error('ui bug'); },
  });
  await v.stop('xr-end'); // swallowed: teardown already completed
  assert.equal(v.running, false);
});
