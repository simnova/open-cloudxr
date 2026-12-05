// feedback_parity.test.mjs — byte-identical wire parity between Quest JS
// (feedback.mjs) and Mac Go (feedback.go). Golden hex is dumped from Go
// MarshalFeedback (TestFeedbackGoldenVectors). Run: node --test
// feedback_parity.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { encodeFeedback, decodeFeedback } from "../web/feedback.mjs";

const GOLDENS = {
  V1: "01000000640000008200480050004e0200000000204e0000844e00000000000000020001000000000000000000000000",
  V2: "ffffffff07000000ffffffffffff20030080ff7fffffffff00000000efbeadde0f020101000000000000000000000000",
  V3: "2a0000002a0000006400a00064009001d0070cfe90d0030078d40300d204000008020001000000000000000000000000",
  V4: "28230000282300008200480050004e020500fdff50140000b41400000000000000020101000000000000000000000000",
  V5: "0903000008030000c800b4009600a80224fa200320bf0200000000000000000006010001000000000000000000000000",
};

const VECTORS = {
  V1: { seq: 1, captureEpochPresented: 100, rttMsX10: 130, ageAtDrawMsX10: 72,
    decodeLagMsX10: 80, poseToSubmitMsX10: 590, yawRateDpsX10: 0,
    pitchRateDpsX10: 0, auBytesL: 20000, auBytesR: 20100, ltrAckToken: 0,
    lossFlags: 0, eyesPresented: 2, stillArtifactVote: 0, version: 1 },
  V2: { seq: 4294967295, captureEpochPresented: 7, rttMsX10: 65535,
    ageAtDrawMsX10: 65535, decodeLagMsX10: 65535, poseToSubmitMsX10: 800,
    yawRateDpsX10: -32768, pitchRateDpsX10: 32767, auBytesL: 4294967295,
    auBytesR: 0, ltrAckToken: 0xdeadbeef, lossFlags: 15, eyesPresented: 2,
    stillArtifactVote: 1, version: 1 },
  V3: { seq: 42, captureEpochPresented: 42, rttMsX10: 100, ageAtDrawMsX10: 160,
    decodeLagMsX10: 100, poseToSubmitMsX10: 400, yawRateDpsX10: 2000,
    pitchRateDpsX10: -500, auBytesL: 250000, auBytesR: 251000, ltrAckToken: 1234,
    lossFlags: 8, eyesPresented: 2, stillArtifactVote: 0, version: 1 },
  V4: { seq: 9000, captureEpochPresented: 9000, rttMsX10: 130, ageAtDrawMsX10: 72,
    decodeLagMsX10: 80, poseToSubmitMsX10: 590, yawRateDpsX10: 5,
    pitchRateDpsX10: -3, auBytesL: 5200, auBytesR: 5300, ltrAckToken: 0,
    lossFlags: 0, eyesPresented: 2, stillArtifactVote: 1, version: 1 },
  V5: { seq: 777, captureEpochPresented: 776, rttMsX10: 200, ageAtDrawMsX10: 180,
    decodeLagMsX10: 150, poseToSubmitMsX10: 680, yawRateDpsX10: -1500,
    pitchRateDpsX10: 800, auBytesL: 180000, auBytesR: 0, ltrAckToken: 0,
    lossFlags: 6, eyesPresented: 1, stillArtifactVote: 0, version: 1 },
};

const hexOf = (u8) => Buffer.from(u8).toString("hex");

for (const name of Object.keys(GOLDENS)) {
  test(`golden ${name}: JS encode matches Go wire bytes`, () => {
    const enc = encodeFeedback(VECTORS[name]);
    assert.equal(enc.length, 48);
    assert.equal(hexOf(enc), GOLDENS[name]);
  });

  test(`golden ${name}: JS decode roundtrips`, () => {
    const raw = new Uint8Array(Buffer.from(GOLDENS[name], "hex"));
    assert.deepEqual(decodeFeedback(raw), VECTORS[name]);
  });
}

test("strict: wrong size rejected", () => {
  assert.throws(() => decodeFeedback(new Uint8Array(47)), /exactly 48 bytes/);
  assert.throws(() => decodeFeedback(new Uint8Array(49)), /exactly 48 bytes/);
});

test("strict: bad version rejected on encode and decode", () => {
  assert.throws(() => encodeFeedback({ ...VECTORS.V1, version: 2 }), /version/);
  const raw = new Uint8Array(Buffer.from(GOLDENS.V1, "hex"));
  raw[35] = 2;
  assert.throws(() => decodeFeedback(raw), /version/);
});

test("reserved trailer zeroed; nonzero tolerated on decode", () => {
  const enc = encodeFeedback(VECTORS.V1);
  assert.deepEqual(Array.from(enc.subarray(36, 48)), new Array(12).fill(0));
  enc[40] = 0xa5;
  assert.deepEqual(decodeFeedback(enc), VECTORS.V1);
});

test("fuzz roundtrip (deterministic PRNG)", () => {
  let s = 1;
  const rnd = (n) => (s = (s * 1103515245 + 12345) & 0x7fffffff) % n;
  for (let i = 0; i < 20000; i++) {
    const fb = {
      seq: rnd(0x100000000), captureEpochPresented: rnd(0x100000000),
      rttMsX10: rnd(65536), ageAtDrawMsX10: rnd(65536),
      decodeLagMsX10: rnd(65536), poseToSubmitMsX10: rnd(65536),
      yawRateDpsX10: rnd(65536) - 32768, pitchRateDpsX10: rnd(65536) - 32768,
      auBytesL: rnd(0x100000000), auBytesR: rnd(0x100000000),
      ltrAckToken: rnd(0x100000000), lossFlags: rnd(256),
      eyesPresented: rnd(3), stillArtifactVote: rnd(2), version: 1,
    };
    assert.deepEqual(decodeFeedback(encodeFeedback(fb)), fb);
  }
});
