// dashboard_health_tier.test.mjs -- live HealthSummary tier surfacing in
// the clinician dashboard: HEALTH_REASON_LABELS (the exact Go HealthReason*
// codes from internal/transport/health_summary.go) and the pure, DOM-free
// formatHealthTierBadge(status) mapping, including junk-input handling
// (never throws, never echoes untrusted strings, never a false green) and
// the dashboard.html textContent wiring.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  HEALTH_REASON_LABELS,
  authBadgeText,
  formatHealthTierBadge,
  formatUptime,
  ltrBadge,
  streamHealthBadge,
  wifiBadge,
} from '../web/dashboard-helpers.mjs';

// The exact 7 Go HealthReason* constants (health_summary.go lines 52-58).
const KNOWN_CODES = [
  'wifi_congested',
  'wifi_unknown',
  'frame_drop_degraded',
  'frame_drop_critical',
  'ltr_fallback_degraded',
  'ltr_fallback_critical',
  'ltr_recovery_unacknowledged',
];

const TIERS = new Set(['healthy', 'degraded', 'critical', 'unknown']);
const TONES = new Set(['ok', 'warn', 'bad', 'muted']);
const TONE_BY_TIER = { healthy: 'ok', degraded: 'warn', critical: 'bad', unknown: 'muted' };
const GENERIC_LABEL = 'Transport warning';

function assertBadgeShape(badge) {
  assert.deepEqual(Object.keys(badge).sort(), ['label', 'reasons', 'summaryText', 'tier', 'tone']);
  assert.ok(TIERS.has(badge.tier), `unexpected tier: ${badge.tier}`);
  assert.ok(TONES.has(badge.tone), `unexpected tone: ${badge.tone}`);
  assert.equal(badge.tone, TONE_BY_TIER[badge.tier], `tone for tier ${badge.tier}`);
  assert.equal(typeof badge.label, 'string');
  assert.notEqual(badge.label.trim(), '');
  assert.equal(typeof badge.summaryText, 'string');
  assert.notEqual(badge.summaryText.trim(), '');
  assert.ok(Array.isArray(badge.reasons));
  for (const reason of badge.reasons) {
    assert.equal(typeof reason, 'string');
    assert.notEqual(reason.trim(), '');
  }
}

test('HEALTH_REASON_LABELS is frozen with exactly the 7 Go reason codes, all non-empty', () => {
  assert.deepEqual(Object.keys(HEALTH_REASON_LABELS).sort(), [...KNOWN_CODES].sort());
  assert.ok(Object.isFrozen(HEALTH_REASON_LABELS));
  const labels = KNOWN_CODES.map((code) => HEALTH_REASON_LABELS[code]);
  for (const [index, label] of labels.entries()) {
    assert.equal(typeof label, 'string', KNOWN_CODES[index]);
    assert.notEqual(label.trim(), '');
  }
  assert.equal(new Set(labels).size, KNOWN_CODES.length, 'labels are distinct');
  assert.throws(() => {
    HEALTH_REASON_LABELS.wifi_congested = 'tampered';
  });
  assert.notEqual(HEALTH_REASON_LABELS.wifi_congested, 'tampered');
});

test('formatHealthTierBadge maps a healthy tier (Go omits reasons) to ok', () => {
  const badge = formatHealthTierBadge({ healthSummary: { tier: 'healthy' } });
  assert.deepEqual(badge, {
    tier: 'healthy',
    label: 'Health: Healthy',
    tone: 'ok',
    reasons: [],
    summaryText: 'Health: Healthy — no transport warnings',
  });
  // Explicit empty reasons behaves identically.
  assert.deepEqual(formatHealthTierBadge({ healthSummary: { tier: 'healthy', reasons: [] } }), badge);
  assertBadgeShape(badge);
});

test('formatHealthTierBadge maps degraded with one reason to warn + that label', () => {
  const badge = formatHealthTierBadge({
    healthSummary: { tier: 'degraded', wifiHealth: 'congested', reasons: ['wifi_congested'] },
  });
  assert.deepEqual(badge, {
    tier: 'degraded',
    label: 'Health: Degraded',
    tone: 'warn',
    reasons: ['Wi-Fi congested'],
    summaryText: 'Health: Degraded — Wi-Fi congested',
  });
});

test('formatHealthTierBadge maps degraded with multiple reasons in server order', () => {
  const badge = formatHealthTierBadge({
    healthSummary: {
      tier: 'degraded',
      reasons: ['wifi_congested', 'frame_drop_degraded', 'ltr_recovery_unacknowledged'],
    },
  });
  assert.deepEqual(badge.reasons, [
    'Wi-Fi congested',
    'Frame drops degraded',
    'LTR recovery unacknowledged',
  ]);
  assert.equal(
    badge.summaryText,
    'Health: Degraded — Wi-Fi congested; Frame drops degraded; LTR recovery unacknowledged',
  );
  assert.equal(badge.tier, 'degraded');
  assert.equal(badge.tone, 'warn');
});

test('formatHealthTierBadge maps a critical tier to bad with its reason labels', () => {
  const badge = formatHealthTierBadge({
    healthSummary: {
      tier: 'critical',
      reasons: ['frame_drop_critical', 'ltr_fallback_critical'],
    },
  });
  assert.deepEqual(badge, {
    tier: 'critical',
    label: 'Health: Critical',
    tone: 'bad',
    reasons: ['Frame drops critical', 'LTR fallback critical'],
    summaryText: 'Health: Critical — Frame drops critical; LTR fallback critical',
  });
});

test('every Go reason code surfaces its HEALTH_REASON_LABELS label', () => {
  for (const code of KNOWN_CODES) {
    const badge = formatHealthTierBadge({ healthSummary: { tier: 'degraded', reasons: [code] } });
    assert.deepEqual(badge.reasons, [HEALTH_REASON_LABELS[code]], code);
    assert.ok(badge.summaryText.includes(HEALTH_REASON_LABELS[code]), code);
    assertBadgeShape(badge);
  }
});

test('formatHealthTierBadge falls back to unknown/muted for missing or null status', () => {
  const unknown = {
    tier: 'unknown',
    label: 'Health: Unknown',
    tone: 'muted',
    reasons: [],
    summaryText: 'Health: Unknown — transport health unknown',
  };
  const inputs = [
    undefined,
    null,
    {},
    [],
    0,
    42,
    'healthy',
    true,
    { healthSummary: undefined },
    { healthSummary: null },
    { healthSummary: 'healthy' },
    { healthSummary: 42 },
    { healthSummary: true },
    { healthSummary: [] },
    { healthSummary: {} },
    { healthSummary: { tier: '' } },
    { healthSummary: { tier: '   ' } },
    { healthSummary: { tier: 42 } },
    { healthSummary: { tier: null } },
    { healthSummary: { reasons: ['wifi_congested'] } },
  ];
  for (const status of inputs) {
    const badge = formatHealthTierBadge(status);
    // A summary carrying reasons but no tier still surfaces the (known)
    // reason labels; only the tier falls back to unknown.
    if (status?.healthSummary && Array.isArray(status.healthSummary.reasons)) {
      assert.deepEqual(badge.reasons, ['Wi-Fi congested'], String(status));
      assert.equal(badge.tier, 'unknown');
      assert.equal(badge.tone, 'muted');
    } else {
      assert.deepEqual(badge, unknown, String(status?.healthSummary));
    }
    assertBadgeShape(badge);
  }
});

test('formatHealthTierBadge normalizes tier case and whitespace like Go', () => {
  assert.equal(formatHealthTierBadge({ healthSummary: { tier: ' Healthy ' } }).tier, 'healthy');
  assert.equal(formatHealthTierBadge({ healthSummary: { tier: 'DEGRADED' } }).tier, 'degraded');
  assert.equal(formatHealthTierBadge({ healthSummary: { tier: ' Critical\n' } }).tier, 'critical');
});

test('unknown reason codes fall back to the generic label and are never echoed', () => {
  const payloads = [
    'evil<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    'secret-token-123',
    'token=supersecretvalue',
    'wifi_congested\nINJECTED-SECRET',
    'mystery_reason',
    '__proto__',
    'constructor',
    'toString',
  ];
  for (const payload of payloads) {
    const badge = formatHealthTierBadge({
      healthSummary: { tier: 'degraded', reasons: [payload] },
    });
    assert.deepEqual(badge.reasons, [GENERIC_LABEL], payload);
    const rendered = JSON.stringify(badge);
    assert.ok(!rendered.includes(payload), `payload echoed for: ${payload}`);
    assert.ok(!badge.summaryText.includes('<'), payload);
    assertBadgeShape(badge);
  }
  // Multiple distinct unknown codes collapse to a single generic warning,
  // and mixed known+unknown keeps the known label first.
  const mixed = formatHealthTierBadge({
    healthSummary: {
      tier: 'degraded',
      reasons: ['<script>alert(1)</script>', 'wifi_congested', 'another-secret', '<b>boom</b>'],
    },
  });
  assert.deepEqual(mixed.reasons, [GENERIC_LABEL, 'Wi-Fi congested']);
  assert.ok(!JSON.stringify(mixed).includes('another-secret'));
  assert.ok(!JSON.stringify(mixed).includes('boom'));
  assert.ok(!mixed.summaryText.includes('<script>'));
});

test('an unrecognized tier is unknown and its raw string is never echoed', () => {
  for (const tier of ['mystery-secret', '<script>alert(1)</script>', 'healthy-ish-token']) {
    const badge = formatHealthTierBadge({ healthSummary: { tier, reasons: ['wifi_congested'] } });
    assert.equal(badge.tier, 'unknown', tier);
    assert.equal(badge.tone, 'muted', tier);
    assert.ok(!JSON.stringify(badge).includes(tier), `tier echoed: ${tier}`);
    assertBadgeShape(badge);
  }
});

test('reason codes are trim/case-normalized and de-duplicated; junk entries ignored', () => {
  const badge = formatHealthTierBadge({
    healthSummary: {
      tier: 'degraded',
      reasons: [' WIFI_CONGESTED ', 'wifi_congested', 'Frame_Drop_Degraded', 42, null, {}, [], '', '   '],
    },
  });
  assert.deepEqual(badge.reasons, ['Wi-Fi congested', 'Frame drops degraded']);
  assert.equal(badge.summaryText, 'Health: Degraded — Wi-Fi congested; Frame drops degraded');
});

test('non-array reasons yield no labels but keep the tier and a safe summary', () => {
  const degraded = formatHealthTierBadge({
    healthSummary: { tier: 'degraded', reasons: 'wifi_congested' },
  });
  assert.deepEqual(degraded.reasons, []);
  assert.equal(degraded.summaryText, 'Health: Degraded — transport warning');
  assert.ok(!degraded.summaryText.includes('wifi_congested'));

  const critical = formatHealthTierBadge({ healthSummary: { tier: 'critical' } });
  assert.deepEqual(critical.reasons, []);
  assert.equal(critical.summaryText, 'Health: Critical — critical transport warning');
});

test('formatHealthTierBadge is pure: frozen inputs untouched, results are fresh', () => {
  const status = Object.freeze({
    healthSummary: Object.freeze({
      tier: 'degraded',
      reasons: Object.freeze(['wifi_congested', 'frame_drop_degraded']),
    }),
  });
  const first = formatHealthTierBadge(status);
  assertBadgeShape(first);
  assert.deepEqual(status, {
    healthSummary: { tier: 'degraded', reasons: ['wifi_congested', 'frame_drop_degraded'] },
  });
  first.reasons.push('tampered');
  first.label = 'tampered';
  const second = formatHealthTierBadge(status);
  assert.deepEqual(second.reasons, ['Wi-Fi congested', 'Frame drops degraded']);
  assert.equal(second.label, 'Health: Degraded');
  assert.notEqual(first, second);
  assert.notEqual(first.reasons, second.reasons);
});

test('formatHealthTierBadge always returns a valid shape for arbitrary junk', () => {
  const inputs = [
    undefined,
    null,
    {},
    { healthSummary: { tier: 'healthy', reasons: [null, 7, {}] } },
    { healthSummary: { tier: 'degraded', reasons: ['wifi_unknown'] } },
    { healthSummary: { tier: 'critical', reasons: ['ltr_fallback_critical'] } },
    { healthSummary: { tier: ['healthy'] } },
    { healthSummary: { tier: 'degraded', reasons: 'nope' } },
  ];
  for (const status of inputs) assertBadgeShape(formatHealthTierBadge(status));
});

test('existing dashboard helpers stay backwards-compatible', () => {
  assert.equal(formatUptime(3725), '1:02:05');
  assert.equal(authBadgeText({ caTrusted: true, authMode: 'env' }), 'CA TLS + env');
  assert.deepEqual(wifiBadge({ wifiHealth: 'congested' }), { text: 'Wi-Fi: Congested', level: 'warn' });
  assert.deepEqual(ltrBadge({ ltrHealth: 'healthy' }), { text: 'LTR: Healthy', level: 'good' });
  assert.deepEqual(streamHealthBadge({ streamHealth: 'down' }), { text: 'Stream: Down', level: 'bad' });
});

test('formatHealthTierBadge gates to muted Offline when disconnected, mirroring streamHealthBadge', () => {
  // Go computes 'healthy' from zero lifetime counters with no headset;
  // that must never render green next to Stream: Down.
  const offline = formatHealthTierBadge({
    connected: false,
    healthSummary: { tier: 'healthy', framesSent: 0, framesDropped: 0, ltrRecovery: 0, ltrAck: 0, ltrFallback: 0 },
  });
  assert.deepEqual(offline, {
    tier: 'unknown',
    label: 'Health: Offline',
    tone: 'muted',
    reasons: [],
    summaryText: 'Health: Offline — no headset connected',
  });
  assertBadgeShape(offline);
  assert.equal(streamHealthBadge({ connected: false, healthSummary: { tier: 'healthy' } }).text, 'Stream: Down');
  // Degraded/critical tiers are also gated while disconnected, but their
  // clinician reason labels still reach the summary text.
  const gated = formatHealthTierBadge({
    connected: false,
    healthSummary: { tier: 'degraded', reasons: ['wifi_congested', 'frame_drop_degraded'] },
  });
  assert.equal(gated.label, 'Health: Offline');
  assert.equal(gated.tone, 'muted');
  assert.deepEqual(gated.reasons, ['Wi-Fi congested', 'Frame drops degraded']);
  assert.equal(gated.summaryText, 'Health: Offline — Wi-Fi congested; Frame drops degraded');
  assertBadgeShape(gated);
  // Connected (or connected absent, e.g. older payloads) keeps tier behavior.
  assert.equal(formatHealthTierBadge({ connected: true, healthSummary: { tier: 'healthy' } }).label, 'Health: Healthy');
  assert.equal(formatHealthTierBadge({ healthSummary: { tier: 'healthy' } }).label, 'Health: Healthy');
});

test('dashboard-helpers.mjs avoids Object.hasOwn (Safari <15.4 hazard) via a prototype-safe helper', () => {
  const src = readFileSync(new URL('../web/dashboard-helpers.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /Object\.hasOwn/);
  assert.match(src, /Object\.prototype\.hasOwnProperty\.call/);
  // Prototype-chain keys still collapse to the generic safe label.
  const badge = formatHealthTierBadge({
    healthSummary: { tier: 'degraded', reasons: ['__proto__', 'constructor', 'toString'] },
  });
  assert.deepEqual(badge.reasons, [GENERIC_LABEL]);
});

test('dashboard.html imports and wires formatHealthTierBadge via textContent only', () => {
  const html = readFileSync(new URL('../web/dashboard.html', import.meta.url), 'utf8');
  // Imported from dashboard-helpers.mjs alongside the existing helpers.
  assert.match(html, /import\s*\{[^}]*\bformatHealthTierBadge\b[^}]*\} from '\.\/dashboard-helpers\.mjs'/);
  // Read-only pill + reason summary line in the status strip (header),
  // initially showing the helper's missing-summary (unknown) state.
  const pillAt = html.indexOf('id="healthTierPill"');
  const summaryAt = html.indexOf('id="healthSummaryText"');
  const streamAt = html.indexOf('id="streamPill"');
  assert.ok(streamAt >= 0 && pillAt > streamAt, 'health pill renders after streamPill');
  assert.ok(summaryAt > pillAt, 'summary line renders after the health pill');
  assert.match(html, /<span id="healthTierPill" class="pill muted"[^>]*>Health: Unknown<\/span>/);
  assert.match(html, /<div id="healthSummaryText"[^>]*>Health: Unknown — transport health unknown<\/div>/);
  assert.equal(formatHealthTierBadge({}).label, 'Health: Unknown');
  assert.equal(formatHealthTierBadge({}).summaryText, 'Health: Unknown — transport health unknown');
  // Updated in the poll loop via safe textContent/className only.
  assert.match(html, /\$\('healthTierPill'\)\.textContent = healthTier\.label/);
  assert.match(html, /\$\('healthTierPill'\)\.className = 'pill ' \+ healthTier\.tone/);
  assert.match(html, /\$\('healthSummaryText'\)\.textContent = healthTier\.summaryText/);
  assert.doesNotMatch(html, /\$\('(?:healthTierPill|healthSummaryText)'\)\.innerHTML/);
});
