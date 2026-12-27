// dashboard_poll_dom.test.mjs -- DOM-executing regression test for the
// clinician dashboard poll/render wiring. Unlike the string-match tests,
// this extracts the real `poll()` block (plus drawSpark and the kick-button
// helpers it calls) from dashboard.html and executes it against a minimal
// fake DOM (`$` / elements) and a fake fetch returning /api/status-shaped
// payloads, with the real dashboard-helpers.mjs badge helpers injected.
// A wiring break in the shipped poll loop (wrong element id, wrong helper,
// swallowed formatting) therefore fails here, not just in a browser.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  authBadgeText,
  formatHealthTierBadge,
  formatUptime,
  ltrBadge,
  streamHealthBadge,
  wifiBadge,
} from '../web/dashboard-helpers.mjs';

const html = readFileSync(new URL('../web/dashboard.html', import.meta.url), 'utf8');

function sliceBlock(startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  assert.ok(start >= 0, `dashboard.html must contain ${JSON.stringify(startMarker)}`);
  const end = html.indexOf(endMarker, start);
  assert.ok(end > start, `dashboard.html block ${JSON.stringify(startMarker)} must end at ${JSON.stringify(endMarker)}`);
  return html.slice(start, end);
}

// The real shipped blocks, verbatim.
const drawSparkSrc = sliceBlock('function drawSpark()', '\nasync function poll()');
const pollSrc = sliceBlock('async function poll()', '\nfunction renderPairing()');
const kickSrc = sliceBlock('function clearKickCountdown()', '\nasync function sendKick()');

function fakeClassList() {
  const classes = new Set();
  return {
    add: (c) => classes.add(c),
    remove: (c) => classes.delete(c),
    toggle: (c, force) => {
      const on = force === undefined ? !classes.has(c) : !!force;
      if (on) classes.add(c);
      else classes.delete(c);
      return on;
    },
    contains: (c) => classes.has(c),
  };
}

const canvasCtx = {
  clearRect() {},
  beginPath() {},
  moveTo() {},
  lineTo() {},
  stroke() {},
};

function makeElement(id) {
  return {
    id,
    textContent: '',
    className: '',
    style: {},
    dataset: {},
    checked: false,
    value: '',
    disabled: false,
    hidden: false,
    width: 960,
    height: 84,
    classList: fakeClassList(),
    getContext: () => canvasCtx,
  };
}

// Build the real poll() from dashboard.html with fake DOM/fetch/timers and
// the real helpers. Outer-scope page state that poll() reads/writes is
// injected as named parameters (same names), mirroring metrics-start.test.mjs.
function buildPoll($, status) {
  const factory = new Function(
    '$', 'polling', 'authHeaders', 'fetch', 'performance',
    'formatUptime', 'authBadgeText', 'wifiBadge', 'ltrBadge', 'streamHealthBadge',
    'formatHealthTierBadge', 'renderPairing',
    'prevFrames', 'prevTime', 'lastStatusSnap', 'fpsHist', 'latestPairingURLs',
    'autoHoldUntil', 'scaleInteracting', 'scaleHoldUntil',
    'kickTimer', 'clearInterval',
    [
      kickSrc,
      drawSparkSrc,
      pollSrc,
      'return poll;',
    ].join('\n'),
  );
  return factory(
    $,
    true,
    () => ({}),
    async () => ({ json: async () => status }),
    { now: () => 1000 },
    formatUptime,
    authBadgeText,
    wifiBadge,
    ltrBadge,
    streamHealthBadge,
    formatHealthTierBadge,
    () => {},
    0,
    0,
    null,
    [],
    [],
    0,
    false,
    0,
    null,
    () => {},
  );
}

async function runPoll(status) {
  const elements = new Map();
  const $ = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement(id));
    return elements.get(id);
  };
  const poll = buildPoll($, status);
  await poll();
  const el = (id) => {
    assert.ok(elements.has(id), `poll() must touch #${id} in the fake DOM`);
    return elements.get(id);
  };
  return { el, elements };
}

function baseStatus(overrides = {}) {
  return {
    connected: true,
    controllerState: 'TRACK',
    eyeWaitingKey: [false, false],
    wifiHealth: 'healthy',
    authMode: 'none',
    caTrusted: false,
    sessionUptimeSec: 42,
    framesSent: [100, 100],
    framesDropped: [0, 0],
    targetBitrateBps: 24000000,
    posesReceived: 0,
    inputsReceived: 0,
    feedbackPackets: 0,
    hapticsSent: 0,
    audioDownPackets: 0,
    audioMicPackets: 0,
    audioMicVoicedPackets: 0,
    audioMicRms: 0,
    audioMicMuted: false,
    foveationTier: 0,
    foveationK: 0,
    canSwitchURL: false,
    ...overrides,
  };
}

function zeroHealthSummary(overrides = {}) {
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

test('dashboard.html poll block is the real render loop (extraction sanity)', () => {
  assert.match(pollSrc, /\$\('healthTierPill'\)\.textContent = healthTier\.label/);
  assert.match(pollSrc, /\$\('healthTierPill'\)\.className = 'pill ' \+ healthTier\.tone/);
  assert.match(pollSrc, /\$\('healthSummaryText'\)\.textContent = healthTier\.summaryText/);
  assert.match(pollSrc, /\$\('ltrPill'\)\.textContent = ltr\.text/);
  assert.match(pollSrc, /\$\('streamPill'\)\.textContent = transport\.text/);
  assert.match(html, /import\s*\{[^}]*\bformatHealthTierBadge\b[^}]*\} from '\.\/dashboard-helpers\.mjs'/);
});

test('poll: disconnected status renders muted Health: Offline (never green Healthy) next to Stream: Down', async () => {
  const { el } = await runPoll(baseStatus({
    connected: false,
    controllerState: 'LINK_DOWN',
    ltrEnabled: false,
    ltrUsable: false,
    healthSummary: zeroHealthSummary(),
  }));
  assert.equal(el('connPill').textContent, 'Waiting for Headset');
  assert.equal(el('uptimePill').textContent, 'Offline');
  assert.equal(el('streamPill').textContent, 'Stream: Down');
  assert.equal(el('streamPill').className, 'pill bad');
  // The regression: a healthy zero-counter tier must not green while down.
  assert.equal(el('healthTierPill').textContent, 'Health: Offline');
  assert.equal(el('healthTierPill').className, 'pill muted');
  assert.equal(el('healthSummaryText').textContent, 'Health: Offline — no headset connected');
  assert.doesNotMatch(el('healthTierPill').textContent, /Healthy/);
  // Disabled LTR in the same payload renders muted Off, not amber Unknown.
  assert.equal(el('ltrPill').textContent, 'LTR: Off');
  assert.equal(el('ltrPill').className, 'pill muted');
});

test('poll: disabled LTR (ltrEnabled/ltrUsable false) renders muted Off while connected', async () => {
  const { el } = await runPoll(baseStatus({
    ltrEnabled: false,
    ltrUsable: false,
    healthSummary: zeroHealthSummary({ framesSent: 1000 }),
  }));
  assert.equal(el('ltrPill').textContent, 'LTR: Off');
  assert.equal(el('ltrPill').className, 'pill muted');
  // Connected healthy tier stays green here (the gate is disconnect-only).
  assert.equal(el('healthTierPill').textContent, 'Health: Healthy');
  assert.equal(el('healthTierPill').className, 'pill ok');
  assert.equal(el('streamPill').textContent, 'Stream: Healthy');
});

test('poll: degraded healthSummary surfaces clinical reason labels in the DOM summary line', async () => {
  const { el } = await runPoll(baseStatus({
    ltrEnabled: true,
    ltrUsable: true,
    healthSummary: zeroHealthSummary({
      tier: 'degraded',
      wifiHealth: 'congested',
      framesSent: 1000,
      ltrRecovery: 3,
      ltrAck: 0,
      reasons: ['wifi_congested', 'frame_drop_degraded', 'ltr_recovery_unacknowledged'],
    }),
  }));
  assert.equal(el('healthTierPill').textContent, 'Health: Degraded');
  assert.equal(el('healthTierPill').className, 'pill warn');
  assert.equal(
    el('healthSummaryText').textContent,
    'Health: Degraded — Wi-Fi congested; Frame drops degraded; LTR recovery unacknowledged',
  );
  assert.equal(el('streamPill').textContent, 'Stream: Degraded');
  assert.equal(el('streamPill').className, 'pill warn');
  assert.equal(el('ltrPill').textContent, 'LTR: Degraded');
  assert.equal(el('ltrPill').className, 'pill warn');
});

test('poll: ack-only LTR counters (recovery 0) do not render a green LTR pill', async () => {
  const { el } = await runPoll(baseStatus({
    healthSummary: zeroHealthSummary({ framesSent: 1000, ltrRecovery: 0, ltrAck: 5, ltrFallback: 0 }),
  }));
  assert.equal(el('ltrPill').textContent, 'LTR: Unknown');
  assert.equal(el('ltrPill').className, 'pill warn');
  assert.doesNotMatch(el('ltrPill').textContent, /Healthy/);
});
