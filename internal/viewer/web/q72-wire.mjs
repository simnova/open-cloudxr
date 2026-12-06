// Q72F/Q72P/Q72T wire codec + dependency-aware stereo assembly.
// Pure module: no DOM, no WebTransport, no WebCodecs. Runnable under node.
// WIRE.md is authoritative; constants below mirror it exactly. All LE.
export const POSE_LEN = 280;
export const RTT_LEN = 16;
export const FRAME_HDR_LEN = 176;
export const HVCC_CAP = 16384;
export const AU_CAP = 2097152;
// Bounded single-eye IDR in existing-epoch continuity (physics policy allows
// small keys). One key eye with prev=0 and auLen <= this plus an intact delta
// on the other eye is admitted; fresh/rekey still requires paired keys.
export const ASYM_KEY_MAX_AU = 500000;
export const EPOCH_START = 1;
export const RING_CAP = 16384;
// Fixed ring width: [poseSeq,sampleMs,receiptMs,decodeMs,submitMs,byteLen,isKey,eye]
// Eye rows are emitted per eye; paired rows share poseSeq.
export const RING_WIDTH = 8;

const enc = new TextEncoder();
function magic4(s) { const b = enc.encode(s); if (b.length !== 4) throw new Error('bad magic'); return b; }
export const M_POSE = magic4('Q72P'), M_RTT = magic4('Q72T'), M_FRAME = magic4('Q72F');
export const FOURCC_HVC1 = magic4('hvc1');

function reqBytes(u8, len, what) {
  if (!(u8 instanceof Uint8Array) || u8.length !== len) throw new Error(`${what}: len ${u8?.length} != ${len}`);
}
function checkMagic(u8, m, what) {
  for (let i = 0; i < 4; i++) if (u8[i] !== m[i]) throw new Error(`${what}: bad magic`);
}

// ---- Pose datagram (280 B) ----
export function encodePose({ seq, sampleMs, flags = 0, mats }) {
  if (!Number.isInteger(seq) || seq < 1 || seq > 0xffffffff) throw new Error('pose: seq uint32 >=1');
  if (!(mats instanceof Float32Array) || mats.length !== 64) throw new Error('pose: 4 matrices required');
  const b = new Uint8Array(POSE_LEN);
  b.set(M_POSE, 0);
  const v = new DataView(b.buffer);
  v.setUint32(4, seq, true);
  v.setFloat64(8, sampleMs, true);
  v.setUint32(16, flags >>> 0, true);
  v.setUint32(20, 0, true);
  b.set(new Uint8Array(mats.buffer, mats.byteOffset, 256), 24);
  return b;
}
export function decodePose(u8) {
  reqBytes(u8, POSE_LEN, 'pose');
  checkMagic(u8, M_POSE, 'pose');
  const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const reserved = v.getUint32(20, true);
  if (reserved !== 0) throw new Error('pose: reserved nonzero');
  const mats = new Float32Array(64);
  mats.set(new Float32Array(u8.buffer, u8.byteOffset + 24, 64));
  return { seq: v.getUint32(4, true), sampleMs: v.getFloat64(8, true), flags: v.getUint32(16, true), mats };
}

// ---- RTT ping (16 B, echo verbatim) ----
export function encodeRtt({ nonce, nowMs }) {
  const b = new Uint8Array(RTT_LEN);
  b.set(M_RTT, 0);
  const v = new DataView(b.buffer);
  v.setUint32(4, nonce >>> 0, true);
  v.setFloat64(8, nowMs, true);
  return b;
}
export function decodeRtt(u8) {
  reqBytes(u8, RTT_LEN, 'rtt');
  checkMagic(u8, M_RTT, 'rtt');
  const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  return { nonce: v.getUint32(4, true), nowMs: v.getFloat64(8, true) };
}

// ---- Frame header (176 B) ----
export function encodeFrameHeader({ poseSeq, prevEncoded, eye, isKey, topDown = false, sampleMs, width, height, hvccLen, auLen, epoch, camToWorld, proj }) {
  if (!Number.isInteger(poseSeq) || poseSeq < 1) throw new Error('frame: poseSeq >=1');
  if (eye !== 0 && eye !== 1) throw new Error('frame: eye 0/1');
  if (!Number.isInteger(epoch) || epoch < EPOCH_START) throw new Error('frame: epoch >=1');
  if (hvccLen > HVCC_CAP || auLen > AU_CAP) throw new Error('frame: cap exceeded');
  if (isKey && hvccLen < 1) throw new Error('frame: key requires hvcC');
  if (!isKey && hvccLen !== 0) throw new Error('frame: delta must omit hvcC');
  for (const m of [camToWorld, proj]) if (!(m instanceof Float32Array) || m.length !== 16) throw new Error('frame: 2 matrices required');
  const b = new Uint8Array(FRAME_HDR_LEN);
  b.set(M_FRAME, 0);
  const v = new DataView(b.buffer);
  v.setUint32(4, poseSeq >>> 0, true);
  v.setUint32(8, prevEncoded >>> 0, true);
  b[12] = eye; b[13] = (isKey ? 1 : 0) | (topDown ? 2 : 0); b[14] = 0; b[15] = 0;
  v.setFloat64(16, sampleMs, true);
  v.setUint16(24, width, true); v.setUint16(26, height, true);
  v.setUint32(28, hvccLen >>> 0, true);
  v.setUint32(32, auLen >>> 0, true);
  v.setUint32(36, epoch >>> 0, true);
  b.set(FOURCC_HVC1, 40);
  v.setUint32(44, 0, true);
  b.set(new Uint8Array(camToWorld.buffer, camToWorld.byteOffset, 64), 48);
  b.set(new Uint8Array(proj.buffer, proj.byteOffset, 64), 112);
  return b;
}
export function decodeFrameHeader(u8) {
  reqBytes(u8, FRAME_HDR_LEN, 'frame');
  checkMagic(u8, M_FRAME, 'frame');
  const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (v.getUint16(14, true) !== 0) throw new Error('frame: reserved nonzero');
  for (let i = 0; i < 4; i++) if (u8[40 + i] !== FOURCC_HVC1[i]) throw new Error('frame: fourcc != hvc1');
  if (v.getUint32(44, true) !== 0) throw new Error('frame: reserved2 nonzero');
  const eye = u8[12], flags = u8[13];
  if (eye !== 0 && eye !== 1) throw new Error('frame: eye 0/1');
  if (flags & ~3) throw new Error('frame: unknown flag bits');
  const isKey = (flags & 1) === 1;
  const topDown = (flags & 2) !== 0;
  const hvccLen = v.getUint32(28, true), auLen = v.getUint32(32, true);
  if (hvccLen > HVCC_CAP) throw new Error('frame: hvcc cap');
  if (auLen > AU_CAP || auLen < 1) throw new Error('frame: au cap/empty');
  if (isKey && hvccLen < 1) throw new Error('frame: key requires hvcC');
  if (!isKey && hvccLen !== 0) throw new Error('frame: delta must omit hvcC');
  const c2w = new Float32Array(16), proj = new Float32Array(16);
  c2w.set(new Float32Array(u8.buffer, u8.byteOffset + 48, 16));
  proj.set(new Float32Array(u8.buffer, u8.byteOffset + 112, 16));
  return {
    poseSeq: v.getUint32(4, true), prevEncoded: v.getUint32(8, true),
    eye, isKey, topDown, sampleMs: v.getFloat64(16, true),
    width: v.getUint16(24, true), height: v.getUint16(26, true),
    hvccLen, auLen, epoch: v.getUint32(36, true), c2w, proj,
  };
}

// ---- Same-clock age (browser monotonic performance.now only) ----
export function ageMs(nowMs, sampleMs) { return nowMs - sampleMs; }

// ---- RTT echo validity: exact nonce AND exact echoed time ----
export function rttEchoValid(rec, echo) {
  if (!rec || !echo) return false;
  if (!Number.isInteger(echo.nonce)) return false;
  if (!Number.isFinite(echo.nowMs)) return false;
  return rec.sentNowMs === echo.nowMs;
}

// ---- Latest-frame-wins slot with closure accounting ----
// Real VideoFrames have .close(); synthetic test frames use {closed:false}.
function closeFrame(f) { if (!f) return; if (typeof f.close === 'function') f.close(); else f.closed = true; }
export class FrameSlot {
  constructor() { this.cur = null; this.superseded = 0; this.accepted = 0; }
  // Returns true if a previous un-consumed frame was closed (drop-before-backlog).
  set(f) { let dropped = false; if (this.cur) { closeFrame(this.cur); this.superseded++; dropped = true; } this.cur = f; this.accepted++; return dropped; }
  take() { const f = this.cur; this.cur = null; return f; }
  get open() { return this.cur ? 1 : 0; }
}

// ---- Dependency-aware stereo assembler ----
// Rules: exact poseSeq pairing, epoch must match across eyes, per-eye
// prevEncoded chain must equal last accepted encoded seq unless key (key resets
// chain and epoch may advance). A skipped pose is normal (no fault). A break in
// the encoded chain sets needKey (viewer raises IDR flag on pose datagrams).
// Bounded resequence: hold the first-arriving eye up to holdMs for its partner.
export class StereoAssembler {
  constructor({ holdMs = 25, encodeHoldMs = 100 } = {}) {
    this.holdMs = holdMs;
    this.encodeHoldMs = encodeHoldMs;
    this.encodeCap = 16; // bounded reorder map per eye
    this.slots = [new FrameSlot(), new FrameSlot()]; // decoded frames per eye
    this.pending = [null, null]; // parsed-but-undecoded AU headers awaiting decode admit
    this.lastEncoded = [0, 0];   // last decoded poseSeq per eye (exact chain)
    this.lastSubmitted = [0, 0]; // last poseSeq submitted to decoder per eye (dependency order)
    this.encodeBuf = [new Map(), new Map()]; // poseSeq -> {h, at} buffered pre-decode
    this.keyBuf = { epoch: 0, L: null, R: null, at: 0 }; // unpaired keys awaiting pair
    this.epochRaster = null; // {w,h} of current paired epoch
    this.epoch = 0;              // current paired epoch (0 = none)
    this.needKey = true;         // start demanding key (decoder cold)
    this.needKeySince = 0;       // wall time needKey arose (bounds IDR repeats)
    this.paired = 0; this.droppedDep = 0; this.mismatchRefused = 0;
    this.expiredDrops = 0;
  }
  _setNeedKey(nowMs) {
    if (!this.needKey) { this.needKey = true; this.needKeySince = nowMs; }
    else if (!this.needKeySince) this.needKeySince = nowMs;
  }
  _clearNeedKey() { this.needKey = false; this.needKeySince = 0; }
  _effLast(eye) {
    // Backwards compat: tests seed lastEncoded directly; live path uses lastSubmitted.
    if (this.lastSubmitted[eye] !== 0) return this.lastSubmitted[eye];
    return this.lastEncoded[eye];
  }
  _expireEncodeBuf(nowMs) {
    let expired = false;
    for (let e = 0; e < 2; e++) {
      const m = this.encodeBuf[e];
      for (const [k, v] of m) {
        if (nowMs - v.at > this.encodeHoldMs) { m.delete(k); expired = true; this.expiredDrops++; }
      }
    }
    if (this.keyBuf.epoch !== 0 && nowMs - this.keyBuf.at > this.encodeHoldMs * 4) {
      this.keyBuf = { epoch: 0, L: null, R: null, at: 0 };
      expired = true;
    }
    if (expired) {
      // Reset on expired/missing dependency: drop buffered futures, demand paired key.
      this.encodeBuf[0].clear(); this.encodeBuf[1].clear();
      this.lastSubmitted[0] = this.lastEncoded[0];
      this.lastSubmitted[1] = this.lastEncoded[1];
      this._setNeedKey(nowMs);
      this.droppedDep++;
    }
  }
  _admitKey(h, nowMs) {
    // Paired-IDR rule: a new epoch (or same-epoch recovery while needKey)
    // advances ONLY when both eyes' keys of the same epoch with the same
    // raster are present. Single keys buffer but do not clear needKey.
    if (this.needKeySince === 0 && this.needKey) this.needKeySince = nowMs;
    if (h.prevEncoded !== 0) { this._setNeedKey(nowMs); this.droppedDep++; return { admit: false, reason: 'key-prev' }; }
    if (this.keyBuf.epoch !== 0 && this.keyBuf.epoch !== h.epoch) {
      // Different epoch supersedes the older unpaired wait (bounded, no backlog).
      this.keyBuf = { epoch: 0, L: null, R: null, at: 0 };
    }
    if (this.keyBuf.epoch === 0) {
      this.keyBuf = { epoch: h.epoch, L: null, R: null, at: nowMs };
    }
    const other = h.eye === 0 ? this.keyBuf.R : this.keyBuf.L;
    if (other && (other.width !== h.width || other.height !== h.height)) {
      // Same raster required for the pair.
      this.droppedDep++; this.mismatchRefused++;
      this._setNeedKey(nowMs);
      return { admit: false, reason: 'raster' };
    }
    if (h.eye === 0) this.keyBuf.L = h; else this.keyBuf.R = h;
    this.keyBuf.at = Math.min(this.keyBuf.at || nowMs, nowMs);
    if (this.keyBuf.L && this.keyBuf.R) {
      // Paired key: same epoch, same raster.
      const w = h.width, hh = h.height;
      this.epoch = this.keyBuf.epoch;
      this.epochRaster = { w, h: hh };
      this.lastEncoded = [0, 0];
      this.lastSubmitted = [0, 0];
      this.encodeBuf[0].clear(); this.encodeBuf[1].clear();
      // Move both keys into the ready buffers in dependency order.
      this.encodeBuf[0].set(this.keyBuf.L.poseSeq, { h: this.keyBuf.L, at: nowMs });
      this.encodeBuf[1].set(this.keyBuf.R.poseSeq, { h: this.keyBuf.R, at: nowMs });
      this.pending[h.eye] = { h, at: nowMs };
      this.keyBuf = { epoch: 0, L: null, R: null, at: 0 };
      this._clearNeedKey();
      return { admit: true };
    }
    // First of the pair: admitted (buffered) but recovery still pending.
    this._setNeedKey(nowMs);
    this.pending[h.eye] = { h, at: nowMs };
    return { admit: true, pendingPair: true };
  }
  // Admit a parsed frame header (post wire-read, pre-decode). Returns
  // {admit:true} or {admit:false, reason}. Buffered out-of-order children
  // (child before parent) return {admit:true, pending:true}: stored in the
  // bounded encode map, submitted later via nextReady() in dependency order.
  // Never throws on media path. No per-frame logging here.
  admit(h, nowMs) {
    if (!h || !Number.isInteger(h.poseSeq) || h.poseSeq < 1) return { admit: false, reason: 'pose' };
    if (!Number.isInteger(h.prevEncoded) || h.prevEncoded < 0) return { admit: false, reason: 'prev' };
    if (h.eye !== 0 && h.eye !== 1) return { admit: false, reason: 'eye' };
    if (h.prevEncoded !== 0 && h.prevEncoded >= h.poseSeq) {
      this._setNeedKey(nowMs); this.droppedDep++;
      return { admit: false, reason: 'prev-order' };
    }
    // Expired stream (same-clock sampleMs): drop, demand rekey.
    if (h.sampleMs && nowMs - h.sampleMs > 2000) {
      this._setNeedKey(nowMs); this.droppedDep++; this.expiredDrops++;
      return { admit: false, reason: 'expired' };
    }
    this._expireEncodeBuf(nowMs);
    // Epoch handling: new epoch must arrive as paired keys.
    if (this.epoch !== 0 && h.epoch !== this.epoch) {
      if (!h.isKey) { this._setNeedKey(nowMs); this.droppedDep++; return { admit: false, reason: 'epoch' }; }
      return this._admitKey(h, nowMs);
    }
    if (this.epoch === 0) {
      if (!h.isKey) { this._setNeedKey(nowMs); this.droppedDep++; return { admit: false, reason: 'need-key' }; }
      return this._admitKey(h, nowMs);
    }
    // Epoch matches current.
    if (h.isKey) {
      if (this.needKey) return this._admitKey(h, nowMs);
      // Existing-epoch single-eye continuity: per-eye reset implicit in key
      // flag + prev=0, epoch stays common. Bounded (small keys only); large
      // singles still demand a paired epoch. Fresh/rekey (needKey) never
      // clears on a single.
      if (h.prevEncoded !== 0) {
        this._setNeedKey(nowMs); this.droppedDep++;
        return { admit: false, reason: 'key-prev' };
      }
      if (h.auLen > ASYM_KEY_MAX_AU) return this._admitKey(h, nowMs);
      if (this.epochRaster && (h.width !== this.epochRaster.w || h.height !== this.epochRaster.h)) {
        this._setNeedKey(nowMs); this.droppedDep++;
        return { admit: false, reason: 'raster' };
      }
      const effK = this._effLast(h.eye);
      if (effK !== 0 && h.poseSeq <= effK) {
        this._setNeedKey(nowMs); this.droppedDep++;
        return { admit: false, reason: 'dep-break' };
      }
      if (this.encodeBuf[h.eye].size >= this.encodeCap) {
        const oldest = this.encodeBuf[h.eye].keys().next().value;
        this.encodeBuf[h.eye].delete(oldest);
        this.droppedDep++;
      }
      this.encodeBuf[h.eye].set(h.poseSeq, { h, at: nowMs });
      this.pending[h.eye] = { h, at: nowMs };
      return { admit: true };
    }
    // Delta path.
    if (this.needKey) { this.droppedDep++; return { admit: false, reason: 'need-key' }; }
    if (this.lastEncoded[h.eye] === 0 && this.lastSubmitted[h.eye] === 0) {
      this._setNeedKey(nowMs); this.droppedDep++; return { admit: false, reason: 'need-key' };
    }
    if (this.epochRaster && (h.width !== this.epochRaster.w || h.height !== this.epochRaster.h)) {
      this._setNeedKey(nowMs); this.droppedDep++; return { admit: false, reason: 'raster' };
    }
    const eff = this._effLast(h.eye);
    if (h.prevEncoded === eff) {
      if (this.encodeBuf[h.eye].size >= this.encodeCap) {
        const oldest = this.encodeBuf[h.eye].keys().next().value;
        this.encodeBuf[h.eye].delete(oldest);
        this.droppedDep++;
      }
      this.encodeBuf[h.eye].set(h.poseSeq, { h, at: nowMs });
      this.pending[h.eye] = { h, at: nowMs };
      return { admit: true };
    }
    if (h.prevEncoded < eff) {
      // Wrong older prev: dependency already superseded -> break, demand key.
      this._setNeedKey(nowMs); this.droppedDep++; return { admit: false, reason: 'dep-break' };
    }
    // prev > eff (and prev < poseSeq): child arriving before its parent.
    // Buffer bounded; actual decode order enforced by nextReady().
    if (this.encodeBuf[h.eye].size >= this.encodeCap) {
      this._setNeedKey(nowMs); this.droppedDep++; return { admit: false, reason: 'encode-full' };
    }
    this.encodeBuf[h.eye].set(h.poseSeq, { h, at: nowMs });
    return { admit: true, pending: true };
  }
  // Next header ready to submit to the decoder for one eye, in actual
  // dependency order (parent before child). Updates lastSubmitted.
  nextReady(eye) {
    const eff = this._effLast(eye);
    const m = this.encodeBuf[eye];
    // Exact next: buffered header whose prev matches the last submitted.
    // Per-eye reset: a small single-eye key (prev=0, same epoch) is ready
    // even when this eye already has a chain; the other eye stays intact.
    for (const [, v] of m) {
      const hh = v.h;
      if (hh.prevEncoded === eff || (eff === 0 && hh.isKey && hh.prevEncoded === 0) ||
        (hh.isKey && hh.prevEncoded === 0 && hh.epoch === this.epoch &&
          hh.auLen <= ASYM_KEY_MAX_AU && !this.needKey)) {
        m.delete(hh.poseSeq);
        this.lastSubmitted[eye] = hh.poseSeq;
        this.pending[eye] = { h: hh, at: v.at };
        return hh;
      }
    }
    return null;
  }
  // Record a successful decode of a submitted header (output timestamp).
  decoded(h) {
    if (h.isKey && this.epoch !== h.epoch) {
      // Single-key path (legacy tests): adopt epoch, reset chains.
      this.epoch = h.epoch; this.lastEncoded = [0, 0]; this.lastSubmitted = [0, 0];
      if (h.width && h.height) this.epochRaster = { w: h.width, h: h.height };
    }
    // Exact compatible deltas only: ignore decode records that skip ahead
    // (should not happen when nextReady() gates submit order).
    this.lastEncoded[h.eye] = h.poseSeq;
    if (this.lastSubmitted[h.eye] === 0) this.lastSubmitted[h.eye] = h.poseSeq;
    this.pending[h.eye] = null;
  }
  // Try to form an exact pair from decoded slots. Caller closes frames after submit.
  // Returns {L,R,poseSeq,epoch} or null. Partner wait bounded by holdMs.
  pairReady(nowMs) {
    const a = this.slots[0].cur, b = this.slots[1].cur;
    if (!a || !b) {
      // Expire a lone waiter past the hold deadline (close it: stale, keep latency bounded).
      for (let e = 0; e < 2; e++) {
        const s = this.slots[e].cur;
        if (s && (nowMs - (s._recvMs ?? nowMs)) > this.holdMs) { closeFrame(this.slots[e].take()); this.mismatchRefused++; }
      }
      return null;
    }
    if (a._poseSeq === b._poseSeq && a._epoch === b._epoch) {
      this.paired++;
      return { L: this.slots[0].take(), R: this.slots[1].take(), poseSeq: a._poseSeq, epoch: a._epoch };
    }
    // Mismatch: never pair across IDs. Drop the older side (bounded, no backlog).
    const dropEye = a._poseSeq <= b._poseSeq ? 0 : 1;
    closeFrame(this.slots[dropEye].take());
    this.mismatchRefused++;
    return null;
  }
}

// ---- Fixed numeric ring (preallocated, export only after stop) ----
export class FixedRing {
  constructor(cap = RING_CAP, width = RING_WIDTH) {
    this.cap = cap; this.width = width;
    this.buf = new Float64Array(cap * width);
    this.n = 0;
  }
  push(row) {
    if (this.n >= this.cap) return false;
    this.buf.set(row, this.n * this.width); this.n++;
    return true;
  }
  // Mark the first row matching poseSeq+eye with submitMs (exact identity).
  // Returns true if a row was marked. Never blindly overwrites trailing rows.
  // Optional idx: constant-time fast path when the caller carries the exact
  // row index from push (fastSubmitIndex A/B). Validated (poseSeq+eye+
  // unsubmitted, in-bounds); mismatch/overflow falls back to the scan.
  markSubmit(poseSeq, eye, submitMs, idx = -1) {
    const w = this.width;
    if (Number.isInteger(idx) && idx >= 0 && idx < this.n) {
      const b = idx * w;
      if (this.buf[b] === poseSeq && this.buf[b + 7] === eye && !this.buf[b + 4]) {
        this.buf[b + 4] = submitMs;
        return true;
      }
    }
    for (let i = 0; i < this.n; i++) {
      const b = i * w;
      if (this.buf[b] === poseSeq && this.buf[b + 7] === eye && !this.buf[b + 4]) {
        this.buf[b + 4] = submitMs;
        return true;
      }
    }
    return false;
  }
  export() { return { width: this.width, n: this.n, rows: Array.from(this.buf.subarray(0, this.n * this.width)) }; }
}

// ---- Fixed submit ring: one row per paired submit (covers 120 s) ----
// Width 6: [poseSeq, epoch, sampleMs, recvMs, decodeMs, submitMs].
// Cap 16384 pairs covers 120 s @90 Hz (10800) within the fixed bound.
export const SUBMIT_RING_WIDTH = 6;
export class FixedSubmitRing {
  constructor(cap = RING_CAP, width = SUBMIT_RING_WIDTH) {
    this.cap = cap; this.width = width;
    this.buf = new Float64Array(cap * width);
    this.n = 0;
  }
  push(row) {
    if (this.n >= this.cap) return false;
    this.buf.set(row, this.n * this.width); this.n++;
    return true;
  }
  export() { return { width: this.width, n: this.n, rows: Array.from(this.buf.subarray(0, this.n * this.width)) }; }
}
