import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeFrameHeader, encodeFrameHeader } from '../web/q72-wire.mjs';

function identMat4() {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

test('Q72F TopDown flag bit 1 roundtrips cleanly alongside IsKey bit 0', () => {
  const base = {
    poseSeq: 42,
    prevEncoded: 0,
    eye: 0,
    isKey: true,
    topDown: true,
    sampleMs: 123.5,
    width: 1792,
    height: 1792,
    hvccLen: 64,
    auLen: 8192,
    epoch: 1,
    camToWorld: identMat4(),
    proj: identMat4(),
  };

  const keyTD = decodeFrameHeader(encodeFrameHeader(base));
  assert.equal(keyTD.isKey, true);
  assert.equal(keyTD.topDown, true);

  const deltaTD = decodeFrameHeader(
    encodeFrameHeader({ ...base, isKey: false, hvccLen: 0, prevEncoded: 41, topDown: true }),
  );
  assert.equal(deltaTD.isKey, false);
  assert.equal(deltaTD.topDown, true);

  const bottomUp = decodeFrameHeader(encodeFrameHeader({ ...base, topDown: false }));
  assert.equal(bottomUp.isKey, true);
  assert.equal(bottomUp.topDown, false);
});
