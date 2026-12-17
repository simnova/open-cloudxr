import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { encodedCadence, parseCli, resolveFixtures, scoreTurn } from './quest-voice-e2e.mjs';
import { instrumentHost, saveMovie } from './quest-movie.mjs';

const sample = fileURLToPath(new URL('../scenarios/bedside-rounds/scenario.json', import.meta.url));

test('the shipped WAV scenario drives both gaze targets in order', () => {
  const { base, repeat, mode } = resolveFixtures(parseCli(['--scenario', sample, '--repeat', '2', '--record']));
  assert.equal(mode, 'scenario');
  assert.equal(repeat, 2);
  assert.deepEqual(base.map(t => t.target), ['patient', 'nurse']);
  assert.ok(base.every(t => t.wavPath.endsWith(t.name + '.wav')));
  assert.ok(base[0].aim[0] < 0 && base[1].aim[0] > 0);
  for (const args of [['--scenario'], ['--scenario', sample, '--pairs', 'clinical'],
    ['--record'], ['--check'], ['--check', '--scenario', sample, '--record']]) {
    assert.throws(() => parseCli(args));
  }
});

test('only a fresh, correctly attributed pair proves actual STT and reply', () => {
  const turn = { target: 'patient', text: 'Where?', expect: ['chest'] };
  const before = { transcriptTotal: 4, ttsVersion: 2 };
  const after = { transcriptTotal: 6, transcriptLength: 2, ttsVersion: 3, activeLine: 'My chest.' };
  const state = { ttsVersion: 3, transcript: [
    { t: 10, role: 'examinee', text: 'where' }, { t: 11, role: 'patient', text: 'My chest.' },
  ] };
  assert.deepEqual(scoreTurn(turn, before, after, state, 9900),
    { recognized: 'where', transcriptMatched: true, expectedReplyMatched: true });
  assert.equal(scoreTurn({ ...turn, text: 'When?' }, before, after, state, 9900).transcriptMatched, false);
  assert.equal(scoreTurn({ ...turn, expect: ['pulse'] }, before, after, state, 9900).expectedReplyMatched, false);
  for (const invalid of [null, before, { ...after, transcriptTotal: 8 }, { ...after, ttsVersion: 4 },
    { ...after, activeLine: 'A different answer' }]) {
    assert.equal(scoreTurn(turn, before, invalid, state, 9900).recognized, null);
  }
  assert.equal(scoreTurn(turn, before, after, state, 12000).recognized, null);
  assert.equal(scoreTurn(turn, before, { ...after, transcriptLength: 4 }, state, 9900).recognized, null);
  state.transcript[0].role = 'clinician';
  assert.equal(scoreTurn(turn, before, after, state, 9900).recognized, null);
});

test('recording requires a known snapshot hook and rejects empty movies', async () => {
  const hook = "dataUrl: cvs.toDataURL('image/png')";
  assert.throws(() => instrumentHost(''));
  assert.throws(() => instrumentHost(hook + hook));
  assert.match(instrumentHost(hook), /surface:cvs/);
  await assert.rejects(saveMovie({ evalJS: async () => ({ frames: 0, size: 1024, events: [] }) }, '.'), /no usable frames/);
  await assert.rejects(saveMovie({ evalJS: async () => ({ frames: 1, size: 0 }) }, '.'), /empty/);
});

test('movie cadence uses encoded packet times and exposes frame stalls', () => {
  assert.deepEqual(encodedCadence([0, .03, .06, .12]), {
    frames: 4, fps: 25, p95GapMs: 60, maxGapMs: 60,
  });
  for (const broken of [[0], [0, NaN], [1, 1], [0, .5, .4]]) {
    assert.throws(() => encodedCadence(broken));
  }
});
