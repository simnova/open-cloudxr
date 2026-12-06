import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeFrameHeader, encodeFrameHeader, StereoAssembler } from '../web/q72-wire.mjs';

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

test('StereoAssembler bounded matching pool pairs across L/R decode jitter without dropping frames', () => {
  const asm = new StereoAssembler({ holdMs: 55 });
  const mk = (seq, recvMs) => ({ _poseSeq: seq, _epoch: 1, _recvMs: recvMs, closed: false });
  // Eye L decodes N=10 and N=11 BEFORE Eye R finishes N=10 (classic Wi-Fi/decoder skew).
  const l10 = mk(10, 100);
  const l11 = mk(11, 111);
  const r10 = mk(10, 113);
  const r11 = mk(11, 122);

  asm.slots[0].set(l10);
  assert.equal(asm.pairReady(100), null);
  asm.slots[0].set(l11);
  assert.equal(l10.closed, false, 'l10 must stay retained in pool while awaiting partner r10');

  asm.slots[1].set(r10);
  const p10 = asm.pairReady(113);
  assert.ok(p10 && p10.poseSeq === 10 && p10.L === l10 && p10.R === r10);
  assert.equal(asm.mismatchRefused, 0);

  asm.slots[1].set(r11);
  const p11 = asm.pairReady(122);
  assert.ok(p11 && p11.poseSeq === 11 && p11.L === l11 && p11.R === r11);
  assert.equal(asm.mismatchRefused, 0);
  assert.equal(asm.slots[0].open, 0);
  assert.equal(asm.slots[1].open, 0);
});
