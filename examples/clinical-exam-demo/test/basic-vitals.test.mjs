import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
const page = readFileSync(new URL('../public/basic.html', import.meta.url), 'utf8');
test('basic HUD shows only reported readings and clears on reset', () => {
  const body = page.match(/function syncHud\(\) \{([\s\S]*?)  if \(actor !== hudCache.actor\)/)[1];
  const context = vm.createContext({ roomState: {}, hudCache: {}, hudPhase: {}, vitalsEl: {} });
  for (const [phase, reading] of [['vitals', ''], ['summary', ''], ['summary', 'BP 138/86'], ['summary', 'BP 138/86 · HR 92'], ['summary', '']]) {
    context.roomState = { examPhase: phase, chartVitals: reading };
    vm.runInContext(`(function(){${body}})()`, context);
    assert.equal(context.vitalsEl.textContent, reading);
    assert.equal(context.vitalsEl.hidden, !reading);
  }
});
test('monitor reads reported vitals and invalidates cache on reading changes', () => {
  assert.ok(page.includes('chartVitals || "Vitals: Ask Nurse"'));
  assert.ok(page.includes('chartVitals === monChartVitals &&'));
  assert.ok(page.includes('monChartVitals = chartVitals;'));
  assert.ok(!page.includes('BP 138/86'));
});
