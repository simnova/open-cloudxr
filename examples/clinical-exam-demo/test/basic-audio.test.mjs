import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPlaybackClock } from '../public/basic-audio.mjs';

test('join, delayed playback, line ownership, reconnect and encounter reset', () => {
  const audio = { paused: true, ended: false, currentTime: 0, plays: 0,
    pause() { this.paused = true; }, removeAttribute() {},
    play() { this.plays++; return Promise.resolve(); } };
  const clock = createPlaybackClock(audio);
  const state = { encounterId: 'a', ttsVersion: 5, activeLine: 'old', actorState: 'speaking' };
  clock.sync(state);
  assert.equal(audio.plays, 0);
  state.activeLine = 'new';
  clock.sync(state);
  assert.equal(clock.time(state), null);
  assert.equal(clock.isCurrent(5), false);
  state.ttsVersion = 6;
  clock.sync(state);
  clock.sync(state);
  assert.equal(audio.plays, 1);
  assert.equal(clock.time(state), null);
  audio.paused = false;
  audio.currentTime = 0.1; // Playback began at wall time 1.5 s; now 1.6 s.
  assert.equal(clock.time(state), 0.1);
  clock.leave();
  state.ttsVersion = 5;
  clock.sync(state);
  state.ttsVersion = 6;
  clock.sync(state);
  assert.equal(audio.plays, 2);
  state.encounterId = 'b';
  clock.sync(state);
  assert.equal(audio.paused, true);
  assert.equal(clock.time(state), null);
});
