import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AUDIO_CODEC,
  AUDIO_FLAG,
  decodeMuLawStereoToFloat32,
  decodeQ72A,
  decodeQ72M,
  encodeMuLawFromFloat32,
  encodeQ72A,
  encodeQ72M,
  isQ72A,
  isQ72M,
  linearToMuLaw,
  muLawToLinear,
} from '../web/q72-audio.mjs';

test('Q72A stereo u-law roundtrip matches Go wire layout and MTU bound', () => {
  const f32 = new Float32Array(960);
  for (let i = 0; i < 480; i++) {
    const v = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5;
    f32[i * 2] = v;
    f32[i * 2 + 1] = -v;
  }
  const ulaw = encodeMuLawFromFloat32(f32);
  const pkt = encodeQ72A({
    seq: 7,
    rtpTs: 48000,
    codec: AUDIO_CODEC.MULAW,
    flags: AUDIO_FLAG.STEREO | AUDIO_FLAG.PLC_OK,
    samplesPerCh: 480,
    payload: ulaw,
  });
  assert.equal(pkt.length, 976);
  assert.equal(isQ72A(pkt), true);
  assert.equal(isQ72M(pkt), false);

  const dec = decodeQ72A(pkt);
  assert.equal(dec.seq, 7);
  assert.equal(dec.rtpTs, 48000);
  assert.equal(dec.codec, AUDIO_CODEC.MULAW);
  assert.equal(dec.samplesPerCh, 480);

  const outL = new Float32Array(480);
  const outR = new Float32Array(480);
  assert.equal(decodeMuLawStereoToFloat32(dec.payload, outL, outR), 480);
  for (let i = 0; i < 480; i++) {
    assert.ok(Math.abs(outL[i] - f32[i * 2]) < 0.025, `L sample ${i} error`);
    assert.ok(Math.abs(outR[i] - f32[i * 2 + 1]) < 0.025, `R sample ${i} error`);
  }
});

test('Q72M mono Opus uplink rejects stereo flag and roundtrips cleanly', () => {
  const payload = new Uint8Array([0xfc, 1, 2, 3, 4, 5, 6, 7]);
  assert.throws(() =>
    encodeQ72M({
      seq: 1,
      rtpTs: 0,
      codec: AUDIO_CODEC.OPUS,
      flags: AUDIO_FLAG.STEREO,
      samplesPerCh: 480,
      payload,
    }),
  );

  const pkt = encodeQ72M({
    seq: 42,
    rtpTs: 96000,
    codec: AUDIO_CODEC.OPUS,
    flags: AUDIO_FLAG.VAD,
    samplesPerCh: 960,
    payload,
  });
  assert.equal(isQ72M(pkt), true);
  const dec = decodeQ72M(pkt);
  assert.equal(dec.seq, 42);
  assert.equal(dec.rtpTs, 96000);
  assert.equal(dec.flags, AUDIO_FLAG.VAD);
  assert.deepEqual(Array.from(dec.payload), Array.from(payload));

  // Verify u-law symmetry at 0 and extremes
  assert.ok(Math.abs(muLawToLinear(linearToMuLaw(0))) <= 4);
  assert.ok(muLawToLinear(linearToMuLaw(16000)) > 15400);
  assert.ok(muLawToLinear(linearToMuLaw(-16000)) < -15400);
});
