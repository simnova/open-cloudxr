// Facial affect: which morphs each cue moves, and how it eases in and out.
// Pure (no THREE, no DOM). case-affect.mjs checks the case file against the
// same cue names.
export const AFFECT_CUES = Object.freeze(["pain", "breathlessness", "concern", "warmth"]);
export const PAIN = AFFECT_CUES.indexOf("pain");
export const BREATHLESSNESS = AFFECT_CUES.indexOf("breathlessness");

// Morph weight at intensity 1, chosen by rendering both actors. Three names
// mislead on these faces: mouth-compression reads as a smile, and
// mouth-depression-retraction and mouth-elevation part the lips and show the
// teeth. Every mouth morph used here keeps the lips together.
const AFFECT_MORPHS = Object.freeze({
  pain: {
    "eyebrows-left-down": 1, "eyebrows-right-down": 1,
    "eyebrows-left-inner-up": .5, "eyebrows-right-inner-up": .5,
    "eye-left-slit": .75, "eye-right-slit": .75,
    "mouth-eversion": .55, "neck-platysma": .8,
  },
  breathlessness: {
    "eyebrows-left-inner-up": .9, "eyebrows-right-inner-up": .9,
    "eyebrows-left-extern-up": .7, "eyebrows-right-extern-up": .7,
    "neck-platysma": .35,
  },
  concern: {
    "eyebrows-left-down": .3, "eyebrows-right-down": .3,
    "eyebrows-left-inner-up": 1, "eyebrows-right-inner-up": 1,
    "eye-left-slit": .2, "eye-right-slit": .2,
    "mouth-eversion": .45, "neck-platysma": .3,
  },
  warmth: {
    "eyebrows-left-inner-up": .15, "eyebrows-right-inner-up": .15,
    "eyebrows-left-extern-up": .2, "eyebrows-right-extern-up": .2,
    "eye-left-slit": .25, "eye-right-slit": .25,
    "mouth-corner-puller": .75,
  },
});
export const AFFECT_MORPH_NAMES = Object.freeze(
  [...new Set(AFFECT_CUES.flatMap((cue) => Object.keys(AFFECT_MORPHS[cue])))]);

// Resolve the morphs one mesh carries: [{ index, lid, weights }], with one
// weight per cue. Done once at load so the frame loop only reads numbers.
export function bindAffectMorphs(dict) {
  return AFFECT_MORPH_NAMES.filter((name) => Number.isInteger(dict[name])).map((name) => ({
    index: dict[name],
    lid: name.endsWith("-slit"),
    weights: AFFECT_CUES.map((cue) => AFFECT_MORPHS[cue][name] ?? 0),
  }));
}

export function createAffectBlend() {
  return { lead: AFFECT_CUES.map(() => 0), level: AFFECT_CUES.map(() => 0) };
}

// Two smoothing stages in a row, so a change starts and ends with no visible
// step. About 90% of the way after 0.65 s. An unknown cue eases to neutral.
const EASE_RATE = 6;
export function stepAffect(blend, cue, intensity, dt) {
  const k = 1 - Math.exp(-EASE_RATE * dt);
  const want = Math.min(1, Math.max(0, Number(intensity) || 0));
  for (let i = 0; i < AFFECT_CUES.length; i++) {
    blend.lead[i] += ((AFFECT_CUES[i] === cue ? want : 0) - blend.lead[i]) * k;
    blend.level[i] += (blend.lead[i] - blend.level[i]) * k;
  }
}

export function affectWeight(blend, weights) {
  let sum = 0;
  for (let i = 0; i < weights.length; i++) sum += blend.level[i] * weights[i];
  return Math.min(1, sum);
}
