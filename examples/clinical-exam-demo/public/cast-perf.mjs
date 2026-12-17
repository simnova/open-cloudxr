// Per-frame reset subset for clinical-cast: bones any code path can
// mutate (by name, plus finger/gesture bones by reference). Stored rest
// quaternions are normalized clones — GLB quats can be slightly non-unit,
// and angleTo/slerp assume unit length.

export const ANIMATED_BONE_NAMES = [
  "spine01", "spine02", "spine03", "spine04",
  "neck02", "neck03", "head", "eye.L", "eye.R", "jaw",
  "upperleg01.L", "upperleg01.R", "lowerleg01.L",
  "upperarm01.L", "upperarm01.R", "lowerarm01.L", "lowerarm01.R",
  "wrist.L", "wrist.R",
  "shoulder01.L", "clavicle.L", "shoulder01.R", "clavicle.R",
];

export function buildAnimatedRest({ bones, rest, fingers = [], gesture = [] } = {}) {
  const restByBone = new Map(rest || []);
  const seen = new Set();
  const out = [];
  const add = (bone) => {
    if (!bone || seen.has(bone) || !restByBone.has(bone)) return;
    seen.add(bone);
    const q = restByBone.get(bone);
    out.push([bone, q?.clone ? q.clone().normalize() : q]);
  };
  for (const name of ANIMATED_BONE_NAMES) add(bones?.[name]);
  for (const entry of gesture) add(entry?.[0]);
  for (const entry of fingers) add(entry?.[0]);
  return out;
}
