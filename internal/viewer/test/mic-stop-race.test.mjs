import assert from 'node:assert/strict';
import test from 'node:test';
import { Q72AudioEngine } from '../web/q72-audio.mjs';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeStream(trackCount = 1) {
  const tracks = Array.from({ length: trackCount }, () => ({
    stopped: false,
    stopCalls: 0,
    stop() {
      this.stopped = true;
      this.stopCalls++;
    },
  }));
  return { tracks, getTracks: () => tracks };
}

function fakeCtx({ addModule } = {}) {
  const ctx = {
    state: 'running',
    sampleRate: 48000,
    destination: {},
    sources: [],
    closed: false,
    createMediaStreamSource(stream) {
      const src = {
        stream,
        connect() {},
        disconnect() {},
      };
      ctx.sources.push(src);
      return src;
    },
    async close() {
      ctx.closed = true;
    },
    audioWorklet: { addModule: addModule || (async () => {}) },
  };
  return ctx;
}

class FakeAudioWorkletNode {
  constructor(ctx, name) {
    this.ctx = ctx;
    this.name = name;
    this.port = {};
    this.disconnected = false;
  }

  connect() {}

  disconnect() {
    this.disconnected = true;
  }
}

async function withFakeGlobals(fn, { audioEncoderClass = null } = {}) {
  const names = ['AudioWorkletNode', 'AudioEncoder'];
  const saved = names.map((n) => [n, Object.getOwnPropertyDescriptor(globalThis, n)]);
  globalThis.AudioWorkletNode = FakeAudioWorkletNode;
  if (audioEncoderClass) globalThis.AudioEncoder = audioEncoderClass;
  else delete globalThis.AudioEncoder;
  try {
    return await fn();
  } finally {
    for (const [n, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, n, desc);
      else delete globalThis[n];
    }
  }
}

function fakeAudioEncoderClass(isConfigSupported) {
  const instances = [];
  class FakeAudioEncoder {
    static isConfigSupported(cfg) {
      return isConfigSupported(cfg);
    }

    constructor(opts) {
      this.opts = opts;
      this.state = 'unconfigured';
      this.closed = false;
      instances.push(this);
    }

    configure(cfg) {
      this.cfg = cfg;
      this.state = 'configured';
    }

    encode() {}

    close() {
      this.closed = true;
      this.state = 'closed';
    }
  }
  return { FakeAudioEncoder, instances };
}

test('stop during the pending mic stream releases its tracks and does not throw', async () => {
  await withFakeGlobals(async () => {
    const engine = new Q72AudioEngine();
    engine.running = true;
    engine.ctx = fakeCtx();
    const pending = deferred();
    const stream = fakeStream(2);

    const started = engine.startMic({ micStreamPromise: pending.promise, micCodec: 'mulaw' });
    await engine.stop();
    pending.resolve(stream);
    await started; // must return cleanly, not throw on the nulled context

    assert.ok(stream.tracks.every((t) => t.stopped), 'every track of the late stream must be stopped');
    assert.equal(engine.micActive, false);
    assert.equal(engine.micStream, null);
  });
});

test('stop during AudioEncoder.isConfigSupported releases tracks and leaves no live encoder', async () => {
  const iso = deferred();
  let signalIsoCalled;
  const isoCalled = new Promise((r) => {
    signalIsoCalled = r;
  });
  const { FakeAudioEncoder, instances } = fakeAudioEncoderClass(() => {
    signalIsoCalled();
    return iso.promise;
  });

  await withFakeGlobals(async () => {
    const engine = new Q72AudioEngine();
    engine.running = true;
    engine.ctx = fakeCtx();
    const stream = fakeStream(1);

    const started = engine.startMic({ micStreamPromise: Promise.resolve(stream) });
    await isoCalled;
    await engine.stop();
    iso.resolve({ supported: true });
    await started; // must return cleanly, not throw or resurrect the mic

    assert.ok(stream.tracks.every((t) => t.stopped), 'stream tracks must be stopped');
    assert.equal(engine.micActive, false);
    assert.equal(engine.micStream, null);
    assert.equal(engine.opusEnc, null);
    assert.ok(instances.every((e) => e.closed), 'any encoder made by the stale start must be closed');
  }, { audioEncoderClass: FakeAudioEncoder });
});

test('stop then restart: a late old stream is stopped without touching the new stream', async () => {
  await withFakeGlobals(async () => {
    const engine = new Q72AudioEngine();
    engine.running = true;
    const oldCtx = fakeCtx();
    engine.ctx = oldCtx;
    const pendingOld = deferred();
    const oldStream = fakeStream(1);
    const newStream = fakeStream(1);

    const oldStarted = engine.startMic({ micStreamPromise: pendingOld.promise, micCodec: 'mulaw' });
    await engine.stop();

    // Restart on a fresh context with a fresh stream, which completes first.
    const newCtx = fakeCtx();
    engine.ctx = newCtx;
    engine.running = true;
    await engine.startMic({ micStreamPromise: Promise.resolve(newStream), micCodec: 'mulaw' });
    assert.equal(engine.micActive, true);
    assert.equal(engine.micStream, newStream);

    pendingOld.resolve(oldStream);
    await oldStarted;

    assert.ok(oldStream.tracks.every((t) => t.stopped), 'stale stream tracks must be stopped');
    assert.ok(newStream.tracks.every((t) => !t.stopped), 'new stream must stay live');
    assert.equal(engine.micStream, newStream);
    assert.equal(engine.micActive, true);
    assert.equal(oldCtx.sources.length, 0, 'stale start must not create a source on the old context');
    assert.equal(newCtx.sources.length, 1, 'new start must create exactly its own source');
    assert.equal(newCtx.sources[0].stream, newStream);
  });
});

test('normal start path activates speaker and mic and keeps tracks live', async () => {
  await withFakeGlobals(async () => {
    const engine = new Q72AudioEngine();
    engine.ctx = fakeCtx();
    const stream = fakeStream(1);

    await engine.start({
      enableSpeaker: true,
      enableMic: true,
      micStreamPromise: Promise.resolve(stream),
      micCodec: 'mulaw',
    });

    assert.equal(engine.running, true);
    assert.ok(engine.playNode, 'playout node must be created');
    assert.equal(engine.micActive, true);
    assert.equal(engine.micStream, stream);
    assert.ok(stream.tracks.every((t) => !t.stopped), 'live mic tracks must not be stopped');

    await engine.stop();
    assert.ok(stream.tracks.every((t) => t.stopped), 'stop() after a normal start stops the mic');
  });
});

test('stop during start() addModule does not create a play node or throw', async () => {
  await withFakeGlobals(async () => {
    const add = deferred();
    let signalAddCalled;
    const addCalled = new Promise((r) => {
      signalAddCalled = r;
    });
    const engine = new Q72AudioEngine();
    engine.ctx = fakeCtx({
      addModule: () => {
        signalAddCalled();
        return add.promise;
      },
    });

    const started = engine.start({ enableSpeaker: true, enableMic: false });
    await addCalled;
    await engine.stop();
    add.resolve();
    await started;

    assert.equal(engine.playNode, null);
    assert.equal(engine.micActive, false);
  });
});
