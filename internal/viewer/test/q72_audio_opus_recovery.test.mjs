import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AUDIO_CODEC,
  AUDIO_FLAG,
  encodeQ72A,
  Q72AudioEngine,
} from '../web/q72-audio.mjs';

function fakeAudioData(left = 0.25, right = -0.25, frames = 2) {
  return {
    numberOfFrames: frames,
    numberOfChannels: 2,
    format: 'f32-planar',
    closed: false,
    copyTo(dest, { planeIndex } = {}) {
      dest.fill(planeIndex === 1 ? right : left);
    },
    close() {
      this.closed = true;
    },
  };
}

class FakeEncodedAudioChunk {
  constructor(init) {
    Object.assign(this, init);
  }
}

// Drive Q72AudioEngine with a fake WebCodecs AudioDecoder and a controllable
// performance.now() clock, so the 1 s recreation limit can be exercised
// without real waiting.
async function withHarness(fn, { failOnDecode = false } = {}) {
  const names = ['AudioDecoder', 'EncodedAudioChunk'];
  const saved = names.map((n) => [n, Object.getOwnPropertyDescriptor(globalThis, n)]);
  const realNow = performance.now;
  let nowMs = 1_000_000;

  const instances = [];
  const control = { failOnDecode };
  class FakeAudioDecoder {
    constructor(opts) {
      this.opts = opts;
      this.state = 'unconfigured';
      this.createdAtMs = performance.now();
      this.decoded = [];
      instances.push(this);
    }

    configure(cfg) {
      this.cfg = cfg;
      this.state = 'configured';
    }

    decode(chunk) {
      this.decoded.push(chunk);
      if (control.failOnDecode) {
        this.fail(new Error('decode boom'));
        return;
      }
      this.opts.output(fakeAudioData());
    }

    fail(err = new Error('decoder boom')) {
      this.state = 'closed';
      this.opts.error(err);
    }

    close() {
      this.state = 'closed';
    }
  }

  globalThis.AudioDecoder = FakeAudioDecoder;
  globalThis.EncodedAudioChunk = FakeEncodedAudioChunk;
  performance.now = () => nowMs;

  const posts = [];
  const engine = new Q72AudioEngine();
  engine.running = true;
  engine.ctx = { state: 'running', close: async () => {} };
  engine.playNode = {
    port: { postMessage: (msg) => posts.push(msg) },
    disconnect() {},
  };
  engine.initOpusDecoder();

  let seq = 0;
  const harness = {
    engine,
    posts,
    instances,
    control,
    advance(ms) {
      nowMs += ms;
    },
    feedOpus() {
      seq++;
      engine.onDownlinkDatagram(encodeQ72A({
        seq,
        rtpTs: seq * 480,
        codec: AUDIO_CODEC.OPUS,
        flags: AUDIO_FLAG.PLC_OK,
        samplesPerCh: 480,
        payload: new Uint8Array([1, 2, 3]),
      }));
    },
  };

  try {
    assert.equal(instances.length, 1, 'setup creates the initial decoder');
    assert.equal(engine.opusDec, instances[0]);
    return await fn(harness);
  } finally {
    performance.now = realNow;
    for (const [n, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, n, desc);
      else delete globalThis[n];
    }
  }
}

test('opus packet after a decoder error (past the rate limit) is decoded to playNode', async () => {
  await withHarness(({ engine, posts, instances, advance, feedOpus }) => {
    feedOpus();
    assert.equal(posts.length, 1);
    assert.equal(instances[0].decoded.length, 1);

    // Decoder dies shortly after creation: recovery is rate-limited, so no
    // replacement yet and packets in the window are skipped.
    advance(100);
    instances[0].fail();
    assert.equal(engine.opusDec, null);
    assert.equal(instances.length, 1);
    feedOpus();
    assert.equal(posts.length, 1, 'packet inside the rate-limit window is skipped');
    assert.equal(instances.length, 1);

    // Past the limit, the next Opus packet must recover onto a fresh decoder.
    advance(1100);
    feedOpus();
    assert.equal(instances.length, 2, 'a replacement decoder must be created');
    assert.equal(engine.opusDec, instances[1]);
    assert.equal(instances[1].decoded.length, 1, 'later packet must reach the new decoder');
    assert.equal(posts.length, 2, 'decoded audio must reach playNode');
    assert.equal(posts[1].l[0], 0.25);
    assert.equal(posts[1].r[0], -0.25);
    assert.equal(engine.rxOpusRecoveries, 1);
  });
});

test('a decoder that always fails is re-created no more often than once per second', async () => {
  await withHarness(({ engine, instances, advance, feedOpus }) => {
    // Every decode fails; hammer packets inside the first second.
    feedOpus();
    for (let i = 0; i < 20; i++) {
      advance(10);
      feedOpus();
    }
    assert.equal(instances.length, 1, 'no recreation inside the 1 s window');

    // Past the window one replacement is allowed; it fails on decode too.
    advance(1000);
    feedOpus();
    assert.equal(instances.length, 2);
    for (let i = 0; i < 20; i++) {
      advance(10);
      feedOpus();
    }
    assert.equal(instances.length, 2, 'second window must also be rate-limited');

    advance(1000);
    feedOpus();
    assert.equal(instances.length, 3);
    assert.equal(engine.rxOpusRecoveries, 2);
    for (let i = 1; i < instances.length; i++) {
      const gap = instances[i].createdAtMs - instances[i - 1].createdAtMs;
      assert.ok(gap >= 1000, `recreation gap ${gap} ms must be >= 1000 ms`);
    }
  }, { failOnDecode: true });
});

test('late output and error callbacks from a replaced decoder are ignored', async () => {
  await withHarness(({ engine, posts, instances, advance, feedOpus }) => {
    feedOpus();
    assert.equal(posts.length, 1);
    const oldDec = instances[0];

    advance(100);
    oldDec.fail();
    advance(1100);
    feedOpus();
    assert.equal(instances.length, 2);
    assert.equal(engine.opusDec, instances[1]);
    assert.equal(posts.length, 2);

    // Late output from the replaced decoder: closed, never posted.
    const late = fakeAudioData(0.9, 0.9);
    oldDec.opts.output(late);
    assert.equal(late.closed, true, 'stale AudioData must still be closed');
    assert.equal(posts.length, 2, 'stale output must not reach playNode');
    assert.equal(engine.opusDec, instances[1], 'stale output must not discard the new decoder');

    // Late error from the replaced decoder: no discard, no new decoder.
    oldDec.fail(new Error('late error'));
    assert.equal(engine.opusDec, instances[1], 'stale error must not discard the new decoder');
    assert.equal(instances.length, 2, 'stale error must not create a decoder');
    assert.equal(engine.rxOpusRecoveries, 1);

    // The new decoder keeps working.
    feedOpus();
    assert.equal(instances[1].decoded.length, 2);
    assert.equal(posts.length, 3);
  });
});

test('a decoder error after stop() creates no decoder', async () => {
  await withHarness(async ({ engine, posts, instances, advance, feedOpus }) => {
    feedOpus();
    assert.equal(posts.length, 1);
    const dec = instances[0];

    await engine.stop();
    assert.equal(engine.opusDec, null);

    advance(5000);
    dec.fail(new Error('error after stop'));
    assert.equal(instances.length, 1, 'no decoder may be created after stop()');
    assert.equal(engine.opusDec, null);

    feedOpus();
    assert.equal(instances.length, 1, 'packets after stop() must not recreate a decoder');
    assert.equal(posts.length, 1);
  });
});
