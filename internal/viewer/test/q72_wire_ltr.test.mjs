import assert from "node:assert/strict";
import test from "node:test";
import { DecodeWorkerEngine } from "../web/q72-decode-worker.mjs";
import { Q72Viewer } from "../web/q72-viewer.mjs";
import {
  decodeFrameHeader,
  decodeLtrAck,
  encodeFrameHeader,
  encodeLtrAck,
  LTR_FLAG_ACK,
  LTR_LEN,
} from "../web/q72-wire.mjs";

function identMat4() {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

test("Q72L ACK roundtrip encodes eye/flags/token (uint64 LE)", () => {
  const b = encodeLtrAck({ eye: 1, token: 0x11223344n, flags: LTR_FLAG_ACK });
  assert.equal(b.length, LTR_LEN);
  assert.equal(String.fromCharCode(...b.slice(0, 4)), "Q72L");
  assert.equal(b[4], 1);
  assert.equal(b[5], LTR_FLAG_ACK);
  assert.equal(b[6], 0);
  assert.equal(b[7], 0);

  const d = decodeLtrAck(b);
  assert.equal(d.eye, 1);
  assert.equal(d.flags, LTR_FLAG_ACK);
  assert.equal(d.token, 0x11223344n);

  // Number token is also accepted by encoder.
  const b2 = encodeLtrAck({ eye: 0, token: 42 });
  const d2 = decodeLtrAck(b2);
  assert.equal(d2.eye, 0);
  assert.equal(d2.token, 42n);
});

test("Q72L ACK strict validation", () => {
  const good = encodeLtrAck({ eye: 0, token: 7 });
  assert.throws(() => decodeLtrAck(good.slice(0, 15)), /len/);
  const badMagic = new Uint8Array(good);
  badMagic[0] = 0x58;
  assert.throws(() => decodeLtrAck(badMagic), /magic/);
  const badEye = new Uint8Array(good);
  badEye[4] = 2;
  assert.throws(() => decodeLtrAck(badEye), /eye/);
  const badReserved = new Uint8Array(good);
  badReserved[6] = 1;
  assert.throws(() => decodeLtrAck(badReserved), /reserved/);
  assert.throws(() => encodeLtrAck({ eye: 3, token: 1 }), /eye/);
});

test("Q72F LTR flags + token roundtrip and default compatibility", () => {
  const base = {
    poseSeq: 9,
    prevEncoded: 8,
    eye: 1,
    isKey: false,
    topDown: false,
    sampleMs: 10.5,
    width: 1792,
    height: 1792,
    hvccLen: 0,
    auLen: 4096,
    epoch: 2,
    camToWorld: identMat4(),
    proj: identMat4(),
  };

  // Default compatibility: no LTR fields => flags bits 2/3 clear, token zero.
  const decDefault = decodeFrameHeader(encodeFrameHeader(base));
  assert.equal(decDefault.isLtrRefresh, false);
  assert.equal(decDefault.hasLtrToken, false);
  assert.equal(decDefault.ltrToken, 0);

  // LTR refresh only (bit 2).
  const decRefresh = decodeFrameHeader(encodeFrameHeader({ ...base, isLtrRefresh: true }));
  assert.equal(decRefresh.isLtrRefresh, true);
  assert.equal(decRefresh.hasLtrToken, false);
  assert.equal(decRefresh.ltrToken, 0);

  // Token only (bit 3) roundtrips uint32.
  const decTok = decodeFrameHeader(encodeFrameHeader({ ...base, hasLtrToken: true, ltrToken: 0xdeadbeef }));
  assert.equal(decTok.isLtrRefresh, false);
  assert.equal(decTok.hasLtrToken, true);
  assert.equal(decTok.ltrToken, 0xdeadbeef >>> 0);

  // Both bits with key/topdown preserved.
  const decAll = decodeFrameHeader(
    encodeFrameHeader({
      ...base,
      isKey: true,
      topDown: true,
      isLtrRefresh: true,
      hasLtrToken: true,
      ltrToken: 123,
      hvccLen: 64,
      prevEncoded: 0,
    }),
  );
  assert.equal(decAll.isKey, true);
  assert.equal(decAll.topDown, true);
  assert.equal(decAll.isLtrRefresh, true);
  assert.equal(decAll.hasLtrToken, true);
  assert.equal(decAll.ltrToken, 123);
});

test("Q72F strict validation for LTR flag/token encoding", () => {
  const base = {
    poseSeq: 1,
    prevEncoded: 0,
    eye: 0,
    isKey: true,
    topDown: false,
    sampleMs: 1,
    width: 1280,
    height: 720,
    hvccLen: 32,
    auLen: 64,
    epoch: 1,
    camToWorld: identMat4(),
    proj: identMat4(),
  };
  const raw = encodeFrameHeader({ ...base, hasLtrToken: true, ltrToken: 77 });

  // Unknown flag bit (bit 4 / 0x10) rejected.
  const badFlag = new Uint8Array(raw);
  badFlag[13] |= 0x10;
  assert.throws(() => decodeFrameHeader(badFlag), /unknown flag/);

  // Reserved2 must be zero when hasLtrToken is not set.
  const noTok = encodeFrameHeader(base);
  const badReserved2 = new Uint8Array(noTok);
  badReserved2[44] = 1;
  assert.throws(() => decodeFrameHeader(badReserved2), /reserved2/);

  // Sanity: token-bearing header keeps reserved2 value as token.
  const dec = decodeFrameHeader(raw);
  assert.equal(dec.ltrToken, 77);
});

test("DecodeWorkerEngine emits ltrAck only on _onDecoded (post-DPB), never on submit", () => {
  const events = [];
  const eng = new DecodeWorkerEngine((msg) => events.push(msg), { nowFn: () => 100 });
  const h = {
    eye: 0,
    poseSeq: 42,
    epoch: 1,
    sampleMs: 90,
    _recvMs: 95,
    auLen: 512,
    isKey: false,
    hasLtrToken: true,
    ltrToken: 99,
    c2w: identMat4(),
    proj: identMat4(),
  };
  eng.pendingDecode[0].set(42, h);
  assert.equal(events.filter((e) => e.type === "ltrAck").length, 0);
  eng._onDecoded(0, { timestamp: 42, close() {} });
  const acks = events.filter((e) => e.type === "ltrAck");
  assert.equal(acks.length, 1);
  assert.equal(acks[0].eye, 0);
  assert.equal(acks[0].token, 99);
});

test("Q72Viewer emits ltrAck only on onDecoded (post-decode), never on submit", () => {
  const v = new Q72Viewer({
    url: "https://127.0.0.1:4433/q72b",
    certHashHex: "00".repeat(32),
    mode: "noxr",
    audioEngine: { start: async () => {}, stop: async () => {}, summary: () => null },
  });
  const acks = [];
  v.dgWriter = {
    write(dg) {
      acks.push(dg);
      return Promise.resolve();
    },
    releaseLock() {},
  };
  const chunks = [];
  v.configured[0] = true;
  v.decoders[0] = {
    decodeQueueSize: 0,
    decode(chunk) {
      chunks.push(chunk);
    },
  };
  const prevEncodedVideoChunk = globalThis.EncodedVideoChunk;
  if (typeof prevEncodedVideoChunk !== "function") {
    globalThis.EncodedVideoChunk = class EncodedVideoChunk {
      constructor(init) {
        Object.assign(this, init);
      }
    };
  }
  const header = (poseSeq, ltrToken) => ({
    eye: 0,
    poseSeq,
    epoch: 1,
    sampleMs: 90,
    _recvMs: 95,
    _au: new Uint8Array([1, 2, 3]),
    auLen: 512,
    isKey: false,
    hasLtrToken: true,
    ltrToken,
    c2w: identMat4(),
    proj: identMat4(),
    topDown: false,
  });
  try {
    // Submit alone must not ack: the frame is not yet a usable reference.
    assert.equal(v.submitEncoded(header(42, 99), 95), true);
    assert.equal(chunks.length, 1);
    assert.equal(acks.length, 0);

    // Successful decode acks exactly once, with the header's eye/token.
    v.onDecoded(0, { timestamp: 42, close() {} });
    assert.equal(acks.length, 1);
    const ack = decodeLtrAck(acks[0]);
    assert.equal(ack.eye, 0);
    assert.equal(ack.token, 99n);

    // A duplicate/orphan output for the same timestamp must not ack again.
    v.onDecoded(0, { timestamp: 42, close() {} });
    assert.equal(acks.length, 1);

    // A frame whose decode submit throws must never be acked.
    v.decoders[0].decode = () => {
      throw new Error("decode boom");
    };
    assert.equal(v.submitEncoded(header(43, 100), 96), true);
    assert.equal(acks.length, 1);
  } finally {
    if (typeof prevEncodedVideoChunk !== "function") delete globalThis.EncodedVideoChunk;
  }
});
