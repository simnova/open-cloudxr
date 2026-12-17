// Offline tests for cameraOffset (mac-clock.mjs): fake CDP pages + fake Node clock, no I/O.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cameraOffset} from './mac-clock.mjs';

function setup({
  hostDelays = [10, 4, 12, 8], questDelays = [20, 6, 9, 30],
  hostBase = 20000, questBase = 5000, hostValue, questValue,
} = {}) {
  let t = 0; const calls = [];
  const page = (name, expr, delays, base, value) => {
    let i = 0;
    return {async evalJS(e) {
      assert.equal(e, expr); calls.push(name);
      const d = delays[i] ?? delays.at(-1); t += d / 2;
      const v = value ? value(i, t) : base + t; i++; t += d / 2; return v;
    }};
  };
  const host = page('host', 'performance.now()', hostDelays, hostBase, hostValue);
  const quest = page('quest', 'window.__vpMovie.time()', questDelays, questBase, questValue);
  return {host, quest, calls, now: () => t};
}

test('lowest-RTT midpoints align Quest movie time to Mac time since first render', async () => {
  const s = setup();
  // host=20000+t, quest movie=5000+t, firstRenderMs=19000 => offset -4000 at any instant.
  assert.deepEqual(await cameraOffset(s.host, s.quest, 19000, s.now),
    {offsetMs: -4000, uncertaintyMs: 6}); // min RTTs 4 and 6: (4+6)/2+1
  assert.deepEqual(s.calls, [...Array(4).fill('host'), ...Array(4).fill('quest')]);
  const s2 = setup();
  assert.deepEqual(await cameraOffset(s2.host, s2.quest, 0, {now: s2.now}),
    {offsetMs: 15000, uncertaintyMs: 6});
});

test('rejects nonfinite or negative clocks', async () => {
  const s = setup();
  for (const bad of [-1, NaN, Infinity])
    await assert.rejects(cameraOffset(s.host, s.quest, bad, s.now), /Invalid firstRenderMs/);
  for (const opts of [{hostValue: () => NaN}, {hostValue: () => -1}, {hostValue: () => Infinity},
      {questValue: () => -1}, {hostDelays: [-2, 2, 2, 2]}]) {
    const bad = setup(opts);
    await assert.rejects(cameraOffset(bad.host, bad.quest, 0, bad.now), /Invalid clock sample/);
  }
  await assert.rejects(cameraOffset(s.host, s.quest, 0, () => NaN), /Invalid clock sample/);
  await assert.rejects(cameraOffset(s.host, s.quest, 0, {}), /Invalid Node clock/);
  await assert.rejects(cameraOffset({}, s.quest, 0, s.now), /Invalid CDP page/);
});
