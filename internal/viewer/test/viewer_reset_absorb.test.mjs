// viewer_reset_absorb.test.mjs — behavioural test for Quest Meta-button /
// Guardian XRReferenceSpaceEvent('reset') handling in Q72Viewer.startXR:
// a reset carrying a transform must absorb only its planar yaw+XZ part
// (floor Y / horizon stay locked), a reset without a usable transform must
// fall back to clearing absorbMat, visibilitychange must not touch it, a
// stale generation must be ignored, and a new session must not inherit a
// stale absorbMat. Drives the real startXR with mocked navigator.xr /
// session / reference space; the mocked canvas returns null from
// getContext so startXR stops right after listener registration with
// "webgl2 unavailable".
import assert from "node:assert/strict";
import test from "node:test";
import { Q72Viewer } from "../web/q72-viewer.mjs";

// YXZ rotation (R = Ry * Rx * Rz) in column-major order, as in cert_regressions.
function rotYXZMat4(yaw, pitch, roll, tx = 0, ty = 0, tz = 0) {
  const cy = Math.cos(yaw),
    sy = Math.sin(yaw);
  const cx = Math.cos(pitch),
    sx = Math.sin(pitch);
  const cz = Math.cos(roll),
    sz = Math.sin(roll);
  return new Float32Array([
    cy * cz + sy * sx * sz,
    cx * sz,
    -sy * cz + cy * sx * sz,
    0,
    -cy * sz + sy * sx * cz,
    cx * cz,
    sy * sz + cy * sx * cz,
    0,
    sy * cx,
    -sx,
    cy * cx,
    0,
    tx,
    ty,
    tz,
    1,
  ]);
}

// Pure planar yaw+XZ matrix, built independently from known yaw/tx/tz.
function planarMat4(yaw, tx, tz) {
  const c = Math.cos(yaw),
    s = Math.sin(yaw);
  return new Float32Array([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, tx, 0, tz, 1]);
}

function mulMat4(a, b) {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function assertMatApprox(actual, expected, eps, msg) {
  assert.ok(actual, `${msg}: absorbMat is null`);
  assert.equal(actual.length, 16, `${msg}: absorbMat length`);
  for (let i = 0; i < 16; i++) {
    assert.ok(Math.abs(actual[i] - expected[i]) < eps, `${msg}: idx=${i}: ${actual[i]} vs ${expected[i]}`);
  }
}

class FakeEmitter {
  constructor() {
    this._listeners = new Map();
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  fire(type, ev) {
    for (const fn of [...(this._listeners.get(type) || [])]) fn(ev);
  }
  listenerCount(type) {
    return (this._listeners.get(type) || []).length;
  }
}

class FakeSession extends FakeEmitter {
  constructor() {
    super();
    this.visibilityState = "visible";
    this.refSpace = null;
    this.ended = false;
  }
  async requestReferenceSpace() {
    this.refSpace = new FakeEmitter();
    return this.refSpace;
  }
  async end() {
    this.ended = true;
  }
  updateRenderState() {}
}

function installGlobals(sessions) {
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const fakeXR = {
    isSessionSupported: async () => true,
    requestSession: async () => {
      const session = new FakeSession();
      sessions.push(session);
      return session;
    },
  };
  Object.defineProperty(globalThis, "navigator", {
    value: { xr: fakeXR },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: { getElementById: () => ({ getContext: () => null }) },
    configurable: true,
    writable: true,
  });
  return () => {
    try {
      if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
      else delete globalThis.navigator;
    } catch {
      /* best-effort restore */
    }
    try {
      if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
      else delete globalThis.document;
    } catch {
      /* best-effort restore */
    }
  };
}

function makeViewer() {
  return new Q72Viewer({
    url: "https://127.0.0.1:4433/q72b",
    certHashHex: "00".repeat(32),
    mode: "xr",
    audioEngine: { start: async () => {}, stop: async () => {} },
    onLog: () => {},
  });
}

test("startXR reset listener absorbs planar yaw+XZ, visibilitychange leaves absorbMat, bad events clear it", async () => {
  const sessions = [];
  const restoreGlobals = installGlobals(sessions);
  const viewer = makeViewer();
  // A live-looking transport keeps onSpaceReset from scheduling a reconnect
  // timer (which would leak past the end of this test).
  viewer.transport = { close() {} };
  viewer._transportClosed = false;

  const startUntilGlFails = async () => {
    viewer.running = true;
    await assert.rejects(viewer.startXR(viewer.gen), /webgl2 unavailable/);
  };

  // Tilted/Y-shifted event transforms: only yaw+XZ may be absorbed.
  const T1 = rotYXZMat4(1.9, 0.14, -0.09, 0.5, -0.45, 0.8);
  const planar1 = planarMat4(1.9, 0.5, 0.8);
  const T2 = rotYXZMat4(-1.15, -0.11, 0.07, -0.9, 0.22, 0.4);
  const planar2 = planarMat4(-1.15, -0.9, 0.4);

  try {
    // A stale absorbMat from a prior session must be cleared by startXR.
    viewer.locomotor.absorbMat = new Float32Array(16).fill(7);
    await startUntilGlFails();
    assert.equal(viewer.locomotor.absorbMat, null, "startXR must clear stale absorbMat");

    const session = sessions.at(-1);
    const refSpace = session.refSpace;
    assert.equal(refSpace.listenerCount("reset"), 1, "reset listener registered");
    assert.equal(session.listenerCount("visibilitychange"), 1, "visibilitychange listener registered");

    const fireValidReset = (T) => refSpace.fire("reset", { transform: { matrix: T } });

    // Reset 1: planar yaw+XZ absorbed, Y/pitch/roll dropped.
    fireValidReset(T1);
    assertMatApprox(viewer.locomotor.absorbMat, planar1, 1e-5, "reset1 absorb");
    assert.equal(viewer.locomotor.absorbMat[13], 0, "reset1 must not absorb Y shift");
    assert.equal(viewer.locomotor.floorLocked, true, "reset1 must keep floorLocked");

    // visibilitychange while visible: absorbMat value untouched.
    const absorbAfterReset1 = viewer.locomotor.absorbMat;
    const snapAfterReset1 = [...absorbAfterReset1];
    session.visibilityState = "visible";
    session.fire("visibilitychange", {});
    assert.equal(
      viewer.locomotor.absorbMat,
      absorbAfterReset1,
      "visibilitychange must not replace absorbMat",
    );
    assert.deepEqual(
      [...viewer.locomotor.absorbMat],
      snapAfterReset1,
      "visibilitychange must keep absorbMat value",
    );

    // Reset 2 composes on top of reset 1 (absorb_old * planar_new).
    fireValidReset(T2);
    assertMatApprox(viewer.locomotor.absorbMat, mulMat4(planar1, planar2), 1e-5, "reset2 absorb");
    assert.equal(viewer.locomotor.floorLocked, true, "reset2 must keep floorLocked");

    // Malformed matrices fall back to a cleared absorbMat (never throw).
    const nanMat = planarMat4(0.4, 0.3, -0.2);
    nanMat[8] = NaN;
    for (const matrix of [new Float32Array(3), nanMat]) {
      fireValidReset(T1);
      assert.ok(viewer.locomotor.absorbMat, "re-seeded absorb before malformed reset");
      assert.doesNotThrow(() => refSpace.fire("reset", { transform: { matrix } }));
      assert.equal(viewer.locomotor.absorbMat, null, "malformed matrix must clear absorbMat");
    }

    // No event / null transform / no transform / no matrix: clear, never throw.
    for (const ev of [undefined, null, {}, { transform: null }, { transform: {} }]) {
      fireValidReset(T1);
      assert.ok(viewer.locomotor.absorbMat, "re-seeded absorb before transform-less reset");
      assert.doesNotThrow(() => refSpace.fire("reset", ev), `reset with ev=${String(ev)} must not throw`);
      assert.equal(viewer.locomotor.absorbMat, null, "transform-less reset must clear absorbMat");
    }

    // Stale generation: the captured listener must be ignored entirely.
    fireValidReset(T1);
    const absorbBeforeStale = viewer.locomotor.absorbMat;
    const snapBeforeStale = [...absorbBeforeStale];
    viewer.gen++;
    assert.doesNotThrow(() => fireValidReset(T2));
    assert.equal(
      viewer.locomotor.absorbMat,
      absorbBeforeStale,
      "stale generation must not replace absorbMat",
    );
    assert.deepEqual(
      [...viewer.locomotor.absorbMat],
      snapBeforeStale,
      "stale generation must keep absorbMat value",
    );

    // A new startXR (new session/reference space) clears the stale absorbMat
    // and the next reset absorbs fresh, uncomposed with the old session.
    await startUntilGlFails();
    assert.equal(viewer.locomotor.absorbMat, null, "new startXR must clear stale absorbMat");
    const session2 = sessions.at(-1);
    assert.notEqual(session2, session, "new startXR must use a new session");
    session2.refSpace.fire("reset", { transform: { matrix: T2 } });
    assertMatApprox(viewer.locomotor.absorbMat, planar2, 1e-5, "new-session reset absorb");
    assert.equal(viewer.locomotor.floorLocked, true, "new-session reset must keep floorLocked");
  } finally {
    if (viewer._reconnectTimer) {
      clearTimeout(viewer._reconnectTimer);
      viewer._reconnectTimer = null;
    }
    try {
      await viewer.stop("viewer-reset-absorb-test");
    } catch {
      /* cleanup only */
    }
    if (viewer._reconnectTimer) {
      clearTimeout(viewer._reconnectTimer);
      viewer._reconnectTimer = null;
    }
    restoreGlobals();
  }
});
