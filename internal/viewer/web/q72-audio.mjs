// Q72A (Mac->Quest speaker downlink) and Q72M (Quest->Mac microphone uplink)
// low-latency bidirectional WebXR audio codec + AudioWorklet/WebCodecs engine.
// Wire functions are pure JS (runnable under Node for exact Go parity tests).

export const AUDIO_HDR_LEN = 16;
export const AUDIO_MAX_DATAGRAM = 1172;
export const AUDIO_MAX_PAYLOAD = AUDIO_MAX_DATAGRAM - AUDIO_HDR_LEN;
export const AUDIO_SAMPLE_RATE = 48000;

export const AUDIO_CODEC = Object.freeze({
  PCM16: 0,
  MULAW: 1,
  ADPCM: 2,
  OPUS: 3,
});

export const AUDIO_FLAG = Object.freeze({
  STEREO: 1 << 0,
  PLC_OK: 1 << 1,
  VAD: 1 << 1,
  CHIME_MIX: 1 << 2,
});

// Upper bound on concealment frames synthesized for one downlink sequence gap
// (50/100/200 ms at 5/10/20 ms framing) so a huge jump cannot flood the worklet.
const MAX_PLC_FRAMES = 10;

// Minimum interval between Opus decoder (re)creations after an error, so a
// decoder that always fails cannot churn one new decoder per packet.
const OPUS_DECODER_RECOVERY_MS = 1000;

const MAGIC_Q72A = new Uint8Array([0x51, 0x37, 0x32, 0x41]); // 'Q72A'
const MAGIC_Q72M = new Uint8Array([0x51, 0x37, 0x32, 0x4d]); // 'Q72M'

// ---- G.711 u-law lookup tables (exact parity with internal/transport/audio_wire.go) ----
const ULAW_TO_LIN = new Int16Array(256);
const LIN_TO_ULAW = new Uint8Array(8192);
(() => {
  const bias = 0x84;
  const clip = 32635;
  for (let u = 0; u < 256; u++) {
    const v = ~u & 0xff;
    const sign = v & 0x80;
    const exp = (v >> 4) & 0x07;
    const mant = v & 0x0f;
    let sample = (((mant << 3) + bias) << exp) - bias;
    if (sign !== 0) sample = -sample;
    ULAW_TO_LIN[u] = sample;
  }
  for (let i = 0; i < 8192; i++) {
    let mag = i << 2;
    if (mag > clip) mag = clip;
    mag += bias;
    let exp = 7;
    for (let mask = 0x4000; (mag & mask) === 0 && exp > 0; mask >>= 1) exp--;
    const mant = (mag >> (exp + 3)) & 0x0f;
    LIN_TO_ULAW[i] = (exp << 4) | mant;
  }
})();

export function linearToMuLaw(s) {
  let sign = 0;
  let mag = s | 0;
  if (mag < 0) {
    sign = 0x80;
    mag = -mag;
  }
  const idx = mag >> 2 > 8191 ? 8191 : mag >> 2;
  return ~(sign | LIN_TO_ULAW[idx]) & 0xff;
}

export function muLawToLinear(u) {
  return ULAW_TO_LIN[u & 0xff];
}

export function encodeMuLawFromFloat32(f32, out = new Uint8Array(f32.length)) {
  const n = Math.min(f32.length, out.length);
  for (let i = 0; i < n; i++) {
    const clamped = f32[i] < -1 ? -1 : f32[i] > 1 ? 1 : f32[i];
    out[i] = linearToMuLaw(Math.round(clamped * 32767));
  }
  return out;
}

// Map a WebCodecs Opus chunk duration (µs) to a Q72M samplesPerCh field that is
// always one of the wire-legal 240/480/960 values. Never trusts a hardcoded 480:
// a 20 ms Opus frame must be stamped 960 or the host RTP timestamp drifts.
export function samplesPerChFromOpusDuration(durationUs) {
  const raw = Number.isFinite(durationUs) && durationUs > 0
    ? Math.round((durationUs * AUDIO_SAMPLE_RATE) / 1e6)
    : 480;
  let best = 480;
  let bestDist = Infinity;
  for (const cand of [240, 480, 960]) {
    const d = Math.abs(raw - cand);
    if (d < bestDist) {
      bestDist = d;
      best = cand;
    }
  }
  return best;
}

export function decodeMuLawStereoToFloat32(src, outL, outR) {
  const frames = Math.min(src.length >> 1, outL.length, outR.length);
  for (let i = 0; i < frames; i++) {
    outL[i] = ULAW_TO_LIN[src[i * 2]] * (1 / 32768);
    outR[i] = ULAW_TO_LIN[src[i * 2 + 1]] * (1 / 32768);
  }
  return frames;
}

export function isQ72A(u8) {
  return (
    u8 instanceof Uint8Array &&
    u8.length >= AUDIO_HDR_LEN &&
    u8.length <= AUDIO_MAX_DATAGRAM &&
    u8[0] === MAGIC_Q72A[0] &&
    u8[1] === MAGIC_Q72A[1] &&
    u8[2] === MAGIC_Q72A[2] &&
    u8[3] === MAGIC_Q72A[3]
  );
}

export function isQ72M(u8) {
  return (
    u8 instanceof Uint8Array &&
    u8.length >= AUDIO_HDR_LEN &&
    u8.length <= AUDIO_MAX_DATAGRAM &&
    u8[0] === MAGIC_Q72M[0] &&
    u8[1] === MAGIC_Q72M[1] &&
    u8[2] === MAGIC_Q72M[2] &&
    u8[3] === MAGIC_Q72M[3]
  );
}

function encodeAudioPacket(magic, { seq, rtpTs, codec, flags, samplesPerCh, payload }) {
  if (!Number.isInteger(seq) || seq < 1) throw new Error('audio: seq >= 1');
  if (samplesPerCh !== 240 && samplesPerCh !== 480 && samplesPerCh !== 960) {
    throw new Error('audio: samplesPerCh must be 240, 480, or 960');
  }
  if (!(payload instanceof Uint8Array) || payload.length < 1 || payload.length > AUDIO_MAX_PAYLOAD) {
    throw new Error('audio: payload length out of bounds');
  }
  const out = new Uint8Array(AUDIO_HDR_LEN + payload.length);
  out.set(magic, 0);
  const dv = new DataView(out.buffer);
  dv.setUint32(4, seq >>> 0, true);
  dv.setUint32(8, rtpTs >>> 0, true);
  out[12] = codec & 0xff;
  out[13] = flags & 0xff;
  dv.setUint16(14, samplesPerCh & 0xffff, true);
  out.set(payload, AUDIO_HDR_LEN);
  return out;
}

function decodeAudioPacket(u8, magic, label) {
  if (
    !(u8 instanceof Uint8Array) ||
    u8.length <= AUDIO_HDR_LEN ||
    u8.length > AUDIO_MAX_DATAGRAM ||
    u8[0] !== magic[0] ||
    u8[1] !== magic[1] ||
    u8[2] !== magic[2] ||
    u8[3] !== magic[3]
  ) {
    throw new Error(`${label}: invalid magic or length`);
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const seq = dv.getUint32(4, true);
  const rtpTs = dv.getUint32(8, true);
  const codec = u8[12];
  const flags = u8[13];
  const samplesPerCh = dv.getUint16(14, true);
  if (seq < 1) throw new Error(`${label}: seq must be >= 1`);
  if (flags & ~0x07) throw new Error(`${label}: reserved flags nonzero`);
  if (samplesPerCh !== 240 && samplesPerCh !== 480 && samplesPerCh !== 960) {
    throw new Error(`${label}: bad samplesPerCh`);
  }
  const payload = u8.subarray(AUDIO_HDR_LEN);
  return { seq, rtpTs, codec, flags, samplesPerCh, payload };
}

export function encodeQ72A(pkt) {
  return encodeAudioPacket(MAGIC_Q72A, pkt);
}
export function decodeQ72A(u8) {
  return decodeAudioPacket(u8, MAGIC_Q72A, 'Q72A');
}
export function encodeQ72M(pkt) {
  if (pkt.flags & AUDIO_FLAG.STEREO) throw new Error('Q72M: uplink must be mono');
  return encodeAudioPacket(MAGIC_Q72M, pkt);
}
export function decodeQ72M(u8) {
  const pkt = decodeAudioPacket(u8, MAGIC_Q72M, 'Q72M');
  if (pkt.flags & AUDIO_FLAG.STEREO) throw new Error('Q72M: uplink must be mono');
  return pkt;
}

// Pure-JS adaptive playout ring matching Q72PlayoutProcessor (exported for Node tests).
// Features: device sampleRate compensation, proportional PLL drift tracking, adaptive
// jitter target (45 ms default, 40..110 ms base, up to 180 ms on sustained underruns
// only), and 64-sample raised-cosine anti-bloat trim (zero clicks/overruns).
export class PlayoutRing {
  constructor(outputSampleRate = AUDIO_SAMPLE_RATE) {
    this.cap = 16384; // ~341 ms @ 48 kHz
    this.ringL = new Float32Array(this.cap);
    this.ringR = new Float32Array(this.cap);
    this.rIdx = 0;
    this.wIdx = 0;
    this.avail = 0;
    this.frac = 0;
    this.baseStep = AUDIO_SAMPLE_RATE / (outputSampleRate > 8000 ? outputSampleRate : AUDIO_SAMPLE_RATE);
    this.minTarget = 1920;  // 40 ms (fast LAN floor)
    this.maxTarget = 5280;  // 110 ms base cap (absorbs 100 ms Android Wi-Fi DTIM power-save bursts)
    this.extMax = 8640;     // 180 ms sustained-burst cap (Quest 130-160 ms RTT p95 stalls)
    this.sustainWindow = 1875; // ~5 s of 128-sample pulls; gap below this = sustained
    this.sustainCount = 0;
    this.pullsSinceUnderrun = 0; // saturating gap; cleanTicks wraps on decay, this does not
    this.targetFill = 2160; // 45 ms initial target
    this.maxLatency = 8640; // 180 ms anti-bloat trim threshold (above Wi-Fi DTIM burst size)
    this.started = false;
    this.inUnderrun = false;
    this.lastL = 0;
    this.lastR = 0;
    this.underruns = 0;
    this.overruns = 0;
    this.trims = 0;
    this.cleanTicks = 0;
    this.xfadeLen = 0;
    this.xfadePos = 0;
    this.xfadeOldL = new Float32Array(64);
    this.xfadeOldR = new Float32Array(64);
  }
  // Sustained-only extension: isolated underruns bump +10 ms up to the 110 ms
  // base cap (clean-session latency unchanged). Only underruns arriving with a
  // short clean gap (~<5 s) increment sustainCount, and only once 3 such
  // underruns accumulate may targetFill grow past 110 ms, up to 180 ms.
  // Never decreases targetFill; decay path below restores it when clean.
  _onUnderrun() {
    const gap = this.pullsSinceUnderrun;
    if (gap < this.sustainWindow) this.sustainCount++;
    else this.sustainCount = 0;
    this.underruns++;
    this.inUnderrun = true;
    this.started = false;
    this.cleanTicks = 0;
    this.pullsSinceUnderrun = 0;
    this.frac = 0;
    if (this.targetFill < this.maxTarget) {
      this.targetFill = Math.min(this.maxTarget, this.targetFill + 480);
    } else if (gap < this.sustainWindow && this.sustainCount >= 2) {
      this.targetFill = Math.min(this.extMax, this.targetFill + 480);
    }
  }
  push(l, r) {
    const n = l.length;
    if (this.avail + n > this.cap - 256) {
      // Smoothly arm crossfade on overrun too so even >336 ms stalls never click.
      if (this.xfadePos >= this.xfadeLen) {
        for (let i = 0; i < 64; i++) {
          const idx = (this.rIdx + i) % this.cap;
          this.xfadeOldL[i] = this.ringL[idx];
          this.xfadeOldR[i] = this.ringR[idx];
        }
        this.xfadeLen = 64;
        this.xfadePos = 0;
      }
      const drop = (this.avail + n) - (this.cap - 256);
      this.rIdx = (this.rIdx + drop) % this.cap;
      this.avail = Math.max(0, this.avail - drop);
      this.overruns++;
    }
    for (let i = 0; i < n; i++) {
      this.ringL[this.wIdx] = l[i];
      this.ringR[this.wIdx] = r[i];
      this.wIdx = (this.wIdx + 1) % this.cap;
    }
    this.avail += n;
    // Smooth anti-bloat crossfade trim: only trim when backlog genuinely exceeds
    // max(140 ms, targetFill + 50 ms) so normal Wi-Fi bursts never oscillate trim<->underrun.
    const trimThresh = Math.max(this.maxLatency, this.targetFill + 2400);
    if (this.started && this.avail > trimThresh) {
      const keep = this.targetFill + 480;
      const skip = this.avail - keep;
      if (skip > 64) {
        // Keep already-armed xfadeOld if multiple burst packets trim before the next pull().
        if (this.xfadePos >= this.xfadeLen) {
          for (let i = 0; i < 64; i++) {
            const idx = (this.rIdx + i) % this.cap;
            this.xfadeOldL[i] = this.ringL[idx];
            this.xfadeOldR[i] = this.ringR[idx];
          }
          this.xfadeLen = 64;
          this.xfadePos = 0;
        }
        this.rIdx = (this.rIdx + skip) % this.cap;
        this.avail -= skip;
        this.trims++;
      }
    }
    if (!this.started && this.avail >= this.targetFill) {
      this.started = true;
      this.inUnderrun = false;
    }
  }
  pull(outL, outR) {
    const n = outL.length;
    if (!this.started || this.avail < 2) {
      if (this.started && !this.inUnderrun) {
        this._onUnderrun();
      }
      for (let i = 0; i < n; i++) {
        this.lastL *= 0.92;
        this.lastR *= 0.92;
        outL[i] = this.lastL;
        if (outR) outR[i] = this.lastR;
      }
      return;
    }
    // Proportional PLL rate control around targetFill (+-5 ms deadband, +-2.5% max pull).
    const err = this.avail - this.targetFill;
    let adj = 0;
    if (err > 240) {
      adj = Math.min(0.025, (err - 240) / 48000);
    } else if (err < -240) {
      adj = Math.max(-0.015, (err + 240) / 48000);
    }
    const step = this.baseStep * (1.0 + adj);

    for (let i = 0; i < n; i++) {
      if (this.avail < 2) {
        if (!this.inUnderrun) {
          this._onUnderrun();
        }
        this.lastL *= 0.92;
        this.lastR *= 0.92;
        outL[i] = this.lastL;
        if (outR) outR[i] = this.lastR;
        continue;
      }
      const p0 = this.rIdx;
      const p1 = (p0 + 1) % this.cap;
      const f = this.frac;
      let sL = this.ringL[p0] * (1 - f) + this.ringL[p1] * f;
      let sR = this.ringR[p0] * (1 - f) + this.ringR[p1] * f;
      if (this.xfadePos < this.xfadeLen) {
        const w = 0.5 - 0.5 * Math.cos((Math.PI * (this.xfadePos + 1)) / this.xfadeLen);
        sL = this.xfadeOldL[this.xfadePos] * (1 - w) + sL * w;
        sR = this.xfadeOldR[this.xfadePos] * (1 - w) + sR * w;
        this.xfadePos++;
      }
      outL[i] = sL;
      if (outR) outR[i] = sR;
      this.lastL = sL;
      this.lastR = sR;
      this.frac += step;
      while (this.frac >= 1.0 && this.avail > 1) {
        this.frac -= 1.0;
        this.rIdx = (this.rIdx + 1) % this.cap;
        this.avail--;
      }
    }
    this.cleanTicks++;
    if (this.pullsSinceUnderrun < 1073741824) this.pullsSinceUnderrun++;
    // Decay when clean: ~10 s (3750 pulls) per step. Extended region
    // (>110 ms) decays 4x faster (-480) so burst latency is shed quickly;
    // base region decays slowly (-120) toward the 40 ms floor.
    if (this.cleanTicks >= 3750) {
      this.cleanTicks = 0;
      if (this.targetFill > this.maxTarget) {
        this.targetFill = Math.max(this.maxTarget, this.targetFill - 480);
      } else if (this.targetFill > this.minTarget) {
        this.targetFill = Math.max(this.minTarget, this.targetFill - 120);
      }
    }
  }
}

// ---- Inline AudioWorklet Processors (zero external file fetches, zero GC in process()) ----
const WORKLET_SRC = `
class Q72PlayoutProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = 16384; // ~341 ms @ 48 kHz
    this.ringL = new Float32Array(this.cap);
    this.ringR = new Float32Array(this.cap);
    this.rIdx = 0;
    this.wIdx = 0;
    this.avail = 0;
    this.frac = 0;
    this.baseStep = 48000 / (typeof sampleRate === 'number' && sampleRate > 8000 ? sampleRate : 48000);
    this.minTarget = 1920;  // 40 ms
    this.maxTarget = 5280;  // 110 ms base cap (absorbs 100 ms Android Wi-Fi DTIM bursts)
    this.extMax = 8640;     // 180 ms sustained-burst cap
    this.sustainWindow = 1875; // ~5 s of pulls; shorter gap = sustained
    this.sustainCount = 0;
    this.pullsSinceUnderrun = 0; // saturating gap; cleanTicks wraps on decay, this does not
    this.targetFill = 2160; // 45 ms adaptive jitter target
    this.maxLatency = 8640; // 180 ms anti-bloat crossfade trim cap
    this.started = false;
    this.inUnderrun = false;
    this.lastL = 0;
    this.lastR = 0;
    this.underruns = 0;
    this.overruns = 0;
    this.trims = 0;
    this.cleanTicks = 0;
    this.ticks = 0;
    this.xfadeLen = 0;
    this.xfadePos = 0;
    this.xfadeOldL = new Float32Array(64);
    this.xfadeOldR = new Float32Array(64);
    this.port.onmessage = (ev) => {
      const d = ev.data;
      if (!d || !d.l) return;
      const l = d.l;
      const r = d.r || d.l;
      const n = l.length;
      if (this.avail + n > this.cap - 256) {
        if (this.xfadePos >= this.xfadeLen) {
          for (let i = 0; i < 64; i++) {
            const idx = (this.rIdx + i) % this.cap;
            this.xfadeOldL[i] = this.ringL[idx];
            this.xfadeOldR[i] = this.ringR[idx];
          }
          this.xfadeLen = 64;
          this.xfadePos = 0;
        }
        const drop = (this.avail + n) - (this.cap - 256);
        this.rIdx = (this.rIdx + drop) % this.cap;
        this.avail = Math.max(0, this.avail - drop);
        this.overruns++;
      }
      for (let i = 0; i < n; i++) {
        this.ringL[this.wIdx] = l[i];
        this.ringR[this.wIdx] = r[i];
        this.wIdx = (this.wIdx + 1) % this.cap;
      }
      this.avail += n;
      const trimThresh = Math.max(this.maxLatency, this.targetFill + 2400);
      if (this.started && this.avail > trimThresh) {
        const keep = this.targetFill + 480;
        const skip = this.avail - keep;
        if (skip > 64) {
          if (this.xfadePos >= this.xfadeLen) {
            for (let i = 0; i < 64; i++) {
              const idx = (this.rIdx + i) % this.cap;
              this.xfadeOldL[i] = this.ringL[idx];
              this.xfadeOldR[i] = this.ringR[idx];
            }
            this.xfadeLen = 64;
            this.xfadePos = 0;
          }
          this.rIdx = (this.rIdx + skip) % this.cap;
          this.avail -= skip;
          this.trims++;
        }
      }
      if (!this.started && this.avail >= this.targetFill) {
        this.started = true;
        this.inUnderrun = false;
      }
    };
  }
  _onUnderrun() {
    const gap = this.pullsSinceUnderrun;
    if (gap < this.sustainWindow) this.sustainCount++;
    else this.sustainCount = 0;
    this.underruns++;
    this.inUnderrun = true;
    this.started = false;
    this.cleanTicks = 0;
    this.pullsSinceUnderrun = 0;
    this.frac = 0;
    if (this.targetFill < this.maxTarget) {
      this.targetFill = Math.min(this.maxTarget, this.targetFill + 480);
    } else if (gap < this.sustainWindow && this.sustainCount >= 2) {
      this.targetFill = Math.min(this.extMax, this.targetFill + 480);
    }
  }
  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const outL = out[0];
    const outR = out.length > 1 ? out[1] : null;
    const n = outL.length;
    if (!this.started || this.avail < 2) {
      if (this.started && !this.inUnderrun) {
        this._onUnderrun();
      }
      for (let i = 0; i < n; i++) {
        this.lastL *= 0.92;
        this.lastR *= 0.92;
        outL[i] = this.lastL;
        if (outR) outR[i] = this.lastR;
      }
      return true;
    }
    const err = this.avail - this.targetFill;
    let adj = 0;
    if (err > 240) adj = Math.min(0.025, (err - 240) / 48000);
    else if (err < -240) adj = Math.max(-0.015, (err + 240) / 48000);
    const step = this.baseStep * (1.0 + adj);

    for (let i = 0; i < n; i++) {
      if (this.avail < 2) {
        if (!this.inUnderrun) {
          this._onUnderrun();
        }
        this.lastL *= 0.92;
        this.lastR *= 0.92;
        outL[i] = this.lastL;
        if (outR) outR[i] = this.lastR;
        continue;
      }
      const p0 = this.rIdx;
      const p1 = (p0 + 1) % this.cap;
      const f = this.frac;
      let sL = this.ringL[p0] * (1 - f) + this.ringL[p1] * f;
      let sR = this.ringR[p0] * (1 - f) + this.ringR[p1] * f;
      if (this.xfadePos < this.xfadeLen) {
        const w = 0.5 - 0.5 * Math.cos((Math.PI * (this.xfadePos + 1)) / this.xfadeLen);
        sL = this.xfadeOldL[this.xfadePos] * (1 - w) + sL * w;
        sR = this.xfadeOldR[this.xfadePos] * (1 - w) + sR * w;
        this.xfadePos++;
      }
      outL[i] = sL;
      if (outR) outR[i] = sR;
      this.lastL = sL;
      this.lastR = sR;
      this.frac += step;
      while (this.frac >= 1.0 && this.avail > 1) {
        this.frac -= 1.0;
        this.rIdx = (this.rIdx + 1) % this.cap;
        this.avail--;
      }
    }
    this.cleanTicks++;
    if (this.pullsSinceUnderrun < 1073741824) this.pullsSinceUnderrun++;
    if (this.cleanTicks >= 3750) {
      this.cleanTicks = 0;
      if (this.targetFill > this.maxTarget) this.targetFill = Math.max(this.maxTarget, this.targetFill - 480);
      else if (this.targetFill > this.minTarget) this.targetFill = Math.max(this.minTarget, this.targetFill - 120);
    }
    this.ticks++;
    if ((this.ticks & 63) === 0) {
      this.port.postMessage({ avail: this.avail, underruns: this.underruns, overruns: this.overruns, trims: this.trims });
    }
    return true;
  }
}

class Q72CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(480); // 10 ms @ 48 kHz
    this.pos = 0;
  }
  process(inputs) {
    const inp = inputs[0];
    if (!inp || inp.length === 0 || !inp[0]) return true;
    const ch0 = inp[0];
    const ch1 = inp.length > 1 ? inp[1] : null;
    for (let i = 0; i < ch0.length; i++) {
      this.buf[this.pos++] = ch1 ? 0.5 * (ch0[i] + ch1[i]) : ch0[i];
      if (this.pos >= 480) {
        const chunk = this.buf.slice(0);
        this.port.postMessage(chunk, [chunk.buffer]);
        this.pos = 0;
      }
    }
    return true;
  }
}

registerProcessor('q72-playout', Q72PlayoutProcessor);
registerProcessor('q72-capture', Q72CaptureProcessor);
`;

export class Q72AudioEngine {
  constructor({ onMicPacket, onLog } = {}) {
    this.onMicPacket = onMicPacket || (() => {});
    this.onLog = onLog || (() => {});
    this.ctx = null;
    this.playNode = null;
    this.capNode = null;
    this.micStream = null;
    this.micSource = null;
    this.opusDec = null;
    this.opusEnc = null;
    this.useOpusMic = false;
    this.running = false;
    this.micActive = false;
    this.muted = false;
    this.micSeq = 0;
    this.micRtpTs = 0;
    this.rxPackets = 0;
    this.rxReordered = 0;
    this.rxPlcInserted = 0;
    this.rxOpusRecoveries = 0;
    this.lastRxSeq = 0;
    this.lastTailL = 0;
    this.lastTailR = 0;
    this.txMicPackets = 0;
    this.underruns = 0;
    this.overruns = 0;
    this.trims = 0;
    this.bufferMs = 0;
    this.micLevel = 0;
    this.lastDownlinkCodec = -1;
    this.workletUrl = null;
    this._generation = 0;
    this._lastResumeTryMs = 0;
    this._opusDecCreatedMs = -Infinity;
    this._opusDecStopped = false;
    // Raw Q72A packets held while AudioContext is not running (max 60 ms).
    this._preRoll = [];
  }

  _queuePreRoll(u8) {
    const copy = new Uint8Array(u8.byteLength);
    copy.set(u8);
    this._preRoll.push(copy);
    if (this._preRoll.length > 6) this._preRoll.shift();
  }

  _flushPreRoll() {
    if (!this._preRoll.length || !this.ctx || this.ctx.state !== 'running' || !this.playNode) return;
    const q = this._preRoll;
    this._preRoll = [];
    for (let i = 0; i < q.length; i++) this._playDownlink(q[i]);
  }

  // Reset downlink sequence state for a transport rebind (server restart):
  // the new server renumbers from low seq values, so a stale lastRxSeq
  // would drop its early packets as reordered for up to ~10 s. Touches
  // only sequence/concealment/pre-roll state — never the AudioContext,
  // worklet nodes or the mic (those keep running across a rebind).
  resetDownlinkSequenceState() {
    this.lastRxSeq = 0;
    this.lastTailL = 0;
    this.lastTailR = 0;
    this._preRoll = [];
  }

  // Stop every track of a stream obtained by one start attempt. Tolerates
  // fakes/streams without getTracks and tracks whose stop() throws.
  _stopStreamTracks(stream) {
    if (!stream) return;
    let tracks;
    try {
      tracks = typeof stream.getTracks === 'function' ? stream.getTracks() : [];
    } catch {
      return;
    }
    for (const tr of tracks || []) {
      try { tr.stop(); } catch { /* already stopped */ }
    }
  }

  _closeEncoder(encoder) {
    try { encoder?.close?.(); } catch { /* noop */ }
  }

  // Call synchronously inside user click gesture so Quest Browser unlocks AudioContext.
  prepareSync() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      return;
    }
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AC) return;
    this.ctx = new AC({ sampleRate: AUDIO_SAMPLE_RATE, latencyHint: 'interactive' });
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
  }

  async start({ enableSpeaker = true, enableMic = false, micStreamPromise = null, micCodec = null, aec = false } = {}) {
    this.prepareSync();
    if (!this.ctx || !this.ctx.audioWorklet) {
      this.onLog('audio: AudioWorklet unavailable');
      return;
    }
    this.running = true;
    const gen = ++this._generation;
    const blob = new Blob([WORKLET_SRC], { type: 'application/javascript' });
    this.workletUrl = URL.createObjectURL(blob);
    await this.ctx.audioWorklet.addModule(this.workletUrl);
    if (gen !== this._generation || !this.ctx) {
      // Stopped (or superseded by a newer start) while the worklet loaded:
      // do not create nodes or start the mic on a torn-down context. If the
      // caller already requested a mic stream, release it whenever it
      // settles so a late permission grant cannot leave the mic live; the
      // guard keeps a stream already claimed by a newer start untouched.
      if (enableMic && micStreamPromise) {
        Promise.resolve(micStreamPromise).then((s) => {
          if (s && s !== this.micStream) this._stopStreamTracks(s);
        }, () => {});
      }
      return;
    }

    if (enableSpeaker) {
      this.playNode = new AudioWorkletNode(this.ctx, 'q72-playout', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      this.playNode.port.onmessage = (ev) => {
        const d = ev.data;
        if (!d) return;
        this.bufferMs = +((d.avail / AUDIO_SAMPLE_RATE) * 1000).toFixed(1);
        this.underruns = d.underruns || 0;
        this.overruns = d.overruns || 0;
        this.trims = d.trims || 0;
      };
      this.playNode.connect(this.ctx.destination);
      this.initOpusDecoder();
    }

    if (enableMic) {
      await this.startMic({ micStreamPromise, micCodec, aec });
    }
  }

  initOpusDecoder() {
    if (typeof globalThis.AudioDecoder !== 'function') return;
    this._opusDecStopped = false;
    // Record the attempt time up front so even a throwing constructor or
    // configure() cannot be retried per packet by the recovery path.
    this._opusDecCreatedMs = performance.now();
    let dec;
    try {
      dec = new AudioDecoder({
        output: (audioData) => {
          if (dec !== this.opusDec) {
            // Stale callback from a replaced decoder: close, never post.
            try { audioData.close(); } catch { /* noop */ }
            return;
          }
          try {
            const frames = audioData.numberOfFrames;
            const ch = audioData.numberOfChannels;
            const l = new Float32Array(frames);
            const r = new Float32Array(frames);
            if (audioData.format && audioData.format.endsWith('-planar')) {
              audioData.copyTo(l, { planeIndex: 0, format: 'f32-planar' });
              if (ch > 1) audioData.copyTo(r, { planeIndex: 1, format: 'f32-planar' });
              else r.set(l);
            } else {
              const inter = new Float32Array(frames * ch);
              audioData.copyTo(inter, { planeIndex: 0, format: 'f32' });
              for (let i = 0; i < frames; i++) {
                l[i] = inter[i * ch];
                r[i] = ch > 1 ? inter[i * ch + 1] : inter[i * ch];
              }
            }
            if (!this.muted && this.playNode) {
              this.playNode.port.postMessage({ l, r }, [l.buffer, r.buffer]);
            }
          } finally {
            audioData.close();
          }
        },
        error: (e) => this._onOpusDecoderError(dec, e),
      });
      this.opusDec = dec;
      dec.configure({
        codec: 'opus',
        sampleRate: AUDIO_SAMPLE_RATE,
        numberOfChannels: 2,
      });
    } catch {
      if (!dec || this.opusDec === dec) this.opusDec = null;
    }
  }

  // WebCodecs closes a decoder when its error callback fires, so the closed
  // decoder is discarded and replaced (rate-limited) instead of silently
  // skipping every later Opus packet for the rest of the session.
  _onOpusDecoderError(dec, e) {
    if (dec !== this.opusDec) return; // stale: a decoder already replaced it
    this.onLog(`audio opus decode err: ${e?.message || e}`);
    this.opusDec = null;
    this._tryRecreateOpusDecoder();
  }

  _tryRecreateOpusDecoder() {
    if (this._opusDecStopped) return false;
    if (performance.now() - this._opusDecCreatedMs < OPUS_DECODER_RECOVERY_MS) return false;
    const prev = this.opusDec;
    this.initOpusDecoder();
    if (this.opusDec && this.opusDec !== prev) {
      this.rxOpusRecoveries++;
      return true;
    }
    return false;
  }

  onDownlinkDatagram(u8) {
    if (!this.running || !this.playNode || this.muted) return;
    // Hold at most 60 ms while AudioContext is suspended (pre-XR / Quest overlay)
    // and flush into the worklet as soon as it is running. Dropping here used to
    // throw away the pre-roll the 40 ms targetFill is supposed to start from.
    if (this.ctx && this.ctx.state !== 'running') {
      this._queuePreRoll(u8);
      const now = performance.now();
      if (now - this._lastResumeTryMs > 1000) {
        this._lastResumeTryMs = now;
        this.ctx.resume().then(() => this._flushPreRoll()).catch(() => {});
      }
      return;
    }
    this._flushPreRoll();
    this._playDownlink(u8);
  }

  _playDownlink(u8) {
    let pkt;
    try {
      pkt = decodeQ72A(u8);
    } catch {
      return;
    }
    // Sequence guard: drop late/reordered datagrams and synthesize one
    // decaying PLC frame per missing packet (diff - 1, capped at MAX_PLC_FRAMES), each
    // as long as the arriving frame (5/10/20 ms). The fade carries across frames so
    // audio never clicks or jumps backward.
    if (this.lastRxSeq > 0) {
      const diff = (pkt.seq - this.lastRxSeq) | 0;
      if (diff <= 0 && diff > -1000) {
        this.rxReordered++;
        return;
      }
      const plcFrames = Math.min(diff - 1, MAX_PLC_FRAMES);
      for (let f = 0; f < plcFrames; f++) {
        const plcL = new Float32Array(pkt.samplesPerCh);
        const plcR = new Float32Array(pkt.samplesPerCh);
        let vL = this.lastTailL;
        let vR = this.lastTailR;
        for (let i = 0; i < pkt.samplesPerCh; i++) {
          vL *= 0.985;
          vR *= 0.985;
          plcL[i] = vL;
          plcR[i] = vR;
        }
        this.lastTailL = vL;
        this.lastTailR = vR;
        this.rxPlcInserted++;
        this.playNode.port.postMessage({ l: plcL, r: plcR }, [plcL.buffer, plcR.buffer]);
      }
    }
    this.lastRxSeq = pkt.seq;
    this.rxPackets++;
    this.lastDownlinkCodec = pkt.codec;
    const stereo = (pkt.flags & AUDIO_FLAG.STEREO) !== 0;

    if (pkt.codec === AUDIO_CODEC.MULAW) {
      const frames = stereo ? pkt.payload.length >> 1 : pkt.payload.length;
      const l = new Float32Array(frames);
      const r = new Float32Array(frames);
      if (stereo) {
        decodeMuLawStereoToFloat32(pkt.payload, l, r);
      } else {
        for (let i = 0; i < frames; i++) {
          const v = ULAW_TO_LIN[pkt.payload[i]] * (1 / 32768);
          l[i] = v;
          r[i] = v;
        }
      }
      if (frames > 0) {
        this.lastTailL = l[frames - 1];
        this.lastTailR = r[frames - 1];
      }
      this.playNode.port.postMessage({ l, r }, [l.buffer, r.buffer]);
      return;
    }

    if (pkt.codec === AUDIO_CODEC.PCM16) {
      const dv = new DataView(pkt.payload.buffer, pkt.payload.byteOffset, pkt.payload.byteLength);
      const frames = stereo ? pkt.payload.byteLength >> 2 : pkt.payload.byteLength >> 1;
      const l = new Float32Array(frames);
      const r = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        if (stereo) {
          l[i] = dv.getInt16(i * 4, true) * (1 / 32768);
          r[i] = dv.getInt16(i * 4 + 2, true) * (1 / 32768);
        } else {
          const v = dv.getInt16(i * 2, true) * (1 / 32768);
          l[i] = v;
          r[i] = v;
        }
      }
      if (frames > 0) {
        this.lastTailL = l[frames - 1];
        this.lastTailR = r[frames - 1];
      }
      this.playNode.port.postMessage({ l, r }, [l.buffer, r.buffer]);
      return;
    }

    if (pkt.codec === AUDIO_CODEC.OPUS) {
      if (this.opusDec && this.opusDec.state === 'closed') {
        // Dead decoder (its error callback may not have run yet, or recovery
        // was rate-limited): discard it so this packet can replace it.
        this.opusDec = null;
      }
      if (!this.opusDec) this._tryRecreateOpusDecoder();
      if (this.opusDec && this.opusDec.state === 'configured') {
        try {
          this.opusDec.decode(
            new EncodedAudioChunk({
              type: 'key',
              timestamp: Math.round((pkt.rtpTs * 1_000_000) / AUDIO_SAMPLE_RATE),
              duration: Math.round((pkt.samplesPerCh * 1_000_000) / AUDIO_SAMPLE_RATE),
              data: pkt.payload,
            }),
          );
        } catch {
          /* ignore corrupt opus frame */
          if (this.opusDec && this.opusDec.state === 'closed') this.opusDec = null;
        }
      }
    }
  }

  async startMic({ micStreamPromise = null, micCodec = null, aec = false } = {}) {
    if (this.micActive || !this.ctx) return;
    // Generation for this attempt: stop()/stopMic() and any newer start
    // bump it, so a start still awaiting the stream or encoder support when
    // teardown/restart happens can tell it is stale, release what it
    // obtained, and return instead of resurrecting a stopped mic. Gating on
    // generation (not `running`) keeps direct startMic calls with a context
    // but running=false working, as existing callers/tests rely on.
    const gen = ++this._generation;
    const isStale = () => gen !== this._generation || !this.ctx;
    const discardStaleStream = (stream) => {
      this._stopStreamTracks(stream);
      if (this.micStream === stream) this.micStream = null;
    };
    // Keep the obtained stream in a local until every await has passed, so
    // a stale attempt can release exactly its own stream and never stop or
    // overwrite the stream of a newer start.
    let stream = null;
    // The click handler may have already called getUserMedia inside the user
    // gesture (pre-XR, so Quest Browser applies the constraints). Await it here:
    // a null/denied stream must return cleanly and never disturb speaker audio
    // or the video pipeline.
    if (micStreamPromise) {
      try {
        stream = await micStreamPromise;
      } catch {
        stream = null;
      }
      if (isStale()) {
        discardStaleStream(stream);
        return;
      }
      if (!stream) {
        this.onLog('audio mic: stream unavailable or permission denied');
        return;
      }
    } else {
      const mediaDevices = globalThis.navigator?.mediaDevices;
      if (!mediaDevices || !mediaDevices.getUserMedia) {
        this.onLog('audio mic: getUserMedia unavailable');
        return;
      }
      try {
        stream = await mediaDevices.getUserMedia({
          audio: {
            // AEC off by default: it adds latency and can notch the user's own
            // voice. ?aec=1 opts back in for speaker-heavy setups.
            echoCancellation: aec === true,
            noiseSuppression: true,
            autoGainControl: true,
            channelCount: 1,
            sampleRate: AUDIO_SAMPLE_RATE,
          },
          video: false,
        });
      } catch (e) {
        this.onLog(`audio mic denied/unavailable: ${e?.message || e}`);
        return;
      }
      if (isStale()) {
        discardStaleStream(stream);
        return;
      }
    }

    // Prefer Opus WebCodecs encoder if supported, otherwise fall back to zero-latency G.711 u-law.
    // The host advertises 'mulaw' when it has no Opus decoder (zero-CGO native Go path).
    this.useOpusMic = false;
    let encoder = null;
    if (micCodec !== 'mulaw' && typeof globalThis.AudioEncoder === 'function') {
      try {
        const sup = await AudioEncoder.isConfigSupported({
          codec: 'opus',
          sampleRate: AUDIO_SAMPLE_RATE,
          numberOfChannels: 1,
          bitrate: 32000,
        });
        if (isStale()) {
          discardStaleStream(stream);
          return;
        }
        if (sup && sup.supported) {
          encoder = new AudioEncoder({
            output: (chunk) => {
              const payload = new Uint8Array(chunk.byteLength);
              chunk.copyTo(payload);
              const samplesPerCh = samplesPerChFromOpusDuration(chunk.duration);
              this.emitMicPacket(AUDIO_CODEC.OPUS, samplesPerCh, payload, this.micLevel > 0.012);
            },
            error: () => {
              this.useOpusMic = false;
            },
          });
          this.opusEnc = encoder;
          encoder.configure({
            codec: 'opus',
            sampleRate: AUDIO_SAMPLE_RATE,
            numberOfChannels: 1,
            bitrate: 32000,
            opus: { frameDuration: 10000 },
          });
          this.useOpusMic = true;
        }
      } catch {
        if (!isStale()) this.useOpusMic = false;
      }
    }

    if (isStale()) {
      // Covers isConfigSupported rejecting while stale, where the catch
      // above falls through instead of returning at the in-try check.
      this._closeEncoder(encoder);
      if (encoder && this.opusEnc === encoder) this.opusEnc = null;
      discardStaleStream(stream);
      return;
    }

    this.micStream = stream;
    this.micSource = this.ctx.createMediaStreamSource(stream);
    this.capNode = new AudioWorkletNode(this.ctx, 'q72-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 1,
    });
    this.capNode.port.onmessage = (ev) => {
      if (!this.running || !this.micActive) return;
      const mono = ev.data;
      if (!(mono instanceof Float32Array) || mono.length !== 480) return;
      let sumSq = 0;
      for (let i = 0; i < mono.length; i++) sumSq += mono[i] * mono[i];
      this.micLevel = Math.sqrt(sumSq / mono.length);
      const voiced = this.micLevel > 0.012;

      if (this.useOpusMic && this.opusEnc && this.opusEnc.state === 'configured') {
        try {
          const ad = new AudioData({
            format: 'f32-planar',
            sampleRate: this.ctx.sampleRate || AUDIO_SAMPLE_RATE,
            numberOfFrames: mono.length,
            numberOfChannels: 1,
            timestamp: Math.round((this.micRtpTs * 1_000_000) / AUDIO_SAMPLE_RATE),
            data: mono,
          });
          try {
            this.opusEnc.encode(ad);
          } finally {
            ad.close();
          }
          return;
        } catch {
          this.useOpusMic = false;
        }
      }
      const ulaw = encodeMuLawFromFloat32(mono);
      this.emitMicPacket(AUDIO_CODEC.MULAW, 480, ulaw, voiced);
    };
    this.micSource.connect(this.capNode);
    this.micActive = true;
    this.onLog(`audio mic started (${this.useOpusMic ? 'opus' : 'mulaw'} 48kHz mono)`);
  }

  emitMicPacket(codec, samplesPerCh, payload, voiced) {
    this.micSeq = (this.micSeq % 0xffffffff) + 1;
    const rtpTs = this.micRtpTs >>> 0;
    this.micRtpTs = (this.micRtpTs + samplesPerCh) >>> 0;
    try {
      const dg = encodeQ72M({
        seq: this.micSeq,
        rtpTs,
        codec,
        flags: voiced ? AUDIO_FLAG.VAD : 0,
        samplesPerCh,
        payload,
      });
      this.txMicPackets++;
      this.onMicPacket(dg);
    } catch {
      /* ignore oversized */
    }
  }

  stopMic() {
    // Invalidate any start/startMic still awaiting the mic stream or
    // encoder support: when it resumes it must release what it obtained
    // instead of resurrecting the mic. Stale-attempt cleanup deliberately
    // does not call stopMic(), which would also tear down a newer start.
    this._generation++;
    this.micActive = false;
    try { this.micSource?.disconnect(); } catch { /* noop */ }
    try { this.capNode?.disconnect(); } catch { /* noop */ }
    if (this.micStream) {
      this._stopStreamTracks(this.micStream);
      this.micStream = null;
    }
    this._closeEncoder(this.opusEnc);
    this.opusEnc = null;
  }

  summary() {
    return {
      speakerRx: this.rxPackets,
      micTx: this.txMicPackets,
      micActive: this.micActive,
      micLevel: +this.micLevel.toFixed(3),
      bufferMs: this.bufferMs,
      underruns: this.underruns,
      overruns: this.overruns,
      trims: this.trims,
      codec: this.lastDownlinkCodec,
    };
  }

  async stop() {
    this.running = false;
    // Set before closing the decoder so no error callback (or later packet)
    // can recreate one after teardown; initOpusDecoder() clears it on restart.
    this._opusDecStopped = true;
    this.stopMic();
    try { this.playNode?.disconnect(); } catch { /* noop */ }
    this.playNode = null;
    try { this.opusDec?.close(); } catch { /* noop */ }
    this.opusDec = null;
    if (this.workletUrl) {
      URL.revokeObjectURL(this.workletUrl);
      this.workletUrl = null;
    }
    if (this.ctx) {
      try { await this.ctx.close(); } catch { /* noop */ }
      this.ctx = null;
    }
  }
}
