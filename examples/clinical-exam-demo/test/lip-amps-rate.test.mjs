// Lip-envelope framing across sample rates. The 30 Hz windows must be
// whole sample frames: rounding a window to a whole number of *bytes*
// starts every second window mid-sample at rates like 16 kHz (1067 bytes
// mono), which makes the mouth flap between near-silence and peak.
// Run: node --test test/lip-amps-rate.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeLipAmps } from "../server.mjs";
import { computeLipAmps30 } from "../speech-output.mjs";

const RATES = [8000, 11025, 16000, 22050, 24000, 44100, 48000];
// 300 Hz = exactly 10 cycles per 30 Hz window, so a constant tone has a
// steady true RMS at every rate; any flap is framing error, not signal.
const TONE_HZ = 300;

function makeWavPcm16(frames, sampleRate, channels) {
  const dataBytes = frames.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames.length; i++) buf.writeInt16LE(frames[i] | 0, 44 + i * 2);
  return buf;
}

// Interleaved frames of a constant-amplitude tone; amplitudeAt(frameIndex)
// may vary mid-clip for the quiet/loud and step cases.
function toneWav({ sampleRate, channels = 1, seconds, amplitudeAt }) {
  const totalFrames = Math.round(seconds * sampleRate);
  const frames = new Int16Array(totalFrames * channels);
  for (let f = 0; f < totalFrames; f++) {
    const v = Math.round(Math.sin((2 * Math.PI * TONE_HZ * f) / sampleRate) * amplitudeAt(f));
    for (let c = 0; c < channels; c++) frames[f * channels + c] = v;
  }
  return makeWavPcm16(frames, sampleRate, channels);
}

for (const sampleRate of RATES) {
  for (const channels of [1, 2]) {
    test(`constant tone steady at ${sampleRate} Hz x${channels}ch`, () => {
      const wav = toneWav({ sampleRate, channels, seconds: 2, amplitudeAt: () => 12000 });
      for (const [name, fn] of [["computeLipAmps", computeLipAmps], ["computeLipAmps30", computeLipAmps30]]) {
        const amps = fn(wav);
        assert.equal(amps.length, 60, `${name}: 2 s at 30 Hz -> 60 windows, got ${amps.length}`);
        const min = Math.min(...amps);
        const max = Math.max(...amps);
        assert.ok(min > 0, `${name}: envelope vanished (min ${min}, max ${max})`);
        assert.ok(
          max <= min * 1.1,
          `${name}: envelope flaps (min ${min.toFixed(3)}, max ${max.toFixed(3)})`,
        );
      }
    });
  }
}

test("quiet half then loud half (1:20) tracks the step at every rate", () => {
  for (const sampleRate of RATES) {
    const half = sampleRate; // 1 s quiet + 1 s loud at 2 s total
    const wav = toneWav({
      sampleRate,
      seconds: 2,
      amplitudeAt: (f) => (f < half ? 800 : 16000),
    });
    const boundary = 30; // window index of the 1 s step at 30 Hz
    for (const fn of [computeLipAmps, computeLipAmps30]) {
      const amps = fn(wav);
      for (let i = 0; i < boundary; i++) {
        assert.ok(amps[i] < 0.1, `${sampleRate} Hz window ${i}: quiet ${amps[i]} >= 0.1`);
      }
      for (let i = boundary + 1; i < amps.length; i++) {
        assert.ok(amps[i] > 0.9, `${sampleRate} Hz window ${i}: loud ${amps[i]} <= 0.9`);
      }
    }
  }
});

test("60 s 16 kHz clip: loudness step lands within one window of floor(t*30)", () => {
  const sampleRate = 16000;
  const stepSec = 37.5;
  const stepFrame = Math.round(stepSec * sampleRate);
  const wav = toneWav({
    sampleRate,
    seconds: 60,
    amplitudeAt: (f) => (f < stepFrame ? 800 : 16000),
  });
  const expected = Math.floor(stepSec * 30);
  for (const fn of [computeLipAmps, computeLipAmps30]) {
    const amps = fn(wav);
    assert.equal(amps.length, 1800, `60 s -> 1800 windows, got ${amps.length}`);
    const transition = amps.findIndex((a, i) => i >= expected - 10 && a > 0.5);
    assert.ok(
      Math.abs(transition - expected) <= 1,
      `step at window ${transition}, expected ${expected} +/-1`,
    );
    assert.ok(amps[expected - 2] < 0.1, `window before step ${amps[expected - 2]}`);
    assert.ok(amps[expected + 1] > 0.9, `window after step ${amps[expected + 1]}`);
  }
});

test("both functions return the same array for the same WAV", () => {
  for (const sampleRate of RATES) {
    for (const channels of [1, 2]) {
      const wav = toneWav({
        sampleRate,
        channels,
        seconds: 1,
        amplitudeAt: (f) => (f < sampleRate / 2 ? 800 : 16000),
      });
      assert.deepEqual(
        computeLipAmps(wav),
        computeLipAmps30(wav),
        `${sampleRate} Hz x${channels}ch`,
      );
    }
  }
});

test("silence stays silent at 16 kHz", () => {
  const wav = toneWav({ sampleRate: 16000, seconds: 1, amplitudeAt: () => 0 });
  assert.ok(computeLipAmps(wav).every((a) => a === 0));
  assert.ok(computeLipAmps30(wav).every((a) => a === 0));
});
