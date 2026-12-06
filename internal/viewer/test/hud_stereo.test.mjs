import test from 'node:test';
import assert from 'node:assert/strict';
import { computeHudShiftX } from '../web/q72-viewer.mjs';

function makeViews(ipd, p0 = 1.3) {
  const mL = new Float32Array(16); mL[0] = mL[5] = mL[10] = mL[15] = 1; mL[12] = -ipd / 2;
  const mR = new Float32Array(16); mR[0] = mR[5] = mR[10] = mR[15] = 1; mR[12] = +ipd / 2;
  const proj = new Float32Array(16); proj[0] = p0; proj[5] = p0;
  return [
    { transform: { matrix: mL }, projectionMatrix: proj },
    { transform: { matrix: mR }, projectionMatrix: proj },
  ];
}

test('computeHudShiftX applies nasal convergence (+X left, -X right) at 2.5m depth', () => {
  const views = makeViews(0.064, 1.3);
  const sL = computeHudShiftX(0, views, 2.5);
  const sR = computeHudShiftX(1, views, 2.5);
  assert.ok(sL > 0, `expected left eye positive nasal shift, got ${sL}`);
  assert.ok(sR < 0, `expected right eye negative nasal shift, got ${sR}`);
  assert.ok(Math.abs(sL + sR) < 1e-9, 'symmetric eyes must have equal and opposite shifts');
  assert.ok(Math.abs(sL - (1.3 * 0.032 / 2.5)) < 1e-9);
});

test('computeHudShiftX clamps degenerate IPD=0 to 63mm so HUD never drifts to infinity', () => {
  const views = makeViews(0, 1.25);
  const sL = computeHudShiftX(0, views, 2.5);
  assert.ok(Math.abs(sL - (1.25 * 0.0315 / 2.5)) < 1e-9);
});
