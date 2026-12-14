// playHaptic must target real controllers only: skip XRHand sources (which
// expose a gamepad without rumble hardware), match handedness, and never let a
// hand source shadow the controller behind it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Q72Viewer } from '../web/q72-viewer.mjs';

function makeViewer(inputSources) {
  const v = Object.create(Q72Viewer.prototype);
  v.xrSession = { inputSources };
  v.lastHapticSeq = [0, 0];
  v.hapticsPlayed = 0;
  return v;
}

function handSource(handedness, calls) {
  return {
    handedness,
    hand: { size: 25 },
    gamepad: {
      // Hand gamepads have no hapticActuators; some expose a vibrationActuator
      // that must never be used for a hand.
      vibrationActuator: { playEffect() { calls.push('hand-vibration'); return Promise.resolve('complete'); } },
    },
  };
}

function controllerSource(handedness, calls, actuators) {
  return {
    handedness,
    hand: null,
    gamepad: {
      hapticActuators: actuators || [{
        type: 'vibration',
        pulse(mag, dur) { calls.push([handedness, mag, dur]); return Promise.resolve(true); },
      }],
    },
  };
}

test('playHaptic never pulses an XRHand source, even if it is listed first', () => {
  const calls = [];
  const v = makeViewer([
    handSource('left', calls),
    controllerSource('left', calls),
  ]);
  v.playHaptic({ hand: 0, intensity: 200, durationMs: 30, flags: 0, seq: 1 });
  assert.deepEqual(calls, [['left', 200 / 255, 30]]);
  assert.equal(v.hapticsPlayed, 1);
});

test('playHaptic matches handedness before touching any actuator', () => {
  const calls = [];
  const v = makeViewer([controllerSource('right', calls)]);
  v.playHaptic({ hand: 0, intensity: 255, durationMs: 20, flags: 0, seq: 1 });
  assert.deepEqual(calls, [], 'left request must not fire the right controller');
  assert.equal(v.hapticsPlayed, 0);

  v.playHaptic({ hand: 1, intensity: 128, durationMs: 25, flags: 0, seq: 1 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'right');
  assert.equal(v.hapticsPlayed, 1);
});

test('playHaptic skips a source whose hapticActuators lack a pulse()', () => {
  const calls = [];
  const v = makeViewer([
    controllerSource('right', calls, [{ type: 'no-pulse' }]),
  ]);
  v.playHaptic({ hand: 1, intensity: 255, durationMs: 20, flags: 0, seq: 1 });
  assert.deepEqual(calls, []);
  assert.equal(v.hapticsPlayed, 0);
});

test('playHaptic picks the first actuator that actually implements pulse()', () => {
  const calls = [];
  const v = makeViewer([
    controllerSource('right', calls, [
      { type: 'no-pulse' },
      { type: 'vibration', pulse(mag, dur) { calls.push(['picked', mag, dur]); return Promise.resolve(true); } },
    ]),
  ]);
  v.playHaptic({ hand: 1, intensity: 64, durationMs: 15, flags: 0, seq: 9 });
  assert.deepEqual(calls, [['picked', 64 / 255, 15]]);
  assert.equal(v.hapticsPlayed, 1);
});
