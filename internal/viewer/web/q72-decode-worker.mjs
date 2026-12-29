// Ratchet #40: dedicated Web Worker for Q72S ingest + dual HEVC decode +
// stereo assembly. Module worker served at /q72-decode-worker.mjs via the
// existing go:embed web/* viewer handler.
//
// The main thread transfers each incoming Q72S uni-stream ReadableStream here
// and receives completed stereo VideoFrame pairs (transferable, moved with
// [L, R]) plus telemetry. All wire/decode logic below mirrors the main-thread
// path in q72-viewer.mjs exactly (same ChunkBuffer/consumeEyeStream semantics,
// same StereoAssembler parameters, same decoder configure options, same
// PENDING_CAP bounds) so counters and pairing behavior stay identical; only
// the executing thread changes.
//
// Clock sync: the main thread passes mainTimeOrigin (its performance.timeOrigin)
// on init. Every receipt/decode/needKey timestamp here is stamped with winNow()
// on the exact Window clock so wireLat/decLat/ageAtSub arithmetic on the main
// thread stays valid:
//   winNow() = performance.now() + (self.performance.timeOrigin - mainTimeOrigin)
//
// This module is importable under Node (no worker wiring runs there) so the
// pure helpers can be unit-tested; registration happens only when actually
// running as a dedicated worker global.
import { AU_CAP, decodeFrameHeader, FRAME_HDR_LEN, HVCC_CAP, StereoAssembler } from "./q72-wire.mjs";

export const STREAM_READ_MS = 2000; // bounded single-stream read budget (mirrors viewer)
export const FIN_WAIT_MS = 250; // bounded wait for FIN after AU (mirrors viewer)
export const PENDING_CAP = 32; // bounded decode-flight / key-hvcC map per eye (mirrors viewer)

// ---- Window-clock conversion: (workerNowMs + workerTimeOrigin - mainTimeOrigin) ----
export function windowNowMs(workerNowMs, workerTimeOrigin, mainTimeOrigin) {
  const workerOrigin = Number.isFinite(workerTimeOrigin) ? workerTimeOrigin : 0;
  const mainOrigin = Number.isFinite(mainTimeOrigin) ? mainTimeOrigin : 0;
  return workerNowMs + (workerOrigin - mainOrigin);
}

// ---- HEVC codec derivation from wire hvcC (ISO 14496-15) ----
// Exact mirror of q72-viewer.mjs deriveHevcCodec. Throws on malformed hvcC;
// caller treats as needKey + drop (no orphan state).
export function deriveHevcCodec(hvcc) {
  if (!(hvcc instanceof Uint8Array) || hvcc.length < 13) throw new Error("hvcc too short");
  if (hvcc[0] !== 1) throw new Error("hvcc version != 1");
  const space = (hvcc[1] >> 6) & 3,
    tier = (hvcc[1] >> 5) & 1,
    profile = hvcc[1] & 0x1f;
  const compat = ((hvcc[2] << 24) | (hvcc[3] << 16) | (hvcc[4] << 8) | hvcc[5]) >>> 0;
  const level = hvcc[12];
  if (profile < 1 || profile > 3) throw new Error(`hvcc profile ${profile} unsupported (1-3)`);
  if (level === 0) throw new Error("hvcc level 0 invalid");
  const spaceStr = ["", "A", "B", "C"][space];
  const hex = compat.toString(16); // compat flags, minimal lowercase hex
  return `hvc1.${spaceStr}${profile}.${hex}.L${level}.${tier ? "H" : "B"}0`;
}

// Byte-exact hvcC comparison. The codec string above carries only profile,
// compatibility, tier and level, so two hvcC blobs with different SPS/PPS
// (e.g. another raster at the same level from a restarted encoder) derive
// the same string; the decoder must still be reconfigured with the new
// description when the bytes differ.
export function hvccBytesEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// ---- Buffered chunk handling: retain remainder, never silently discard ----
// Exact mirror of q72-viewer.mjs ChunkBuffer, with an injectable clock so all
// deadlines use the synced Window clock inside the worker.
function streamToReader(stream) {
  // Browser WebTransportReceiveStream is itself a ReadableStream.
  if (stream && typeof stream.getReader === "function") return stream.getReader();
  if (stream && stream.readable && typeof stream.readable.getReader === "function") {
    return stream.readable.getReader(); // compat fallback only
  }
  throw new Error("stream not readable");
}

export class ChunkBuffer {
  constructor(nowFn = () => performance.now()) {
    this.left = null;
    this._now = nowFn;
  }
  // Read n bytes into a fresh Uint8Array. When deadline is Infinity (waiting
  // between frames on a persistent Q72S stream), returns null cleanly on FIN
  // when 0 bytes of the next record were read.
  async readExactly(reader, n, cap, deadline, allowCleanFinAtStart = false) {
    if (!Number.isInteger(n) || n < 1) throw new Error("read length invalid");
    if (n > cap) throw new Error("read cap exceeded");
    const out = new Uint8Array(n);
    let off = 0;
    if (this.left && this.left.length) {
      const k = Math.min(this.left.length, n);
      out.set(this.left.subarray(0, k), 0);
      off = k;
      this.left = k < this.left.length ? this.left.subarray(k) : null;
      if (off === n) return out;
    }
    while (off < n) {
      let r;
      if (Number.isFinite(deadline)) {
        const ms = deadline - this._now();
        if (!(ms > 0)) throw new Error("read-timeout (deadline)");
        let tid;
        try {
          r = await Promise.race([
            reader.read(),
            new Promise((_, rej) => {
              tid = setTimeout(() => rej(new Error("read-timeout")), ms);
            }),
          ]);
        } finally {
          clearTimeout(tid);
        }
      } else {
        r = await reader.read();
      }
      if (r.done) {
        if (allowCleanFinAtStart && off === 0) return null;
        throw new Error(`stream FIN early (need ${n - off}B more)`);
      }
      const v = r.value;
      if (!v || !v.length) continue;
      const need = n - off;
      if (v.length <= need) {
        out.set(v, off);
        off += v.length;
      } else {
        out.set(v.subarray(0, need), off);
        off = n;
        this.left = v.subarray(need);
      }
    }
    return out;
  }
}

// Consume an incoming eye uni-stream: supports both long-lived persistent 'Q72S'
// streams (back-to-back self-delimited Q72F records with zero per-frame stream
// opens) and legacy single-frame 'Q72F' streams (strict FIN, no trailing bytes).
// Exact mirror of q72-viewer.mjs consumeEyeStream; opts.nowFn defaults to the
// local performance clock and the engine passes its synced winNow() so every
// deadline lives on the Window clock.
export async function consumeEyeStream(stream, onFrame, opts = {}) {
  const budgetMs = opts.budgetMs ?? STREAM_READ_MS;
  const isRunning = opts.isRunning ?? (() => true);
  const nowFn = opts.nowFn ?? (() => performance.now());
  const reader = streamToReader(stream);
  const buf = new ChunkBuffer(nowFn);
  try {
    const magic = await buf.readExactly(reader, 4, 4, nowFn() + budgetMs);
    if (magic[0] === 0x51 && magic[1] === 0x37 && magic[2] === 0x32 && magic[3] === 0x53) {
      let count = 0;
      while (isRunning()) {
        const hdrBytes = await buf.readExactly(reader, FRAME_HDR_LEN, FRAME_HDR_LEN, Infinity, true);
        if (!hdrBytes) return { mode: "Q72S", count }; // clean EOF at record boundary
        if (!isRunning()) return { mode: "Q72S", count };
        const h = decodeFrameHeader(hdrBytes);
        const deadline = nowFn() + budgetMs;
        let hvcc = null;
        if (h.hvccLen > 0) hvcc = await buf.readExactly(reader, h.hvccLen, HVCC_CAP, deadline);
        const au = await buf.readExactly(reader, h.auLen, AU_CAP, deadline);
        onFrame(h, hvcc, au);
        count++;
      }
      return { mode: "Q72S", count };
    }
    const deadline = nowFn() + budgetMs;
    const restHdr = await buf.readExactly(reader, FRAME_HDR_LEN - 4, FRAME_HDR_LEN - 4, deadline);
    const hdrBytes = new Uint8Array(FRAME_HDR_LEN);
    hdrBytes.set(magic, 0);
    hdrBytes.set(restHdr, 4);
    const h = decodeFrameHeader(hdrBytes);
    let hvcc = null;
    if (h.hvccLen > 0) hvcc = await buf.readExactly(reader, h.hvccLen, HVCC_CAP, deadline);
    const au = await buf.readExactly(reader, h.auLen, AU_CAP, deadline);
    if (buf.left && buf.left.length) throw new Error("trailing bytes after AU");
    const finMs = Math.min(FIN_WAIT_MS, Math.max(1, deadline - nowFn()));
    let tid;
    let tail;
    try {
      tail = await Promise.race([
        reader.read(),
        new Promise((res) => {
          tid = setTimeout(() => res({ timeout: true }), finMs);
        }),
      ]);
    } finally {
      clearTimeout(tid);
    }
    if (tail && tail.timeout) throw new Error("no FIN (timeout) after AU");
    if (!tail.done || (tail.value && tail.value.length)) throw new Error("trailing bytes after AU");
    onFrame(h, hvcc, au);
    return { mode: "Q72F", count: 1 };
  } catch (e) {
    try {
      if (typeof reader.cancel === "function") await reader.cancel(e.message);
    } catch {
      /* noop */
    }
    throw e;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* noop */
    }
  }
}

// Dedicated decode engine: everything the main thread used to do for XR mode
// (consumeEyeStream + ChunkBuffer + per-eye VideoDecoder + StereoAssembler),
// posting completed pairs and full telemetry back to the main thread.
export class DecodeWorkerEngine {
  constructor(postFn) {
    this._postFn = postFn;
    this.mainTimeOrigin = 0;
    this._holdMs = 140; // mirrors Q72Viewer: new StereoAssembler({holdMs:140, encodeHoldMs:300})
    this._encodeHoldMs = 300;
    this.epoch = 0; // viewer generation stamped on each transferred stream
    this.running = false;
    this._activeStreams = new Set();
    this._freshState();
  }

  _freshState() {
    this.asm = new StereoAssembler({ holdMs: this._holdMs, encodeHoldMs: this._encodeHoldMs });
    this.decoders = [null, null];
    this.configured = [false, false];
    this.configCodec = [null, null];
    this.configHvcc = [null, null]; // hvcC bytes last configured per eye (copy)
    this.pendingDecode = [new Map(), new Map()]; // ts(us poseSeq) -> header, bounded
    this.keyHvcc = [new Map(), new Map()]; // poseSeq -> hvcc for paired-key config
    this.decodedCount = [0, 0];
    this.orphanOutputs = 0;
    this.reconfigs = 0;
    this.ingressStalls = 0;
    this.lastReceiptMs = 0;
    this.lastAuBytes = [0, 0];
    this._auBytesDelta = 0; // AU bytes since the last stats flush (HUD bitrate input)
    for (let eye = 0; eye < 2; eye++) this.makeDecoder(eye);
  }

  // Window clock: performance.now() + (self.performance.timeOrigin - mainTimeOrigin)
  winNow() {
    const perf = typeof self !== "undefined" && self.performance ? self.performance : performance;
    return windowNowMs(perf.now(), perf.timeOrigin, this.mainTimeOrigin);
  }

  // Absolute counter snapshot carried as statsDelta on every outbound message.
  // Counter fields are absolute (idempotent re-application on the main thread);
  // auBytesDelta is the only incremental field because the main thread consumes
  // (zeroes) its HUD accumulator independently.
  _statsDelta() {
    const snap = {
      decodedCount: [this.decodedCount[0], this.decodedCount[1]],
      orphanOutputs: this.orphanOutputs,
      reconfigs: this.reconfigs,
      ingressStalls: this.ingressStalls,
      lastReceiptMs: this.lastReceiptMs,
      lastAuBytes: [this.lastAuBytes[0], this.lastAuBytes[1]],
      auBytesDelta: this._auBytesDelta,
      configured: [this.configured[0], this.configured[1]],
      asm: {
        needKey: this.asm.needKey,
        needKeySince: this.asm.needKeySince,
        droppedDep: this.asm.droppedDep,
        expiredDrops: this.asm.expiredDrops,
        mismatchRefused: this.asm.mismatchRefused,
        paired: this.asm.paired,
        superseded: [this.asm.slots[0].superseded, this.asm.slots[1].superseded],
      },
    };
    this._auBytesDelta = 0;
    return snap;
  }

  _post(msg, transfer) {
    this._postFn(msg, transfer);
  }

  _postEvent(type, extra = {}) {
    this._postFn({ type, ...extra, statsDelta: this._statsDelta() });
  }

  _setNeedKey() {
    try {
      this.asm._setNeedKey(this.winNow());
    } catch {
      this.asm.needKey = true;
    }
  }

  handleMessage(msg) {
    if (!msg || typeof msg.type !== "string") return;
    switch (msg.type) {
      case "init": {
        this.mainTimeOrigin = Number.isFinite(msg.mainTimeOrigin)
          ? msg.mainTimeOrigin
          : (typeof self !== "undefined" && self.performance?.timeOrigin) || 0;
        if (Number.isFinite(msg.holdMs) && msg.holdMs > 0) this._holdMs = msg.holdMs;
        if (Number.isFinite(msg.encodeHoldMs) && msg.encodeHoldMs > 0) this._encodeHoldMs = msg.encodeHoldMs;
        // Fresh assembler/decoder state under the synced clock.
        for (const d of this.decoders) {
          try {
            d?.close();
          } catch {
            /* noop */
          }
        }
        this._freshState();
        this.running = true;
        this._postEvent("ready");
        break;
      }
      case "stream": {
        const readable = msg.readable;
        if (Number.isInteger(msg.epoch)) this.epoch = msg.epoch;
        if (!readable) {
          this._setNeedKey();
          this._postEvent("stream-error", { message: "stream message without readable" });
          break;
        }
        void this._runStream(readable, this.epoch);
        break;
      }
      case "need-key": {
        // Forwarded from a main-thread XR space/visibility reset.
        this._setNeedKey();
        this._postEvent("needkey");
        break;
      }
      case "reset":
      case "stop": {
        this._reset();
        break;
      }
      default:
        break;
    }
  }

  _reset() {
    this.epoch++; // invalidate in-flight stream loops (stale-epoch guard)
    this.running = false;
    for (const s of this._activeStreams) {
      try {
        // A stream still being read is locked: cancel() rejects, never throws.
        s.cancel?.("reset")?.catch?.(() => {});
      } catch {
        /* noop */
      }
    }
    this._activeStreams.clear();
    for (const d of this.decoders) {
      try {
        d?.close();
      } catch {
        /* noop */
      }
    }
    this._freshState();
    // No statsDelta: the main thread terminates us right after reset on stop.
    try {
      this._post({ type: "reset-ok" });
    } catch {
      /* noop */
    }
  }

  async _runStream(readable, epochAtStart) {
    this._activeStreams.add(readable);
    try {
      const res = await consumeEyeStream(readable, (h, hvcc, au) => this.onWireFrame(h, hvcc, au), {
        nowFn: () => this.winNow(),
        isRunning: () => this.running && epochAtStart === this.epoch,
      });
      if (epochAtStart === this.epoch) {
        this._postEvent("stream-end", { mode: res.mode, count: res.count });
      }
    } catch (e) {
      if (epochAtStart === this.epoch) {
        // Mirror the main-thread stream-reject path: demand a fresh paired key.
        this._setNeedKey();
        this._postEvent("stream-error", { message: String((e && e.message) || e) });
      }
    } finally {
      this._activeStreams.delete(readable);
    }
  }

  // ---- Mirror of Q72Viewer.onWireFrame (winNow-stamped) ----
  onWireFrame(h, hvcc, au) {
    const now = this.winNow();
    if (this.lastReceiptMs && now - this.lastReceiptMs > 30) {
      this.ingressStalls++;
      this._postEvent("stall");
    }
    this.lastReceiptMs = now;
    h._recvMs = now; // complete AU on the synced Window clock
    h._au = au;
    this.lastAuBytes[h.eye] = au?.byteLength || 0;
    this._auBytesDelta += this.lastAuBytes[h.eye];
    // Cache key hvcC by identity for paired-config (both eyes before submit).
    if (h.isKey && hvcc) {
      const km = this.keyHvcc[h.eye];
      if (km.size >= PENDING_CAP) km.delete(km.keys().next().value);
      km.set(h.poseSeq, hvcc);
    }
    // LTR refresh recovery: a configured decoder can apply an LTR P-frame
    // without a keyframe/reset. Clear global needKey so admission doesn't
    // reject it as "need-key" (per-eye decoder remains configured).
    if (h.isLtrRefresh && this.configured[h.eye]) {
      this.asm.needKey = false;
      this.asm.needKeySince = 0;
    }
    const adm = this.asm.admit(h, now);
    if (!adm.admit) {
      if (adm.reason !== "stale-epoch") {
        this._postEvent("drop", {
          eye: h.eye,
          poseSeq: h.poseSeq,
          reason: adm.reason,
          message: `drop poseSeq=${h.poseSeq} eye=${h.eye}: ${adm.reason}`,
        });
      } else {
        // Counters unchanged on the stale-epoch path; still flush telemetry so
        // the main-thread mirror never lags a beat after recovery churn.
        this._postEvent("telemetry");
      }
      return;
    }
    // Drain in actual dependency order: submit parent before child even if
    // the child stream completed first (buffered in assembler.encodeBuf).
    for (let eye = 0; eye < 2; eye++) {
      let nxt;
      while ((nxt = this.asm.nextReady(eye))) {
        if (!this.submitEncoded(nxt, now)) break;
      }
    }
  }

  // ---- Mirror of Q72Viewer.submitEncoded ----
  submitEncoded(h, recvMs) {
    const now = recvMs;
    if (h.isKey) {
      // Paired-IDR config: require the stored hvcC, same epoch already paired
      // in the assembler. Configure ONLY by the real key.
      const hvcc = this.keyHvcc[h.eye].get(h.poseSeq);
      if (!hvcc) {
        this._postEvent("drop", {
          eye: h.eye,
          poseSeq: h.poseSeq,
          reason: "missing-hvcc",
          message: `drop key eye=${h.eye}: missing hvcC`,
        });
        return true;
      }
      let codec;
      try {
        codec = deriveHevcCodec(hvcc);
      } catch (e) {
        this._postEvent("drop", {
          eye: h.eye,
          poseSeq: h.poseSeq,
          reason: "bad-hvcc",
          message: `drop key: bad hvcC (${e.message})`,
        });
        return true;
      }
      let didReconfigure = false;
      try {
        const dec = this._ensureDecoder(h.eye);
        if (!dec) throw new Error("VideoDecoder unavailable in worker");
        if (
          !this.configured[h.eye] ||
          this.configCodec[h.eye] !== codec ||
          !hvccBytesEqual(this.configHvcc[h.eye], hvcc)
        ) {
          dec.configure({
            codec,
            description: hvcc,
            optimizeForLatency: true,
            latencyMode: "realtime",
            hardwareAcceleration: "prefer-hardware",
          });
          this.configured[h.eye] = true;
          this.configCodec[h.eye] = codec;
          this.configHvcc[h.eye] = hvcc.slice();
          this.reconfigs++;
          didReconfigure = true;
        }
      } catch (e) {
        // The assembler cleared needKey when it paired this key: demand another
        // one. The replacement decoder is made lazily by that key, so repeated
        // failures cost at most one decoder per IDR.
        this.pendingDecode[h.eye].clear();
        this._discardDecoder(h.eye);
        this._setNeedKeyFrom(now);
        this.configured[h.eye] = false;
        this.configCodec[h.eye] = null;
        this.configHvcc[h.eye] = null;
        this._postEvent("drop", {
          eye: h.eye,
          poseSeq: h.poseSeq,
          reason: "configure-failed",
          message: `drop key eye=${h.eye}: configure failed (${(e && e.message) || e})`,
        });
        return true;
      }
      this.keyHvcc[h.eye].delete(h.poseSeq);
      if (didReconfigure) this._postEvent("reconfigured", { eye: h.eye, codec });
    }
    if (!this.configured[h.eye]) {
      // Await a paired key, and make sure one is actually being requested.
      if (!this.asm.needKey) {
        this._setNeedKeyFrom(now);
        this._postEvent("needkey");
      }
      return true;
    }
    const dec = this._ensureDecoder(h.eye);
    if (!dec) {
      this._postEvent("drop", {
        eye: h.eye,
        poseSeq: h.poseSeq,
        reason: "no-decoder",
        message: `drop poseSeq=${h.poseSeq} eye=${h.eye}: no decoder in worker`,
      });
      return true;
    }
    if (typeof dec.decodeQueueSize === "number" && dec.decodeQueueSize >= PENDING_CAP) {
      this._setNeedKeyFrom(now);
      this._postEvent("drop", {
        eye: h.eye,
        poseSeq: h.poseSeq,
        reason: "backpressure",
        message: `decoder${h.eye} queue backpressure (${dec.decodeQueueSize}); requesting IDR`,
      });
      return false;
    }
    const chunkType = h.isKey ? "key" : "delta";
    const ts = h.poseSeq;
    const map = this.pendingDecode[h.eye];
    if (map.size >= PENDING_CAP) map.delete(map.keys().next().value);
    map.set(ts, h);
    try {
      dec.decode(new EncodedVideoChunk({ type: chunkType, timestamp: ts, duration: 11111, data: h._au }));
    } catch (e) {
      map.delete(ts);
      // This eye's reference chain is broken: accept nothing but a paired key,
      // so an LTR refresh cannot cancel the request.
      this.configured[h.eye] = false;
      this._setNeedKeyFrom(now);
      this._postEvent("drop", {
        eye: h.eye,
        poseSeq: h.poseSeq,
        reason: "submit-failed",
        message: `decode submit failed eye=${h.eye}: ${e.message}`,
      });
    }
    return true;
  }

  _setNeedKeyFrom(nowMs) {
    try {
      this.asm._setNeedKey(nowMs);
    } catch {
      this.asm.needKey = true;
    }
  }

  makeDecoder(eye) {
    let dec = null;
    try {
      if (typeof VideoDecoder === "function") {
        dec = new VideoDecoder({
          // Key output.timestamp (µs integer poseSeq) -> header; bounded map, so
          // concurrent decodes never overwrite each other's identity.
          // Callbacks from a decoder that has since been replaced are inert.
          output: (frame) => {
            if (this.decoders[eye] === dec) {
              this._onDecoded(eye, frame);
              return;
            }
            this.orphanOutputs++;
            try {
              frame.close();
            } catch {
              /* noop */
            }
          },
          error: (e) => {
            if (this.decoders[eye] === dec) this._onDecoderError(eye, e);
          },
        });
      }
    } catch {
      dec = null;
    }
    this.decoders[eye] = dec;
    this.configured[eye] = false;
    this.configCodec[eye] = null;
    this.configHvcc[eye] = null;
    return dec;
  }

  _ensureDecoder(eye) {
    const dec = this.decoders[eye];
    return dec && dec.state !== "closed" ? dec : this.makeDecoder(eye);
  }

  // Detach first so any callback fired by close() is already stale.
  _discardDecoder(eye) {
    const dec = this.decoders[eye];
    this.decoders[eye] = null;
    try {
      dec?.close();
    } catch {
      /* already closed */
    }
  }

  _onDecoderError(eye, e) {
    // Drop flight map, mark unconfigured, demand key. Per WebCodecs the decoder
    // is already closed when its error callback fires and can never be reused:
    // discard it here; the next paired key creates and configures a new one.
    this.pendingDecode[eye].clear();
    this.configured[eye] = false;
    this.configCodec[eye] = null;
    this.configHvcc[eye] = null;
    this._setNeedKey();
    this._discardDecoder(eye);
    this._postEvent("decoder-error", {
      eye,
      message: `decoder${eye} error ${e && e.message ? e.message : e}; needKey (flight cleared)`,
    });
  }

  // ---- Mirror of Q72Viewer.onDecoded + the pairing half of retainPair ----
  _onDecoded(eye, frame) {
    const now = this.winNow();
    const ts = frame && typeof frame.timestamp === "number" ? Math.round(frame.timestamp) : NaN;
    const map = this.pendingDecode[eye];
    const h = map.get(ts);
    if (!Number.isFinite(ts) || !h) {
      this.orphanOutputs++;
      try {
        frame.close();
      } catch {
        /* noop */
      }
      this._postEvent("orphan", { eye });
      return; // never backlog unknown output
    }
    map.delete(ts);
    frame._poseSeq = h.poseSeq;
    frame._epoch = h.epoch;
    frame._recvMs = h._recvMs;
    frame._sampleMs = h.sampleMs;
    frame._capC2W = h.c2w;
    frame._capProj = h.proj;
    frame._topDown = !!h.topDown;
    const dropped = this.asm.slots[eye].set(frame); // latest-frame-wins: closes superseded
    if (dropped) {
      this._postEvent("drop", {
        eye,
        poseSeq: h.poseSeq,
        reason: "superseded",
        message: `eye${eye} superseded close poseSeq=${h.poseSeq}`,
      });
    }
    this.asm.decoded(h);
    this.decodedCount[eye]++;
    if (h.hasLtrToken) {
      this._postEvent("ltrAck", { eye, token: h.ltrToken });
    }
    // Ring row [poseSeq,sampleMs,receiptMs,decodeMs,submitMs,byteLen,isKey,eye]
    // stamped with winNow() decodeMs; the main thread pushes it into its ring
    // (frameRings) so exported telemetry keeps the exact Window clock.
    const row = [h.poseSeq, h.sampleMs, h._recvMs, now, 0, h.auLen, h.isKey ? 1 : 0, eye];
    frame._ringRow = row;
    this._postEvent("decoded", { eye, poseSeq: h.poseSeq, frameRing: row });
    this._pairReady(now);
  }

  _pairReady(now) {
    const pair = this.asm.pairReady(now);
    if (!pair) return;
    const meta = {
      poseSeq: pair.poseSeq,
      epoch: pair.epoch,
      sampleMs: pair.L?._sampleMs || 0,
      recvMs: pair.L?._recvMs || 0,
      decodeMsL: pair.L?._ringRow?.[3] || 0,
      decodeMsR: pair.R?._ringRow?.[3] || 0,
      capC2W_L: pair.L?._capC2W?.slice() ?? null,
      capProj_L: pair.L?._capProj?.slice() ?? null,
      capC2W_R: pair.R?._capC2W?.slice() ?? null,
      capProj_R: pair.R?._capProj?.slice() ?? null,
      topDownL: !!pair.L?._topDown,
      topDownR: !!pair.R?._topDown,
    };
    const frameRings = { L: pair.L?._ringRow ?? null, R: pair.R?._ringRow ?? null };
    const statsDelta = this._statsDelta();
    try {
      // Ownership of both VideoFrames moves to the main thread (retainPair).
      this._post({ type: "pair", L: pair.L, R: pair.R, meta, frameRings, statsDelta }, [pair.L, pair.R]);
    } catch (e) {
      try {
        pair.L.close();
      } catch {
        /* noop */
      }
      try {
        pair.R.close();
      } catch {
        /* noop */
      }
      this._postEvent("drop", {
        poseSeq: pair.poseSeq,
        reason: "pair-post-failed",
        message: `drop pair poseSeq=${pair.poseSeq}: worker post failed (${(e && e.message) || e})`,
      });
    }
  }
}

// ---- Worker wiring (only inside a dedicated worker global) ----
if (
  typeof self !== "undefined" &&
  typeof self.addEventListener === "function" &&
  typeof self.postMessage === "function"
) {
  const engine = new DecodeWorkerEngine((msg, transfer) => {
    self.postMessage(msg, transfer);
  });
  self.addEventListener("message", (ev) => {
    if (ev.origin && self.location?.origin && ev.origin !== self.location.origin) return;
    try {
      engine.handleMessage((ev && ev.data) || {});
    } catch (e) {
      try {
        self.postMessage({ type: "worker-error", message: String((e && e.message) || e) });
      } catch {
        /* noop */
      }
    }
  });
}
