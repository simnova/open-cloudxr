// Keepalive for the OpenCloudXR URL-host audio tap: the host only emits each
// 10ms block while a source is connected, so inter-utterance silence must
// still feed digital zero. Run: node --test test/bedside-audio.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";

function installMocks({ xrHost, constant = true }) {
  const created = [];
  let panner = null;
  class FakeContext {
    constructor() {
      this.destination = {};
      this.currentTime = 0;
      this.state = "running";
    }
    createStereoPanner() {
      panner = {
        pan: { value: 0, setTargetAtTime() {} },
        connected: [],
        connect(d) { this.connected.push(d); },
      };
      return panner;
    }
    async resume() { this.state = "running"; }
  }
  if (constant) {
    FakeContext.prototype.createConstantSource = function () {
      const pan = panner;
      const src = {
        offset: { value: 1 },
        connected: [],
        started: false,
        connect(n) { this.connected.push(n); },
        start() { this.started = true; },
      };
      created.push(src);
      void pan;
      return src;
    };
  }
  globalThis.AudioContext = FakeContext;
  if (xrHost === "nonfunction") globalThis.window = { __opencloudxrBridgeStats: {} };
  else if (xrHost) globalThis.window = { __opencloudxrBridgeStats: () => ({}) };
  else globalThis.window = {};
  return { created, panner: () => panner };
}

const { ActorVoice } = await import("../public/bedside-audio.mjs");

test("(audio-keepalive1) XR host: single digital-zero source survives repeated unlock", async (t) => {
  t.after(() => { delete globalThis.AudioContext; delete globalThis.window; });
  const { created, panner } = installMocks({ xrHost: true });
  const a = new ActorVoice();
  await a.unlock();
  await a.unlock();
  await a.unlock();
  assert.equal(created.length, 1, "one ConstantSource across repeated unlock");
  assert.equal(created[0].offset.value, 0, "digital zero only");
  assert.ok(created[0].started, "keepalive started");
  assert.ok(created[0].connected.includes(panner()), "keepalive feeds actor panner");
  assert.ok(panner().connected.includes(a.context.destination), "panner still taps destination");
});

test("(audio-keepalive2) desktop unchanged: no keepalive without bridge stats", async (t) => {
  t.after(() => { delete globalThis.AudioContext; delete globalThis.window; });
  const { created } = installMocks({ xrHost: false });
  const a = new ActorVoice();
  await a.unlock();
  assert.equal(created.length, 0, "no keepalive on desktop");
  assert.equal(a.keepalive, null);
});

test("(audio-keepalive3) non-function bridge flag and missing ConstantSource fall back", async (t) => {
  t.after(() => { delete globalThis.AudioContext; delete globalThis.window; });
  installMocks({ xrHost: "nonfunction" });
  const a = new ActorVoice();
  await a.unlock();
  assert.equal(a.keepalive, null);
  delete globalThis.AudioContext; delete globalThis.window;
  installMocks({ xrHost: true, constant: false });
  const b = new ActorVoice();
  await b.unlock();
  assert.equal(b.keepalive, null, "older browser: unlock still resolves");
});

test("(audio-keepalive4) stop keeps silence source, unlock adds no duplicate", async (t) => {
  t.after(() => { delete globalThis.AudioContext; delete globalThis.window; });
  const { created } = installMocks({ xrHost: true });
  const a = new ActorVoice();
  await a.unlock();
  const keep = a.keepalive;
  let stopped = false;
  a.source = { stop() { stopped = true; }, disconnect() {}, buffer: { duration: 1 } };
  a.stop();
  assert.ok(stopped, "utterance source stopped");
  assert.equal(a.source, null);
  assert.equal(a.keepalive, keep, "keepalive survives stop");
  assert.ok(keep.started);
  await a.unlock();
  assert.equal(created.length, 1, "no duplicate source after stop+unlock");
  assert.equal(keep.offset.value, 0, "still digital zero");
});
