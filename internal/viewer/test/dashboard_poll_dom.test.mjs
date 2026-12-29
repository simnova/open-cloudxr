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
  buildDiagnosticsExport,
  formatHealthTierBadge,
  formatMicStreamStatus,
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
const exportSrc = sliceBlock("$('exportBtn').onclick", '\nbootAuth();');

// stopPolling/startPolling are optional here so this harness still loads
// (and fails behaviourally) against a dashboard.html without them.
function trySliceBlock(startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  if (start < 0) return '';
  const end = html.indexOf(endMarker, start);
  return end > start ? html.slice(start, end) : '';
}
const timerSrc = trySliceBlock('function stopPolling()', '\nasync function bootAuth()');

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

function okResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

// Error responses carry a plain-text body, so .json() rejects -- exactly
// like the real 401 "unauthorized" / 500 responses poll() must survive.
function errorResponse(status) {
  return {
    ok: false,
    status,
    json: async () => { throw new SyntaxError('Unexpected token'); },
  };
}

// Each step is a response object, an Error (fetch rejects), or a
// function returning either. The last step repeats when exhausted.
function sequenceFetch(steps) {
  let i = 0;
  return async () => {
    const step = steps[Math.min(i, steps.length - 1)];
    i += 1;
    if (step instanceof Error) throw step;
    return typeof step === 'function' ? step() : step;
  };
}

// Build the real poll() (plus drawSpark, the kick-button helpers and, when
// present, stopPolling/startPolling) from dashboard.html with fake
// DOM/fetch/timers and the real helpers. Outer-scope page state that
// poll() reads/writes is injected as named parameters (same names),
// mirroring metrics-start.test.mjs. Fake timers are recorded so tests can
// assert polling really stops (no interval left) and resumes with
// exactly one interval after a successful unlock.
function buildHarness(fetchImpl) {
  const elements = new Map();
  const $ = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement(id));
    return elements.get(id);
  };
  $('unlockOverlay').hidden = true;
  const fetchCalls = [];
  const recordingFetch = async (...args) => {
    fetchCalls.push(args);
    return fetchImpl(...args);
  };
  const intervals = new Map();
  const clearedTimers = [];
  let nextTimerId = 1;
  const fakeSetInterval = (cb, ms) => {
    const id = nextTimerId++;
    intervals.set(id, { cb, ms });
    return id;
  };
  const fakeClearInterval = (id) => {
    clearedTimers.push(id);
    intervals.delete(id);
  };
  // Controllable wall clock for statusReceivedAt / exportedAt / FPS-sample
  // timestamps, plus retained FPS arrays and blob capture so tests can
  // drive the real Export JSON handler and read back the exported object.
  const fpsHist = [];
  const fpsHistSamples = [];
  let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
  const FakeDate = class extends Date {
    constructor(...args) { super(args.length ? args[0] : nowMs); }
    static now() { return nowMs; }
  };
  const blobs = [];
  class FakeBlob {
    constructor(parts, options) {
      this.parts = parts;
      this.type = options && options.type;
      blobs.push(this);
    }
  }
  const fakeDocument = {
    createElement: (tag) => {
      const anchor = makeElement('');
      anchor.tagName = tag;
      anchor.clicked = false;
      anchor.click = () => { anchor.clicked = true; };
      return anchor;
    },
  };
  const factory = new Function(
    '$', 'polling', 'pollTimer', 'pollGeneration', 'authHeaders', 'fetch', 'performance',
    'formatUptime', 'authBadgeText', 'wifiBadge', 'ltrBadge', 'streamHealthBadge',
    'formatHealthTierBadge', 'formatMicStreamStatus', 'renderPairing',
    'prevFrames', 'prevTime', 'lastStatusSnap', 'fpsHist', 'latestPairingURLs',
    'autoHoldUntil', 'scaleInteracting', 'scaleHoldUntil',
    'kickTimer', 'setInterval', 'clearInterval',
    'fpsHistSamples', 'statusLive', 'statusReceivedAt', 'buildDiagnosticsExport',
    'document', 'Blob', 'URL', 'Date', 'setTimeout',
    [
      kickSrc,
      drawSparkSrc,
      timerSrc,
      pollSrc,
      exportSrc,
      'return { poll,'
        + ' startPolling: typeof startPolling === "function" ? startPolling : null,'
        + ' stopPolling: typeof stopPolling === "function" ? stopPolling : null,'
        + ' getPolling: () => polling, getPollTimer: () => pollTimer,'
        + ' getStatusLive: () => statusLive, getStatusReceivedAt: () => statusReceivedAt,'
        + ' setPolling: (v) => { polling = v; } };',
    ].join('\n'),
  );
  const api = factory(
    $,
    true,
    null,
    0,
    () => ({}),
    recordingFetch,
    { now: () => 1000 },
    formatUptime,
    authBadgeText,
    wifiBadge,
    ltrBadge,
    streamHealthBadge,
    formatHealthTierBadge,
    formatMicStreamStatus,
    () => {},
    0,
    0,
    null,
    fpsHist,
    [],
    0,
    false,
    0,
    null,
    fakeSetInterval,
    fakeClearInterval,
    fpsHistSamples,
    false,
    null,
    buildDiagnosticsExport,
    fakeDocument,
    FakeBlob,
    { createObjectURL: () => 'blob:fake', revokeObjectURL: () => {} },
    FakeDate,
    () => 0,
  );
  const el = (id) => {
    assert.ok(elements.has(id), `poll() must touch #${id} in the fake DOM`);
    return elements.get(id);
  };
  const flush = async () => {
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  };
  const clickExport = () => {
    const before = blobs.length;
    const handler = el('exportBtn').onclick;
    assert.equal(typeof handler, 'function', 'dashboard.html must wire the Export JSON handler');
    handler();
    assert.equal(blobs.length, before + 1, 'export must produce exactly one blob');
    return JSON.parse(blobs[blobs.length - 1].parts[0]);
  };
  return {
    $, el, elements, fetchCalls, intervals, clearedTimers, flush,
    fpsHist, fpsHistSamples, blobs, clickExport,
    now: () => nowMs,
    setNow: (ms) => { nowMs = ms; },
    advance: (ms) => { nowMs += ms; },
    ...api,
  };
}

async function runPoll(status) {
  const harness = buildHarness(async () => okResponse(status));
  await harness.poll();
  return { el: harness.el, elements: harness.elements };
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
  // Session-loss handling: synced HTTP status checks (401 / non-OK)
  // before .json(), a stale-state renderer, the unlock overlay, and a
  // stop/start timer pair that lets a later unlock resume polling.
  assert.match(pollSrc, /httpStatus === 401/);
  assert.match(pollSrc, /Session expired/);
  assert.match(pollSrc, /\$\('unlockOverlay'\)/);
  assert.match(pollSrc, /renderUnavailable/);
  assert.match(html, /function stopPolling\(\)/);
  assert.match(html, /function startPolling\(\)/);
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

// --- Session loss / server loss -------------------------------------------
// Regression: poll() used to call .json() without checking r.ok and
// swallow every error, so after a 401 (session expired / server restart)
// or a dead server each pill kept its last live value at 1 Hz -- and the
// doomed 401 retries burned the per-IP failed-auth limiter, locking the
// clinician out of unlocking. These run the real poll() block against a
// healthy payload followed by the failure, and fail on the old code.

function healthyStatus(overrides = {}) {
  return baseStatus({
    ltrEnabled: true,
    ltrUsable: true,
    wifiHealth: 'healthy',
    audioMicRms: 0.42,
    audioMicPackets: 10,
    audioMicVoicedPackets: 4,
    framesSent: [100, 100],
    healthSummary: zeroHealthSummary({ framesSent: 1000, ltrRecovery: 2, ltrAck: 2 }),
    ...overrides,
  });
}

function assertHealthyState(h, micWidth = '42.0%') {
  const { el } = h;
  assert.equal(el('connPill').textContent, 'Headset Connected');
  assert.equal(el('connPill').className, 'pill live');
  assert.equal(el('wifiPill').textContent, 'Wi-Fi: Healthy');
  assert.equal(el('wifiPill').className, 'pill good');
  assert.equal(el('ltrPill').textContent, 'LTR: Healthy');
  assert.equal(el('streamPill').textContent, 'Stream: Healthy');
  assert.equal(el('streamPill').className, 'pill good');
  assert.equal(el('healthTierPill').textContent, 'Health: Healthy');
  assert.equal(el('healthTierPill').className, 'pill ok');
  assert.match(el('fpsVal').textContent, /FPS$/);
  assert.doesNotMatch(el('fpsVal').textContent, /^—/);
  assert.equal(el('micLevelBar').style.width, micWidth);
  assert.equal(el('kickBtn').disabled, false);
}

function assertStaleState(h) {
  const { el } = h;
  assert.equal(el('connPill').textContent, 'Server unreachable');
  assert.equal(el('connPill').className, 'pill bad');
  assert.equal(el('uptimePill').textContent, 'Offline');
  assert.doesNotMatch(el('uptimePill').className, /\b(live|good|ok)\b/);
  assert.equal(el('streamPill').textContent, 'Stream: Down');
  assert.equal(el('streamPill').className, 'pill bad');
  assert.equal(el('healthTierPill').textContent, 'Health: Unknown');
  assert.equal(el('healthTierPill').className, 'pill muted');
  assert.doesNotMatch(el('healthTierPill').textContent, /Healthy/);
  assert.match(el('healthSummaryText').textContent, /Health: Unknown — server unreachable/);
  assert.doesNotMatch(el('healthSummaryText').textContent, /Healthy/);
  assert.equal(el('wifiPill').textContent, 'Wi-Fi: Unknown');
  assert.equal(el('wifiPill').className, 'pill warn');
  assert.equal(el('ltrPill').textContent, 'LTR: Unknown');
  assert.equal(el('ltrPill').className, 'pill warn');
  assert.equal(el('fpsVal').textContent, '— FPS');
  assert.equal(el('micLevelBar').style.width, '0%');
  assert.notEqual(el('micRmsLabel').textContent, '42%');
  assert.equal(el('kickBtn').disabled, true);
}

test('poll: healthy then 401 stops polling, shows session-expired overlay, and unlock resumes with one timer', async () => {
  const h = buildHarness(sequenceFetch([
    okResponse(healthyStatus()),
    errorResponse(401),
    okResponse(healthyStatus({ framesSent: [200, 200], sessionUptimeSec: 50 })),
    okResponse(healthyStatus({ framesSent: [300, 300], sessionUptimeSec: 51 })),
  ]));
  assert.ok(h.startPolling, 'dashboard.html must define startPolling()');
  assert.ok(h.stopPolling, 'dashboard.html must define stopPolling()');

  h.startPolling();
  await h.flush();
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.fetchCalls[0][0], '/api/status');
  assertHealthyState(h);
  assert.equal(h.intervals.size, 1);
  const firstTimerId = [...h.intervals.keys()][0];

  // The 1 Hz tick now gets a 401 (dead session): polling must stop at
  // once -- interval cleared, no further /api/status requests -- and
  // the unlock overlay must appear with a session-expired message.
  const tick = [...h.intervals.values()][0].cb;
  await tick();
  assert.equal(h.fetchCalls.length, 2);
  assert.equal(h.getPolling(), false);
  assert.equal(h.getPollTimer(), null);
  assert.equal(h.intervals.size, 0);
  assert.ok(h.clearedTimers.includes(firstTimerId), '401 must clear the poll interval');
  assert.equal(h.el('unlockOverlay').hidden, false);
  assert.match(h.el('unlockMsg').textContent, /session expired/i);
  assertStaleState(h);

  // Even if something ticks poll() again, no request may be sent (each
  // 401 would count against the per-IP failed-auth limiter).
  await h.poll();
  assert.equal(h.fetchCalls.length, 2, 'no /api/status requests after a 401');

  // A successful unlock resumes polling: exactly one timer, an immediate
  // healthy poll, and normal rendering restored.
  h.el('unlockOverlay').hidden = true;
  h.startPolling();
  await h.flush();
  assert.equal(h.fetchCalls.length, 3);
  assert.equal(h.getPolling(), true);
  assert.equal(h.intervals.size, 1, 'resume must leave exactly one poll timer');
  assertHealthyState(h);

  // startPolling() again must not stack a second timer or poll.
  h.startPolling();
  await h.flush();
  assert.equal(h.fetchCalls.length, 3);
  assert.equal(h.intervals.size, 1);

  // And the resumed interval keeps polling.
  const resumedTick = [...h.intervals.values()][0].cb;
  await resumedTick();
  assert.equal(h.fetchCalls.length, 4);
  assertHealthyState(h);
});

test('poll: healthy then rejected fetch clears live values to a non-green state and keeps retrying', async () => {
  const h = buildHarness(sequenceFetch([
    okResponse(healthyStatus()),
    new Error('network down'),
  ]));
  await h.poll();
  assertHealthyState(h);

  await h.poll();
  assertStaleState(h);
  assert.equal(h.getPolling(), true, 'network errors keep retrying');
  assert.equal(h.el('unlockOverlay').hidden, true, 'network errors do not show the unlock overlay');
});

test('poll: healthy then 500 clears live values to a non-green state and keeps retrying', async () => {
  const h = buildHarness(sequenceFetch([
    okResponse(healthyStatus()),
    errorResponse(500),
  ]));
  await h.poll();
  assertHealthyState(h);

  await h.poll();
  assertStaleState(h);
  assert.equal(h.getPolling(), true, 'non-401 errors keep retrying');
  assert.equal(h.el('unlockOverlay').hidden, true, 'a 500 is not a session expiry');
});

test('poll: healthy then invalid JSON clears live values and keeps retrying', async () => {
  const h = buildHarness(sequenceFetch([
    okResponse(healthyStatus()),
    { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token'); } },
  ]));
  await h.poll();
  assertHealthyState(h);

  await h.poll();
  assertStaleState(h);
  assert.equal(h.getPolling(), true);
});

test('poll: one successful poll after a failure restores normal rendering', async () => {
  const h = buildHarness(sequenceFetch([
    okResponse(healthyStatus()),
    new Error('network down'),
    okResponse(healthyStatus({
      framesSent: [260, 260],
      sessionUptimeSec: 60,
      audioMicRms: 0.5,
      audioMicPackets: 20,
    })),
  ]));
  await h.poll();
  assertHealthyState(h, '42.0%');

  await h.poll();
  assertStaleState(h);

  await h.poll();
  assertHealthyState(h, '50.0%');
  assert.equal(h.el('micRmsLabel').textContent, '50%');
  assert.equal(h.el('framesSub').textContent, 'L: 260 · R: 260');
  assert.equal(h.el('uptimePill').textContent, '01:00');
});

test('poll: a response arriving after polling was stopped must not repaint the page', async () => {
  let resolveLate = null;
  let calls = 0;
  const lateStatus = healthyStatus({
    framesSent: [999, 999],
    sessionUptimeSec: 999,
    audioMicRms: 0.99,
    audioMicPackets: 999,
  });
  const h = buildHarness(async () => {
    calls += 1;
    if (calls === 1) return okResponse(healthyStatus());
    return new Promise((resolve) => { resolveLate = () => resolve(okResponse(lateStatus)); });
  });

  await h.poll();
  assertHealthyState(h, '42.0%');
  assert.equal(h.el('uptimePill').textContent, '00:42');

  // Second poll is in flight when polling stops (e.g. logout / a 401
  // from a concurrent tick). Its late healthy payload must be ignored.
  const latePoll = h.poll();
  await h.flush();
  assert.equal(h.fetchCalls.length, 2);
  if (h.stopPolling) h.stopPolling();
  else h.setPolling(false);
  resolveLate();
  await latePoll;
  await h.flush();

  assert.equal(h.el('micLevelBar').style.width, '42.0%', 'late response must not repaint the mic level');
  assert.equal(h.el('micRmsLabel').textContent, '42%');
  assert.equal(h.el('framesSub').textContent, 'L: 100 · R: 100');
  assert.equal(h.el('uptimePill').textContent, '00:42');
  assert.equal(h.el('connPill').textContent, 'Headset Connected');
});

// --- Diagnostics export staleness -----------------------------------------
// Regression: the export used to write the last snapshot as "status" with
// a fresh exportedAt even after the server/session died, so a file could
// say connected:true for a down server; and fpsHistory60s kept up to 120
// untimestamped samples, hiding outages. These drive poll() through
// success/failure/recovery and read back the object the real Export JSON
// handler writes.

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

test('export: before any successful poll works with status null and statusLive false', () => {
  const h = buildHarness(sequenceFetch([okResponse(healthyStatus())]));
  const out = h.clickExport();
  assert.equal(out.exportedAt, iso(T0));
  assert.equal(out.status, null);
  assert.equal(out.statusReceivedAt, null);
  assert.equal(out.statusLive, false);
  assert.deepEqual(out.fpsHistory60s, []);
  assert.deepEqual(out.fpsHistory60sTimestamped, []);
});

test('export: after a successful poll is live, stamped, and timestamped', async () => {
  const status = healthyStatus();
  const h = buildHarness(sequenceFetch([okResponse(status)]));
  await h.poll();
  const out = h.clickExport();
  assert.equal(out.statusLive, true);
  assert.equal(out.statusReceivedAt, iso(T0));
  assert.equal(out.exportedAt, iso(T0));
  assert.deepEqual(out.status, status);
  assert.equal(out.fpsHistory60s.length, 1);
  assert.equal(typeof out.fpsHistory60s[0], 'number');
  assert.deepEqual(out.fpsHistory60sTimestamped, [{ at: iso(T0), fps: out.fpsHistory60s[0] }]);
});

for (const [name, failingStep] of [
  ['network error', new Error('network down')],
  ['non-2xx (500)', errorResponse(500)],
  ['invalid JSON', { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token'); } }],
  ['401 session expiry', errorResponse(401)],
]) {
  test(`export: after ${name} statusLive is false but the last snapshot is still exported`, async () => {
    const status = healthyStatus();
    const h = buildHarness(sequenceFetch([okResponse(status), failingStep]));
    await h.poll();
    assert.equal(h.clickExport().statusLive, true);
    h.advance(5000);
    await h.poll();
    const out = h.clickExport();
    assert.equal(out.statusLive, false);
    assert.equal(out.statusReceivedAt, iso(T0), 'receipt time stays at the last successful poll');
    assert.equal(out.exportedAt, iso(T0 + 5000));
    assert.deepEqual(out.status, status, 'the stale snapshot is diagnostic evidence, keep it');
    assert.equal(out.status.connected, true, 'snapshot retained verbatim; liveness is the separate flag');
    // The failed poll adds no FPS sample.
    assert.equal(out.fpsHistory60sTimestamped.length, 1);
  });
}

test('export: one successful poll after a failure makes statusLive true again', async () => {
  const recovered = healthyStatus({ framesSent: [260, 260], sessionUptimeSec: 60 });
  const h = buildHarness(sequenceFetch([
    okResponse(healthyStatus()),
    new Error('network down'),
    okResponse(recovered),
  ]));
  await h.poll();
  h.advance(1000);
  await h.poll();
  assert.equal(h.clickExport().statusLive, false);
  h.advance(1000);
  await h.poll();
  const out = h.clickExport();
  assert.equal(out.statusLive, true);
  assert.equal(out.statusReceivedAt, iso(T0 + 2000));
  assert.deepEqual(out.status, recovered);
});

test('export: FPS history is limited to the last 60 s and entries carry timestamps', async () => {
  const h = buildHarness(sequenceFetch([
    okResponse(healthyStatus({ framesSent: [100, 100] })),
    okResponse(healthyStatus({ framesSent: [200, 200] })),
    okResponse(healthyStatus({ framesSent: [300, 300] })),
  ]));
  await h.poll();
  h.advance(30000);
  await h.poll();
  h.advance(31000);
  await h.poll();
  // Internal hist is a true 60 s window now (not a 120-sample cap).
  assert.equal(h.fpsHist.length, 2);
  assert.equal(h.fpsHistSamples.length, 2);
  const out = h.clickExport();
  assert.equal(out.fpsHistory60s.length, 2);
  assert.deepEqual(
    out.fpsHistory60sTimestamped.map((s) => s.at),
    [iso(T0 + 30000), iso(T0 + 61000)],
  );
  assert.deepEqual(out.fpsHistory60s, out.fpsHistory60sTimestamped.map((s) => s.fps));
  // Exporting long after the last poll: nothing is within the last 60 s.
  h.advance(120000);
  const stale = h.clickExport();
  assert.deepEqual(stale.fpsHistory60s, []);
  assert.deepEqual(stale.fpsHistory60sTimestamped, []);
});

test('export: an outage gap is visible between timestamped FPS samples', async () => {
  const h = buildHarness(sequenceFetch([
    okResponse(healthyStatus({ framesSent: [100, 100] })),
    new Error('network down'),
    okResponse(healthyStatus({ framesSent: [200, 200] })),
  ]));
  await h.poll();
  h.advance(10000);
  await h.poll();
  h.advance(10000);
  await h.poll();
  const out = h.clickExport();
  assert.equal(out.statusLive, true);
  assert.equal(out.fpsHistory60sTimestamped.length, 2);
  const gapMs = Date.parse(out.fpsHistory60sTimestamped[1].at) - Date.parse(out.fpsHistory60sTimestamped[0].at);
  assert.equal(gapMs, 20000, 'the 10 s outage between polls shows as a 20 s sample gap');
});

test('export: no session token or pairing code leaks into the file', async () => {
  const canary = 'CANARY-SECRET-TOKEN';
  const status = healthyStatus({
    token: canary,
    pairingCode: canary,
    pairingURLs: [`https://viewer.invalid/?token=${canary}&hud=1`],
  });
  const h = buildHarness(sequenceFetch([okResponse(status)]));
  await h.poll();
  const out = h.clickExport();
  const text = JSON.stringify(out);
  assert.doesNotMatch(text, new RegExp(canary));
  assert.equal('token' in out, false);
  assert.equal('pairingCode' in out, false);
  assert.equal(out.status.connected, true);
  assert.equal(out.statusLive, true);
});
