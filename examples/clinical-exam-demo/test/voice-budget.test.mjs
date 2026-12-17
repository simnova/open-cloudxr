// test/voice-budget.test.mjs — Offline pure-helper tests for the opt-in
// --max-response-ms budget in test/quest-voice-e2e.mjs. Zero headset, zero
// browser, zero services: the budget derives only from the observed
// postFixturePlaybackMs value recorded per turn.
// Run: node --test test/voice-budget.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseCli,
  parseMaxResponseMs,
  resolveFixtures,
  summarizeResponseTimes,
} from './quest-voice-e2e.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(path.join(HERE, 'quest-voice-e2e.mjs'), 'utf8');
const sample = fileURLToPath(new URL('../scenarios/bedside-rounds/scenario.json', import.meta.url));
const turns = (...vals) => vals.map((v) => ({ postFixturePlaybackMs: v }));

test('(vb1) --max-response-ms parses as a positive finite integer, scenario only', () => {
  assert.equal(parseMaxResponseMs('2000'), 2000);
  assert.equal(parseMaxResponseMs(2000), 2000);
  assert.equal(parseMaxResponseMs('1'), 1);
  assert.equal(parseCli(['--scenario', 's.json', '--max-response-ms', '2000']).maxResponseMs, 2000);
  assert.equal(parseCli(['--max-response-ms', '2000', '--scenario', 's.json']).maxResponseMs, 2000);
  assert.equal(parseCli(['--scenario', 's.json', '--max-response-ms=2000']).maxResponseMs, 2000);
  // Unset stays unset (null), so default semantics are unchanged.
  assert.equal(parseCli([]).maxResponseMs, null);
  assert.equal(parseCli(['--scenario', 's.json']).maxResponseMs, null);
  assert.equal(resolveFixtures(parseCli(['--scenario', sample, '--max-response-ms', '2000'])).maxResponseMs, 2000);
  assert.equal(resolveFixtures({ pairs: 'smoke', repeat: '', idle: '', long: false }).maxResponseMs, null);
});

test('(vb2) missing or malformed --max-response-ms fails closed', () => {
  assert.throws(() => parseCli(['--scenario', 's.json', '--max-response-ms']), /missing value for --max-response-ms/);
  assert.throws(() => parseCli(['--scenario', 's.json', '--max-response-ms=']), /positive finite integer/);
  for (const bad of ['0', '-1', '2000.5', 'abc', 'Infinity', 'NaN', '2e3', '2000ms', '', ' 2000', '999999999999999999999']) {
    assert.throws(
      () => parseCli(['--scenario', 's.json', '--max-response-ms', bad]),
      /positive finite integer/,
      `accepted malformed budget: ${JSON.stringify(bad)}`,
    );
  }
  for (const bad of [null, undefined, 0, -5, 1.5, NaN, Infinity, '2000.0']) {
    assert.throws(() => parseMaxResponseMs(bad), /positive finite integer/);
  }
  assert.throws(() => summarizeResponseTimes([100], 0), /positive finite integer/);
  assert.throws(() => summarizeResponseTimes([100], 2000.5), /positive finite integer/);
});

test('(vb3) --max-response-ms requires --scenario', () => {
  assert.throws(() => parseCli(['--max-response-ms', '2000']), /--max-response-ms requires --scenario/);
  assert.throws(() => parseCli(['--pairs', 'smoke', '--max-response-ms', '2000']), /requires --scenario/);
  assert.throws(() => parseCli(['--pairs', 'clinical', '--max-response-ms=2000']), /requires --scenario/);
});

test('(vb4) summary derives samples, median, worst, and nearest-rank p95', () => {
  const s = summarizeResponseTimes(turns(500, 1500, 1999, 2000), 2000);
  assert.deepEqual(s, {
    maxResponseMs: 2000,
    total: 4,
    samples: 4,
    missing: 0,
    medianMs: 1749.5,
    worstMs: 2000,
    p95Ms: 2000,
    withinBudgetCount: 3,
    overBudgetCount: 1,
    budgetOk: false,
  });
  // Odd count: median is the middle sample; raw numbers are accepted too.
  const odd = summarizeResponseTimes([1999, 0, 100], 2000);
  assert.equal(odd.medianMs, 100);
  assert.equal(odd.worstMs, 1999);
  assert.equal(odd.p95Ms, 1999);
  assert.equal(odd.budgetOk, true);
  // Nearest-rank p95 over 20 repeated samples: ceil(0.95*20) = 19th smallest.
  const twenty = summarizeResponseTimes(
    turns(...Array.from({ length: 20 }, (_, i) => 20 - i)),
  );
  assert.equal(twenty.samples, 20);
  assert.equal(twenty.medianMs, 10.5);
  assert.equal(twenty.worstMs, 20);
  assert.equal(twenty.p95Ms, 19);
  // No budget set: budget fields stay null (diagnostic only).
  assert.equal(twenty.maxResponseMs, null);
  assert.equal(twenty.withinBudgetCount, null);
  assert.equal(twenty.overBudgetCount, null);
  assert.equal(twenty.budgetOk, null);
});

test('(vb5) cutoff is exclusive: >= budget fails, < budget passes', () => {
  assert.equal(summarizeResponseTimes(turns(1999), 2000).budgetOk, true);
  assert.equal(summarizeResponseTimes(turns(2000), 2000).budgetOk, false);
  assert.equal(summarizeResponseTimes(turns(2000), 2000).withinBudgetCount, 0);
  assert.equal(summarizeResponseTimes(turns(2000), 2001).budgetOk, true);
  const zero = summarizeResponseTimes(turns(0), 2000);
  assert.equal(zero.samples, 1);
  assert.equal(zero.budgetOk, true);
});

test('(vb6) missing, non-finite, negative, and non-number samples fail the budget', () => {
  const rows = [
    ...turns(100, null, undefined),
    {},
    { postFixturePlaybackMs: NaN },
    { postFixturePlaybackMs: Infinity },
    { postFixturePlaybackMs: -1 },
    { postFixturePlaybackMs: '100' },
    NaN,
    -5,
    '200',
  ];
  const s = summarizeResponseTimes(rows, 2000);
  assert.equal(s.total, 11);
  assert.equal(s.samples, 1);
  assert.equal(s.missing, 10);
  assert.equal(s.medianMs, 100);
  assert.equal(s.worstMs, 100);
  assert.equal(s.p95Ms, 100);
  assert.equal(s.withinBudgetCount, 1);
  assert.equal(s.overBudgetCount, 0);
  // One within-budget sample cannot mask the missing/invalid ones.
  assert.equal(s.budgetOk, false);
  // Without a budget the same rows are diagnostic only (no failure).
  const diagnostic = summarizeResponseTimes(rows);
  assert.equal(diagnostic.budgetOk, null);
  assert.equal(diagnostic.withinBudgetCount, null);
  assert.equal(diagnostic.missing, 10);
});

test('(vb7) empty input has null stats and cannot pass a set budget', () => {
  assert.deepEqual(summarizeResponseTimes([], 2000), {
    maxResponseMs: 2000,
    total: 0,
    samples: 0,
    missing: 0,
    medianMs: null,
    worstMs: null,
    p95Ms: null,
    withinBudgetCount: 0,
    overBudgetCount: 0,
    budgetOk: false,
  });
  assert.equal(summarizeResponseTimes([]).budgetOk, null);
  assert.equal(summarizeResponseTimes(null, 2000).budgetOk, false);
  assert.equal(summarizeResponseTimes(undefined).total, 0);
});

test('(vb8) runner wires responseSummary from turns and gates the assert on opt-in', () => {
  assert.ok(SRC.includes('--max-response-ms'), 'missing --max-response-ms flag');
  assert.ok(SRC.includes('evidence.responseSummary = summarizeResponseTimes(evidence.turns, maxResponseMs)'),
    'evidence summary must derive from every recorded turn');
  assert.ok(/if \(maxResponseMs != null\) \{\s*evidence\.asserts\.responseBudget/.test(SRC),
    'responseBudget assert must exist only when the operator sets a budget');
  assert.ok(SRC.includes('maxResponseMs,'), 'evidence must record the budget');
});
