// test/camera-only.test.mjs — offline tests for the camera-only surface
// in quest-movie.mjs. Runs the real CAMERA_ONLY_SCRIPT in a vm against a
// fake CDP client and a minimal host (state.defaultViews only): no GL,
// no canvas/document, no MediaRecorder and no instrumentHost capture
// hook are provided, so passing proves none of them are needed. The
// clock/pan code is the shared CLOCK_PAN_SCRIPT also embedded in the
// Quest recorder, so panMovie and clock metrics work unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  CAMERA_ONLY_SCRIPT,
  CLOCK_PAN_SCRIPT,
  START_SCRIPT,
  panMovie,
  startCameraOnly,
} from './quest-movie.mjs';

// Minimal fake page: performance.now is a controllable virtual clock;
// setTimeout advances it by the requested delay (pan polls every 15ms),
// then delegates to the real timer so async pans progress and finish.
function setupCameraPage({ withHost = true } = {}) {
  let now = 5000;
  const defaultViews = new Array(22).fill(0);
  // Identity gaze in both eye slots (indices 3..6 and 14..17).
  defaultViews[6] = 1;
  defaultViews[17] = 1;
  const sandbox = {
    console,
    performance: { now: () => now },
    setTimeout: (cb, ms) => {
      now += ms;
      return setTimeout(cb, ms);
    },
    clearTimeout: (id) => clearTimeout(id),
    // Deliberately no document, MediaRecorder, canvas or GL: the
    // camera-only script must not touch any of them.
  };
  sandbox.window = sandbox;
  if (withHost) {
    // No captureSnapshot: instrumentHost was never applied.
    sandbox.__iwerHost = { state: { defaultViews } };
  }
  const context = vm.createContext(sandbox);
  let seenExpr = null;
  const cdp = {
    evalJS: async (expr) => {
      seenExpr = expr;
      return vm.runInContext(expr, context);
    },
  };
  return {
    sandbox,
    context,
    cdp,
    defaultViews,
    seenExpr: () => seenExpr,
    now: () => now,
    advance: (ms) => { now += ms; },
  };
}

const eventsOf = (movie) => [...movie.events].map((e) => [...e]);
const slot = (views, offset) => views.slice(offset, offset + 4);

test('startCameraOnly installs clock/pan with no GL/canvas/media prerequisites', async () => {
  const page = setupCameraPage();
  assert.equal(typeof page.sandbox.document, 'undefined');
  assert.equal(typeof page.sandbox.MediaRecorder, 'undefined');
  assert.equal(typeof page.sandbox.__iwerHost.captureSnapshot, 'undefined');

  assert.equal(await startCameraOnly(page.cdp), true);
  assert.equal(page.seenExpr(), CAMERA_ONLY_SCRIPT);

  const movie = page.sandbox.__vpMovie;
  assert.equal(movie.mode, 'camera-only');
  assert.equal(typeof movie.time, 'function');
  assert.equal(typeof movie.mark, 'function');
  assert.equal(typeof movie.pan, 'function');
  assert.equal(movie.panning, false);
  assert.equal(movie.t0, 5000); // starts at now
  assert.equal(movie.time(), 0);
  assert.deepEqual(eventsOf(movie), []);
  // No recording surface was installed.
  assert.equal(movie.rec, undefined);
  assert.equal(movie.canvas, undefined);
  assert.equal(movie.stream, undefined);
  assert.equal(movie.blob, undefined);
});

test('camera-only script contains no recording machinery and shares the pan/clock code verbatim', () => {
  assert.ok(START_SCRIPT.includes(CLOCK_PAN_SCRIPT), 'Quest recorder embeds the shared script');
  assert.ok(CAMERA_ONLY_SCRIPT.includes(CLOCK_PAN_SCRIPT), 'camera-only embeds the shared script');
  assert.ok(START_SCRIPT.includes('attachClockAndPan(movie, host);'));
  assert.ok(CAMERA_ONLY_SCRIPT.includes('attachClockAndPan(movie,'));
  for (const token of [
    'MediaRecorder', 'captureStream', 'captureSnapshot', 'createElement',
    'getContext', 'getElementById', 'blitFramebuffer', 'drawArrays',
    'createShader', 'readPixels', '__vpMicStream', '__vpPlayNodes',
  ]) {
    assert.ok(!CAMERA_ONLY_SCRIPT.includes(token), 'camera-only script must not reference ' + token);
  }
});

test('clock starts at now and mark records timed events for metrics', async () => {
  const page = setupCameraPage();
  await startCameraOnly(page.cdp);
  const movie = page.sandbox.__vpMovie;
  assert.equal(movie.time(), 0);

  page.advance(250);
  assert.equal(movie.time(), 250);
  movie.mark('patient');
  page.advance(125);
  movie.mark(42); // String(name) conversion, as in the Quest recorder
  assert.equal(movie.time(), 375);
  assert.deepEqual(eventsOf(movie), [['patient', 250], ['42', 375]]);
});

test('panMovie drives the gaze through the shared pan (instant pan, both eyes, label event)', async () => {
  const page = setupCameraPage();
  await startCameraOnly(page.cdp);
  const movie = page.sandbox.__vpMovie;
  page.advance(100);

  assert.equal(await panMovie(page.cdp, [0, 2, 0, 0], 'patient', 0), true);
  // Target normalized; written to both eye slots.
  assert.deepEqual(slot(page.defaultViews, 3), [0, 1, 0, 0]);
  assert.deepEqual(slot(page.defaultViews, 14), [0, 1, 0, 0]);
  assert.equal(movie.panning, false);
  assert.deepEqual(eventsOf(movie), [['patient', 100]]);
});

test('panMovie with no label records no event but still pans', async () => {
  const page = setupCameraPage();
  await startCameraOnly(page.cdp);
  assert.equal(await panMovie(page.cdp, [1, 0, 0, 0], null, 0), true);
  assert.deepEqual(slot(page.defaultViews, 3), [1, 0, 0, 0]);
  assert.deepEqual(eventsOf(page.sandbox.__vpMovie), []);
});

test('shared pan completes a timed pan and flips the target for the shortest arc', async () => {
  const page = setupCameraPage();
  await startCameraOnly(page.cdp);
  const movie = page.sandbox.__vpMovie;
  // Opposite hemisphere of identity: shortest-arc flip lands back on
  // identity instead of spinning the long way round.
  assert.equal(await panMovie(page.cdp, [0, 0, 0, -1], 'monitor', 30), true);
  assert.deepEqual(slot(page.defaultViews, 3), [0, 0, 0, 1]);
  assert.deepEqual(slot(page.defaultViews, 14), [0, 0, 0, 1]);
  assert.equal(movie.panning, false);
  assert.deepEqual(eventsOf(movie), [['monitor', 0]]);

  // Timed pan to a new target ends on the normalized target.
  assert.equal(await panMovie(page.cdp, [0, 0, 3, 4], 'nurse', 30), true);
  const nurseSlot = slot(page.defaultViews, 3);
  const want = [0, 0, 0.6, 0.8];
  assert.ok(
    nurseSlot.every((v, i) => Math.abs(v - want[i]) < 1e-12),
    'expected ~' + want + ', got ' + nurseSlot,
  );
  assert.equal(movie.events.at(-1)[0], 'nurse');
});

test('shared pan rejects a concurrent pan and a zero target', async () => {
  const page = setupCameraPage();
  await startCameraOnly(page.cdp);
  const movie = page.sandbox.__vpMovie;

  const first = movie.pan([0, 1, 0, 0], 'first', 45);
  assert.equal(movie.panning, true);
  await assert.rejects(movie.pan([1, 0, 0, 0], 'second', 0), /already in progress/);
  assert.equal(await first, true);
  assert.equal(movie.panning, false);

  await assert.rejects(movie.pan([0, 0, 0, 0], 'zero', 0), /quaternion is zero/);
  // panMovie validates host-side before anything reaches the page.
  await assert.rejects(panMovie(page.cdp, [0, 0, 0, 0], 'zero', 0), /nonzero quaternion/);
  await assert.rejects(panMovie(page.cdp, [0, 1, 0], 'bad', 0), /4 finite numbers/);
});

test('startCameraOnly succeeds before any host exists and pans once the host appears', async () => {
  const page = setupCameraPage({ withHost: false });
  assert.equal(await startCameraOnly(page.cdp), true);
  const movie = page.sandbox.__vpMovie;
  page.advance(50);
  movie.mark('early');
  await assert.rejects(movie.pan([0, 1, 0, 0], 'no-host', 0), /not readable/);

  // Viewer starts later, still without instrumentHost/captureSnapshot.
  page.sandbox.__iwerHost = { state: { defaultViews: page.defaultViews } };
  assert.equal(await panMovie(page.cdp, [0, 1, 0, 0], 'patient', 0), true);
  assert.deepEqual(slot(page.defaultViews, 3), [0, 1, 0, 0]);
  assert.deepEqual(eventsOf(movie), [['early', 50], ['patient', 50]]);
});

test('startCameraOnly fails closed on a bad client, a non-true start and a double start', async () => {
  await assert.rejects(startCameraOnly(null), /evalJS/);
  await assert.rejects(startCameraOnly({}), /evalJS/);
  await assert.rejects(
    startCameraOnly({ evalJS: async () => false }),
    /did not start/,
  );

  const page = setupCameraPage();
  await startCameraOnly(page.cdp);
  await assert.rejects(startCameraOnly(page.cdp), /already started/);
});

test('scripted camera rotates both eyes around a fixed 1.6 m midpoint', async () => {
  const page = setupCameraPage();
  await startCameraOnly(page.cdp);
  await panMovie(page.cdp, [0,1,0,1], 'quarter turn', 0);
  const dv = page.defaultViews;
  assert.ok(Math.abs(dv[0]) < 1e-6 && Math.abs(dv[11]) < 1e-6);
  assert.ok(Math.abs(dv[2] - .0315) < 1e-6 && Math.abs(dv[13] + .0315) < 1e-6);
  assert.ok(Math.abs((dv[1]+dv[12])/2 - 1.6) < 1e-6);
});
