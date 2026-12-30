// phase12_dashboard_helpers.test.mjs -- Phase 12 clinician dashboard badges:
// uptime formatting, auth/TLS summary, and Wi-Fi health tone mapping.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FPS_HISTORY_WINDOW_MS,
  authBadgeText,
  buildDiagnosticsExport,
  formatMicStreamStatus,
  formatUptime,
  wifiBadge,
} from '../web/dashboard-helpers.mjs';

test('formatUptime renders MM:SS, H:MM:SS, and clamps junk to 00:00', () => {
  assert.equal(formatUptime(0), '00:00');
  assert.equal(formatUptime(59), '00:59');
  assert.equal(formatUptime(252), '04:12');
  assert.equal(formatUptime(3600), '1:00:00');
  assert.equal(formatUptime(3725), '1:02:05');
  assert.equal(formatUptime(-5), '00:00');
  assert.equal(formatUptime(undefined), '00:00');
  assert.equal(formatUptime('nope'), '00:00');
});

test('authBadgeText pairs TLS trust with the credential source', () => {
  assert.equal(authBadgeText({ caTrusted: true, authMode: 'token-file' }), 'CA TLS + token-file');
  assert.equal(authBadgeText({ caTrusted: false, authMode: 'env' }), 'Self-signed + env');
  assert.equal(authBadgeText({ caTrusted: false, authMode: 'flag' }), 'Self-signed + flag');
  assert.equal(authBadgeText({ caTrusted: false, authMode: 'none' }), 'Self-signed + open');
  assert.equal(authBadgeText({}), 'Self-signed + open');
});

test('formatMicStreamStatus maps subscribers and drops to a compact pill', () => {
  // Absent/zero subscribers: idle and muted (older servers included).
  assert.deepEqual(formatMicStreamStatus({}), { text: 'Idle', level: 'muted' });
  assert.deepEqual(formatMicStreamStatus(null), { text: 'Idle', level: 'muted' });
  assert.deepEqual(formatMicStreamStatus(undefined), { text: 'Idle', level: 'muted' });
  assert.deepEqual(formatMicStreamStatus({ micStreamSubscribers: 0 }), { text: 'Idle', level: 'muted' });
  assert.deepEqual(
    formatMicStreamStatus({ micStreamSubscribers: 0, micStreamDroppedChunks: 0 }),
    { text: 'Idle', level: 'muted' },
  );
  // One STT client is singular and green; more are plural.
  assert.deepEqual(
    formatMicStreamStatus({ micStreamSubscribers: 1 }),
    { text: '1 STT client', level: 'ok' },
  );
  assert.deepEqual(
    formatMicStreamStatus({ micStreamSubscribers: 2 }),
    { text: '2 STT clients', level: 'ok' },
  );
  // Positive drops append ' (N drops)' and warn.
  assert.deepEqual(
    formatMicStreamStatus({ micStreamSubscribers: 1, micStreamDroppedChunks: 3 }),
    { text: '1 STT client (3 drops)', level: 'warn' },
  );
  assert.deepEqual(
    formatMicStreamStatus({ micStreamSubscribers: 2, micStreamDroppedChunks: 1 }),
    { text: '2 STT clients (1 drop)', level: 'warn' },
  );
  assert.deepEqual(
    formatMicStreamStatus({ micStreamSubscribers: 2, micStreamDroppedChunks: 3 }),
    { text: '2 STT clients (3 drops)', level: 'warn' },
  );
  assert.deepEqual(
    formatMicStreamStatus({ micStreamSubscribers: 0, micStreamDroppedChunks: 7 }),
    { text: 'Idle (7 drops)', level: 'warn' },
  );
  // Junk counters degrade to idle, never a false green.
  assert.deepEqual(
    formatMicStreamStatus({ micStreamSubscribers: '2', micStreamDroppedChunks: 'x' }),
    { text: 'Idle', level: 'muted' },
  );
  assert.deepEqual(
    formatMicStreamStatus({ micStreamSubscribers: -1, micStreamDroppedChunks: NaN }),
    { text: 'Idle', level: 'muted' },
  );
});

// Regression: exactly one dropped chunk reads '1 drop' (singular);
// zero/multiple read plural 'drops', across idle and subscribed states.
test('formatMicStreamStatus uses 1 drop vs N drops', () => {
  assert.deepEqual(
    formatMicStreamStatus({ micStreamSubscribers: 1, micStreamDroppedChunks: 1 }),
    { text: '1 STT client (1 drop)', level: 'warn' },
  );
  assert.deepEqual(
    formatMicStreamStatus({ micStreamSubscribers: 1, micStreamDroppedChunks: 2 }),
    { text: '1 STT client (2 drops)', level: 'warn' },
  );
  assert.deepEqual(
    formatMicStreamStatus({ micStreamSubscribers: 2, micStreamDroppedChunks: 1 }),
    { text: '2 STT clients (1 drop)', level: 'warn' },
  );
  assert.deepEqual(
    formatMicStreamStatus({ micStreamSubscribers: 2, micStreamDroppedChunks: 2 }),
    { text: '2 STT clients (2 drops)', level: 'warn' },
  );
  assert.deepEqual(
    formatMicStreamStatus({ micStreamSubscribers: 0, micStreamDroppedChunks: 1 }),
    { text: 'Idle (1 drop)', level: 'warn' },
  );
  assert.deepEqual(
    formatMicStreamStatus({ micStreamSubscribers: 0, micStreamDroppedChunks: 2 }),
    { text: 'Idle (2 drops)', level: 'warn' },
  );
  // No drops: no parenthetical at all, singular/plural clients unchanged.
  assert.deepEqual(
    formatMicStreamStatus({ micStreamSubscribers: 1, micStreamDroppedChunks: 0 }),
    { text: '1 STT client', level: 'ok' },
  );
});

// --- buildDiagnosticsExport ----------------------------------------------
// The export must never present a stale snapshot as a live reading:
// statusLive requires a received snapshot, and FPS history is a true
// trailing 60 s window with a timestamped twin series.

test('buildDiagnosticsExport defaults to no status, not live, empty history', () => {
  const out = buildDiagnosticsExport({ exportedAt: new Date('2026-01-01T00:00:00.000Z') });
  assert.deepEqual(out, {
    exportedAt: '2026-01-01T00:00:00.000Z',
    statusReceivedAt: null,
    statusLive: false,
    status: null,
    fpsHistory60s: [],
    fpsHistory60sTimestamped: [],
  });
  assert.equal(FPS_HISTORY_WINDOW_MS, 60000);
});

test('buildDiagnosticsExport keeps a stale snapshot but marks it not live', () => {
  const status = { connected: true, framesSent: [1, 1] };
  const out = buildDiagnosticsExport({
    exportedAt: '2026-01-01T00:05:00.000Z',
    status,
    statusReceivedAt: '2026-01-01T00:04:00.000Z',
    statusLive: false,
    fpsSamples: [],
  });
  assert.equal(out.statusLive, false);
  assert.equal(out.statusReceivedAt, '2026-01-01T00:04:00.000Z');
  assert.deepEqual(out.status, status);
});

test('buildDiagnosticsExport never claims live without a received snapshot', () => {
  const base = { exportedAt: '2026-01-01T00:00:00.000Z', statusLive: true };
  assert.equal(buildDiagnosticsExport({ ...base, status: null, statusReceivedAt: null }).statusLive, false);
  assert.equal(buildDiagnosticsExport({ ...base, status: { connected: true }, statusReceivedAt: null }).statusLive, false);
  assert.equal(buildDiagnosticsExport({ ...base, status: null, statusReceivedAt: '2026-01-01T00:00:00.000Z' }).statusLive, false);
  const live = buildDiagnosticsExport({ ...base, status: { connected: true }, statusReceivedAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(live.statusLive, true);
});

test('buildDiagnosticsExport limits FPS history to 60 s and timestamps each sample', () => {
  const t0 = Date.parse('2026-01-01T00:00:00.000Z');
  const out = buildDiagnosticsExport({
    exportedAt: new Date(t0 + 61000),
    status: { connected: true },
    statusReceivedAt: new Date(t0 + 61000).toISOString(),
    statusLive: true,
    fpsSamples: [
      { atMs: t0 + 61000, fps: 30.006 },
      { atMs: t0, fps: 10 }, // 61 s before export: outside the window
      { atMs: t0 + 1000, fps: 12.3456 }, // exactly 60 s before export: inside (inclusive)
      { atMs: t0 + 31000, fps: NaN },
      { fps: 99 },
      null,
      'junk',
    ],
  });
  assert.deepEqual(out.fpsHistory60s, [12.35, 30.01]);
  assert.deepEqual(out.fpsHistory60sTimestamped, [
    { at: new Date(t0 + 1000).toISOString(), fps: 12.35 },
    { at: new Date(t0 + 61000).toISOString(), fps: 30.01 },
  ]);
});

test('buildDiagnosticsExport strips token secrets from the status snapshot', () => {
  const canary = 'CANARY-SECRET';
  const out = buildDiagnosticsExport({
    exportedAt: '2026-01-01T00:00:00.000Z',
    status: {
      connected: true,
      token: canary,
      sessionToken: canary,
      pairingCode: canary,
      pairingURLs: [`https://viewer.invalid/?token=${canary}&hud=1`, 'https://viewer.invalid/'],
    },
    statusReceivedAt: '2026-01-01T00:00:00.000Z',
    statusLive: true,
  });
  assert.doesNotMatch(JSON.stringify(out), new RegExp(canary));
  assert.equal(out.status.connected, true);
  assert.deepEqual(out.status.pairingURLs, [
    'https://viewer.invalid/?token=REDACTED&hud=1',
    'https://viewer.invalid/',
  ]);
});

test('wifiBadge maps healthy to green and congested to amber', () => {
  assert.deepEqual(wifiBadge({ wifiHealth: 'healthy' }), { text: 'Wi-Fi: Healthy', level: 'good' });
  assert.deepEqual(wifiBadge({ wifiHealth: 'congested' }), { text: 'Wi-Fi: Congested', level: 'warn' });
  // Unknown/missing health never renders as a false alarm.
  assert.deepEqual(wifiBadge({}), { text: 'Wi-Fi: Healthy', level: 'good' });
  assert.deepEqual(wifiBadge(null), { text: 'Wi-Fi: Healthy', level: 'good' });
});
