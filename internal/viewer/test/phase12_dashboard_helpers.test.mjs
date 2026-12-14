// phase12_dashboard_helpers.test.mjs -- Phase 12 clinician dashboard badges:
// uptime formatting, auth/TLS summary, and Wi-Fi health tone mapping.
import assert from 'node:assert/strict';
import test from 'node:test';
import { authBadgeText, formatUptime, wifiBadge } from '../web/dashboard-helpers.mjs';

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

test('wifiBadge maps healthy to green and congested to amber', () => {
  assert.deepEqual(wifiBadge({ wifiHealth: 'healthy' }), { text: 'Wi-Fi: Healthy', level: 'good' });
  assert.deepEqual(wifiBadge({ wifiHealth: 'congested' }), { text: 'Wi-Fi: Congested', level: 'warn' });
  // Unknown/missing health never renders as a false alarm.
  assert.deepEqual(wifiBadge({}), { text: 'Wi-Fi: Healthy', level: 'good' });
  assert.deepEqual(wifiBadge(null), { text: 'Wi-Fi: Healthy', level: 'good' });
});
