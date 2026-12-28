import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AUDIO_CODEC,
  AUDIO_FLAG,
  decodeQ72M,
  encodeQ72A,
  linearToMuLaw,
  muLawToLinear,
  Q72AudioEngine,
} from '../web/q72-audio.mjs';

const LEVEL = linearToMuLaw(16000);
const TAIL = muLawToLinear(LEVEL) / 32768;

function mkEngine() {
  const engine = new Q72AudioEngine();
  const posts = [];
  engine.running = true;
  engine.ctx = { state: 'running' };
  engine.playNode = { port: { postMessage: (msg) => posts.push(msg) } };
  return { engine, posts };
}

// Constant-level mono u-law (mono keeps 20 ms frames within the datagram MTU).
function feed(engine, seq, samplesPerCh = 480) {
  engine.onDownlinkDatagram(encodeQ72A({
    seq,
    rtpTs: seq * samplesPerCh,
    codec: AUDIO_CODEC.MULAW,
    flags: AUDIO_FLAG.PLC_OK,
    samplesPerCh,
    payload: new Uint8Array(samplesPerCh).fill(LEVEL),
  }));
}

// Feed seq 1 then 1 + diff; return only the concealment frames between them.
function plcForGap(diff, samplesPerCh = 480) {
  const { engine, posts } = mkEngine();
  feed(engine, 1, samplesPerCh);
  feed(engine, 1 + diff, samplesPerCh);
  assert.equal(engine.rxPackets, 2);
  assert.equal(engine.lastRxSeq, 1 + diff);
  const real = posts.at(-1);
  assert.equal(real.l.length, samplesPerCh);
  assert.ok(Math.abs(real.l[0] - TAIL) < 1e-6, 'real packet must play after concealment');
  const plc = posts.slice(1, -1);
  assert.equal(engine.rxPlcInserted, plc.length);
  for (const m of plc) {
    assert.equal(m.l.length, samplesPerCh);
    assert.equal(m.r.length, samplesPerCh);
  }
  return plc;
}

for (const samplesPerCh of [240, 480, 960]) {
  test(`PLC inserts diff-1 frames of ${samplesPerCh} samples`, () => {
    for (const [diff, want] of [[1, 0], [2, 1], [3, 2], [6, 5], [11, 10]]) {
      assert.equal(plcForGap(diff, samplesPerCh).length, want, `diff ${diff}`);
    }
  });
}

test('PLC is capped at 10 frames for huge sequence jumps', () => {
  assert.equal(plcForGap(12).length, 10);
  assert.equal(plcForGap(1_000_000).length, 10);
});

test('PLC decay carries continuously across inserted frames', () => {
  const plc = plcForGap(3, 240);
  const l = [...plc[0].l, ...plc[1].l];
  const r = [...plc[0].r, ...plc[1].r];
  let v = TAIL;
  for (let i = 0; i < l.length; i++) {
    v *= 0.985;
    assert.ok(Math.abs(l[i] - v) < 1e-6, `L sample ${i}`);
    assert.ok(Math.abs(r[i] - v) < 1e-6, `R sample ${i}`);
  }
});

test('late and duplicate packets are dropped without concealment', () => {
  const { engine, posts } = mkEngine();
  feed(engine, 10);
  feed(engine, 10);
  feed(engine, 8);
  assert.equal(posts.length, 1);
  assert.equal(engine.rxReordered, 2);
  assert.equal(engine.rxPlcInserted, 0);
  assert.equal(engine.lastRxSeq, 10);
});

// Drive the real capture handler installed by startMic() with stubbed WebAudio
// and WebCodecs globals.
async function withMic(encode, fn) {
  const names = ['AudioWorkletNode', 'AudioEncoder', 'AudioData'];
  const saved = names.map((n) => [n, Object.getOwnPropertyDescriptor(globalThis, n)]);
  const frames = [];
  const packets = [];
  globalThis.AudioWorkletNode = class {
    port = {};
  };
  globalThis.AudioEncoder = class {
    static async isConfigSupported() { return { supported: true }; }
    state = 'unconfigured';
    configure() { this.state = 'configured'; }
    encode(ad) { encode(ad); }
  };
  globalThis.AudioData = class {
    closed = 0;
    constructor() { frames.push(this); }
    close() { this.closed++; }
  };
  try {
    const engine = new Q72AudioEngine({ onMicPacket: (dg) => packets.push(dg) });
    engine.running = true;
    engine.ctx = { sampleRate: 48000, createMediaStreamSource: () => ({ connect() {} }) };
    await engine.startMic({ micStreamPromise: Promise.resolve({}) });
    assert.equal(engine.micActive, true);
    assert.equal(engine.useOpusMic, true);
    const capture = () => engine.capNode.port.onmessage({ data: new Float32Array(480).fill(0.25) });
    fn({ engine, frames, packets, capture });
  } finally {
    for (const [n, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, n, desc);
      else delete globalThis[n];
    }
  }
}

test('mic capture closes AudioData and falls back to u-law when opus encode throws', async () => {
  await withMic(() => { throw new Error('encode failed'); }, ({ engine, frames, packets, capture }) => {
    capture();
    assert.equal(frames.length, 1);
    assert.equal(frames[0].closed, 1);
    assert.equal(engine.useOpusMic, false);
    assert.equal(packets.length, 1);
    const pkt = decodeQ72M(packets[0]);
    assert.equal(pkt.codec, AUDIO_CODEC.MULAW);
    assert.equal(pkt.samplesPerCh, 480);
    assert.equal(pkt.payload.length, 480);
    assert.equal(pkt.flags, AUDIO_FLAG.VAD);

    // Later frames stay on u-law and never allocate another AudioData.
    capture();
    assert.equal(frames.length, 1);
    assert.equal(packets.length, 2);
  });
});

test('mic capture closes AudioData once and emits no u-law when opus encode succeeds', async () => {
  let openDuringEncode = false;
  await withMic((ad) => { openDuringEncode = ad.closed === 0; }, ({ engine, frames, packets, capture }) => {
    capture();
    assert.equal(openDuringEncode, true);
    assert.equal(frames[0].closed, 1);
    assert.equal(engine.useOpusMic, true);
    assert.equal(packets.length, 0);
  });
});
