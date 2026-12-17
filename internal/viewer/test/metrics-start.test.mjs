import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');

function fakeTimers() {
  let nextId = 1;
  const timers = new Map();
  return {
    setInterval(cb, ms) { const id = nextId++; timers.set(id, { cb, ms }); return id; },
    clearInterval(id) { timers.delete(id); },
    tick(n = 1) {
      for (let t = 0; t < n; t++) for (const { cb } of [...timers.values()]) cb();
    },
    get count() { return timers.size; },
    delays() { return [...timers.values()].map((t) => t.ms); },
  };
}

// Execute the real `try { await v.start(); ... }` block extracted from
// index.html, with fake viewer/DOM/timers, so the test exercises the
// shipped ordering rather than a copy of it. In index.html `try {` and
// `await v.start();` are on separate lines, so match with `\s*` between
// tokens instead of a literal single-line string.
function buildStartBlock() {
  const startMatch = /try\s*\{\s*await\s+v\s*\.\s*start\s*\(\s*\)\s*;/.exec(html);
  assert.ok(startMatch, 'start block must await v.start()');
  const startIdx = startMatch.index;
  const catchMatch = /catch\s*\(\s*e\s*\)\s*\{\s*log\s*\(\s*'start FAILED:/.exec(html.slice(startIdx));
  assert.ok(catchMatch, 'start block must keep its catch');
  const catchIdx = startIdx + catchMatch.index;
  const snippet = html.slice(startIdx, catchIdx);
  const body = `
    viewer.__harness = { bumpSeq: () => { startSeq++; }, setV: (nv) => { v = nv; } };
    ${snippet}
    catch (e) { throw e; }
    return metricsIv;
  `;
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  return new AsyncFunction(
    'viewer', 'v', 'seq', 'startSeq', 'metricsIv', '$', 'log', 'window', 'setInterval', 'clearInterval',
    body,
  );
}

function invokeStart({ viewer, elements, timers, logs = [], seq = 1, startSeq = 1 }) {
  return buildStartBlock()(
    viewer, viewer, seq, startSeq, null,
    (id) => elements[id],
    (s) => logs.push(s),
    { __q72Fov: { kx: 0.5 } },
    timers.setInterval, timers.clearInterval,
  );
}

function deferredViewer(onSummary) {
  let resolveStart;
  const viewer = {
    running: false,
    mode: 'xr',
    start: () => new Promise((r) => { resolveStart = () => { viewer.running = true; r(); }; }),
    metricsSummary: onSummary,
  };
  return { viewer, resolveStart: () => resolveStart() };
}

test('source wiring: metrics cleared on click, interval only after successful start', () => {
  const onclickIdx = html.indexOf("$('start').onclick");
  const clearIdx = html.indexOf("$('metrics').textContent = '';");
  const syncIdx = html.indexOf('await syncStatus();', onclickIdx);
  assert.ok(onclickIdx !== -1 && clearIdx > onclickIdx && clearIdx < syncIdx,
    'stale metrics text must be cleared synchronously on click, before any await');

  const awaitIdx = html.indexOf('await v.start();');
  const intervals = [...html.matchAll(/setInterval/g)].map((m) => m.index);
  assert.equal(intervals.length, 1, 'exactly one metrics interval');
  assert.ok(intervals[0] > awaitIdx, 'metrics interval must be armed after await v.start()');
  const between = html.slice(awaitIdx, intervals[0]);
  assert.match(between, /v !== viewer/, 'stale-session guard before arming metrics');
  assert.match(between, /seq !== startSeq/, 'per-click sequence guard before arming metrics');
});

test('slow startup >500ms: metrics interval survives and starts after start() resolves', async () => {
  let calls = 0;
  const { viewer, resolveStart } = deferredViewer(() => ({ fps: 60, n: ++calls }));
  const elements = { metrics: { textContent: '' }, start: { disabled: true }, stop: { disabled: false } };
  const timers = fakeTimers();
  const logs = [];
  const run = invokeStart({ viewer, elements, timers, logs });

  // 500ms and 1000ms ticks elapse while syncStatus/start are still pending.
  // The old code armed the interval here and the first tick disarmed it forever.
  timers.tick(2);
  assert.equal(timers.count, 0, 'no interval may be armed before successful start');
  assert.equal(calls, 0);
  assert.equal(elements.metrics.textContent, '');

  resolveStart();
  const iv = await run;
  assert.ok(iv !== null && iv !== undefined, 'interval armed after successful start');
  assert.equal(timers.count, 1);
  assert.deepEqual(timers.delays(), [500]);
  assert.match(logs.join('\n'), /started xr/);

  timers.tick();
  assert.equal(elements.metrics.textContent, JSON.stringify({ fps: 60, n: 1 }));
  timers.tick();
  assert.equal(elements.metrics.textContent, JSON.stringify({ fps: 60, n: 2 }));

  viewer.running = false;
  timers.tick();
  assert.equal(timers.count, 0, 'interval self-clears once viewer stops');
});

test('stale session resolving late does not arm metrics', async () => {
  let calls = 0;
  const { viewer, resolveStart } = deferredViewer(() => ({ fps: 60, n: ++calls }));
  const elements = { metrics: { textContent: '' }, start: { disabled: true }, stop: { disabled: false } };
  const timers = fakeTimers();
  const run = invokeStart({ viewer, elements, timers });

  // A newer click supersedes this session while start() is still pending.
  viewer.__harness.bumpSeq();
  viewer.__harness.setV({ running: true, mode: 'xr', metricsSummary: () => ({}) });

  resolveStart();
  await run;
  assert.equal(timers.count, 0, 'stale session must not arm metrics');
  assert.equal(calls, 0);
  assert.equal(elements.metrics.textContent, '');
});
