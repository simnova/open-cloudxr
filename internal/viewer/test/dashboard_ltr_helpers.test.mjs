// dashboard_ltr_helpers.test.mjs -- LTR and stream-health dashboard badges:
// pure, DOM-free { text, level: 'good' | 'warn' | 'bad' | 'muted' } mappings
// in the wifiBadge style, including junk-input handling (never throws,
// never a false green) and explicit-field precedence over fallback signals.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ltrBadge, streamHealthBadge } from '../web/dashboard-helpers.mjs';

const LEVELS = new Set(['good', 'warn', 'bad', 'muted']);

function assertBadgeShape(badge) {
  assert.deepEqual(Object.keys(badge).sort(), ['level', 'text']);
  assert.equal(typeof badge.text, 'string');
  assert.notEqual(badge.text.trim(), '');
  assert.ok(LEVELS.has(badge.level), `unexpected level: ${badge.level}`);
}

test('ltrBadge maps healthy ltrHealth values to green', () => {
  const good = { text: 'LTR: Healthy', level: 'good' };
  for (const v of ['healthy', 'ok', 'good', 'active', 'usable', 'ready', 'enabled', 'on', 'live']) {
    assert.deepEqual(ltrBadge({ ltrHealth: v }), good, v);
  }
});

test('ltrBadge maps degraded ltrHealth values to amber', () => {
  const warn = { text: 'LTR: Degraded', level: 'warn' };
  for (const v of ['degraded', 'congested', 'impaired', 'stale', 'stalled', 'waiting', 'recovering', 'refreshing']) {
    assert.deepEqual(ltrBadge({ ltrHealth: v }), warn, v);
  }
});

test('ltrBadge maps disabled/off ltrHealth values to muted Off', () => {
  const off = { text: 'LTR: Off', level: 'muted' };
  for (const v of ['disabled', 'off', 'none']) {
    assert.deepEqual(ltrBadge({ ltrHealth: v }), off, v);
  }
});

test('ltrBadge maps unavailable/unsupported to red Unavailable and failures to red Failed', () => {
  for (const v of ['unavailable', 'unsupported']) {
    assert.deepEqual(ltrBadge({ ltrHealth: v }), { text: 'LTR: Unavailable', level: 'bad' }, v);
  }
  for (const v of ['failed', 'failure', 'error', 'down', 'broken', 'lost', 'critical']) {
    assert.deepEqual(ltrBadge({ ltrHealth: v }), { text: 'LTR: Failed', level: 'bad' }, v);
  }
});

test('ltrBadge falls back to ltrEnabled/ltrUsable booleans', () => {
  const good = { text: 'LTR: Healthy', level: 'good' };
  const off = { text: 'LTR: Off', level: 'muted' };
  assert.deepEqual(ltrBadge({ ltrEnabled: true }), good);
  assert.deepEqual(ltrBadge({ ltrUsable: true }), good);
  assert.deepEqual(ltrBadge({ ltrEnabled: false }), off);
  assert.deepEqual(ltrBadge({ ltrUsable: false }), off);
  // Contradictory booleans: an explicit false wins over a true.
  assert.deepEqual(ltrBadge({ ltrEnabled: true, ltrUsable: false }), off);
  assert.deepEqual(ltrBadge({ ltrEnabled: false, ltrUsable: true }), off);
  assert.deepEqual(ltrBadge({ ltrEnabled: true, ltrUsable: true }), good);
  // Only strict booleans count: truthy/falsy junk does not flip the badge.
  assert.deepEqual(ltrBadge({ ltrEnabled: 'yes' }), { text: 'LTR: Unknown', level: 'warn' });
  assert.deepEqual(ltrBadge({ ltrEnabled: 0 }), { text: 'LTR: Unknown', level: 'warn' });
});

test('ltrBadge lets a recognized ltrHealth win over contradictory booleans', () => {
  assert.deepEqual(ltrBadge({ ltrHealth: 'failed', ltrEnabled: true }), { text: 'LTR: Failed', level: 'bad' });
  // Regression: 'critical' must stay red even with healthy boolean fallbacks.
  assert.deepEqual(ltrBadge({ ltrHealth: 'critical', ltrEnabled: true }), { text: 'LTR: Failed', level: 'bad' });
  assert.deepEqual(ltrBadge({ ltrHealth: 'critical', ltrUsable: true }), { text: 'LTR: Failed', level: 'bad' });
  assert.deepEqual(ltrBadge({ ltrHealth: 'critical', ltrEnabled: true, ltrUsable: true }), { text: 'LTR: Failed', level: 'bad' });
  assert.deepEqual(ltrBadge({ ltrHealth: 'CRITICAL', ltrEnabled: true }), { text: 'LTR: Failed', level: 'bad' });
  assert.deepEqual(ltrBadge({ ltrHealth: 'healthy', ltrEnabled: false }), { text: 'LTR: Healthy', level: 'good' });
  assert.deepEqual(ltrBadge({ ltrHealth: 'disabled', ltrUsable: true }), { text: 'LTR: Off', level: 'muted' });
  // An unrecognized ltrHealth falls through to the boolean signals.
  assert.deepEqual(ltrBadge({ ltrHealth: 'mystery', ltrEnabled: true }), { text: 'LTR: Healthy', level: 'good' });
  assert.deepEqual(ltrBadge({ ltrHealth: 'mystery', ltrEnabled: false }), { text: 'LTR: Off', level: 'muted' });
});

test('ltrBadge normalizes case, whitespace, and separators in ltrHealth', () => {
  const good = { text: 'LTR: Healthy', level: 'good' };
  assert.deepEqual(ltrBadge({ ltrHealth: ' Healthy ' }), good);
  assert.deepEqual(ltrBadge({ ltrHealth: 'HEALTHY' }), good);
  assert.deepEqual(ltrBadge({ ltrHealth: 'degraded' }), { text: 'LTR: Degraded', level: 'warn' });
  assert.deepEqual(ltrBadge({ ltrHealth: 'DISABLED' }), { text: 'LTR: Off', level: 'muted' });
});

test('ltrBadge never throws and never false-greens on unknown/missing/junk input', () => {
  const unknown = { text: 'LTR: Unknown', level: 'warn' };
  for (const s of [undefined, null, {}, [], 0, 42, 'healthy', true, { ltrHealth: '' }, { ltrHealth: '   ' }, { ltrHealth: 42 }, { ltrHealth: true }, { ltrHealth: null }, { ltrHealth: {} }, { ltrHealth: [] }, { ltrHealth: 'mystery' }]) {
    assert.deepEqual(ltrBadge(s), unknown, String(s && s.ltrHealth));
  }
});

test('streamHealthBadge maps healthy streamHealth values to green', () => {
  const good = { text: 'Stream: Healthy', level: 'good' };
  for (const v of ['healthy', 'ok', 'good', 'active', 'live', 'streaming']) {
    assert.deepEqual(streamHealthBadge({ streamHealth: v }), good, v);
  }
});

test('streamHealthBadge maps degraded/congested values to amber Degraded', () => {
  const warn = { text: 'Stream: Degraded', level: 'warn' };
  for (const v of ['degraded', 'congested', 'impaired', 'lagging', 'slow']) {
    assert.deepEqual(streamHealthBadge({ streamHealth: v }), warn, v);
  }
});

test('streamHealthBadge maps waiting values to amber Waiting', () => {
  const waiting = { text: 'Stream: Waiting', level: 'warn' };
  for (const v of ['waiting', 'warmup', 'connecting', 'reconnecting', 'recovering', 'buffering']) {
    assert.deepEqual(streamHealthBadge({ streamHealth: v }), waiting, v);
  }
  // Separator-insensitive: dashboard/server spellings agree.
  assert.deepEqual(streamHealthBadge({ streamHealth: 'waiting-for-keyframe' }), waiting);
  assert.deepEqual(streamHealthBadge({ streamHealth: 'WAITING_FOR_KEYFRAME' }), waiting);
  assert.deepEqual(streamHealthBadge({ streamHealth: 'boot probe' }), waiting);
});

test('streamHealthBadge maps down/failed values to red Down', () => {
  const down = { text: 'Stream: Down', level: 'bad' };
  for (const v of ['down', 'failed', 'failure', 'error', 'disconnected', 'offline', 'stalled', 'dead', 'lost', 'broken', 'unreachable', 'critical', 'unavailable']) {
    assert.deepEqual(streamHealthBadge({ streamHealth: v }), down, v);
  }
});

test('streamHealthBadge falls back to connected/controllerState/eyeWaitingKey signals', () => {
  const down = { text: 'Stream: Down', level: 'bad' };
  const waiting = { text: 'Stream: Waiting', level: 'warn' };
  assert.deepEqual(streamHealthBadge({ connected: false }), down);
  assert.deepEqual(streamHealthBadge({ controllerState: 'LINK_DOWN' }), down);
  assert.deepEqual(streamHealthBadge({ controllerState: 'link-down' }), down);
  assert.deepEqual(streamHealthBadge({ controllerState: 'RECOVERY' }), waiting);
  assert.deepEqual(streamHealthBadge({ controllerState: 'WARMUP' }), waiting);
  assert.deepEqual(streamHealthBadge({ controllerState: 'BOOT_PROBE' }), waiting);
  assert.deepEqual(streamHealthBadge({ eyeWaitingKey: [true, false] }), waiting);
  assert.deepEqual(streamHealthBadge({ eyeWaitingKey: [false, true] }), waiting);
  assert.deepEqual(streamHealthBadge({ eyeWaitingKey: [true, true] }), waiting);
  // Connected with no trouble signals but also no streamHealth: unknown,
  // not a false green, and no false alarm either.
  assert.deepEqual(streamHealthBadge({ connected: true }), { text: 'Stream: Unknown', level: 'warn' });
  assert.deepEqual(streamHealthBadge({ connected: true, controllerState: 'TRACK', eyeWaitingKey: [false, false] }), { text: 'Stream: Unknown', level: 'warn' });
  // Only strict `true` eye flags and strict `false` connected count.
  assert.deepEqual(streamHealthBadge({ eyeWaitingKey: [1, 'true', null] }), { text: 'Stream: Unknown', level: 'warn' });
  assert.deepEqual(streamHealthBadge({ connected: 0 }), { text: 'Stream: Unknown', level: 'warn' });
  assert.deepEqual(streamHealthBadge({ eyeWaitingKey: 'yes' }), { text: 'Stream: Unknown', level: 'warn' });
  assert.deepEqual(streamHealthBadge({ eyeWaitingKey: [] }), { text: 'Stream: Unknown', level: 'warn' });
});

test('streamHealthBadge lets a recognized streamHealth win over fallback signals', () => {
  assert.deepEqual(streamHealthBadge({ streamHealth: 'healthy', connected: false }), { text: 'Stream: Healthy', level: 'good' });
  // Regression: 'critical'/'unavailable' must stay red even with healthy fallback signals.
  assert.deepEqual(streamHealthBadge({ streamHealth: 'critical', connected: true, controllerState: 'TRACK', eyeWaitingKey: [false, false] }), { text: 'Stream: Down', level: 'bad' });
  assert.deepEqual(streamHealthBadge({ streamHealth: 'CRITICAL', connected: true, controllerState: 'TRACK', eyeWaitingKey: [false, false] }), { text: 'Stream: Down', level: 'bad' });
  assert.deepEqual(streamHealthBadge({ streamHealth: 'unavailable', connected: true, controllerState: 'TRACK', eyeWaitingKey: [false, false] }), { text: 'Stream: Down', level: 'bad' });
  assert.deepEqual(streamHealthBadge({ streamHealth: 'Unavailable', connected: true }), { text: 'Stream: Down', level: 'bad' });
  assert.deepEqual(streamHealthBadge({ streamHealth: 'down', connected: true, controllerState: 'TRACK' }), { text: 'Stream: Down', level: 'bad' });
  assert.deepEqual(streamHealthBadge({ streamHealth: 'degraded', controllerState: 'LINK_DOWN' }), { text: 'Stream: Degraded', level: 'warn' });
  // An unrecognized streamHealth falls through to the fallback signals.
  assert.deepEqual(streamHealthBadge({ streamHealth: 'mystery', connected: false }), { text: 'Stream: Down', level: 'bad' });
  assert.deepEqual(streamHealthBadge({ streamHealth: 'mystery', eyeWaitingKey: [true, false] }), { text: 'Stream: Waiting', level: 'warn' });
});

test('streamHealthBadge normalizes case and whitespace in streamHealth', () => {
  assert.deepEqual(streamHealthBadge({ streamHealth: ' Healthy ' }), { text: 'Stream: Healthy', level: 'good' });
  assert.deepEqual(streamHealthBadge({ streamHealth: 'DEGRADED' }), { text: 'Stream: Degraded', level: 'warn' });
  assert.deepEqual(streamHealthBadge({ streamHealth: 'Down' }), { text: 'Stream: Down', level: 'bad' });
});

test('streamHealthBadge never throws and never false-greens on unknown/missing/junk input', () => {
  const unknown = { text: 'Stream: Unknown', level: 'warn' };
  for (const s of [undefined, null, {}, [], 0, 42, 'healthy', true, { streamHealth: '' }, { streamHealth: '   ' }, { streamHealth: 42 }, { streamHealth: true }, { streamHealth: null }, { streamHealth: {} }, { streamHealth: [] }, { streamHealth: 'mystery' }]) {
    assert.deepEqual(streamHealthBadge(s), unknown, String(s && s.streamHealth));
  }
});

test('both badges are pure: frozen inputs are untouched and results are fresh objects', () => {
  const status = Object.freeze({
    ltrHealth: 'healthy',
    streamHealth: 'degraded',
    ltrEnabled: true,
    connected: true,
    controllerState: 'TRACK',
    eyeWaitingKey: Object.freeze([false, false]),
  });
  const ltr1 = ltrBadge(status);
  const stream1 = streamHealthBadge(status);
  assertBadgeShape(ltr1);
  assertBadgeShape(stream1);
  assert.deepEqual(status, {
    ltrHealth: 'healthy',
    streamHealth: 'degraded',
    ltrEnabled: true,
    connected: true,
    controllerState: 'TRACK',
    eyeWaitingKey: [false, false],
  });
  // Mutating a returned badge must not leak into later calls.
  ltr1.text = 'tampered';
  ltr1.level = 'bad';
  stream1.text = 'tampered';
  assert.deepEqual(ltrBadge(status), { text: 'LTR: Healthy', level: 'good' });
  assert.deepEqual(streamHealthBadge(status), { text: 'Stream: Degraded', level: 'warn' });
  assert.notEqual(ltrBadge(status), ltrBadge(status));
});

test('both badges always return a valid { text, level } shape', () => {
  const inputs = [
    undefined, null, {}, { ltrHealth: 'healthy', streamHealth: 'down' },
    { ltrHealth: 'failed' }, { streamHealth: 'waiting' },
    { ltrEnabled: false, connected: false }, { eyeWaitingKey: [true] },
    { ltrHealth: 7, streamHealth: [], controllerState: 9 },
  ];
  for (const s of inputs) {
    assertBadgeShape(ltrBadge(s));
    assertBadgeShape(streamHealthBadge(s));
  }
});

test('dashboard.html wires LTR/transport badges into the live UI cleanly', () => {
  const html = readFileSync(new URL('../web/dashboard.html', import.meta.url), 'utf8');
  // Imported alongside the existing helpers from dashboard-helpers.mjs...
  assert.match(html, /import\s*\{[^}]*\bltrBadge\b[^}]*\} from '\.\/dashboard-helpers\.mjs'/);
  assert.match(html, /import\s*\{[^}]*\bstreamHealthBadge\b[^}]*\} from '\.\/dashboard-helpers\.mjs'/);
  // ...with read-only pill elements next to wifiPill, initially showing the
  // helpers' missing-field (older server) state rather than a false green.
  const wifiAt = html.indexOf('id="wifiPill"');
  const ltrAt = html.indexOf('id="ltrPill"');
  const streamAt = html.indexOf('id="streamPill"');
  assert.ok(wifiAt >= 0 && ltrAt > wifiAt && streamAt > ltrAt, 'pills render after wifiPill');
  assert.match(html, /<span id="ltrPill" class="pill warn"[^>]*>LTR: Unknown<\/span>/);
  assert.match(html, /<span id="streamPill" class="pill warn"[^>]*>Stream: Unknown<\/span>/);
  assert.equal(ltrBadge({}).text, 'LTR: Unknown');
  assert.equal(streamHealthBadge({}).text, 'Stream: Unknown');
  // Updated in the poll loop via safe textContent/className only.
  assert.match(html, /\$\('ltrPill'\)\.textContent = ltr\.text/);
  assert.match(html, /\$\('ltrPill'\)\.className = 'pill ' \+ ltr\.level/);
  assert.match(html, /\$\('streamPill'\)\.textContent = transport\.text/);
  assert.match(html, /\$\('streamPill'\)\.className = 'pill ' \+ transport\.level/);
  assert.doesNotMatch(html, /\$\('(?:ltrPill|streamPill)'\)\.innerHTML/);
});

// ---------------------------------------------------------------------------
// Cycle 2B cross-language contract: the nested Go healthSummary object
// served in /api/status (internal/transport/health_summary.go). Fixtures
// mirror ComputeHealthSummary's exact JSON shapes -- field names,
// omitted `reasons` on healthy summaries, and Go's own test vectors
// (rates are the dropped/(sent+dropped) and fallback/(recovery+fallback)
// values Go computes at the 1%/5% and 25%/50% boundaries).
// ---------------------------------------------------------------------------

function goHealthSummary(overrides = {}) {
  return {
    tier: 'healthy',
    wifiHealth: 'healthy',
    frameDropRate: 0,
    framesSent: 0,
    framesDropped: 0,
    ltrRecovery: 0,
    ltrAck: 0,
    ltrFallback: 0,
    ltrFallbackRate: 0,
    ...overrides,
  };
}

// Minimal StatusSnapshot-shaped status around a healthSummary fixture.
function goStatus(healthSummary, overrides = {}) {
  return {
    connected: true,
    controllerState: 'TRACK',
    eyeWaitingKey: [false, false],
    wifiHealth: healthSummary.wifiHealth,
    framesSent: [healthSummary.framesSent, 0],
    framesDropped: [healthSummary.framesDropped, 0],
    healthSummary,
    ...overrides,
  };
}

test('healthSummary healthy tier with frames and acked LTR is green on both badges', () => {
  // Go "clean stream with acknowledged LTR recovery" vector.
  const status = goStatus(goHealthSummary({ framesSent: 10000, ltrRecovery: 4, ltrAck: 4 }));
  assert.deepEqual(streamHealthBadge(status), { text: 'Stream: Healthy', level: 'good' });
  assert.deepEqual(ltrBadge(status), { text: 'LTR: Healthy', level: 'good' });
});

test('healthSummary degraded wifi and frame-drop tiers render amber Stream, LTR stays dimension-scoped', () => {
  const wifi = goStatus(goHealthSummary({
    tier: 'degraded', wifiHealth: 'congested', framesSent: 1000, reasons: ['wifi_congested'],
  }));
  assert.deepEqual(streamHealthBadge(wifi), { text: 'Stream: Degraded', level: 'warn' });
  // No LTR has run yet (zero counters): amber Unknown, never green.
  assert.deepEqual(ltrBadge(wifi), { text: 'LTR: Unknown', level: 'warn' });

  // Go boundary vector: 1/100 dropped is exactly the degraded threshold.
  const drops = goStatus(goHealthSummary({
    tier: 'degraded', frameDropRate: 0.01, framesSent: 99, framesDropped: 1, reasons: ['frame_drop_degraded'],
  }));
  assert.deepEqual(streamHealthBadge(drops), { text: 'Stream: Degraded', level: 'warn' });
  assert.deepEqual(ltrBadge(drops), { text: 'LTR: Unknown', level: 'warn' });
});

test('healthSummary critical frame-drop tier renders red Stream Down', () => {
  // Go boundary vector: 5/100 dropped is exactly the critical threshold.
  const status = goStatus(goHealthSummary({
    tier: 'critical', frameDropRate: 0.05, framesSent: 95, framesDropped: 5, reasons: ['frame_drop_critical'],
  }));
  assert.deepEqual(streamHealthBadge(status), { text: 'Stream: Down', level: 'bad' });
  assert.deepEqual(ltrBadge(status), { text: 'LTR: Unknown', level: 'warn' });
});

test('healthSummary healthy tier is overridden by disconnected and waiting-for-keyframe', () => {
  // Go computes a healthy tier from zero counters even with no headset
  // connected, so the live disconnect/link-down signals must win.
  const idle = goHealthSummary();
  assert.deepEqual(streamHealthBadge(goStatus(idle, { connected: false })), { text: 'Stream: Down', level: 'bad' });
  assert.deepEqual(
    streamHealthBadge(goStatus(idle, { connected: false, controllerState: 'LINK_DOWN' })),
    { text: 'Stream: Down', level: 'bad' },
  );
  // Even a busy healthy tier is Down while disconnected.
  const busy = goHealthSummary({ framesSent: 10000, ltrRecovery: 4, ltrAck: 4 });
  assert.deepEqual(streamHealthBadge(goStatus(busy, { connected: false })), { text: 'Stream: Down', level: 'bad' });
  // Waiting-for-keyframe (and warmup states) override a healthy tier.
  assert.deepEqual(
    streamHealthBadge(goStatus(busy, { eyeWaitingKey: [true, false] })),
    { text: 'Stream: Waiting', level: 'warn' },
  );
  assert.deepEqual(
    streamHealthBadge(goStatus(busy, { controllerState: 'WARMUP' })),
    { text: 'Stream: Waiting', level: 'warn' },
  );
  assert.deepEqual(
    streamHealthBadge(goStatus(idle, { controllerState: 'BOOT_PROBE', eyeWaitingKey: [true, true] })),
    { text: 'Stream: Waiting', level: 'warn' },
  );
});

test('healthSummary critical tier is never downgraded by a keyframe wait', () => {
  const status = goStatus(
    goHealthSummary({ tier: 'critical', frameDropRate: 0.05, framesSent: 95, framesDropped: 5, reasons: ['frame_drop_critical'] }),
    { eyeWaitingKey: [true, true] },
  );
  assert.deepEqual(streamHealthBadge(status), { text: 'Stream: Down', level: 'bad' });
});

test('healthSummary LTR reasons map to Degraded/Failed ahead of the counters', () => {
  // Unacknowledged recovery: Go degraded vector (3 recoveries, 0 acks).
  const unacked = goStatus(goHealthSummary({
    tier: 'degraded', framesSent: 1000, ltrRecovery: 3, ltrAck: 0, reasons: ['ltr_recovery_unacknowledged'],
  }));
  assert.deepEqual(ltrBadge(unacked), { text: 'LTR: Degraded', level: 'warn' });
  assert.deepEqual(streamHealthBadge(unacked), { text: 'Stream: Degraded', level: 'warn' });

  // Fallback rate exactly at Go's 25% degraded boundary (1 of 4).
  const fallbackDegraded = goStatus(goHealthSummary({
    tier: 'degraded', framesSent: 1000, ltrRecovery: 3, ltrAck: 3, ltrFallback: 1,
    ltrFallbackRate: 0.25, reasons: ['ltr_fallback_degraded'],
  }));
  assert.deepEqual(ltrBadge(fallbackDegraded), { text: 'LTR: Degraded', level: 'warn' });

  // Fallback rate exactly at Go's 50% critical boundary (1 of 2), and
  // the always-falls-back vector (0 recoveries, 5 fallbacks).
  for (const counters of [
    { ltrRecovery: 1, ltrAck: 1, ltrFallback: 1, ltrFallbackRate: 0.5 },
    { ltrRecovery: 0, ltrAck: 0, ltrFallback: 5, ltrFallbackRate: 1 },
  ]) {
    const status = goStatus(goHealthSummary({
      tier: 'critical', framesSent: 1000, ...counters, reasons: ['ltr_fallback_critical'],
    }));
    assert.deepEqual(ltrBadge(status), { text: 'LTR: Failed', level: 'bad' });
    assert.deepEqual(streamHealthBadge(status), { text: 'Stream: Down', level: 'bad' });
  }
});

test('healthSummary acknowledged LTR activity with no LTR reasons is Healthy', () => {
  // Partially acknowledged (3 recoveries, 1 ack) and acks-ahead
  // (2 recoveries, 99 acks) are Go healthy vectors.
  for (const counters of [{ ltrRecovery: 3, ltrAck: 1 }, { ltrRecovery: 2, ltrAck: 99 }]) {
    const status = goStatus(goHealthSummary({ framesSent: 1000, ...counters }));
    assert.deepEqual(ltrBadge(status), { text: 'LTR: Healthy', level: 'good' });
  }
  // Just below Go's fallback-degraded boundary (6 of 25 = 24%): healthy
  // tier, no reasons emitted, some fallbacks -- still Healthy LTR.
  const belowBoundary = goStatus(goHealthSummary({
    framesSent: 1000, ltrRecovery: 19, ltrAck: 19, ltrFallback: 6, ltrFallbackRate: 0.24,
  }));
  assert.deepEqual(ltrBadge(belowBoundary), { text: 'LTR: Healthy', level: 'good' });
  assert.deepEqual(streamHealthBadge(belowBoundary), { text: 'Stream: Healthy', level: 'good' });
  // Non-LTR reasons (congested Wi-Fi) do not block a healthy LTR badge:
  // each badge reports its own dimension.
  const wifiOnly = goStatus(goHealthSummary({
    tier: 'degraded', wifiHealth: 'congested', framesSent: 1000,
    ltrRecovery: 4, ltrAck: 4, reasons: ['wifi_congested'],
  }));
  assert.deepEqual(ltrBadge(wifiOnly), { text: 'LTR: Healthy', level: 'good' });
  assert.deepEqual(streamHealthBadge(wifiOnly), { text: 'Stream: Degraded', level: 'warn' });
});

test('healthSummary idle zero counters stay LTR Unknown and fall through to the booleans', () => {
  // Go's zero-input summary is tier 'healthy' with every counter at 0;
  // LTR has not run, so the badge must not false-green.
  const idle = goStatus(goHealthSummary());
  assert.deepEqual(ltrBadge(idle), { text: 'LTR: Unknown', level: 'warn' });
  // Positive boolean evidence still decides when the summary is idle.
  assert.deepEqual(ltrBadge({ ...idle, ltrEnabled: true }), { text: 'LTR: Healthy', level: 'good' });
  assert.deepEqual(ltrBadge({ ...idle, ltrEnabled: false }), { text: 'LTR: Off', level: 'muted' });
});

test('healthSummary ack-only traffic (recovery 0) never false-greens LTR', () => {
  // Audit probe: acks with no preceding recovery must not render green.
  const ackOnly = goStatus(goHealthSummary({ framesSent: 1000, ltrRecovery: 0, ltrAck: 5, ltrFallback: 0 }));
  assert.deepEqual(ltrBadge(ackOnly), { text: 'LTR: Unknown', level: 'warn' });
  // Recovery without any ack is not green either (no acknowledge evidence).
  const unackedCounters = goStatus(goHealthSummary({ framesSent: 1000, ltrRecovery: 3, ltrAck: 0 }));
  assert.deepEqual(ltrBadge(unackedCounters), { text: 'LTR: Unknown', level: 'warn' });
  // Both halves present stays green.
  const both = goStatus(goHealthSummary({ framesSent: 1000, ltrRecovery: 1, ltrAck: 1 }));
  assert.deepEqual(ltrBadge(both), { text: 'LTR: Healthy', level: 'good' });
});

test('real ltrEnabled/ltrUsable false renders muted Off ahead of stale lifetime counters', () => {
  // Lane 1 emits ltrEnabled/ltrUsable in StatusSnapshot. Disabled is a
  // deliberate operator state: muted Off, not amber Unknown, and stale
  // lifetime healthSummary counters from before disabling must not green it.
  const staleActive = goHealthSummary({ framesSent: 10000, ltrRecovery: 4, ltrAck: 4 });
  assert.deepEqual(
    ltrBadge(goStatus(staleActive, { ltrEnabled: false, ltrUsable: false })),
    { text: 'LTR: Off', level: 'muted' },
  );
  assert.deepEqual(
    ltrBadge(goStatus(goHealthSummary(), { ltrEnabled: false })),
    { text: 'LTR: Off', level: 'muted' },
  );
  assert.deepEqual(
    ltrBadge(goStatus(goHealthSummary(), { ltrEnabled: true, ltrUsable: false })),
    { text: 'LTR: Off', level: 'muted' },
  );
  // Enabled + usable idle readiness stays green.
  assert.deepEqual(
    ltrBadge(goStatus(goHealthSummary(), { ltrEnabled: true, ltrUsable: true })),
    { text: 'LTR: Healthy', level: 'good' },
  );
});

test('healthSummary verdicts win over contradictory booleans but not over a recognized ltrHealth/streamHealth', () => {
  const unacked = goHealthSummary({
    tier: 'degraded', framesSent: 1000, ltrRecovery: 3, ltrAck: 0, reasons: ['ltr_recovery_unacknowledged'],
  });
  assert.deepEqual(ltrBadge({ ltrEnabled: true, healthSummary: unacked }), { text: 'LTR: Degraded', level: 'warn' });
  const critical = goHealthSummary({
    tier: 'critical', framesSent: 1000, ltrRecovery: 1, ltrAck: 1, ltrFallback: 1, ltrFallbackRate: 0.5, reasons: ['ltr_fallback_critical'],
  });
  assert.deepEqual(ltrBadge({ ltrUsable: true, healthSummary: critical }), { text: 'LTR: Failed', level: 'bad' });
  // Top-level strings remain primary over the nested summary.
  assert.deepEqual(ltrBadge({ ltrHealth: 'healthy', healthSummary: critical }), { text: 'LTR: Healthy', level: 'good' });
  assert.deepEqual(ltrBadge({ ltrHealth: 'failed', healthSummary: goHealthSummary({ ltrRecovery: 4, ltrAck: 4 }) }), { text: 'LTR: Failed', level: 'bad' });
  assert.deepEqual(streamHealthBadge({ streamHealth: 'healthy', connected: false, healthSummary: critical }), { text: 'Stream: Healthy', level: 'good' });
  assert.deepEqual(streamHealthBadge({ streamHealth: 'degraded', healthSummary: goHealthSummary() }), { text: 'Stream: Degraded', level: 'warn' });
  // Unrecognized top-level strings fall through to the nested summary.
  assert.deepEqual(streamHealthBadge({ streamHealth: 'mystery', healthSummary: unacked }), { text: 'Stream: Degraded', level: 'warn' });
  assert.deepEqual(ltrBadge({ ltrHealth: 'mystery', healthSummary: unacked }), { text: 'LTR: Degraded', level: 'warn' });
});

test('healthSummary junk shapes never throw and never false-green either badge', () => {
  const unknownLtr = { text: 'LTR: Unknown', level: 'warn' };
  const unknownStream = { text: 'Stream: Unknown', level: 'warn' };
  const junkSummaries = [
    null, 'healthy', 42, true, [],
    { tier: 42 }, { tier: 'mystery' }, { tier: '' }, {},
    { reasons: 'ltr_fallback_critical' },
    { reasons: [42, null, {}] },
  ];
  for (const healthSummary of junkSummaries) {
    const status = { connected: true, controllerState: 'TRACK', eyeWaitingKey: [false, false], healthSummary };
    assert.deepEqual(ltrBadge(status), unknownLtr, JSON.stringify(healthSummary));
    assert.deepEqual(streamHealthBadge(status), unknownStream, JSON.stringify(healthSummary));
  }
  // Junk-typed LTR counters never manufacture LTR green, even under a
  // valid healthy tier.
  for (const healthSummary of [
    { tier: 'healthy', ltrRecovery: '4', ltrAck: '4', ltrFallback: '0' },
    { tier: 'healthy', ltrRecovery: -1, ltrAck: NaN, ltrFallback: Infinity },
  ]) {
    const status = { connected: true, controllerState: 'TRACK', eyeWaitingKey: [false, false], healthSummary };
    assert.deepEqual(ltrBadge(status), unknownLtr, JSON.stringify(healthSummary));
  }
  // An older server without healthSummary at all keeps the old behavior.
  const legacy = { connected: true, controllerState: 'TRACK', eyeWaitingKey: [false, false], framesSent: [100, 100] };
  assert.deepEqual(ltrBadge(legacy), unknownLtr);
  assert.deepEqual(streamHealthBadge(legacy), unknownStream);
});

test('healthSummary reason codes are trim/case-normalized like Go, junk entries ignored', () => {
  const status = goStatus(goHealthSummary({
    tier: 'critical', framesSent: 1000, ltrRecovery: 1, ltrAck: 1, ltrFallback: 1,
    reasons: [42, null, ' LTR_FALLBACK_CRITICAL '],
  }));
  assert.deepEqual(ltrBadge(status), { text: 'LTR: Failed', level: 'bad' });
});

test('healthSummary badges are pure: frozen nested summaries are untouched', () => {
  const status = Object.freeze({
    connected: true,
    controllerState: 'TRACK',
    eyeWaitingKey: Object.freeze([false, false]),
    healthSummary: Object.freeze(goHealthSummary({
      framesSent: 1000, ltrRecovery: 4, ltrAck: 4, reasons: Object.freeze([]),
    })),
  });
  assert.deepEqual(ltrBadge(status), { text: 'LTR: Healthy', level: 'good' });
  assert.deepEqual(streamHealthBadge(status), { text: 'Stream: Healthy', level: 'good' });
  assert.deepEqual(status.healthSummary.ltrAck, 4);
  assertBadgeShape(ltrBadge(status));
  assertBadgeShape(streamHealthBadge(status));
});
