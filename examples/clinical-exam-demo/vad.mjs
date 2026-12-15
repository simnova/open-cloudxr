// Energy-based voice activity detection for 16 kHz mono PCM16 audio.
// 20 ms frames (320 samples), RMS > 0.02 (full scale) starts speech,
// 400 ms of silence closes an utterance, utterances shorter than 300 ms
// are discarded as clicks. Pure and dependency-free so it is trivially
// unit-testable offline.

export const SAMPLE_RATE = 16000;
export const FRAME_MS = 20;
export const FRAME_SAMPLES = 320; // 20 ms @ 16 kHz
export const RMS_THRESHOLD = 0.02;
export const HANG_MS = 400;
export const MIN_UTTERANCE_MS = 300;

// RMS of one frame of int16 samples, normalized to 0..1 full scale.
export function frameRms(samples) {
  if (!samples || samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] / 32768;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / samples.length);
}

// Decode a Buffer/Uint8Array of little-endian PCM16 into Int16Array,
// carrying a trailing odd byte in `pending` (returned for the next chunk).
export function pcmBytesToInt16(bytes, pending = null) {
  let buf = bytes;
  if (pending && pending.length > 0) {
    buf = Buffer.concat([Buffer.from(pending), Buffer.from(bytes)]);
  }
  const evenLen = buf.length - (buf.length % 2);
  const out = new Int16Array(evenLen / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = buf.readInt16LE(i * 2);
  }
  const rest = evenLen < buf.length ? buf.subarray(evenLen) : null;
  return { samples: out, pending: rest && rest.length ? Buffer.from(rest) : null };
}

export class VadSegmenter {
  constructor({
    frameSamples = FRAME_SAMPLES,
    threshold = RMS_THRESHOLD,
    hangFrames = Math.round(HANG_MS / FRAME_MS),
    minFrames = Math.round(MIN_UTTERANCE_MS / FRAME_MS),
  } = {}) {
    this.frameSamples = frameSamples;
    this.threshold = threshold;
    this.hangFrames = hangFrames;
    this.minFrames = minFrames;
    this.reset();
  }

  reset() {
    this.inSpeech = false;
    this.frames = [];
    this.speechFrames = 0;
    this.silenceRun = 0;
    this.leftover = null; // Int16Array tail shorter than one frame
  }

  // Feed one frame; returns a completed utterance (Int16Array) or null.
  pushFrame(frame) {
    const rms = frameRms(frame);
    if (!this.inSpeech) {
      if (rms <= this.threshold) return null;
      this.inSpeech = true;
      this.frames = [frame.slice()];
      this.speechFrames = 1;
      this.silenceRun = 0;
      return null;
    }
    this.frames.push(frame.slice());
    if (rms > this.threshold) {
      this.speechFrames++;
      this.silenceRun = 0;
      return null;
    }
    this.silenceRun++;
    if (this.silenceRun >= this.hangFrames) return this._close();
    return null;
  }

  // Feed an arbitrary chunk of samples; returns any completed utterances.
  pushSamples(samples) {
    const done = [];
    let data = samples;
    if (this.leftover && this.leftover.length > 0) {
      const merged = new Int16Array(this.leftover.length + samples.length);
      merged.set(this.leftover, 0);
      merged.set(samples, this.leftover.length);
      data = merged;
    }
    let off = 0;
    while (off + this.frameSamples <= data.length) {
      const frame = data.subarray(off, off + this.frameSamples);
      off += this.frameSamples;
      const utt = this.pushFrame(frame);
      if (utt) done.push(utt);
    }
    this.leftover =
      off < data.length ? Int16Array.from(data.subarray(off)) : null;
    return done;
  }

  // End of stream: emit the in-progress utterance if long enough.
  flush() {
    if (!this.inSpeech) return null;
    return this._close();
  }

  _close() {
    const keep = this.frames.length - this.silenceRun;
    const speechFrames = this.speechFrames;
    const frames = this.frames;
    this.inSpeech = false;
    this.frames = [];
    this.speechFrames = 0;
    this.silenceRun = 0;
    if (speechFrames < this.minFrames || keep <= 0) return null;
    const out = new Int16Array(keep * this.framesFrameLen(frames));
    let off = 0;
    for (let i = 0; i < keep; i++) {
      out.set(frames[i], off);
      off += frames[i].length;
    }
    return out;
  }

  framesFrameLen(frames) {
    return frames.length > 0 ? frames[0].length : this.frameSamples;
  }
}

// Convenience one-shot helper: split a whole PCM16 buffer into utterances.
export function segmentUtterances(samples, options) {
  const vad = new VadSegmenter(options);
  const out = vad.pushSamples(samples);
  const tail = vad.flush();
  if (tail) out.push(tail);
  return out;
}
