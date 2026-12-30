// layer-scale.test.mjs — optional ?layerScale= projection resolution.
// Pure validation + candidate ordering (no DOM/WebXR/WebTransport).
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LAYER_SCALE_DEFAULT,
  LAYER_SCALE_MIN,
  LAYER_SCALE_MAX,
  parseLayerScale,
  resolveLayerScale,
  resolveSharpen,
  layerScaleCandidates,
} from '../web/q72-viewer.mjs';

test('bounds: default 1.10 inside [1.0, 1.35]', () => {
  assert.equal(LAYER_SCALE_DEFAULT, 1.10);
  assert.equal(LAYER_SCALE_MIN, 1.0);
  assert.equal(LAYER_SCALE_MAX, 1.35);
});

test('parseLayerScale: accepts 1.22 / 1.30 as number or string', () => {
  assert.equal(parseLayerScale(1.22), 1.22);
  assert.equal(parseLayerScale(1.30), 1.3);
  assert.equal(parseLayerScale('1.22'), 1.22);
  assert.equal(parseLayerScale(' 1.30 '), 1.3);
  assert.equal(parseLayerScale(1.0), 1.0);
  assert.equal(parseLayerScale(1.35), 1.35);
});

test('parseLayerScale: rejects out-of-range and non-numeric', () => {
  assert.equal(parseLayerScale(0.99), null);
  assert.equal(parseLayerScale(1.36), null);
  assert.equal(parseLayerScale('0.5'), null);
  assert.equal(parseLayerScale('2'), null);
  assert.equal(parseLayerScale('sharp'), null);
  assert.equal(parseLayerScale(''), null);
  assert.equal(parseLayerScale(null), null);
  assert.equal(parseLayerScale(undefined), null);
  assert.equal(parseLayerScale(NaN), null);
  assert.equal(parseLayerScale(Infinity), null);
});

test('resolveLayerScale: default 1.10 unchanged when absent/invalid', () => {
  assert.equal(resolveLayerScale({}, ''), 1.10);
  assert.equal(resolveLayerScale({}, '?layerScale=9'), 1.10);
  assert.equal(resolveLayerScale({}, '?layerScale=abc'), 1.10);
  assert.equal(resolveLayerScale({ layerScale: 99 }, '?layerScale=1.22'), 1.10);
});

test('resolveLayerScale: URL param supplies 1.22 / 1.30', () => {
  assert.equal(resolveLayerScale({}, '?layerScale=1.22'), 1.22);
  assert.equal(resolveLayerScale({}, '?layerScale=1.30'), 1.3);
  assert.equal(resolveLayerScale({}, '?a=1&layerScale=1.22'), 1.22);
});

test('resolveLayerScale: opts override wins over URL', () => {
  assert.equal(resolveLayerScale({ layerScale: 1.30 }, '?layerScale=1.22'), 1.30);
  assert.equal(resolveLayerScale({ layerScale: '1.22' }, '?layerScale=1.30'), 1.22);
});

test('layerScaleCandidates: requested first, then 1.10, native, 1.0', () => {
  assert.deepEqual(layerScaleCandidates(1.22, 1.0), [1.22, 1.10, 1.0]);
  assert.deepEqual(layerScaleCandidates(1.30, 1.0), [1.3, 1.10, 1.0]);
  assert.deepEqual(layerScaleCandidates(1.22, 1.25), [1.22, 1.10, 1.25, 1.0]);
});

test('layerScaleCandidates: default request keeps historical order, no duplicates', () => {
  assert.deepEqual(layerScaleCandidates(1.10, 1.0), [1.10, 1.0]);
  assert.deepEqual(layerScaleCandidates(1.10, 1.10), [1.10, 1.0]);
  assert.deepEqual(layerScaleCandidates(1.10, 1.25), [1.10, 1.25, 1.0]);
  assert.deepEqual(layerScaleCandidates(1.30, 1.30), [1.3, 1.10, 1.0]);
  assert.deepEqual(layerScaleCandidates(1.10, 1.0), [1.10, 1.0]);
});

test('layerScaleCandidates: invalid request falls back to default first', () => {
  assert.deepEqual(layerScaleCandidates('sharp', 1.0), [1.10, 1.0]);
  assert.deepEqual(layerScaleCandidates(9, 1.25), [1.10, 1.25, 1.0]);
  assert.deepEqual(layerScaleCandidates(undefined, NaN), [1.10, 1.0]);
});

test('browser scenes default to the largest layer and full sharpening', () => {
  assert.equal(resolveLayerScale({ browserScene: true }, ''), 1.35);
  assert.equal(resolveSharpen({ browserScene: true }, ''), 0.2);
  assert.equal(resolveSharpen({}, ''), 0);
});

test('the viewer link overrides both, and sharpening stays in range', () => {
  assert.equal(resolveLayerScale({ browserScene: true }, '?layerScale=1.1'), 1.1);
  assert.equal(resolveSharpen({ browserScene: true }, '?sharpen=0'), 0);
  assert.equal(resolveSharpen({}, '?sharpen=0.1'), 0.1);
  assert.equal(resolveSharpen({}, '?sharpen=5'), 0.2);
  assert.equal(resolveSharpen({}, '?sharpen=abc'), 0);
  assert.equal(resolveSharpen({ sharpen: 0.15 }, '?sharpen=0'), 0.15);
});
