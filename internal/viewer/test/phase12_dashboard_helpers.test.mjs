// phase12_dashboard_helpers.test.mjs -- Phase 12 clinician dashboard badges:
// uptime formatting, auth/TLS summary, and Wi-Fi health tone mapping.
import assert from 'node:assert/strict';
import test from 'node:test';
import { authBadgeText, formatMicStreamStatus, formatUptime, wifiBadge } from '../web/dashboard-helpers.mjs';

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

test('wifiBadge maps healthy to green and congested to amber', () => {
  assert.deepEqual(wifiBadge({ wifiHealth: 'healthy' }), { text: 'Wi-Fi: Healthy', level: 'good' });
  assert.deepEqual(wifiBadge({ wifiHealth: 'congested' }), { text: 'Wi-Fi: Congested', level: 'warn' });
  // Unknown/missing health never renders as a false alarm.
  assert.deepEqual(wifiBadge({}), { text: 'Wi-Fi: Healthy', level: 'good' });
  assert.deepEqual(wifiBadge(null), { text: 'Wi-Fi: Healthy', level: 'good' });
});
