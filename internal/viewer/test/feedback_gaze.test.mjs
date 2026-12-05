import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FEEDBACK_SIZE, FEEDBACK_VERSION, FOV_TIER_EYE_TRACKED,
  GAZE_FLAG_TRACKER_PRESENT, GAZE_FLAG_VALID,
  encodeGazeTrailer, decodeGazeTrailer,
} from '../web/feedback_gaze.mjs';

test('JS trailer bytes match Go golden vector identically', () => {
  const pkt = new Uint8Array(FEEDBACK_SIZE);
  pkt[35] = FEEDBACK_VERSION;
  encodeGazeTrailer(pkt, {
    gazeU: 0.68,
    gazeV: 0.38,
    gazeConfidence: 0.945,
    foveationK: 0.85,
    tier: FOV_TIER_EYE_TRACKED,
    flags: GAZE_FLAG_TRACKER_PRESENT | GAZE_FLAG_VALID,
  });
  const got = Buffer.from(pkt.slice(36, 48)).toString('hex');
  assert.equal(got, '100ea0f6ea24520302030000');
  const dec = decodeGazeTrailer(pkt);
  assert.ok(Math.abs(dec.gazeU - 0.68) < 1e-4);
  assert.ok(Math.abs(dec.gazeV - 0.38) < 1e-4);
  assert.ok(Math.abs(dec.gazeConfidence - 0.945) < 1e-4);
  assert.ok(Math.abs(dec.foveationK - 0.85) < 1e-3);
  assert.equal(dec.tier, FOV_TIER_EYE_TRACKED);
  assert.equal(dec.flags, GAZE_FLAG_TRACKER_PRESENT | GAZE_FLAG_VALID);
});

test('legacy zero-filled 48-byte v1 packet decodes cleanly as center/Tier-0', () => {
  const pkt = new Uint8Array(FEEDBACK_SIZE);
  pkt[35] = FEEDBACK_VERSION;
  const dec = decodeGazeTrailer(pkt);
  assert.equal(dec.gazeU, 0.5);
  assert.equal(dec.gazeV, 0.5);
  assert.equal(dec.gazeConfidence, 0);
  assert.equal(dec.foveationK, 0);
  assert.equal(dec.tier, 0);
  assert.equal(dec.flags, 0);
});
