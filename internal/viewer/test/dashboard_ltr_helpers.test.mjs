// dashboard_ltr_helpers.test.mjs -- LTR and stream-health dashboard badges:
// pure, DOM-free { text, level: 'good' | 'warn' | 'bad' } mappings in the
// wifiBadge style, including junk-input handling (never throws, never a
// false green) and explicit-field precedence over fallback signals.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ltrBadge, streamHealthBadge } from '../web/dashboard-helpers.mjs';

const LEVELS = new Set(['good', 'warn', 'bad']);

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

test('ltrBadge maps disabled/off ltrHealth values to amber Off', () => {
  const off = { text: 'LTR: Off', level: 'warn' };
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
  const off = { text: 'LTR: Off', level: 'warn' };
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
  assert.deepEqual(ltrBadge({ ltrHealth: 'disabled', ltrUsable: true }), { text: 'LTR: Off', level: 'warn' });
  // An unrecognized ltrHealth falls through to the boolean signals.
  assert.deepEqual(ltrBadge({ ltrHealth: 'mystery', ltrEnabled: true }), { text: 'LTR: Healthy', level: 'good' });
  assert.deepEqual(ltrBadge({ ltrHealth: 'mystery', ltrEnabled: false }), { text: 'LTR: Off', level: 'warn' });
});

test('ltrBadge normalizes case, whitespace, and separators in ltrHealth', () => {
  const good = { text: 'LTR: Healthy', level: 'good' };
  assert.deepEqual(ltrBadge({ ltrHealth: ' Healthy ' }), good);
  assert.deepEqual(ltrBadge({ ltrHealth: 'HEALTHY' }), good);
  assert.deepEqual(ltrBadge({ ltrHealth: 'degraded' }), { text: 'LTR: Degraded', level: 'warn' });
  assert.deepEqual(ltrBadge({ ltrHealth: 'DISABLED' }), { text: 'LTR: Off', level: 'warn' });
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
