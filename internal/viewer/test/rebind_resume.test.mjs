// rebind_resume.test.mjs — after a server restart the viewer rebinds its
// transport (same XR session, same AudioContext) but the new server
// renumbers audio seqs, haptic seqs and video epochs from low values.
// _teardownTransportForRebind must reset that downlink sequence state so
// sound, vibration and main-thread video all resume at once, while the
// within-connection reorder/drop guards stay intact.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AUDIO_CODEC,
  AUDIO_FLAG,
  encodeQ72A,
  linearToMuLaw,
  Q72AudioEngine,
} from '../web/q72-audio.mjs';
import { Q72Viewer } from '../web/q72-viewer.mjs';

const LEVEL = linearToMuLaw(16000);

function makeEngine() {
  const engine = new Q72AudioEngine();
  const posts = [];
  const counters = { ctxClosed: 0, playDisconnected: 0 };
  engine.running = true;
  engine.ctx = {
    state: 'running',
    close() { counters.ctxClosed++; },
  };
  engine.playNode = {
    port: { postMessage: (msg) => posts.push(msg) },
    disconnect() { counters.playDisconnected++; },
  };
  return { engine, posts, counters };
}

function makeSession(pulseCalls) {
  const session = {
    ended: 0,
    end() { session.ended++; return Promise.resolve(); },
    inputSources: [{
      handedness: 'left',
      hand: null,
      gamepad: {
        hapticActuators: [{
          pulse(mag, dur) { pulseCalls.push([mag, dur]); return Promise.resolve(true); },
        }],
      },
    }],
  };
  return session;
}

function makeViewer(engine) {
  return new Q72Viewer({
    url: 'https://127.0.0.1:4433/q72b',
    certHashHex: '00'.repeat(32),
    mode: 'noxr',
    audioEngine: engine,
    onLog: () => {},
  });
}

function feedAudio(engine, seq) {
  engine.onDownlinkDatagram(encodeQ72A({
    seq,
    rtpTs: seq * 480,
    codec: AUDIO_CODEC.MULAW,
    flags: AUDIO_FLAG.PLC_OK,
    samplesPerCh: 480,
    payload: new Uint8Array(480).fill(LEVEL),
  }));
}

function fakeFrame(poseSeq) {
  return {
    _poseSeq: poseSeq,
    closed: 0,
    close() { this.closed++; },
  };
}

function keyHeader(eye, poseSeq, epoch) {
  return {
    eye,
    poseSeq,
    prevEncoded: 0,
    epoch,
    isKey: true,
    width: 64,
    height: 64,
    auLen: 2,
    sampleMs: 1000,
  };
}

test('rebind: audio seq 100 plays after previous seq 900, late packets still dropped', () => {
  const { engine, posts, counters } = makeEngine();
  const viewer = makeViewer(engine);
  const ctx = engine.ctx;
  const playNode = engine.playNode;
  // Mic state must survive a rebind untouched.
  engine.micSeq = 42;
  engine.micRtpTs = 20160;
  engine.micActive = true;

  feedAudio(engine, 900);
  assert.equal(engine.lastRxSeq, 900);
  assert.equal(posts.length, 1);
  // Within one connection a late packet is still dropped as reordered.
  feedAudio(engine, 899);
  assert.equal(posts.length, 1);
  assert.equal(engine.rxReordered, 1);
  // Concealment tail + pre-roll held from the old server.
  assert.notEqual(engine.lastTailL, 0);
  engine._queuePreRoll(encodeQ72A({
    seq: 950,
    rtpTs: 950 * 480,
    codec: AUDIO_CODEC.MULAW,
    flags: AUDIO_FLAG.PLC_OK,
    samplesPerCh: 480,
    payload: new Uint8Array(480).fill(LEVEL),
  }));

  viewer._teardownTransportForRebind();

  assert.equal(engine.lastRxSeq, 0);
  assert.equal(engine.lastTailL, 0);
  assert.equal(engine.lastTailR, 0);
  assert.equal(engine._preRoll.length, 0);
  // Rebind must not touch the AudioContext, worklet or mic.
  assert.equal(engine.ctx, ctx);
  assert.equal(counters.ctxClosed, 0);
  assert.equal(engine.playNode, playNode);
  assert.equal(counters.playDisconnected, 0);
  assert.equal(engine.micSeq, 42);
  assert.equal(engine.micRtpTs, 20160);
  assert.equal(engine.micActive, true);

  // The restarted server renumbers from low values: seq 100 must play.
  feedAudio(engine, 100);
  assert.equal(posts.length, 2);
  assert.equal(engine.lastRxSeq, 100);
  // ...and the guard is intact within the new connection.
  feedAudio(engine, 99);
  assert.equal(posts.length, 2);
  feedAudio(engine, 100);
  assert.equal(posts.length, 2);
});

test('rebind: haptic seq 1 plays after previous seq 300, duplicates still dropped', () => {
  const { engine } = makeEngine();
  const viewer = makeViewer(engine);
  const pulses = [];
  const session = makeSession(pulses);
  viewer.xrSession = session;

  viewer.playHaptic({ hand: 0, intensity: 200, durationMs: 30, flags: 0, seq: 300 });
  assert.equal(pulses.length, 1);
  assert.deepEqual(viewer.lastHapticSeq, [300, 0]);
  viewer.playHaptic({ hand: 0, intensity: 200, durationMs: 30, flags: 0, seq: 300 });
  assert.equal(pulses.length, 1, 'duplicate within one connection is dropped');

  viewer._teardownTransportForRebind();

  assert.deepEqual(viewer.lastHapticSeq, [0, 0]);
  assert.equal(session.ended, 0);
  assert.equal(viewer.xrSession, session);

  viewer.playHaptic({ hand: 0, intensity: 200, durationMs: 30, flags: 0, seq: 1 });
  assert.equal(pulses.length, 2, 'restarted server seq 1 must pulse');
  viewer.playHaptic({ hand: 0, intensity: 200, durationMs: 30, flags: 0, seq: 1 });
  assert.equal(pulses.length, 2, 'duplicate on the new connection is dropped');
});

test('rebind: paired key at epoch 1 is admitted after epoch 4, held frames closed once', () => {
  const { engine, counters } = makeEngine();
  const viewer = makeViewer(engine);
  const session = makeSession([]);
  viewer.xrSession = session;

  const now = 1000;
  assert.equal(viewer.asm.admit(keyHeader(0, 10, 4), now).admit, true);
  assert.equal(viewer.asm.admit(keyHeader(1, 10, 4), now).admit, true);
  assert.equal(viewer.asm.epoch, 4);
  assert.equal(viewer.asm.needKey, false);

  const heldL = fakeFrame(10);
  const heldR = fakeFrame(10);
  viewer.asm.slots[0].set(heldL);
  viewer.asm.slots[1].set(heldR);

  viewer._teardownTransportForRebind();

  assert.equal(heldL.closed, 1, 'held left frame closed exactly once');
  assert.equal(heldR.closed, 1, 'held right frame closed exactly once');
  assert.equal(viewer.asm.epoch, 0);
  assert.equal(viewer.asm.needKey, true, 'fresh assembler demands a key');
  assert.equal(viewer.asm.holdMs, 140, 'same options preserved');
  assert.equal(viewer.asm.encodeHoldMs, 300, 'same options preserved');
  assert.equal(session.ended, 0);
  assert.equal(counters.ctxClosed, 0);

  // The restarted server starts again at epoch 1: its paired key must admit.
  assert.equal(viewer.asm.admit(keyHeader(0, 1, 1), now).admit, true);
  assert.equal(viewer.asm.admit(keyHeader(1, 1, 1), now).admit, true);
  assert.equal(viewer.asm.epoch, 1);
  assert.equal(viewer.asm.needKey, false);
});

test('rebind: XR session and AudioContext are not closed', () => {
  const { engine, counters } = makeEngine();
  const viewer = makeViewer(engine);
  const pulses = [];
  const session = makeSession(pulses);
  viewer.xrSession = session;
  let micTrackStops = 0;
  engine.micStream = { getTracks: () => [{ stop() { micTrackStops++; } }] };
  engine.capNode = { disconnect() { counters.playDisconnected++; } };
  engine.micActive = true;

  feedAudio(engine, 900);
  viewer.playHaptic({ hand: 0, intensity: 255, durationMs: 25, flags: 0, seq: 300 });
  assert.equal(pulses.length, 1);

  viewer._teardownTransportForRebind();

  assert.equal(session.ended, 0, 'XR session must not be ended');
  assert.equal(viewer.xrSession, session);
  assert.equal(counters.ctxClosed, 0, 'AudioContext must not be closed');
  assert.equal(counters.playDisconnected, 0, 'worklet nodes must not be disconnected');
  assert.equal(micTrackStops, 0, 'mic tracks must not be stopped');
  assert.equal(engine.micActive, true);

  // And the restarted streams really do resume on the same session/context.
  feedAudio(engine, 100);
  assert.equal(engine.lastRxSeq, 100);
  viewer.playHaptic({ hand: 0, intensity: 255, durationMs: 25, flags: 0, seq: 1 });
  assert.equal(pulses.length, 2);
});
