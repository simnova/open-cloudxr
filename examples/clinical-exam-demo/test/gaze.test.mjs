// Offline tests for gaze.mjs hardening: missing or non-finite positions
// must never be coerced to the world origin or inherited from another actor.
// Run with: node --test test/gaze.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeGazeActor } from "../gaze.mjs";

// Head at z=3 looking down -z: an actor at the origin is dead ahead, an
// actor at [5, 0, 3] is 90 degrees off-axis, and "invalid -> [0,0,0]" was
// the old bug that made invalid actors look dead ahead.
const HEAD = [0, 0, 3];
const FWD = [0, 0, -1];
const AHEAD = [0, 0, 0];
const ASIDE = [5, 0, 3];

test("reproduced cases: invalid patient never wins over off-axis nurse", () => {
  assert.equal(computeGazeActor(HEAD, FWD, { patient: null, nurse: ASIDE }), null);
  assert.equal(computeGazeActor(HEAD, FWD, { patient: {}, nurse: ASIDE }), null);
  assert.equal(computeGazeActor(HEAD, FWD, { patient: ["x", NaN, 0] }), null);
  assert.equal(
    computeGazeActor(HEAD, FWD, { patient: ["x", NaN, 0], nurse: ASIDE }),
    null,
  );
});

test("invalid or missing actor positions are skipped; a valid other actor still wins", () => {
  const invalids = [
    null,
    undefined,
    {},
    [],
    [0, 0],
    { x: 0, y: 0 },
    ["x", NaN, 0],
    [NaN, 0, 0],
    [0, Infinity, 0],
    [0, 0, -Infinity],
    [null, 0, 0],
    [undefined, 0, 0],
    { x: "nope", y: 0, z: 0 },
    { pos: null },
    { position: [NaN, 0, 0] },
    { headPos: {} },
    { head: ["x", 0, 0] },
    "nope",
    42,
    false,
  ];
  for (const bad of invalids) {
    assert.equal(
      computeGazeActor(HEAD, FWD, { patient: bad, nurse: AHEAD }),
      "nurse",
      `invalid patient ${JSON.stringify(bad)} should be skipped`,
    );
    assert.equal(
      computeGazeActor(HEAD, FWD, { patient: AHEAD, nurse: bad }),
      "patient",
      `invalid nurse ${JSON.stringify(bad)} should be skipped`,
    );
    assert.equal(
      computeGazeActor(HEAD, FWD, { patient: bad, nurse: ASIDE }),
      null,
      `invalid patient ${JSON.stringify(bad)} must not become the origin`,
    );
  }
});

test("invalid positions do not inherit another actor's position", () => {
  // Map form used to feed null through the reused scratch vector.
  assert.equal(
    computeGazeActor(HEAD, FWD, new Map([["patient", AHEAD], ["nurse", null]])),
    "patient",
  );
  assert.equal(
    computeGazeActor(HEAD, FWD, new Map([["patient", null], ["nurse", AHEAD]])),
    "nurse",
  );
  assert.equal(
    computeGazeActor(
      HEAD,
      FWD,
      new Map([["patient", ASIDE], ["nurse", null]]),
    ),
    null,
  );
  // Array-of-entries with the valid actor first, invalid second (and reverse).
  assert.equal(
    computeGazeActor(HEAD, FWD, [
      { id: "patient", pos: AHEAD },
      { id: "nurse", pos: null },
    ]),
    "patient",
  );
  assert.equal(
    computeGazeActor(HEAD, FWD, [
      { id: "nurse", pos: AHEAD },
      { id: "patient", pos: null },
    ]),
    "nurse",
  );
  // Positional form with an invalid second slot.
  assert.equal(computeGazeActor(HEAD, FWD, [AHEAD, null]), "patient");
  assert.equal(computeGazeActor(HEAD, FWD, [null, AHEAD]), "nurse");
  assert.equal(computeGazeActor(HEAD, FWD, [["x", NaN, 0], AHEAD]), "nurse");
});

test("invalid headPos or headFwd returns null", () => {
  const invalids = [
    null,
    undefined,
    {},
    [],
    [0, 0],
    { x: 0, y: 2 },
    ["x", 0, 3],
    [NaN, 0, 3],
    [0, Infinity, 3],
    { x: 0, y: 0, z: NaN },
    { pos: null },
    "nope",
    42,
  ];
  for (const bad of invalids) {
    assert.equal(
      computeGazeActor(bad, FWD, { patient: AHEAD }),
      null,
      `invalid headPos ${JSON.stringify(bad)}`,
    );
    assert.equal(
      computeGazeActor(HEAD, bad, { patient: AHEAD }),
      null,
      `invalid headFwd ${JSON.stringify(bad)}`,
    );
  }
  // Zero forward vector is invalid input to a direction, existing behaviour.
  assert.equal(computeGazeActor(HEAD, [0, 0, 0], { patient: AHEAD }), null);
  // A null head must not silently become the origin looking at [0,0,-x]...
  assert.equal(computeGazeActor(null, FWD, { patient: [0, 0, -5] }), null);
});

test("supported shapes still work", () => {
  // Arrays.
  assert.equal(computeGazeActor(HEAD, FWD, { patient: AHEAD, nurse: ASIDE }), "patient");
  // A real [0,0,0] stays valid (ahead, and as {x,y,z}).
  assert.equal(computeGazeActor(HEAD, FWD, { patient: [0, 0, 0] }), "patient");
  assert.equal(
    computeGazeActor(HEAD, FWD, { patient: { x: 0, y: 0, z: 0 } }),
    "patient",
  );
  // Typed arrays for head, forward, and actors.
  assert.equal(
    computeGazeActor(
      new Float32Array(HEAD),
      new Float32Array(FWD),
      { patient: new Float32Array(AHEAD), nurse: new Float32Array(ASIDE) },
    ),
    "patient",
  );
  assert.equal(
    computeGazeActor(HEAD, FWD, { patient: new Float64Array([NaN, 0, 0]), nurse: AHEAD }),
    "nurse",
  );
  // {x,y,z} objects (Vector3-like) and un-normalized forward.
  assert.equal(
    computeGazeActor({ x: 0, y: 0, z: 3 }, { x: 0, y: 0, z: -5 }, {
      patient: { x: 9, y: 9, z: 9 },
      nurse: { x: 0, y: 0, z: 0 },
    }),
    "nurse",
  );
  // Wrapper shapes around arrays, as actor values and as the head.
  for (const wrap of ["pos", "position", "headPos", "head"]) {
    assert.equal(
      computeGazeActor(HEAD, FWD, { patient: { [wrap]: AHEAD }, nurse: ASIDE }),
      "patient",
      `wrapper {${wrap}: [...]}`,
    );
    assert.equal(
      computeGazeActor({ [wrap]: HEAD }, FWD, { patient: AHEAD }),
      "patient",
      `head wrapper {${wrap}: [...]}`,
    );
    assert.equal(
      computeGazeActor(HEAD, { [wrap]: FWD }, { patient: AHEAD }),
      "patient",
      `forward wrapper {${wrap}: [...]}`,
    );
  }
  // Wrapper around an {x,y,z} object.
  assert.equal(
    computeGazeActor(HEAD, FWD, { patient: { pos: { x: 0, y: 0, z: 0 } } }),
    "patient",
  );
  // Map.
  assert.equal(
    computeGazeActor(HEAD, FWD, new Map([["patient", ASIDE], ["nurse", AHEAD]])),
    "nurse",
  );
  // Array of entries: id/actor keys with pos/position/x-y-z payloads.
  assert.equal(
    computeGazeActor(HEAD, FWD, [
      { id: "patient", pos: ASIDE },
      { actor: "nurse", position: AHEAD },
    ]),
    "nurse",
  );
  assert.equal(
    computeGazeActor(HEAD, FWD, [
      { id: "nurse", x: 0, y: 0, z: 0 },
      { actor: "patient", headPos: ASIDE },
    ]),
    "nurse",
  );
  // Positional array [patientPos, nursePos].
  assert.equal(computeGazeActor(HEAD, FWD, [ASIDE, AHEAD]), "nurse");
  // Tuple entries, including reversed order.
  assert.equal(
    computeGazeActor(HEAD, FWD, [["nurse", AHEAD], ["patient", ASIDE]]),
    "nurse",
  );
  assert.equal(
    computeGazeActor(HEAD, FWD, [["patient", null], ["nurse", AHEAD]]),
    "nurse",
  );
});

test("no / empty actor collections return null", () => {
  for (const none of [null, undefined, {}, [], new Map(), "nope", 42]) {
    assert.equal(computeGazeActor(HEAD, FWD, none), null);
  }
  // Extra keys are still ignored: only patient/nurse can win.
  assert.equal(
    computeGazeActor(HEAD, FWD, { doctor: AHEAD, patient: ASIDE, nurse: ASIDE }),
    null,
  );
});
