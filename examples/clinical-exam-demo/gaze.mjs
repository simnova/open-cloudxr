// Pure head-gaze actor targeting for the clinical exam demo.
//
// computeGazeActor(headPos, headFwd, actorPositions, { minDot = 0.85 })
// picks which actor ('patient' | 'nurse') the examinee is looking at:
// for each actor it normalizes (actorHeadPos - headPos) and takes the
// highest dot product against the normalized head forward vector. The
// winning actor is returned only when that best dot >= minDot (i.e. the
// actor is inside the gaze cone); otherwise null is returned.
//
// Positions may be [x, y, z] arrays / typed arrays or { x, y, z } objects.
// actorPositions may be a map { patient: pos, nurse: pos } or an array of
// { id|actor, pos|position|headPos } entries. Only 'patient' and 'nurse'
// are ever returned, regardless of extra keys in the map. Actors (and the
// head itself) whose position is missing or has a non-finite component are
// ignored: with no known position, no actor is ever routed to.

// A component is usable only when it is a finite number (or a non-empty
// numeric string, as before). Missing/null/NaN/Infinity/non-numeric values
// make the whole position invalid instead of silently becoming 0.
function finiteComponent(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// Parse a supported position shape into a fresh [x, y, z], or null when the
// position is missing or any component is non-finite. A real [0, 0, 0]
// parses fine. Supported shapes: arrays / typed arrays, { x, y, z }, and
// wrappers { pos | position | headPos | head } around either of those.
function parseVec3(v, depth = 0) {
  if (!v || typeof v !== "object" || depth > 8) return null;
  if (Array.isArray(v) || ArrayBuffer.isView(v)) {
    if (!(v.length >= 3)) return null;
    const x = finiteComponent(v[0]);
    const y = finiteComponent(v[1]);
    const z = finiteComponent(v[2]);
    if (x === null || y === null || z === null) return null;
    return [x, y, z];
  }
  const wrapped = v.pos ?? v.position ?? v.headPos ?? v.head;
  if (wrapped !== undefined && wrapped !== v) {
    return parseVec3(wrapped, depth + 1);
  }
  const x = finiteComponent(v.x);
  const y = finiteComponent(v.y);
  const z = finiteComponent(v.z);
  if (x === null || y === null || z === null) return null;
  return [x, y, z];
}

function isVectorLike(v) {
  if (!v || typeof v !== "object") return false;
  if (Array.isArray(v) || ArrayBuffer.isView(v)) return true;
  return (
    finiteComponent(v.x) !== null &&
    finiteComponent(v.y) !== null &&
    finiteComponent(v.z) !== null
  );
}

function entriesOf(actorPositions) {
  const out = [];
  if (!actorPositions) return out;
  if (actorPositions instanceof Map) {
    for (const id of ["patient", "nurse"]) {
      if (actorPositions.has(id)) out.push([id, actorPositions.get(id)]);
    }
    return out;
  }
  if (Array.isArray(actorPositions)) {
    actorPositions.forEach((e, idx) => {
      if (!e) return;
      // Tuple entries, e.g. ["patient", pos] (as from [...map.entries()]).
      if (Array.isArray(e) && (e[0] === "patient" || e[0] === "nurse")) {
        out.push([e[0], e[1]]);
        return;
      }
      const id = e.id ?? e.actor ?? e.name;
      if (id === "patient" || id === "nurse") {
        out.push([id, e]);
      } else if (isVectorLike(e) && idx < 2) {
        // Positional form: [patientPos, nursePos].
        out.push([idx === 0 ? "patient" : "nurse", e]);
      }
    });
    return out;
  }
  if (typeof actorPositions === "object") {
    for (const id of ["patient", "nurse"]) {
      const raw = actorPositions[id]
        ?? actorPositions[`${id}Head`]
        ?? actorPositions[`${id}Pos`]
        ?? actorPositions[`${id}Position`]
        ?? actorPositions[`head_${id}`];
      if (raw !== undefined) out.push([id, raw]);
    }
  }
  return out;
}

export function computeGazeActor(headPos, headFwd, actorPositions, { minDot = 0.85 } = {}) {
  const hp = parseVec3(headPos);
  if (!hp) return null;
  const fwd = parseVec3(headFwd);
  if (!fwd) return null;
  const fl = Math.hypot(fwd[0], fwd[1], fwd[2]);
  if (!(fl > 1e-9) || !Number.isFinite(fl)) return null;
  fwd[0] /= fl; fwd[1] /= fl; fwd[2] /= fl;
  const threshold = Number.isFinite(Number(minDot)) ? Number(minDot) : 0.85;

  let bestId = null;
  let bestDot = -Infinity;
  for (const [id, raw] of entriesOf(actorPositions)) {
    // Fresh parse per actor: missing/invalid positions parse to null and
    // are skipped, never inheriting another actor's position.
    const p = parseVec3(raw);
    if (!p) continue;
    const dx = p[0] - hp[0], dy = p[1] - hp[1], dz = p[2] - hp[2];
    const len = Math.hypot(dx, dy, dz);
    if (!(len > 1e-9) || !Number.isFinite(len)) continue;
    const dot = (dx / len) * fwd[0] + (dy / len) * fwd[1] + (dz / len) * fwd[2];
    if (!Number.isFinite(dot)) continue;
    if (dot > bestDot) {
      bestDot = dot;
      bestId = id;
    }
  }
  return bestId !== null && bestDot >= threshold ? bestId : null;
}

// Normalize an arbitrary gaze value to '' | 'patient' | 'nurse'.
export function normalizeGazeActor(value) {
  const v = value && typeof value === "object"
    ? (value.gazeActor ?? value.actor ?? value.gaze ?? value.id)
    : value;
  return v === "patient" || v === "nurse" ? v : "";
}

export const GAZE_ACTORS = ["patient", "nurse"];

export default computeGazeActor;
