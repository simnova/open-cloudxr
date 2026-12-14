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
  PlayoutRing,
  Q72AudioEngine,
  samplesPerChFromOpusDuration,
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

test('startMic handles a rejected or null micStreamPromise cleanly without throwing', async () => {
  const logs = [];
  const engine = new Q72AudioEngine({ onLog: (s) => logs.push(s) });
  engine.ctx = {}; // startMic only requires an existing AudioContext

  await engine.startMic({ micStreamPromise: Promise.reject(new Error('denied')) });
  assert.equal(engine.micActive, false);
  assert.equal(engine.micStream, null);
  assert.equal(engine.useOpusMic, false);

  // index.html stores the promise with .catch(() => null): a denied mic
  // arrives as a resolved null and must also return cleanly.
  await engine.startMic({ micStreamPromise: Promise.resolve(null) });
  assert.equal(engine.micActive, false);
  assert.equal(engine.micStream, null);
  assert.ok(logs.length >= 2, `expected denial logs, got ${JSON.stringify(logs)}`);
});

test('Opus chunk duration maps to wire-legal samplesPerCh (240/480/960)', () => {
  assert.equal(samplesPerChFromOpusDuration(5000), 240);
  assert.equal(samplesPerChFromOpusDuration(10000), 480);
  assert.equal(samplesPerChFromOpusDuration(20000), 960);
  assert.equal(samplesPerChFromOpusDuration(undefined), 480);
  assert.equal(samplesPerChFromOpusDuration(0), 480);
  assert.equal(samplesPerChFromOpusDuration(9700), 480); // 466 -> 480
  assert.equal(samplesPerChFromOpusDuration(18000), 960); // 864 -> 960
});

test('PlayoutRing absorbs 44.1 kHz hardware sample rate mismatch with zero overruns or underruns', () => {
  const ring = new PlayoutRing(44100);
  const inL = new Float32Array(480);
  const inR = new Float32Array(480);
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);
  // Pre-fill 40 ms so playout starts cleanly
  for (let p = 0; p < 4; p++) ring.push(inL, inR);
  // Simulate 5 seconds of 48 kHz host packets vs 44.1 kHz Quest playout callbacks
  let txAcc = 0;
  let rxAcc = 0;
  for (let ms = 0; ms < 5000; ms++) {
    txAcc += 48;
    while (txAcc >= 480) {
      ring.push(inL, inR);
      txAcc -= 480;
    }
    rxAcc += 44.1;
    while (rxAcc >= 128) {
      ring.pull(outL, outR);
      rxAcc -= 128;
    }
  }
  const bufMs = (ring.avail / 48000) * 1000;
  assert.equal(ring.overruns, 0, 'expected 0 overruns under 44.1 kHz hardware clock');
  assert.equal(ring.underruns, 0, 'expected 0 underruns under 44.1 kHz hardware clock');
  assert.ok(bufMs >= 25 && bufMs <= 50, `expected steady buffer 25..50 ms, got ${bufMs.toFixed(1)} ms`);
});

test('PlayoutRing anti-bloat raised-cosine crossfade trims 120 ms Wi-Fi burst without clicks or overruns', () => {
  const ring = new PlayoutRing(48000);
  let phase = 0;
  const makeSine = (n) => {
    const a = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      a[i] = Math.sin(phase) * 0.4;
      phase += (2 * Math.PI * 220) / 48000;
    }
    return a;
  };
  // Normal warmup
  for (let p = 0; p < 4; p++) {
    const s = makeSine(480);
    ring.push(s, s);
  }
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);
  ring.pull(outL, outR);
  const prevTail = outL[127];

  // Dump a sudden 200 ms Wi-Fi burst (20 packets at once) -> triggers raised-cosine trim
  for (let p = 0; p < 20; p++) {
    const s = makeSine(480);
    ring.push(s, s);
  }
  assert.equal(ring.overruns, 0, 'anti-bloat trim should prevent ring overrun');
  assert.ok(ring.trims >= 1, 'expected anti-bloat trim to trigger on 200 ms burst');
  assert.ok((ring.avail / 48000) * 1000 <= 180, `expected latency bounded <= 180 ms after burst, got ${(ring.avail / 48000) * 1000} ms`);

  // Verify no sharp click discontinuity across the crossfade boundary
  ring.pull(outL, outR);
  let maxJump = Math.abs(outL[0] - prevTail);
  for (let i = 1; i < outL.length; i++) {
    const d = Math.abs(outL[i] - outL[i - 1]);
    if (d > maxJump) maxJump = d;
  }
  assert.ok(maxJump < 0.08, `expected smooth crossfade without click (maxJump=${maxJump.toFixed(4)})`);
});
