// viewer-session.test.mjs: a whole Q72Viewer session against a fake
// WebTransport server: connect, decode, feedback, reconnect, takeover, stop.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { consumeEyeStream as consumeInWorker, DecodeWorkerEngine } from "../web/q72-decode-worker.mjs";
import {
  consumeEyeStream,
  Q72Viewer,
  readFrameStream,
  readPairStream,
} from "../web/q72-viewer.mjs";
import { decodeLtrAck, decodePose, encodeFrameHeader, POSE_LEN, RTT_LEN } from "../web/q72-wire.mjs";

const PIN_OLD = "aa".repeat(32);
const PIN_LIVE = "bb".repeat(32);
const HVCC = new Uint8Array([1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 120, 0x42]);
const Q72S = new Uint8Array([0x51, 0x37, 0x32, 0x53]);

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function record(poseSeq, eye, { isKey = true, prev = 0, epoch = 1, ltrToken } = {}) {
  const mat = new Float32Array(16);
  mat[0] = mat[5] = mat[10] = mat[15] = 1;
  const au = new Uint8Array([0, 0, 0, 1, 0x26, poseSeq & 255, eye]);
  const hdr = encodeFrameHeader({
    poseSeq,
    prevEncoded: prev,
    eye,
    isKey,
    sampleMs: performance.now(),
    width: 1792,
    height: 1792,
    hvccLen: isKey ? HVCC.length : 0,
    auLen: au.length,
    epoch,
    hasLtrToken: ltrToken !== undefined,
    ltrToken,
    camToWorld: mat,
    proj: mat,
  });
  return isKey ? concat(hdr, HVCC, au) : concat(hdr, au);
}

// A stream that yields the bytes in small chunks, then ends unless kept open.
function byteStream(bytes, { chunk = 50, open = false, onCancel } = {}) {
  let off = 0;
  return new ReadableStream({
    pull(c) {
      if (off < bytes.length) {
        c.enqueue(bytes.slice(off, off + chunk));
        off += chunk;
      } else if (!open) c.close();
      else return new Promise(() => {});
    },
    cancel: (why) => onCancel?.(why),
  });
}

class FakeTransport {
  static all = [];
  static failNext = 0; // number of upcoming connections that are refused
  constructor(url, options) {
    this.url = url;
    this.options = options;
    this.sent = [];
    this.closeCalls = 0;
    this.closed = new Promise((resolve) => {
      this.serverClose = resolve;
    });
    if (FakeTransport.failNext > 0) {
      FakeTransport.failNext--;
      this.ready = Promise.reject(new Error("refused"));
      this.ready.catch(() => {});
    } else this.ready = Promise.resolve();
    this.incomingUnidirectionalStreams = new ReadableStream({
      start: (c) => {
        this.streams = c;
      },
    });
    this.datagrams = {
      readable: new ReadableStream({
        start: (c) => {
          this.down = c;
        },
      }),
      writable: new WritableStream({
        write: (dg) => {
          this.sent.push(dg.slice());
        },
      }),
    };
    FakeTransport.all.push(this);
  }
  close() {
    this.closeCalls++;
  }
  sentWithMagic(magic) {
    return this.sent.filter((d) => String.fromCharCode(...d.subarray(0, 4)) === magic);
  }
}

class FakeDecoder {
  constructor({ output }) {
    this.output = output;
    this.state = "unconfigured";
    this.decodeQueueSize = 0;
  }
  configure() {
    this.state = "configured";
  }
  reset() {
    this.state = "unconfigured";
  }
  close() {
    this.state = "closed";
  }
  decode(chunk) {
    this.output({ timestamp: chunk.timestamp, displayWidth: 1792, displayHeight: 1792, close() {}, clone: () => ({ close() {} }) });
  }
}

// Runs the real decode engine behind the Worker message interface.
class FakeWorker {
  static all = [];
  static refuseStreams = false; // a browser that cannot transfer streams
  constructor() {
    this.terminated = false;
    this.engine = new DecodeWorkerEngine((data) => {
      if (!this.terminated) this.onmessage({ data });
    });
    FakeWorker.all.push(this);
  }
  postMessage(msg) {
    if (msg.type === "stream" && FakeWorker.refuseStreams) throw new DOMException("not transferable", "DataCloneError");
    this.engine.handleMessage(msg);
  }
  terminate() {
    this.terminated = true;
  }
}

const GLOBALS = ["WebTransport", "VideoDecoder", "EncodedVideoChunk", "fetch", "document", "requestAnimationFrame", "window", "Worker"];
let saved;
let viewers;
let status;

beforeEach(() => {
  saved = Object.fromEntries(GLOBALS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  viewers = [];
  status = { certHash: PIN_LIVE, certMode: "pin" };
  FakeTransport.all = [];
  FakeTransport.failNext = 0;
  const set = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  set("WebTransport", FakeTransport);
  set("VideoDecoder", FakeDecoder);
  set("EncodedVideoChunk", class {
    constructor(init) {
      Object.assign(this, init);
    }
  });
  set("fetch", async () => ({ ok: true, json: async () => status }));
  set("document", { hidden: false, getElementById: () => null });
  set("requestAnimationFrame", (fn) => setTimeout(fn, 1));
});

afterEach(async () => {
  for (const v of viewers) await v.stop();
  for (const k of GLOBALS) {
    if (saved[k]) Object.defineProperty(globalThis, k, saved[k]);
    else delete globalThis[k];
  }
});

async function startViewer(opts = {}) {
  const logs = [];
  const stops = [];
  const v = new Q72Viewer({
    url: "https://host.test:4433/q72b",
    certHashHex: PIN_OLD,
    mode: "noxr",
    enableAudio: false,
    onLog: (s) => logs.push(s),
    onStopped: (why) => stops.push(why),
    ...opts,
  });
  viewers.push(v);
  await v.start();
  return { v, logs, stops, t: FakeTransport.all.at(-1) };
}

async function until(what, check, ms = 3000) {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const sendPair = (t, seq, opts) =>
  t.streams.enqueue(byteStream(concat(Q72S, record(seq, 0, opts), record(seq, 1, opts)), { open: true }));

test("a session replaces a stale pin, decodes both eyes, and reports back", async () => {
  const { v, t } = await startViewer();
  assert.equal(Buffer.from(t.options.serverCertificateHashes[0].value).toString("hex"), PIN_LIVE);

  sendPair(t, 1);
  await until("a decoded pair", () => v.pairedCount === 1);
  assert.deepEqual([...v.decodedCount], [1, 1]);

  await until("poses", () => t.sentWithMagic("Q72P").length >= 2);
  const poses = t.sentWithMagic("Q72P").map((d) => decodePose(d));
  assert.equal(t.sentWithMagic("Q72P")[0].length, POSE_LEN);
  assert.ok(poses[1].seq > poses[0].seq);
  assert.ok(poses.every((p) => p.mats.every(Number.isFinite)));
  await until("feedback", () => v.feedbackSent > 0);
});

test("only an exact echo of a sent ping counts as a round trip", async () => {
  const { v, t } = await startViewer();
  const isPing = (d) => d.length === RTT_LEN;
  await until("a ping", () => t.sent.some(isPing));
  const ping = t.sent.find(isPing);
  const forged = ping.slice();
  forged[8] ^= 1; // same nonce, different time
  t.down.enqueue(forged);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(v.rttEchoes, 0);
  t.down.enqueue(ping);
  await until("the echo", () => v.rttEchoes === 1);
  assert.equal(v.rtts.length, 1);
  assert.ok(v.rtts[0] >= 0 && v.rtts[0] < 3000);
});

test("a CA-signed server is opened without a pin, and the token rides on the URL", async () => {
  status = { certMode: "ca", caTrusted: true, certHash: "" };
  const { t } = await startViewer({ token: "s3cret" });
  assert.equal(t.options.serverCertificateHashes, undefined);
  assert.equal(new URL(t.url).searchParams.get("token"), "s3cret");
});

test("a dropped connection reconnects, retries a refusal, and decodes again", async () => {
  const { v, t, logs } = await startViewer({ token: "s3cret" });
  sendPair(t, 1);
  await until("the first pair", () => v.pairedCount === 1);

  FakeTransport.failNext = 1;
  t.serverClose({ closeCode: 0, reason: "network" });
  await until("the second attempt", () => FakeTransport.all.length === 3 && v.dgWriter);
  assert.equal(t.closeCalls, 1);
  assert.ok(logs.some((l) => l.includes("rebind failed: refused")));

  sendPair(FakeTransport.all[2], 9, { epoch: 2 });
  await until("video after the reconnect", () => v.pairedCount === 2);
  assert.equal(v.running, true);
  assert.ok(!logs.join("\n").includes("s3cret"), "the token must never be logged");
});

// A server that needs auth: the page holds only the HttpOnly cookie.
// ticketReply(n) answers the nth ticket request.
function requireTickets(ticketReply = (n) => ({ ok: true, status: 200, json: async () => ({ ticket: `ticket-${n}` }) })) {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    if (url !== "/api/auth/stream-ticket") return { ok: true, status: 200, json: async () => status };
    requests.push(init);
    return ticketReply(requests.length);
  };
  return requests;
}
const ticketOf = (t) => new URL(t.url).searchParams.get("ticket");
const unauthorized = { ok: false, status: 401 };

test("a viewer paired by cookie opens every connection with a new ticket", async () => {
  const requests = requireTickets();
  const { v, t, logs } = await startViewer({ url: "https://host.test:4433/q72b?pairStream=1" });
  assert.equal(ticketOf(t), "ticket-1");
  assert.equal(new URL(t.url).searchParams.get("pairStream"), "1");
  assert.equal(requests[0].method, "POST");
  assert.deepEqual(JSON.parse(requests[0].body), { host: "host.test" });

  FakeTransport.failNext = 1;
  t.serverClose({ closeCode: 0, reason: "network" });
  await until("two more attempts", () => FakeTransport.all.length === 3 && v.dgWriter);
  assert.deepEqual(FakeTransport.all.map(ticketOf), ["ticket-1", "ticket-2", "ticket-3"]);
  assert.ok(!logs.join("\n").includes("ticket-"), "a ticket must never be logged");
});

test("an ended session stops reconnecting and asks to pair again", async () => {
  const requests = requireTickets((n) => (n === 1 ? { ok: true, status: 200, json: async () => ({ ticket: "a" }) } : unauthorized));
  const { v, t, stops, logs } = await startViewer();
  t.serverClose({ closeCode: 0, reason: "server restart" });
  await until("the stop", () => stops.length);
  await new Promise((r) => setTimeout(r, 700)); // longer than two reconnect delays
  assert.deepEqual(stops, ["auth"]);
  assert.equal(v.running, false);
  assert.equal(requests.length, 2);
  assert.equal(FakeTransport.all.length, 1);
  assert.ok(logs.some((l) => l.includes("pair this headset again")));
});

test("starting with an ended session fails, and leaves VR", async () => {
  requireTickets(() => unauthorized);
  let ended = 0;
  const stops = [];
  await assert.rejects(
    startViewer({
      xrSessionPromise: Promise.resolve({ end: async () => { ended++; } }),
      onStopped: (why) => stops.push(why),
    }),
    /pair this headset again/,
  );
  assert.deepEqual(stops, ["auth"]);
  assert.equal(ended, 1);
  assert.equal(FakeTransport.all.length, 0);
});

test("a ticket request that fails for another reason is retried", async () => {
  const requests = requireTickets((n) => {
    if (n === 2) throw new TypeError("network down");
    if (n === 3) return { ok: false, status: 503 };
    return { ok: true, status: 200, json: async () => ({ ticket: `ticket-${n}` }) };
  });
  const { v, t, stops } = await startViewer();
  t.serverClose({ closeCode: 0, reason: "network" });
  await until("the reconnect", () => FakeTransport.all.length === 2 && v.dgWriter);
  assert.equal(requests.length, 4);
  assert.equal(ticketOf(FakeTransport.all[1]), "ticket-4");
  assert.deepEqual(stops, []);
});

test("stop during a ticket request opens no connection", async () => {
  let answer;
  const requests = requireTickets((n) =>
    n === 1 ? { ok: true, status: 200, json: async () => ({ ticket: "a" }) } : new Promise((r) => { answer = r; }));
  const { v, t } = await startViewer();
  t.serverClose({ closeCode: 0, reason: "network" });
  await until("the second request", () => requests.length === 2);
  await v.stop();
  answer({ ok: true, status: 200, json: async () => ({ ticket: "b" }) });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(FakeTransport.all.length, 1);
});

test("a page with the token asks for no ticket, and an open server needs none", async () => {
  const requests = requireTickets(() => ({ ok: true, status: 200, json: async () => ({ ticket: "" }) }));
  const { t } = await startViewer({ token: "s3cret" });
  assert.equal(new URL(t.url).searchParams.get("token"), "s3cret");
  const typed = await startViewer({ url: "https://host.test:4433/q72b?token=typed" });
  assert.equal(typed.t.url, "https://host.test:4433/q72b?token=typed");
  assert.equal(requests.length, 0);

  const open = await startViewer();
  assert.equal(open.t.url, "https://host.test:4433/q72b");
  assert.equal(requests.length, 1);
});

test("a frozen stream first asks for a key frame, then reconnects", async () => {
  const { v, t, logs } = await startViewer();
  sendPair(t, 1);
  await until("the first pair", () => v.pairedCount === 1);
  assert.equal(v.asm.needKey, false);

  v.lastReceiptMs = 1; // long ago: the clock starts with the process
  await until("the key frame request", () => v.asm.needKey);
  assert.equal(FakeTransport.all.length, 1, "the first strike keeps the connection");

  v.lastReceiptMs = 1;
  await until("the reconnect", () => FakeTransport.all.length === 2);
  assert.ok(logs.some((l) => l.includes("strike 1")));
});

test("a takeover by a newer client ends the session without reconnecting", async () => {
  const { v, t, stops } = await startViewer();
  t.serverClose({ closeCode: 1, reason: "replaced" });
  await until("the stop", () => !v.running);
  await new Promise((r) => setTimeout(r, 400)); // longer than the first reconnect delay
  assert.equal(FakeTransport.all.length, 1);
  assert.deepEqual(stops, ["replaced"]);
});

test("stop cancels a pending reconnect and closes the connection", async () => {
  const { v, t } = await startViewer();
  t.serverClose({ closeCode: 0, reason: "network" });
  await until("a scheduled reconnect", () => v._reconnectTimer);
  await v.stop();
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(FakeTransport.all.length, 1);
  assert.equal(t.closeCalls, 1);
  assert.equal(v.transport, null);
});

test("a broken video stream asks for a key frame and the next stream plays", async () => {
  const { v, t } = await startViewer();
  sendPair(t, 1);
  await until("the first pair", () => v.pairedCount === 1);
  t.streams.enqueue(byteStream(concat(Q72S, record(2, 0).subarray(0, 90))));
  await until("the key frame request", () => v.asm.needKey);
  sendPair(t, 3);
  await until("video again", () => v.pairedCount === 2);
});

test("the pair-stream diagnostic mode decodes pairs and drops mismatched ones", async () => {
  const { v, t } = await startViewer({ url: "https://host.test:4433/q72b?pairStream=1" });
  assert.equal(v.pairStream, true);
  t.streams.enqueue(byteStream(concat(record(4, 0), record(5, 1))));
  t.streams.enqueue(byteStream(concat(record(6, 0), record(6, 1))));
  await until("the matching pair", () => v.pairedCount === 1);
  assert.deepEqual([...v.decodedCount], [1, 1]);
});

async function startWorkerViewer() {
  Object.defineProperty(globalThis, "window", { value: {}, configurable: true, writable: true });
  Object.defineProperty(globalThis, "Worker", { value: FakeWorker, configurable: true, writable: true });
  FakeWorker.all = [];
  FakeWorker.refuseStreams = false;
  const startXR = Q72Viewer.prototype.startXR;
  Q72Viewer.prototype.startXR = async () => {}; // no headset here
  try {
    return await startViewer({ mode: "xr" });
  } finally {
    Q72Viewer.prototype.startXR = startXR;
  }
}

test("the decode worker pairs frames, and each decoded reference is acknowledged", async () => {
  const { v, t } = await startWorkerViewer();
  sendPair(t, 1, { ltrToken: 41 });
  await until("a pair from the worker", () => v.pairedCount === 1);
  assert.deepEqual([...v.decodedCount], [1, 1]);
  assert.equal(v.asm.needKey, false);
  await until("both acks", () => t.sentWithMagic("Q72L").length === 2);
  const acks = t.sentWithMagic("Q72L").map((d) => decodeLtrAck(d));
  assert.deepEqual(acks.map((a) => [a.eye, a.token]), [[0, 41n], [1, 41n]]);

  t.streams.enqueue(byteStream(concat(Q72S, record(2, 0).subarray(0, 90))));
  await until("the key frame request", () => v.asm.needKey);
  sendPair(t, 3);
  await until("video again", () => v.pairedCount === 2);
});

test("a reconnect replaces the decode worker", async () => {
  const { v, t } = await startWorkerViewer();
  sendPair(t, 1);
  await until("the first pair", () => v.pairedCount === 1);
  t.serverClose({ closeCode: 0, reason: "network" });
  await until("the reconnect", () => FakeTransport.all.length === 2 && v.uniReader);
  assert.equal(FakeWorker.all[0].terminated, true);
  sendPair(FakeTransport.all[1], 9, { epoch: 2 });
  await until("video after the reconnect", () => v.pairedCount === 2);
  assert.equal(FakeWorker.all.length, 2);
});

test("video still plays when streams cannot be handed to a worker", async () => {
  const { v, t, logs } = await startWorkerViewer();
  FakeWorker.refuseStreams = true;
  sendPair(t, 1);
  await until("a pair decoded on the main thread", () => v.pairedCount === 1);
  assert.equal(FakeWorker.all[0].terminated, true);
  assert.ok(logs.some((l) => l.includes("main-thread decode fallback")));
});

test("stream readers accept exact records and refuse malformed ones", async () => {
  const one = record(7, 1);
  const frame = await readFrameStream(byteStream(one));
  assert.deepEqual([frame.h.poseSeq, frame.h.eye, frame.au.length], [7, 1, 7]);
  assert.deepEqual(frame.hvcc, HVCC);

  const pair = await readPairStream(byteStream(concat(record(7, 0), record(7, 1))));
  assert.deepEqual([pair.hL.eye, pair.hR.eye], [0, 1]);

  const legacy = [];
  assert.deepEqual(await consumeEyeStream(byteStream(one), (h) => legacy.push(h.poseSeq)), { mode: "Q72F", count: 1 });
  assert.deepEqual(legacy, [7]);

  const extra = concat(one, new Uint8Array([9]));
  const swapped = concat(record(7, 1), record(7, 0));
  const cases = [
    [readFrameStream, extra, {}, /trailing bytes/],
    [readFrameStream, one.subarray(0, 100), {}, /FIN early/],
    [readFrameStream, one, { open: true }, /no FIN/],
    [readPairStream, concat(record(7, 0), extra), {}, /trailing bytes/],
    [readPairStream, swapped, {}, /order must be L,R/],
    [readPairStream, concat(record(7, 0), one), { open: true }, /no FIN/],
    [(s) => consumeEyeStream(s, () => assert.fail("bad frame delivered")), extra, {}, /trailing bytes/],
    [(s) => consumeEyeStream(s, () => assert.fail("bad frame delivered")), one, { open: true }, /no FIN/],
    [(s) => consumeEyeStream(s, () => {}, { budgetMs: 40 }), one.subarray(0, 60), { open: true }, /read-timeout/],
    [(s) => consumeInWorker(s, () => assert.fail("bad frame delivered")), extra, {}, /trailing bytes/],
    [(s) => consumeInWorker(s, () => assert.fail("bad frame delivered")), one, { open: true }, /no FIN/],
    [(s) => consumeInWorker(s, () => {}, { budgetMs: 40 }), one.subarray(0, 60), { open: true }, /read-timeout/],
  ];
  for (const [read, bytes, how, want] of cases) await assert.rejects(read(byteStream(bytes, how)), want);
});
