// draw-tracked-pair.test.mjs — what one XR frame sends to the GPU, through the
// real drawTrackedPair with a recording GL: call order for each kind of frame,
// and that every queued VideoFrame is closed exactly once. Queue timing rules
// are in paired-cadence.test.mjs, per-eye GL state in quest-submit.test.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Q72Viewer } from '../web/q72-viewer.mjs';

const NOW = 10_000;
const IDENTITY_H = [1, 0, 0, 0, 1, 0, 0, 0, 1];

const pose = (yaw = 0) => {
  const m = new Float32Array(16);
  m[0] = m[10] = Math.cos(yaw);
  m[2] = -Math.sin(yaw);
  m[8] = Math.sin(yaw);
  m[5] = m[15] = 1;
  return m;
};
const PROJ = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, 0, 0, -0.1, 0]);
const BEHIND = Math.PI; // the captured picture is out of view

/** Records every GL call as [name, ...args]. `fail(name, args)` makes a call throw. */
function recordingGl(calls, fail) {
  return new Proxy(
    {},
    {
      get(_, key) {
        if (key === 'NO_ERROR') return 0;
        if (/^[A-Z0-9_]+$/.test(key)) return key;
        return (...args) => {
          calls.push([key, ...args]);
          if (fail(key, args)) throw new Error(`lost ${key}`);
          if (key === 'checkFramebufferStatus') return 'FRAMEBUFFER_COMPLETE';
          return key === 'getError' ? 0 : undefined;
        };
      },
    },
  );
}

function makeViewer(t, { hud = false } = {}) {
  let now = NOW;
  t.mock.method(performance, 'now', () => now);
  const calls = [];
  const viewer = new Q72Viewer({
    url: 'https://127.0.0.1:4433/q72b',
    certHashHex: '00'.repeat(32),
    audioEngine: { start: async () => {}, stop: async () => {}, summary: () => null },
  });
  const rig = { viewer, calls, fail: () => false, advance: (ms) => (now += ms) };
  Object.assign(viewer, {
    gl: recordingGl(calls, (name, args) => rig.fail(name, args)),
    glReady: true,
    xrBinding: { getViewSubImage: (_layer, view) => view.sub },
    projLayer: {},
    xrFBO: 'xrFBO',
    rprog: 'warpProgram',
    rvao: 'warpVAO',
    rloc: { t: 'uTex', H: 'uH', p: 0, uFlipY: 'uFlipY' },
    rtexRing: Array.from({ length: 7 }, (_, slot) => [`tex${slot}L`, `tex${slot}R`]),
    locomotor: null,
    enableHud: hud,
    hudDirty: false,
    hudProg: 'hudProgram',
    hudTex: 'hudTex',
    hudCanvas: 'hudCanvas',
    hudQuad: 'hudQuad',
    hudLoc: { p: 1, uHud: 'uHud', uRect: 'uRect', uShiftX: 'uShiftX' },
    _glCheckedDraws: 1, // the first-draw check has its own test
  });
  viewer.rtex = viewer.rtexRing[0];
  return rig;
}

const viewsAt = (yaw = 0) =>
  [0, 1].map((eye) => ({
    projectionMatrix: PROJ,
    transform: { matrix: pose(yaw) },
    sub: { colorTexture: 'swapchain', viewport: { x: eye * 100, y: 0, width: 100, height: 100 } },
  }));

const preUploaded = (poseSeq, slot, over = {}) => ({
  preUploadedSlot: slot,
  poseSeq,
  epoch: 7,
  sampleMs: NOW - 40,
  queuedAtMs: NOW - 5,
  capC2W_L: pose(),
  capProj_L: PROJ,
  capC2W_R: pose(),
  capProj_R: PROJ,
  ...over,
});

/** A pair of VideoFrames that counts how often each one is closed. */
function videoPair(poseSeq, { sampleMs = NOW - 40, closeThrows = false } = {}) {
  const frame = (eye) => ({
    name: `frame${poseSeq}${eye}`,
    closes: 0,
    displayWidth: 64,
    displayHeight: 64,
    _sampleMs: sampleMs,
    _capC2W: pose(),
    _capProj: PROJ,
    close() {
      this.closes++;
      if (closeThrows) throw new Error('already closed');
    },
  });
  return { L: frame('L'), R: frame('R'), poseSeq, epoch: 7, sampleMs, queuedAtMs: NOW - 5 };
}
const closes = (...pairs) => pairs.flatMap((pair) => [pair.L.closes, pair.R.closes]);

/** The calls that decide what is on screen, in order, as short text. */
function outline(calls) {
  const show = {
    bindFramebuffer: (_t, fbo) => `target ${fbo}`,
    framebufferTexture2D: (_f, _a, _t, tex) => `attach ${tex}`,
    useProgram: (program) => `use ${program}`,
    bindVertexArray: (vao) => `vao ${vao}`,
    bindTexture: (_t, tex) => `texture ${tex}`,
    texImage2D: (...args) => `upload ${args.at(-1).name ?? args.at(-1)}`,
    texSubImage2D: (...args) => `update ${args.at(-1).name ?? args.at(-1)}`,
    viewport: (x) => `viewport ${x}`,
    scissor: (x) => `scissor ${x}`,
    enable: (cap) => `enable ${cap}`,
    disable: (cap) => `disable ${cap}`,
    drawArrays: (_mode, _first, count) => `draw ${count}`,
    clear: () => 'clear',
  };
  return calls.filter(([name]) => show[name]).map(([name, ...args]) => show[name](...args));
}
const warpBothEyes = (left, right) => [
  'target xrFBO',
  'attach swapchain',
  'viewport 0',
  'disable DEPTH_TEST',
  'use warpProgram',
  'vao warpVAO',
  `texture ${left}`,
  'draw 3',
  'viewport 100',
  `texture ${right}`,
  'draw 3',
];
const hudFor = (x) => [
  `scissor ${x}`,
  `viewport ${x}`,
  'use hudProgram',
  'texture hudTex',
  'enable BLEND',
  'draw 6',
  'disable BLEND',
];
const hudBothEyes = [
  'vao null',
  'enable SCISSOR_TEST',
  ...hudFor(0),
  ...hudFor(100),
  'disable SCISSOR_TEST',
  'vao null',
];
const clearEye = (x) => [
  'target xrFBO',
  'attach swapchain',
  `viewport ${x}`,
  'enable SCISSOR_TEST',
  `scissor ${x}`,
  'clear',
  'disable SCISSOR_TEST',
];
const homographies = (calls) =>
  calls.filter(([name]) => name === 'uniformMatrix3fv').map(([, , , H]) => [...H]);

test('a pre-uploaded pair flips to its slot and draws both eyes, then both HUDs, with no upload', (t) => {
  const { viewer, calls } = makeViewer(t, { hud: true });
  viewer.pairQueue = [preUploaded(100, 3)];
  viewer.drawTrackedPair(viewsAt());
  assert.equal(viewer.drawErrorFirst ?? null, null);
  assert.deepEqual(outline(calls), [...warpBothEyes('tex3L', 'tex3R'), ...hudBothEyes]);
  assert.equal(viewer.submittedPairs, 1);
  assert.equal(viewer.cachedPair.poseSeq, 100);
  assert.equal(viewer.lastFreshAt, NOW);
});

test('a pair of VideoFrames uploads both eyes, then the changed HUD, before anything is drawn', (t) => {
  const { viewer, calls } = makeViewer(t, { hud: true });
  viewer.hudDirty = true;
  const pair = videoPair(100);
  viewer.pairQueue = [pair];
  viewer.drawTrackedPair(viewsAt());
  assert.deepEqual(outline(calls), [
    'texture tex0L',
    'upload frame100L',
    'texture tex0R',
    'upload frame100R',
    'texture hudTex',
    'update hudCanvas',
    ...warpBothEyes('tex0L', 'tex0R'),
    ...hudBothEyes,
  ]);
  assert.deepEqual(closes(pair), [1, 1]);
  assert.deepEqual([...viewer.eyePresentedPoseSeq], [100, 100]);
  assert.equal(viewer.cachedPair.capC2W_L, pair.L._capC2W);
  assert.equal(viewer.cachedPair.capC2W_R, pair.R._capC2W);
});

test('with nothing new, the last pair is warped to the current view and not counted as fresh', (t) => {
  const { viewer, calls } = makeViewer(t);
  viewer.pairQueue = [preUploaded(100, 3)];
  viewer.drawTrackedPair(viewsAt());
  const [still] = homographies(calls);
  calls.length = 0;
  viewer.drawTrackedPair(viewsAt(0.05));
  assert.deepEqual(outline(calls), warpBothEyes('tex3L', 'tex3R'));
  assert.notDeepEqual(homographies(calls)[0], still, 'the repeat follows the head');
  assert.equal(viewer.submittedPairs, 1);
  assert.equal(viewer.reprojectDraws, 2);
});

test('the world pose, when given, decides the warp instead of the view pose', (t) => {
  const { viewer, calls } = makeViewer(t);
  viewer.pairQueue = [preUploaded(100, 3)];
  viewer.drawTrackedPair(viewsAt(), [pose(0.05), pose(0.05)]);
  viewer.drawTrackedPair(viewsAt(0.05));
  const [freshL, freshR, repeatL, repeatR] = homographies(calls);
  assert.deepEqual([freshL, freshR], [repeatL, repeatR]);
});

test('before the first pair both eyes are cleared, and nothing is drawn until GL is ready', (t) => {
  const { viewer, calls } = makeViewer(t);
  viewer.glReady = false;
  viewer.drawTrackedPair(viewsAt());
  assert.deepEqual(calls, []);
  viewer.glReady = true;
  viewer.drawTrackedPair(viewsAt());
  assert.deepEqual(outline(calls), [...clearEye(0), ...clearEye(100)]);
  assert.equal(viewer.reprojectDraws, 0);
});

test('a cached pair that is out of view is replaced by the loading state, and kept', (t) => {
  const { viewer, calls } = makeViewer(t);
  viewer.pairQueue = [preUploaded(100, 3)];
  viewer.drawTrackedPair(viewsAt());
  calls.length = 0;
  viewer.drawTrackedPair(viewsAt(BEHIND));
  assert.deepEqual(outline(calls), [...clearEye(0), ...clearEye(100)]);
  assert.equal(viewer.outOfRange, 1);
  assert.equal(viewer.reprojectDraws, 1);
  calls.length = 0;
  viewer.drawTrackedPair(viewsAt());
  assert.deepEqual(outline(calls), warpBothEyes('tex3L', 'tex3R'));
});

test('a fresh pair that is out of view is still shown, unwarped', (t) => {
  for (const pair of [preUploaded(100, 3), videoPair(100)]) {
    const { viewer, calls } = makeViewer(t);
    viewer.pairQueue = [pair];
    viewer.drawTrackedPair(viewsAt(BEHIND));
    assert.deepEqual(homographies(calls), [IDENTITY_H, IDENTITY_H]);
    assert.equal(viewer.outOfRange, 2);
    assert.equal(viewer.cachedPair.poseSeq, 100);
  }
});

test('when the second upload throws, both frames close once and the old pair stays', (t) => {
  const rig = makeViewer(t);
  const { viewer, calls } = rig;
  viewer.pairQueue = [preUploaded(100, 0)];
  viewer.drawTrackedPair(viewsAt());
  const pair = videoPair(101);
  viewer.pairQueue = [pair];
  calls.length = 0;
  rig.fail = (_name, args) => args.at(-1) === pair.R;
  viewer.drawTrackedPair(viewsAt());
  assert.deepEqual(closes(pair), [1, 1]);
  assert.equal(calls.filter(([name]) => name === 'drawArrays').length, 0);
  assert.equal(viewer.drawErrors, 1);
  assert.match(viewer.drawErrorFirst, /eye1: lost/);
  assert.equal(viewer.submittedPairs, 1);
  assert.equal(viewer.cachedPair.poseSeq, 100);

  rig.fail = () => false;
  viewer.drawTrackedPair(viewsAt());
  assert.deepEqual(closes(pair), [1, 1], 'the failed pair is not touched again');
  assert.equal(viewer.reprojectDraws, 2);
});

test('when a draw throws after the uploads, both frames still close once', (t) => {
  const rig = makeViewer(t);
  const pair = videoPair(100);
  rig.viewer.pairQueue = [pair];
  rig.fail = (name) => name === 'drawArrays';
  rig.viewer.drawTrackedPair(viewsAt());
  assert.deepEqual(closes(pair), [1, 1]);
  assert.equal(rig.viewer.cachedPair, null);
  assert.equal(rig.viewer.drawErrors, 1);
});

test('a left frame whose close throws does not leak the right one or count as a draw error', (t) => {
  const { viewer } = makeViewer(t);
  const pair = videoPair(100, { closeThrows: true });
  viewer.pairQueue = [pair];
  viewer.drawTrackedPair(viewsAt());
  assert.deepEqual(closes(pair), [1, 1]);
  assert.equal(viewer.drawErrors, 0);
  assert.equal(viewer.submittedPairs, 1);
});

test('old queued pairs are closed unseen and the newest is drawn', (t) => {
  const { viewer } = makeViewer(t);
  const pairs = [130, 110, 90].map((age, i) => videoPair(100 + i, { sampleMs: NOW - age }));
  viewer.pairQueue = [...pairs];
  viewer.drawTrackedPair(viewsAt());
  assert.deepEqual(closes(...pairs), [1, 1, 1, 1, 1, 1]);
  assert.equal(viewer.queueAgeShedDrops, 2);
  assert.equal(viewer.submittedPairs, 1);
  assert.equal(viewer.eyePresentedPoseSeq[0], 102);
});

test('two young pairs are shown one per refresh', (t) => {
  const { viewer } = makeViewer(t);
  const pairs = [videoPair(100), videoPair(101)];
  viewer.pairQueue = [...pairs];
  viewer.drawTrackedPair(viewsAt());
  assert.equal(viewer.eyePresentedPoseSeq[0], 100);
  assert.deepEqual(closes(...pairs), [1, 1, 0, 0]);
  assert.equal(viewer.queueAgeShedDrops, 0);
});

test('a second copy of the shown pair is closed and the cached one is drawn', (t) => {
  const { viewer, calls } = makeViewer(t);
  viewer.pairQueue = [videoPair(100)];
  viewer.drawTrackedPair(viewsAt());
  const copy = videoPair(100);
  viewer.pairQueue = [copy];
  calls.length = 0;
  viewer.drawTrackedPair(viewsAt());
  assert.deepEqual(closes(copy), [1, 1]);
  assert.deepEqual(outline(calls), warpBothEyes('tex0L', 'tex0R'));
  assert.equal(viewer.submittedPairs, 1);
});

test('a queue that never drains loses its extra depth, oldest first', (t) => {
  const rig = makeViewer(t);
  const { viewer } = rig;
  // Two pairs are always ready, one more than the display needs.
  let seq = 100;
  const refill = () => {
    while (viewer.pairQueue.length < 2) {
      seq++;
      const at = performance.now();
      viewer.pairQueue.push(preUploaded(seq, seq % 7, { sampleMs: at - 20, queuedAtMs: at - 1 }));
    }
  };
  for (let frame = 0; frame < 40; frame++) {
    refill();
    viewer.drawTrackedPair(viewsAt());
    assert.equal(viewer.standingQueueDrops, 0);
    rig.advance(12);
  }
  for (let frame = 0; frame < 5; frame++) {
    refill();
    viewer.drawTrackedPair(viewsAt());
    rig.advance(12);
  }
  assert.equal(viewer.standingQueueDrops, 1);
  assert.equal(viewer.drawErrors, 0);
});

test('ahead of a known gap a waiting pair is held and the cached one drawn, until its turn', (t) => {
  const rig = makeViewer(t);
  const { viewer, calls } = rig;
  viewer.pairQueue = [preUploaded(100, 3)];
  viewer.drawTrackedPair(viewsAt());
  viewer.deliveryPhase.until = () => 60;
  rig.advance(11);
  const next = preUploaded(101, 4);
  viewer.pairQueue = [next];
  calls.length = 0;
  viewer.drawTrackedPair(viewsAt());
  assert.deepEqual(outline(calls), warpBothEyes('tex3L', 'tex3R'));
  assert.deepEqual(viewer.pairQueue, [next]);
  assert.equal(next.held, true);
  assert.equal(viewer.pacedRepeats, 1);

  rig.advance(26); // past the 36 ms limit on holding
  calls.length = 0;
  viewer.drawTrackedPair(viewsAt());
  assert.deepEqual(outline(calls), warpBothEyes('tex4L', 'tex4R'));
  assert.equal(viewer.pairQueue.length, 0);
});
