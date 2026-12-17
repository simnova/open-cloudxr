// test/quest-proof.test.mjs — Offline proof tests for the portable physical-Quest
// voice runner (test/quest-voice-e2e.mjs). Zero headset, zero browser, zero
// services, zero ADB: pure imports + source-text checks only.
// Run: node --test test/quest-proof.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(HERE, 'quest-voice-e2e.mjs');
const SRC = readFileSync(RUNNER, 'utf8');

process.env.IWSDK_HARNESS_DIR = process.env.IWSDK_HARNESS_DIR || '/tmp/quest-proof-harness';
const mod = await import('./quest-voice-e2e.mjs');

test('(qp1) nurse self-line blocks symptoms only, not benign first-person', () => {
  assert.equal(typeof mod.isNurseSelfLine, 'function');
  // Benign: must PASS (return false).
  for (const line of [
    "I'm Maria",
    "I'm here to help",
    'I am Maria, your nurse today',
    'I have the chart',
    'I checked the orders and the ECG is ready',
    'His blood pressure is about 138 over 86',
    'He says the pressure is 6 of 10',
  ]) {
    assert.equal(mod.isNurseSelfLine(line), false, `benign line flagged: ${line}`);
  }
  // Symptom self-report: must FAIL (return true).
  for (const line of [
    "I'm feeling okay, just a mild chest tightness",
    'I feel dizzy',
    'my chest hurts',
    'My blood pressure is high',
    'I have a fever',
    'I take lisinopril every morning',
    'I get dizzy when I stand',
  ]) {
    assert.equal(mod.isNurseSelfLine(line), true, `symptom line missed: ${line}`);
  }
  assert.equal(mod.isNurseSelfLine(''), false);
  assert.equal(mod.isNurseSelfLine(null), false);
});

test('(qp2) viewer tab match is exact path / and single', () => {
  const good = [{ type: 'page', url: 'http://127.0.0.1:8080/?hash=x', webSocketDebuggerUrl: 'ws://x' }];
  assert.equal(mod.findViewerTab(good), good[0]);
  const bare = [{ type: 'page', url: 'http://127.0.0.1:8080/', webSocketDebuggerUrl: 'ws://x' }];
  assert.equal(mod.findViewerTab(bare), bare[0]);
  // localhost alias is NOT the loopback viewer origin.
  assert.throws(() => mod.findViewerTab([
    { type: 'page', url: 'http://localhost:8080/', webSocketDebuggerUrl: 'ws://x' },
  ]), /no .* viewer tab/);
  // Sub-paths are rejected even on the right origin.
  assert.throws(() => mod.findViewerTab([
    { type: 'page', url: 'http://127.0.0.1:8080/clinic', webSocketDebuggerUrl: 'ws://x' },
  ]), /no .* viewer tab/);
  // Remote/LAN tabs are rejected.
  assert.throws(() => mod.findViewerTab([
    { type: 'page', url: 'http://192.0.2.10:8080/', webSocketDebuggerUrl: 'ws://x' },
  ]), /no .* viewer tab/);
  // Zero and multiple matches both fail (never hijack a live user session).
  assert.throws(() => mod.findViewerTab([]), /no .* viewer tab/);
  assert.throws(() => mod.findViewerTab([...good, ...good]), /refusing to pick one/);
  // Entries without a debugger URL do not count.
  assert.throws(() => mod.findViewerTab([
    { type: 'page', url: 'http://127.0.0.1:8080/' },
  ]), /no .* viewer tab/);
});

test('(qp3) pairs modes: smoke/extended unchanged, clinical added, idle bounded)', () => {
  assert.deepEqual(mod.parseCli(['--pairs', 'clinical', '--idle', '30']).pairs, 'clinical');
  assert.equal(mod.parseCli(['--idle', '30']).idle, '30');
  const smoke = mod.resolveFixtures({ pairs: '', repeat: '', idle: '', long: false });
  assert.equal(smoke.mode, 'smoke');
  assert.equal(smoke.repeat, 1);
  assert.equal(smoke.idleSec, 0);
  const ext = mod.resolveFixtures({ pairs: 'extended', repeat: '2', idle: '0', long: false });
  assert.equal(ext.base.length, 4);
  const clin = mod.resolveFixtures({ pairs: 'clinical', repeat: '', idle: '5', long: false });
  assert.equal(clin.mode, 'clinical');
  assert.equal(clin.base.length, 2);
  assert.equal(clin.idleSec, 5);
  for (const t of clin.base) {
    assert.ok(!/\b(nurse|patient)\b/i.test(t.text), `clinical question has vocative: ${t.text}`);
  }
  assert.throws(() => mod.resolveFixtures({ pairs: 'bogus', repeat: '', idle: '', long: false }), /invalid pairs/);
  assert.throws(() => mod.resolveFixtures({ pairs: '', repeat: '99', idle: '', long: false }), /invalid repeat/);
  assert.throws(() => mod.resolveFixtures({ pairs: '', repeat: '', idle: '9999', long: false }), /invalid idle/);
  assert.throws(() => mod.parseCli(['--bogus']), /unknown flag/);
});

test('(qp4) clinical expected answers compare loosely', () => {
  assert.equal(mod.clinicalAnswerOk('symptom', 'Pressure, 6 of 10, worse on exertion.'), true);
  assert.equal(mod.clinicalAnswerOk('vitals', 'His blood pressure is about 138 over 86.'), true);
  assert.equal(mod.clinicalAnswerOk('symptom', 'His blood pressure is about 138 over 86.'), false);
  assert.equal(mod.clinicalAnswerOk('vitals', 'Pressure, 6 of 10.'), false);
  assert.equal(mod.clinicalAnswerOk('unknown', 'anything'), null);
});

test('(qp5) visemes + head-aim stay valid offline', () => {
  const okTrack = {
    ttsVersion: 7,
    actor: 'patient',
    durationSec: 1.2,
    visemes: [
      { t: 0, v: 'sil', open: 0, wide: 0, round: 0 },
      { t: 0.5, v: 'aa', open: 0.8, wide: 0.2, round: 0.1 },
    ],
  };
  assert.deepEqual(mod.validateVisemes(okTrack, { expectedActor: 'patient', expectedTtsVersion: 7 }), []);
  assert.ok(mod.validateVisemes(null).length > 0);
  assert.ok(mod.validateVisemes({ ...okTrack, actor: 'nurse' }, { expectedActor: 'patient' }).some((p) => /actor/.test(p)));
  const q = mod.quatForTarget([0, 1.6, 0], [-0.38, 1.22, -1.65]);
  assert.equal(q.length, 4);
  assert.ok(Math.abs(Math.hypot(...q) - 1) < 1e-6, 'aim quaternion must be unit');
});

test('(qp6) runner source: no bypass, no fallthrough, no extra hardware', () => {
  // No process.exit() calls: interruption/deadline must flow through finally.
  assert.ok(!/process\.exit\s*\(/.test(SRC), 'process.exit bypasses finally cleanup');
  // No doc-reference leakage and no hardcoded machine paths/devices.
  assert.ok(!SRC.includes('.agent-to-agent'), 'doc-reference leak');
  assert.ok(!SRC.includes('/usr/bin/say'), 'hardcoded machine path');
  assert.ok(!/\b192\.168\.\d+\.\d+\b/.test(SRC), 'hardcoded LAN IP');
  // Synthetic mic only: override never delegates to the native implementation.
  assert.ok(!/orig\s*\(/.test(SRC), 'getUserMedia fallthrough to native mic');
  assert.ok(SRC.includes('void constraints'), 'override must cover ALL constraints');
  // Fail-closed evidence rules are present.
  for (const re of [
    /findViewerTab/, /sufficientTurns/, /restoredNative/, /interruptedNote/,
    /clinicalAnswerOk/, /idleSec/, /Page\.removeScriptToEvaluateOnNewDocument/,
    /evidenceFixtureEntry/, /viewDotForTarget/, /gazeAtSpeak/, /aimAligned/,
    /wtMatchesLive/, /process\.on\('SIG/,
  ]) {
    assert.ok(re.test(SRC), `missing rule: ${re}`);
  }
  // The global deadline must not unref away (audit: it must fire while held).
  assert.ok(!/\.unref\(\)/.test(SRC), 'global timer must stay referenced');
});

test('(qp8) pose read-back math + fixture entries stay offline-clean', () => {
  const q = mod.quatForTarget([0, 1.6, 0], [-0.38, 1.22, -1.65]);
  const dot = mod.viewDotForTarget([0, 1.6, 0], [-0.38, 1.22, -1.65], q);
  assert.ok(dot > 0.999, `aimed pose must read back ~1.0 (got ${dot})`);
  // A 90-degree-off quaternion must fail the 0.98 bar.
  const off = mod.viewDotForTarget([0, 1.6, 0], [-0.38, 1.22, -1.65], [0, 1, 0, 0]);
  assert.ok(off < 0.98, `orthogonal pose must fail 0.98 (got ${off})`);
  assert.equal(mod.viewDotForTarget([0, 0, 0], [0, 0, 0], q), null);
  // Fixture entries carry the byte length, never the Buffer (no embedded WAV).
  const entry = mod.evidenceFixtureEntry({ text: 'hi', bytes: Buffer.from([1, 2, 3]) }, 'fixture_x.wav');
  assert.deepEqual(entry, { text: 'hi', bytes: 3, wav: 'fixture_x.wav' });
  assert.ok(!JSON.stringify(entry).includes('data'), 'evidence must not embed audio');
});

test('(qp7) restore path never clicks Start', () => {
  const finIdx = SRC.lastIndexOf('} finally {');
  assert.ok(finIdx > 0, 'missing finally cleanup');
  const fin = SRC.slice(finIdx);
  assert.ok(!/getElementById\('start'\)/.test(fin), 'restore must never click Start');
  assert.ok(/Page\.navigate/.test(fin), 'restore must navigate back to the native viewer');
});

test('(qp9) underrun deltas, snapshot flag, and observed playback stay pure', () => {
  assert.equal(mod.underrunsDelta(10, 13), 3);
  assert.equal(mod.underrunsDelta(13, 13), 0);
  assert.equal(mod.underrunsDelta(null, 13), null);
  assert.equal(mod.underrunsDelta(10, null), null);
  assert.equal(mod.underrunsDelta(undefined, undefined), null);
  // Number(null) === 0: coercion must not turn a missing counter into 0.
  assert.equal(mod.underrunsDelta(null, null), null);
  assert.equal(mod.underrunsDelta(0, 0), 0);
  // Only finite numbers count: numeric strings, NaN, and Infinity are null.
  assert.equal(mod.underrunsDelta('10', 13), null);
  assert.equal(mod.underrunsDelta(10, '13'), null);
  assert.equal(mod.underrunsDelta(NaN, 13), null);
  assert.equal(mod.underrunsDelta(10, Infinity), null);
  // Counter reset must not report a negative delta.
  assert.equal(mod.underrunsDelta(13, 10), null);
  // Snapshot flag: default on, explicit 0 (and common falses) off.
  assert.equal(mod.isSnapshotsEnabled({}), true);
  assert.equal(mod.isSnapshotsEnabled({ QUEST_E2E_SNAPSHOTS: undefined }), true);
  assert.equal(mod.isSnapshotsEnabled({ QUEST_E2E_SNAPSHOTS: '' }), true);
  assert.equal(mod.isSnapshotsEnabled({ QUEST_E2E_SNAPSHOTS: '1' }), true);
  assert.equal(mod.isSnapshotsEnabled({ QUEST_E2E_SNAPSHOTS: '0' }), false);
  assert.equal(mod.isSnapshotsEnabled({ QUEST_E2E_SNAPSHOTS: 'off' }), false);
  // Observed playback must be recorded, never inferred from polling tBump.
  // Reference is the scheduled fixture end (t0 + buf.duration) in mic
  // AudioContext clock; latch requires a quiet sample at/after the end then
  // a later rising edge, the timeout is capped from the fixture end, and
  // stale cross-turn callbacks are rejected by reference + sequence.
  assert.ok(SRC.includes('postFixturePlaybackMs'), 'missing observed postFixturePlaybackMs');
  assert.ok(SRC.includes('__vpTakePostFixtureMs'), 'missing in-page take');
  assert.ok(SRC.includes('__vpMarkFixtureEnd'), 'missing fixture-end marker');
  assert.ok(SRC.includes('__vpArmPostFixture'), 'missing per-turn arm');
  assert.ok(SRC.includes('tEndAudio'), 'missing audio-clock scheduled end');
  assert.ok(SRC.includes('seenQuiet'), 'latch must require a prior quiet sample');
  assert.ok(SRC.includes('__vpPostSeq'), 'stale callbacks must carry a per-turn sequence');
  assert.ok(SRC.includes('__vpMicCtx.currentTime'), 'sampler must use mic AudioContext currentTime');
  assert.ok(/t0 \+ buf\.duration/.test(SRC), 'reference must be scheduled end t0+buf.duration');
  assert.ok(SRC.includes('window.__vpPost !=='), 'stale cross-turn callback must be guarded');
  assert.ok(/}, 25\)/.test(SRC), 'sampler must stay 25 ms');
  assert.ok(/st\.maxWaitMs/.test(SRC), 'sampler cap must run from the fixture end');
  assert.ok(!SRC.includes('maxWaitMs + 5000'), 'arm-time cap must not outlive the fixture end');
  assert.ok(/underrunsBeforeInput|underrunsBefore/.test(SRC), 'missing before-input underruns');
  assert.ok(SRC.includes('underrunsPreSnapshot'), 'missing pre-snapshot underruns');
  assert.ok(SRC.includes('underrunsAtNext'), 'missing next-turn underruns');
  assert.ok(SRC.includes('QUEST_E2E_SNAPSHOTS'), 'missing snapshot opt-out');
  assert.ok(!/postFixturePlaybackMs.*tBump|tBump.*postFixturePlaybackMs/.test(SRC),
    'observed playback must not derive from polling tBump');
});

test('(qp10) same-turn underruns close and quiet-gap transport stay consistent', () => {
  // Same-turn close: underrunsAtNext is sampled at the end of the SAME
  // cooldown, before the next aim. No prior-turn backfill may remain.
  assert.ok(SRC.includes('Same-turn close'), 'missing same-turn underruns close');
  assert.ok(!SRC.includes('Backfill the previous turn'), 'inconsistent prior-turn fill must go');
  assert.ok(SRC.includes('underrunsDelta('), 'finite deltas must be preserved');
  // Quiet-gap transport is explicitly measured from --idle samples: analyser
  // RMS sampled alongside speakerRx, contiguous quiet window reported with
  // packet delta + elapsed, nullable when unavailable.
  assert.equal(typeof mod.quietGapFromIdle, 'function');
  assert.ok(SRC.includes('analyserRms'), 'idle samples must carry analyser RMS');
  assert.ok(SRC.includes('quietGapFromIdle'), 'quiet gap must derive from idle samples');
  assert.ok(SRC.includes('quietGap'), 'quiet gap must be reported');
  const q = mod.quietGapFromIdle([
    { at: 0, rx: 10, analyserRms: 0.0005 },
    { at: 10000, rx: 10, analyserRms: 0.0004 },
    { at: 20000, rx: 12, analyserRms: 0.05 },
  ]);
  assert.equal(q.windowSamples, 2);
  assert.equal(q.elapsedMs, 10000);
  assert.equal(q.rxDelta, 0);
  assert.ok(q.analyserMaxRms <= mod.THRESHOLDS.analyserMin);
  // Unavailable analyser, single-sample run, or no quiet run -> null (never fails).
  assert.equal(mod.quietGapFromIdle([]), null);
  assert.equal(mod.quietGapFromIdle([{ at: 0, rx: 1, analyserRms: null }]), null);
  assert.equal(mod.quietGapFromIdle([{ at: 0, rx: 1, analyserRms: 0.0002 }]), null);
  assert.equal(mod.quietGapFromIdle([
    { at: 0, rx: 1, analyserRms: 0.05 },
    { at: 1000, rx: 2, analyserRms: 0.09 },
  ]), null);
});
