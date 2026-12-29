// decoder-error-recovery.test.mjs — after a WebCodecs decoder error the first
// paired IDR must bring video back. Per spec a VideoDecoder is already closed
// when its error callback fires, so it must be replaced, never reset/reused.
// Every scenario runs on both decode paths: DecodeWorkerEngine and the
// main-thread Q72Viewer.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { DecodeWorkerEngine } from "../web/q72-decode-worker.mjs";
import { Q72Viewer } from "../web/q72-viewer.mjs";

const HVCC = new Uint8Array([1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 120, 0x42]);

// Spec-like fake: every method throws InvalidStateError once closed, a key
// chunk is required after configure/reset, and an error closes the decoder
// BEFORE the error callback runs.
class FakeVideoDecoder {
  static all = [];
  static failConfigure = 0; // number of upcoming configure() calls that throw
  static failDecode = 0; // number of upcoming decode() calls that throw
  constructor({ output, error }) {
    this.output = output;
    this.error = error;
    this.state = "unconfigured";
    this.decodeQueueSize = 0;
    this.needsKey = true;
    this.decoded = [];
    FakeVideoDecoder.all.push(this);
  }
  _open(op) {
    if (this.state === "closed") throw new DOMException(`${op} on closed decoder`, "InvalidStateError");
  }
  configure() {
    this._open("configure");
    if (FakeVideoDecoder.failConfigure > 0) {
      FakeVideoDecoder.failConfigure--;
      throw new TypeError("bad config");
    }
    this.state = "configured";
    this.needsKey = true;
  }
  reset() {
    this._open("reset");
    this.state = "unconfigured";
  }
  close() {
    this._open("close");
    this.state = "closed";
  }
  decode(chunk) {
    this._open("decode");
    if (this.state !== "configured") throw new DOMException("not configured", "InvalidStateError");
    if (this.needsKey && chunk.type !== "key") throw new DOMException("key required", "DataError");
    if (FakeVideoDecoder.failDecode > 0) {
      FakeVideoDecoder.failDecode--;
      throw new DOMException("bad chunk", "DataError");
    }
    this.needsKey = false;
    this.decoded.push(chunk.timestamp);
    this.output(fakeFrame(chunk.timestamp));
  }
  fail() {
    this.state = "closed";
    this.error(new DOMException("decode failed", "EncodingError"));
  }
}

function fakeFrame(timestamp) {
  return {
    timestamp,
    closed: 0,
    close() {
      this.closed++;
    },
  };
}

const saved = {};
beforeEach(() => {
  for (const k of ["VideoDecoder", "EncodedVideoChunk"]) {
    saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
  }
  FakeVideoDecoder.all = [];
  FakeVideoDecoder.failConfigure = 0;
  FakeVideoDecoder.failDecode = 0;
  globalThis.VideoDecoder = FakeVideoDecoder;
  globalThis.EncodedVideoChunk = class {
    constructor(init) {
      Object.assign(this, init);
    }
  };
});
afterEach(() => {
  for (const [k, d] of Object.entries(saved)) {
    if (d) Object.defineProperty(globalThis, k, d);
    else delete globalThis[k];
  }
});

const PATHS = {
  worker() {
    const events = [];
    const target = new DecodeWorkerEngine((msg) => events.push(msg));
    return {
      target,
      pairs: () => target.asm.paired,
      // needKey as the main thread (which sends the IDR request) sees it.
      reportedNeedKey: () => events.findLast((e) => e.statsDelta)?.statsDelta.asm.needKey,
    };
  },
  "main thread"() {
    const target = new Q72Viewer({
      url: "https://127.0.0.1:4433/q72b",
      certHashHex: "00".repeat(32),
      mode: "noxr",
      audioEngine: { start: async () => {}, stop: async () => {} },
      onLog: () => {},
    });
    target.present2D = () => {};
    target._transportClosed = false; // live transport, as after start()
    target.setupDecoders();
    return { target, pairs: () => target.asm.paired, reportedNeedKey: () => target.asm.needKey };
  },
};

function makeStream(target) {
  let seq = 0;
  const send = (eye, poseSeq, prevEncoded, epoch, isKey, extra = {}) =>
    target.onWireFrame(
      { eye, poseSeq, prevEncoded, epoch, isKey, width: 64, height: 64, auLen: 2, sampleMs: 0, ...extra },
      isKey ? HVCC : null,
      new Uint8Array([1, 2]),
    );
  return {
    send,
    idr(epoch) {
      seq++;
      for (const eye of [0, 1]) send(eye, seq, 0, epoch, true);
    },
    deltas(epoch, n) {
      for (let i = 0; i < n; i++) {
        seq++;
        for (const eye of [0, 1]) send(eye, seq, seq - 1, epoch, false);
      }
    },
    get seq() {
      return seq;
    },
  };
}

for (const [name, make] of Object.entries(PATHS)) {
  for (const eye of [0, 1]) {
    const label = `${name}, eye ${eye}`;

    function healthy() {
      const h = make();
      const stream = makeStream(h.target);
      stream.idr(1);
      stream.deltas(1, 3);
      assert.equal(h.pairs(), 4);
      assert.equal(h.target.asm.needKey, false);
      return { ...h, stream, first: h.target.decoders[eye] };
    }

    test(`${label}: first paired IDR after a decoder error resumes video`, () => {
      const { target, stream, pairs, reportedNeedKey, first } = healthy();
      const other = target.decoders[1 - eye];
      first.fail();
      assert.equal(target.asm.needKey, true);
      assert.equal(reportedNeedKey(), true);
      stream.deltas(1, 2);
      assert.equal(pairs(), 4);

      stream.idr(2);
      assert.equal(pairs(), 5, "the IDR itself is decoded and paired");
      assert.deepEqual(target.decoders[eye].decoded, [stream.seq]);
      stream.deltas(2, 34);
      assert.equal(pairs(), 39);
      assert.equal(target.asm.needKey, false);
      assert.deepEqual(target.configured, [true, true]);
      assert.notEqual(target.decoders[eye], first);
      assert.equal(target.decoders[1 - eye], other, "healthy eye keeps its decoder");
      assert.equal(FakeVideoDecoder.all.length, 3);
    });

    test(`${label}: configure failure re-requests an IDR without a re-creation loop`, () => {
      const { target, stream, pairs, reportedNeedKey, first } = healthy();
      first.fail();
      for (let epoch = 2; epoch <= 4; epoch++) {
        FakeVideoDecoder.failConfigure = 1;
        stream.idr(epoch);
        assert.equal(target.asm.needKey, true);
        assert.equal(reportedNeedKey(), true);
        stream.deltas(epoch, 10);
        assert.equal(target.asm.needKey, true);
        assert.equal(FakeVideoDecoder.all.length, 2 + (epoch - 1), "at most one new decoder per IDR");
      }
      assert.equal(pairs(), 4);
      stream.idr(5);
      stream.deltas(5, 2);
      assert.equal(pairs(), 7);
      assert.equal(target.asm.needKey, false);
    });

    test(`${label}: asynchronous error on the recovery IDR re-requests another`, () => {
      const { target, stream, pairs, first } = healthy();
      first.fail();
      stream.idr(2);
      target.decoders[eye].fail();
      assert.equal(target.asm.needKey, true);
      const before = pairs();
      stream.idr(3);
      stream.deltas(3, 2);
      assert.equal(pairs(), before + 3);
    });

    test(`${label}: decode() throwing on the recovery IDR re-requests another`, () => {
      const { target, stream, pairs, reportedNeedKey, first } = healthy();
      first.fail();
      stream.send(0, 100, 0, 2, true);
      FakeVideoDecoder.failDecode = 2; // both eyes' keys
      stream.send(1, 100, 0, 2, true);
      assert.equal(target.asm.needKey, true);
      assert.equal(reportedNeedKey(), true);
      stream.idr(3);
      stream.deltas(3, 2);
      assert.equal(pairs(), 7);
    });

    for (const ltrEye of [0, 1]) {
      test(`${label}: LTR refresh on eye ${ltrEye} cannot hide a decode() throw`, () => {
        const { target, stream, pairs, reportedNeedKey, first } = healthy();
        const { seq } = stream;
        FakeVideoDecoder.failDecode = 1;
        stream.send(eye, seq + 1, seq, 1, false);
        assert.equal(target.asm.needKey, true);
        const decoded = first.decoded.length;
        const prev = ltrEye === eye ? seq + 1 : seq;
        stream.send(ltrEye, prev + 1, prev, 1, false, { isLtrRefresh: true });
        stream.send(eye, seq + 2, seq + 1, 1, false);
        assert.equal(first.decoded.length, decoded, "nothing decodes on the broken chain");
        assert.equal(target.asm.needKey, true);
        assert.equal(reportedNeedKey(), true);
        const before = pairs();
        stream.idr(2);
        stream.deltas(2, 2);
        assert.equal(pairs(), before + 3);
        assert.equal(FakeVideoDecoder.all.length, 2, "an open decoder is reconfigured, not replaced");
      });
    }

    test(`${label}: late callbacks from the replaced decoder are inert`, () => {
      const { target, stream, pairs, first } = healthy();
      first.fail();

      // Between the error and the replacement.
      const early = fakeFrame(stream.seq);
      first.output(early);
      assert.equal(early.closed, 1);

      stream.idr(2);
      const dec = target.decoders[eye];
      const ts = stream.seq + 1;
      const inFlight = { eye, poseSeq: ts, epoch: 2 };
      target.pendingDecode[eye].set(ts, inFlight); // same timestamp as the late frame
      const decodedCount = target.decodedCount[eye];

      const late = fakeFrame(ts);
      first.output(late);
      first.error(new Error("late"));
      assert.equal(late.closed, 1);
      assert.equal(target.decoders[eye], dec);
      assert.equal(dec.state, "configured");
      assert.equal(target.configured[eye], true);
      assert.equal(target.asm.needKey, false);
      assert.equal(target.pendingDecode[eye].get(ts), inFlight);
      assert.equal(target.decodedCount[eye], decodedCount);

      stream.deltas(2, 3);
      assert.equal(pairs(), 8);
    });

    test(`${label}: LTR refresh on the healthy eye cannot strand the failed eye`, () => {
      const { target, stream, reportedNeedKey, first } = healthy();
      const { seq } = stream;
      first.fail();
      // The healthy eye's refresh clears the shared needKey...
      stream.send(1 - eye, seq + 1, seq, 1, false, { isLtrRefresh: true });
      // ...the failed eye's next delta must raise it again.
      stream.send(eye, seq + 1, seq, 1, false);
      assert.equal(target.asm.needKey, true);
      assert.equal(reportedNeedKey(), true);
    });
  }
}

for (const [how, teardown] of [
  ["rebind", (v) => v._teardownTransportForRebind()],
  ["stop", (v) => v.stop()],
]) {
  test(`main thread: a late key after ${how} teardown does not create a decoder`, async () => {
    const { target } = PATHS["main thread"]();
    const stream = makeStream(target);
    stream.idr(1);
    await teardown(target);
    const made = FakeVideoDecoder.all.length;
    stream.idr(2);
    assert.equal(FakeVideoDecoder.all.length, made);
    assert.deepEqual(target.decoders, [null, null]);
    assert.equal(target.asm.needKey, true);
  });
}
