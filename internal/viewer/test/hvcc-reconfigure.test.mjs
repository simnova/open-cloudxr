// hvcc-reconfigure.test.mjs — a key frame whose hvcC bytes change must
// reconfigure the VideoDecoder even when deriveHevcCodec() yields the same
// codec string (the string carries only profile/compat/tier/level, while
// SPS/PPS live only in the hvcC tail). An identical hvcC must not
// reconfigure. Covers both decode paths: main-thread Q72Viewer.submitEncoded
// and DecodeWorkerEngine.submitEncoded.
import assert from "node:assert/strict";
import test from "node:test";
import {
  Q72Viewer,
  deriveHevcCodec as deriveViewer,
  hvccBytesEqual as equalViewer,
} from "../web/q72-viewer.mjs";
import {
  DecodeWorkerEngine,
  deriveHevcCodec as deriveWorker,
  hvccBytesEqual as equalWorker,
} from "../web/q72-decode-worker.mjs";

// Valid 13-byte hvcC header (version 1, profile 1, compat 1, level 120)
// followed by an SPS/PPS-ish tail that does not affect the codec string.
function makeHvcc(tail) {
  return new Uint8Array([1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 120, ...tail]);
}

const HVCC_A = makeHvcc([0x42, 0x01, 0x01]);
const HVCC_B = makeHvcc([0x43, 0x02, 0x09, 0x77]); // same header, different tail

function fakeDecoder() {
  return {
    configureCalls: [],
    decodeCalls: 0,
    decodeQueueSize: 0,
    configure(cfg) {
      this.configureCalls.push(cfg);
    },
    decode() {
      this.decodeCalls++;
    },
    reset() {},
    close() {},
  };
}

function withFakeChunk(fn) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, "EncodedVideoChunk");
  globalThis.EncodedVideoChunk = class {
    constructor(init) {
      Object.assign(this, init);
    }
  };
  try {
    return fn();
  } finally {
    if (prev) Object.defineProperty(globalThis, "EncodedVideoChunk", prev);
    else delete globalThis.EncodedVideoChunk;
  }
}

test("hvccBytesEqual: identical bytes equal, any byte/length diff unequal, null unequal", () => {
  for (const eq of [equalViewer, equalWorker]) {
    assert.equal(eq(HVCC_A, new Uint8Array(HVCC_A)), true);
    assert.equal(eq(HVCC_A, HVCC_A), true);
    assert.equal(eq(HVCC_A, HVCC_B), false);
    assert.equal(eq(HVCC_A, HVCC_A.subarray(0, HVCC_A.length - 1)), false);
    assert.equal(eq(HVCC_A, null), false);
    assert.equal(eq(null, HVCC_A), false);
    assert.equal(eq(null, null), true);
  }
  // Fixtures really do share one codec string on both paths.
  assert.equal(deriveViewer(HVCC_A), deriveViewer(HVCC_B));
  assert.equal(deriveWorker(HVCC_A), deriveWorker(HVCC_B));
  assert.equal(deriveViewer(HVCC_A), deriveWorker(HVCC_A));
});

test("Q72Viewer.submitEncoded reconfigures on changed hvcC bytes under same codec string", () => {
  withFakeChunk(() => {
    const v = new Q72Viewer({
      url: "https://127.0.0.1:4433/q72b",
      certHashHex: "00".repeat(32),
      mode: "noxr",
      audioEngine: { start: async () => {}, stop: async () => {} },
      onLog: () => {},
    });
    const dec = fakeDecoder();
    v.decoders[0] = dec;
    const submitKey = (poseSeq, hvcc) => {
      v.keyHvcc[0].set(poseSeq, hvcc);
      return v.submitEncoded(
        { eye: 0, poseSeq, isKey: true, _au: new Uint8Array([9, 9]), hasLtrToken: false },
        1000 + poseSeq,
      );
    };

    assert.equal(submitKey(1, HVCC_A), true);
    assert.equal(dec.configureCalls.length, 1);
    assert.equal(v.reconfigs, 1);
    assert.deepEqual([...dec.configureCalls[0].description], [...HVCC_A]);

    // Identical bytes (fresh copy): no reconfigure.
    assert.equal(submitKey(2, new Uint8Array(HVCC_A)), true);
    assert.equal(dec.configureCalls.length, 1);
    assert.equal(v.reconfigs, 1);

    // Same codec string, different SPS/PPS tail: must reconfigure.
    assert.equal(deriveViewer(HVCC_B), deriveViewer(HVCC_A));
    assert.equal(submitKey(3, HVCC_B), true);
    assert.equal(dec.configureCalls.length, 2);
    assert.equal(v.reconfigs, 2);
    assert.equal(dec.configureCalls[1].codec, dec.configureCalls[0].codec);
    assert.deepEqual([...dec.configureCalls[1].description], [...HVCC_B]);

    // Identical to the new bytes: no reconfigure again.
    assert.equal(submitKey(4, makeHvcc([0x43, 0x02, 0x09, 0x77])), true);
    assert.equal(dec.configureCalls.length, 2);
    assert.equal(v.reconfigs, 2);

    // Stored bytes are a copy: mutating a submitted array afterwards must
    // not make a later identical hvcC look changed.
    const hvccC = makeHvcc([0x44, 0x05]);
    assert.equal(submitKey(5, hvccC), true);
    assert.equal(dec.configureCalls.length, 3);
    hvccC[13] ^= 0xff;
    assert.equal(submitKey(6, makeHvcc([0x44, 0x05])), true);
    assert.equal(dec.configureCalls.length, 3);
  });
});

test("DecodeWorkerEngine.submitEncoded reconfigures on changed hvcC bytes under same codec string", () => {
  withFakeChunk(() => {
    const events = [];
    const eng = new DecodeWorkerEngine((msg) => events.push(msg));
    const dec = fakeDecoder();
    eng.decoders[0] = dec;
    const submitKey = (poseSeq, hvcc) => {
      eng.keyHvcc[0].set(poseSeq, hvcc);
      return eng.submitEncoded(
        { eye: 0, poseSeq, isKey: true, _au: new Uint8Array([9, 9]), hasLtrToken: false },
        1000 + poseSeq,
      );
    };
    const reconfigured = () => events.filter((e) => e.type === "reconfigured" && e.eye === 0);

    assert.equal(submitKey(1, HVCC_A), true);
    assert.equal(dec.configureCalls.length, 1);
    assert.equal(eng.reconfigs, 1);
    assert.equal(reconfigured().length, 1);
    assert.deepEqual([...dec.configureCalls[0].description], [...HVCC_A]);

    // Identical bytes (fresh copy): no reconfigure.
    assert.equal(submitKey(2, new Uint8Array(HVCC_A)), true);
    assert.equal(dec.configureCalls.length, 1);
    assert.equal(eng.reconfigs, 1);
    assert.equal(reconfigured().length, 1);

    // Same codec string, different SPS/PPS tail: must reconfigure.
    assert.equal(deriveWorker(HVCC_B), deriveWorker(HVCC_A));
    assert.equal(submitKey(3, HVCC_B), true);
    assert.equal(dec.configureCalls.length, 2);
    assert.equal(eng.reconfigs, 2);
    assert.equal(reconfigured().length, 2);
    assert.equal(dec.configureCalls[1].codec, dec.configureCalls[0].codec);
    assert.deepEqual([...dec.configureCalls[1].description], [...HVCC_B]);

    // Identical to the new bytes: no reconfigure again.
    assert.equal(submitKey(4, makeHvcc([0x43, 0x02, 0x09, 0x77])), true);
    assert.equal(dec.configureCalls.length, 2);
    assert.equal(eng.reconfigs, 2);
    assert.equal(reconfigured().length, 2);

    // Stored bytes are a copy: mutating a submitted array afterwards must
    // not make a later identical hvcC look changed.
    const hvccC = makeHvcc([0x44, 0x05]);
    assert.equal(submitKey(5, hvccC), true);
    assert.equal(dec.configureCalls.length, 3);
    hvccC[13] ^= 0xff;
    assert.equal(submitKey(6, makeHvcc([0x44, 0x05])), true);
    assert.equal(dec.configureCalls.length, 3);
  });
});
