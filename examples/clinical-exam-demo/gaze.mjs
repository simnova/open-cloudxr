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
// are ever returned, regardless of extra keys in the map.

function vec3(v, out) {
  if (!v) return out;
  if (Array.isArray(v) || ArrayBuffer.isView(v)) {
    out[0] = Number(v[0]) || 0;
    out[1] = Number(v[1]) || 0;
    out[2] = Number(v[2]) || 0;
    return out;
  }
  if (typeof v === "object") {
    const p = v.pos ?? v.position ?? v.headPos ?? v.head;
    if (p && p !== v) return vec3(p, out);
    out[0] = Number(v.x) || 0;
    out[1] = Number(v.y) || 0;
    out[2] = Number(v.z) || 0;
    return out;
  }
  return out;
}

function isVectorLike(v) {
  if (!v || typeof v !== "object") return false;
  if (Array.isArray(v) || ArrayBuffer.isView(v)) return true;
  return Number.isFinite(Number(v.x)) && Number.isFinite(Number(v.y));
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
  const hp = vec3(headPos, [0, 0, 0]);
  const fwd = vec3(headFwd, [0, 0, 0]);
  const fl = Math.hypot(fwd[0], fwd[1], fwd[2]);
  if (!(fl > 1e-9)) return null;
  fwd[0] /= fl; fwd[1] /= fl; fwd[2] /= fl;
  const threshold = Number.isFinite(Number(minDot)) ? Number(minDot) : 0.85;

  let bestId = null;
  let bestDot = -Infinity;
  const p = [0, 0, 0];
  for (const [id, raw] of entriesOf(actorPositions)) {
    vec3(raw, p);
    const dx = p[0] - hp[0], dy = p[1] - hp[1], dz = p[2] - hp[2];
    const len = Math.hypot(dx, dy, dz);
    if (!(len > 1e-9)) continue;
    const dot = (dx / len) * fwd[0] + (dy / len) * fwd[1] + (dz / len) * fwd[2];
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
