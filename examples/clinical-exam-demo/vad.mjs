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
// Hot-mic tuning: short pre-roll so plosives at speech onset are not
// clipped (low latency), plus a hard upper bound so a stuck mic /
// continuous noise can never build an unbounded utterance buffer.
export const PRE_ROLL_MS = 160;
export const PRE_ROLL_FRAMES = Math.round(PRE_ROLL_MS / FRAME_MS); // 8
export const MAX_UTTERANCE_MS = 30000;
export const MAX_UTTERANCE_FRAMES = Math.round(MAX_UTTERANCE_MS / FRAME_MS); // 1500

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
  let buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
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
    preRollFrames = PRE_ROLL_FRAMES,
    maxFrames = MAX_UTTERANCE_FRAMES,
    tailFrames = 0,
    onSpeechStart = null,
    onSpeechDiscard = null,
  } = {}) {
    this.frameSamples = frameSamples;
    this.threshold = threshold;
    this.hangFrames = hangFrames;
    this.minFrames = minFrames;
    this.preRollFrames = Math.max(0, preRollFrames | 0);
    this.maxFrames = Math.max(1, maxFrames | 0);
    // Silent frames kept after the last loud one, for quiet final sounds.
    this.tailFrames = Math.max(0, tailFrames | 0);
    this.onSpeechStart = typeof onSpeechStart === "function" ? onSpeechStart : null;
    this.onSpeechDiscard = typeof onSpeechDiscard === "function" ? onSpeechDiscard : null;
    this.reset();
  }

  reset() {
    const wasCapturing = this.inSpeech;
    this.inSpeech = false;
    this.frames = [];
    this.speechFrames = 0;
    this.silenceRun = 0;
    this.leftover = null; // Int16Array tail shorter than one frame
    this.preRoll = []; // ring of recent silence frames for onset pre-roll
    // A reset while capturing discards an in-progress utterance (e.g. the
    // mic loop dropping busy/suppressed audio): notify so a queued onset
    // snapshot can be dropped instead of leaking into the next turn.
    if (wasCapturing) this._fireSpeechDiscard();
  }

  // True while an utterance is being captured (drives "capturing" status).
  get capturing() {
    return this.inSpeech;
  }

  _fireSpeechStart() {
    if (!this.onSpeechStart) return;
    try {
      this.onSpeechStart();
    } catch {
      // a gaze-snapshot / status hook must never break segmentation
    }
  }

  _fireSpeechDiscard() {
    if (!this.onSpeechDiscard) return;
    try {
      this.onSpeechDiscard();
    } catch {
      // snapshot bookkeeping must never break segmentation
    }
  }

  // Feed one frame; returns a completed utterance (Int16Array) or null.
  pushFrame(frame) {
    const rms = frameRms(frame);
    if (!this.inSpeech) {
      if (rms <= this.threshold) {
        // Silence: keep a bounded pre-roll ring for the next onset.
        if (this.preRollFrames > 0) {
          this.preRoll.push(frame.slice());
          if (this.preRoll.length > this.preRollFrames) this.preRoll.shift();
        }
        return null;
      }
      this.inSpeech = true;
      // Prepend pre-roll so the first ~160 ms are not clipped, then
      // start counting real speech frames from this trigger frame.
      this.frames = [...this.preRoll.map((f) => f.slice()), frame.slice()];
      this.preRoll = [];
      this.speechFrames = 1;
      this.silenceRun = 0;
      this._fireSpeechStart();
      if (this.frames.length >= this.maxFrames) return this._close();
      return null;
    }
    this.frames.push(frame.slice());
    if (rms > this.threshold) {
      this.speechFrames++;
      this.silenceRun = 0;
    } else {
      this.silenceRun++;
      if (this.silenceRun >= this.hangFrames) return this._close();
    }
    // Bounded length: force-close a runaway utterance instead of
    // buffering mic audio without limit.
    if (this.frames.length >= this.maxFrames) return this._close();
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

  // Snapshot of the voiced portion so far (frames minus the trailing
  // silence run), without mutating capture state. Used only by optional
  // early-STT speculation; segmentation (_close) is unchanged.
  snapshotVoiced() {
    if (!this.inSpeech || !this.frames || this.frames.length === 0) return null;
    const keep = this.frames.length - this._cutFrames();
    if (keep <= 0) return null;
    const width = this.framesFrameLen(this.frames);
    const out = new Int16Array(keep * width);
    let off = 0;
    for (let i = 0; i < keep; i++) {
      out.set(this.frames[i], off);
      off += this.frames[i].length;
    }
    return out;
  }

  // Trailing silent frames left out of the utterance.
  _cutFrames() {
    return Math.max(0, this.silenceRun - this.tailFrames);
  }

  _close() {
    const keep = this.frames.length - this._cutFrames();
    const speechFrames = this.speechFrames;
    const frames = this.frames;
    this.inSpeech = false;
    this.frames = [];
    this.speechFrames = 0;
    this.silenceRun = 0;
    // Seed the next utterance's pre-roll from the trailing silent frames
    // being cut from this one, so speech restarting right after the
    // close still gets a full pre-roll. When still loud (force-close at
    // MAX_UTTERANCE_FRAMES) silenceRun is 0 and nothing is seeded, so
    // voiced audio is never repeated.
    this.preRoll = [];
    if (this.preRollFrames > 0 && keep < frames.length) {
      const seedCount = Math.min(frames.length - keep, this.preRollFrames);
      this.preRoll = frames.slice(frames.length - seedCount).map((f) => f.slice());
    }
    if (speechFrames < this.minFrames || keep <= 0) {
      this._fireSpeechDiscard();
      return null;
    }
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
