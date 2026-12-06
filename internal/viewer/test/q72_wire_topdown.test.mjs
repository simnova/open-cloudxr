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

test('StereoAssembler recovers across new-epoch keyframe pair under 110 ms Wi-Fi skew', () => {
  const asm = new StereoAssembler({ holdMs: 140, encodeHoldMs: 300 });
  const keyHdr = (eye, seq, epoch) => ({
    poseSeq: seq,
    prevEncoded: 0,
    eye,
    isKey: true,
    epoch,
    width: 1792,
    height: 1792,
    auLen: 45000,
    sampleMs: 0,
  });
  // Eye 0 keyframe (epoch 2) arrives at t=1000 ms; Eye 1 keyframe arrives 550 ms later (Wi-Fi burst).
  const a0 = asm.admit(keyHdr(0, 100, 2), 1000);
  assert.equal(a0.admit, true);
  assert.equal(a0.pendingPair, true);
  const a1 = asm.admit(keyHdr(1, 100, 2), 1550);
  assert.equal(a1.admit, true);
  assert.equal(asm.needKey, false);
  assert.equal(asm.epoch, 2);

  // Decoded frames arrive 110 ms apart -> must pair cleanly within 140 ms holdMs.
  const l = { _poseSeq: 100, _epoch: 2, _recvMs: 1550, closed: false };
  const r = { _poseSeq: 100, _epoch: 2, _recvMs: 1660, closed: false };
  asm.slots[0].set(l);
  assert.equal(asm.pairReady(1550), null);
  asm.slots[1].set(r);
  const pair = asm.pairReady(1660);
  assert.ok(pair && pair.poseSeq === 100 && pair.epoch === 2);
  assert.equal(asm.mismatchRefused, 0);
});
