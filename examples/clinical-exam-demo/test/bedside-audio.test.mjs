// Keepalive for the OpenCloudXR URL-host audio tap: the host only emits each
// 10ms block while a source is connected, so inter-utterance silence must
// still feed digital zero. Run: node --test test/bedside-audio.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";

function installMocks({ xrHost, constant = true }) {
  const created = [];
  const sources = [];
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
    async decodeAudioData() { return { duration: 2 }; }
    createBufferSource() {
      const src = {
        buffer: null,
        connected: [],
        started: false,
        startCalls: 0,
        connect(n) { this.connected.push(n); },
        start(when) { this.started = true; this.startCalls++; this.startedAt = when; },
        stop() { this.stopped = true; },
        disconnect() { this.disconnected = true; },
      };
      sources.push(src);
      return src;
    }
  }
  if (constant) {
    FakeContext.prototype.createConstantSource = () => {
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
  return { created, sources, panner: () => panner };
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

// ---- ActorVoice.play: a viseme failure must not cost the voice ----

function captureConsole(t, method) {
  const calls = [];
  const original = console[method];
  console[method] = (...args) => calls.push(args);
  t.after(() => { console[method] = original; });
  return calls;
}

function installFetch(t, { onWav, onVisemes }) {
  globalThis.fetch = async (url) => {
    if (url.startsWith("/tts/current.wav")) return onWav(url);
    if (url.startsWith("/tts/visemes.json")) return onVisemes(url);
    throw new Error("unexpected fetch " + url);
  };
  t.after(() => { delete globalThis.fetch; });
}

const goodWav = async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
const validTrack = (v, extra = {}) => async () => ({
  ok: true,
  json: async () => ({ ttsVersion: v, actor: "nurse", visemes: [{ t: 0, v: "A", open: 0.4 }], ...extra }),
});

// play() starts the source at currentTime + .025, so .125 lands at t = 0.1,
// i.e. lipAmps index 3 at 30 fps.
function sampleAt(a, state) {
  a.context.currentTime = 0.125;
  const out = { head: { x: 0, z: 0 } };
  a.sample(state, out, {}, { x: 0, z: -1 });
  return out;
}

const visemeFailures = [
  ["viseme fetch rejects", async () => { throw new Error("network down"); }],
  ["viseme response is non-OK", async () => ({ ok: false, status: 503, json: async () => ({ error: "no track" }) })],
  ["viseme JSON is invalid", async () => ({ ok: true, json: async () => { throw new SyntaxError("Unexpected token"); } })],
];

for (const [name, onVisemes] of visemeFailures) {
  test(`(audio-viseme-fallback) ${name}: WAV still plays once with empty track`, async (t) => {
    t.after(() => { delete globalThis.AudioContext; delete globalThis.window; });
    const { sources } = installMocks({ xrHost: false });
    const warned = captureConsole(t, "warn");
    captureConsole(t, "error");
    installFetch(t, { onWav: goodWav, onVisemes });
    const a = new ActorVoice();
    await a.play(7, "doctor", 0.25);
    assert.equal(sources.length, 1, "one buffer source created");
    assert.equal(sources[0].startCalls, 1, "WAV plays exactly once");
    assert.equal(a.error, "", "fallback is not a playback error");
    assert.equal(warned.length, 1, "viseme failure logged with console.warn");
    assert.equal(a.actor, "doctor", "actor passed to play() is used");
    assert.deepEqual(a.track, [], "empty track");
    const out = sampleAt(a, { lipAmps: [0, 0, 0, 0.7] });
    assert.equal(out.speaking, true);
    assert.equal(out.viseme, "sil");
    assert.equal(out.amplitude, 0.7, "amplitude from state.lipAmps");
    assert.equal(out.activeActor, "doctor");
  });
}

test("(audio-valid-track) matching track plays with its actor and cues, no warning", async (t) => {
  t.after(() => { delete globalThis.AudioContext; delete globalThis.window; });
  const { sources } = installMocks({ xrHost: false });
  const warned = captureConsole(t, "warn");
  installFetch(t, { onWav: goodWav, onVisemes: validTrack(9) });
  const a = new ActorVoice();
  await a.play(9, "doctor", 0);
  assert.equal(sources[0].startCalls, 1);
  assert.equal(warned.length, 0);
  assert.equal(a.actor, "nurse", "track actor wins over play() actor");
  const out = sampleAt(a, {});
  assert.equal(out.speaking, true);
  assert.equal(out.viseme, "A");
  assert.equal(out.amplitude, 0.4, "amplitude from cue.open without lipAmps");
});

test("(audio-version-mismatch) valid track with wrong ttsVersion is dropped", async (t) => {
  t.after(() => { delete globalThis.AudioContext; delete globalThis.window; });
  const { sources } = installMocks({ xrHost: false });
  installFetch(t, { onWav: goodWav, onVisemes: validTrack(999) });
  const a = new ActorVoice();
  await a.play(5, "doctor", 0);
  assert.equal(sources.length, 0, "no source created for mismatched track");
  assert.ok(!a.source, "nothing playing");
});

test("(audio-cancelled) newer play() during loading cancels the older one", async (t) => {
  t.after(() => { delete globalThis.AudioContext; delete globalThis.window; });
  const { sources } = installMocks({ xrHost: false });
  let resolveFirstWav;
  const firstWav = new Promise((resolve) => { resolveFirstWav = resolve; });
  installFetch(t, {
    onWav: (url) => (url.includes("v=1") ? firstWav : goodWav()),
    onVisemes: async (url) => {
      const v = Number(url.split("v=")[1]);
      return { ok: true, json: async () => ({ ttsVersion: v, actor: v === 1 ? "patient" : "doctor", visemes: [] }) };
    },
  });
  const a = new ActorVoice();
  const first = a.play(1, "patient", 0);
  const second = a.play(2, "doctor", 0);
  await second;
  resolveFirstWav(await goodWav());
  await first;
  assert.equal(sources.length, 1, "only the newer utterance creates a source");
  assert.equal(sources[0].startCalls, 1, "older utterance never starts");
  assert.equal(a.version, 2);
  assert.equal(a.actor, "doctor");
});

test("(audio-wav-failure) failed WAV plays nothing and sets error", async (t) => {
  t.after(() => { delete globalThis.AudioContext; delete globalThis.window; });
  const { sources } = installMocks({ xrHost: false });
  const errors = captureConsole(t, "error");
  installFetch(t, {
    onWav: async () => ({ ok: false, arrayBuffer: async () => new ArrayBuffer(0) }),
    onVisemes: validTrack(3),
  });
  const a = new ActorVoice();
  await a.play(3, "doctor", 0);
  assert.equal(sources.length, 0, "no source created");
  assert.ok(!a.source, "nothing playing");
  assert.equal(a.error, "No speech audio");
  assert.ok(errors.length >= 1, "failure logged");
});
