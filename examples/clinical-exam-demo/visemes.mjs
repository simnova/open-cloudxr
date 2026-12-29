// Phoneme-timestamped visemes (OVR lip-sync targets) for the clinical
// exam demo.
//
// Two ways a viseme track reaches the browser:
//   1. Auto-aligned: textToVisemes(text, durationSec, lipAmps) converts
//      the spoken text with grapheme/digraph rules and modulates every
//      keyframe by the 30 Hz WAV RMS lip envelope, so quiet/silent
//      regions snap to 'sil' and stressed syllables open cleanly.
//   2. External engines (speech.cpp / Piper / Rhubarb): their phoneme /
//      viseme timestamp arrays are passed through
//      normalizeExternalVisemes(...) (alias mapping, validation and
//      0..1 clamping) and then played verbatim by the client.
//
// Every keyframe is { t, v, open, wide, round } with `t` in seconds and
// open/wide/round in 0..1 (see VISEME_SHAPES).

export const OVR_VISEMES = [
  "sil", "PP", "FF", "TH", "DD", "kk", "CH", "SS",
  "nn", "RR", "aa", "E", "ih", "oh", "ou",
];

export const VISEME_SHAPES = {
  sil: { open: 0, wide: 0, round: 0 },
  PP: { open: 0.05, wide: 0.25, round: 0.1 },
  FF: { open: 0.18, wide: 0.6, round: 0 },
  TH: { open: 0.32, wide: 0.45, round: 0 },
  DD: { open: 0.28, wide: 0.35, round: 0 },
  kk: { open: 0.42, wide: 0.32, round: 0.12 },
  CH: { open: 0.38, wide: 0.35, round: 0.55 },
  SS: { open: 0.22, wide: 0.72, round: 0 },
  nn: { open: 0.36, wide: 0.42, round: 0 },
  RR: { open: 0.32, wide: 0.38, round: 0.5 },
  aa: { open: 1, wide: 0.42, round: 0.08 },
  E: { open: 0.58, wide: 0.88, round: 0 },
  ih: { open: 0.36, wide: 0.92, round: 0 },
  oh: { open: 0.68, wide: 0.3, round: 0.82 },
  ou: { open: 0.32, wide: 0.2, round: 1 },
};

const VOWEL_LIKE = new Set(["aa", "E", "ih", "oh", "ou"]);

const DIGIT_WORDS = {
  0: "zero", 1: "one", 2: "two", 3: "three", 4: "four",
  5: "five", 6: "six", 7: "seven", 8: "eight", 9: "nine",
};

function expandDigits(text) {
  return text.replace(/[0-9]/g, (d) => ` ${DIGIT_WORDS[d]} `);
}

// Grapheme/digraph scan -> raw OVR code sequence (including 'sil' tokens
// for whitespace/punctuation runs). English rules:
//   th->TH, sh/ch/j->CH, f/v->FF, p/b/m->PP, s/z->SS, t/d->DD,
//   k/g->kk, n/l->nn, r->RR, oo/u/w->ou, o->oh, ee/e->E, i/y->ih, a->aa
//   ph->FF (except across an "up-" + h- compound), gh->FF in the small
//   cough/rough/tough/enough/laugh set (plus suffixed forms), silent gh
//   after a vowel, kk at a word start, word-initial kn->nn, wr->RR.
function tokenizeToVisemes(rawText) {
  const text = expandDigits(String(rawText ?? "").toLowerCase());
  // "gh" is an f sound only in these -ough/-augh stems; suffixed forms
  // (coughing, coughed, laughing, roughly, ...) keep it via startsWith.
  const ghFfStems = ["cough", "rough", "tough", "enough", "laugh"];
  const wordBounds = (pos) => {
    let start = pos;
    while (start > 0 && /[a-z]/.test(text[start - 1])) start--;
    let end = pos;
    while (end < text.length && /[a-z]/.test(text[end])) end++;
    return { start, word: text.slice(start, end) };
  };
  const codes = [];
  let pendingSil = false;
  const push = (v) => {
    if (v === "sil") {
      if (codes.length === 0 || codes[codes.length - 1] !== "sil") codes.push("sil");
      pendingSil = false;
      return;
    }
    pendingSil = false;
    codes.push(v);
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const c2 = text[i + 1] ?? "";
    const pair = c + c2;
    if (!/[a-z]/.test(c)) {
      // An apostrophe between two letters (contraction/possessive, e.g.
      // "don't", "I'm", "it’s") is silent: no viseme, no mouth closure.
      // Leading/trailing quotes and all other non-letters still act as a
      // silence beat below.
      if (
        (c === "'" || c === "\u2019") &&
        /[a-z]/.test(text[i - 1] ?? "") &&
        /[a-z]/.test(text[i + 1] ?? "")
      ) {
        i++;
        continue;
      }
      // Whitespace / punctuation / symbols act as a silence beat.
      if (!pendingSil) { push("sil"); pendingSil = true; }
      i++;
      continue;
    }
    if (text.startsWith("tch", i)) { push("CH"); i += 3; continue; }
    if (pair === "th") { push("TH"); i += 2; continue; }
    if (pair === "sh" || pair === "ch") { push("CH"); i += 2; continue; }
    if (pair === "oo" || pair === "ou" || pair === "ow") { push("ou"); i += 2; continue; }
    if (pair === "ee" || pair === "ea") { push("E"); i += 2; continue; }
    if (pair === "ck") { push("kk"); i += 2; continue; }
    if (pair === "ng") { push("nn"); i += 2; continue; }
    if (pair === "qu") { push("kk"); push("ou"); i += 2; continue; }
    if (pair === "ph") {
      const { start, word } = wordBounds(i);
      // "ph" across an "up-" + h- compound (uphill, upheld, uphold, ...)
      // is two sounds, not the f digraph: fall through so p -> PP, h -> ih.
      if (!(word.startsWith("uph") && i - start === 1)) {
        push("FF"); i += 2; continue;
      }
    }
    if (pair === "gh") {
      const { start, word } = wordBounds(i);
      if (i === start) {
        push("kk"); // ghost, ghoul: word-initial gh stays kk
      } else if (ghFfStems.some((stem) => word.startsWith(stem))) {
        push("FF"); // cough, laugh, coughing, laughing, ...
      } else if (/[aeiouy]/.test(text[i - 1] ?? "")) {
        // Silent after a vowel: night, right, high, weight, through.
      } else {
        push("kk");
      }
      i += 2; continue;
    }
    if (pair === "kn" || pair === "wr") {
      if (i === wordBounds(i).start) {
        push(pair === "kn" ? "nn" : "RR"); // knee, wrist: silent first letter
        i += 2; continue;
      }
    }
    switch (c) {
      case "a": push("aa"); break;
      case "e": push("E"); break;
      case "i": push("ih"); break;
      case "o": push("oh"); break;
      case "u": push("ou"); break;
      case "w": push("ou"); break;
      case "y": push("ih"); break;
      case "h": push("ih"); break;
      case "f": case "v": push("FF"); break;
      case "p": case "b": case "m": push("PP"); break;
      case "s": case "z": push("SS"); break;
      case "t": case "d": push("DD"); break;
      case "k": case "g": case "q": case "x": push("kk"); break;
      case "c":
        push("eiy".includes(c2) ? "SS" : "kk");
        break;
      case "j": push("CH"); break;
      case "n": case "l": push("nn"); break;
      case "r": push("RR"); break;
      default: push("sil"); break;
    }
    i++;
  }
  return codes;
}

function clamp01(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

// textToVisemes(text, durationSec, lipAmps = [])
//   -> [{ t, v, open, wide, round }] spanning [0, durationSec], monotonic
//      in t. When a (non-empty) 30 Hz lipAmps envelope is supplied, each
//      keyframe is modulated by the envelope value at its timestamp:
//      near-silent frames (amp < 0.12) snap to 'sil' with open 0, louder
//      frames scale open/wide/round up so stressed syllables open fully.
export function textToVisemes(text, durationSec, lipAmps = []) {
  const codes = tokenizeToVisemes(text);
  const usable = Array.isArray(lipAmps) && lipAmps.length > 0;
  const given = Number(durationSec);
  const dur = Number.isFinite(given) && given > 0
    ? given
    : Math.max(0.1, codes.length * 0.09);
  if (codes.length === 0) {
    return [{ t: 0, v: "sil", open: 0, wide: 0, round: 0 }];
  }
  // Weight by token class: vowels hold longer, silences are short beats.
  const weights = codes.map((v) => (v === "sil" ? 0.55 : VOWEL_LIKE.has(v) ? 1.25 : 1));
  const total = weights.reduce((a, b) => a + b, 0) || 1;

  const frames = [];
  let acc = 0;
  for (let idx = 0; idx < codes.length; idx++) {
    const t = (acc / total) * dur;
    acc += weights[idx];
    let v = codes[idx];
    let shape = { ...VISEME_SHAPES[v] };
    if (usable) {
      const at = Math.min(
        lipAmps.length - 1,
        Math.max(0, Math.floor(t * 30)),
      );
      const amp = clamp01(lipAmps[at] ?? 0);
      if (amp < 0.12) {
        v = "sil";
        shape = { open: 0, wide: 0, round: 0 };
      } else {
        const f = 0.3 + 0.7 * amp;
        shape = {
          open: clamp01(shape.open * f),
          wide: clamp01(shape.wide * f),
          round: clamp01(shape.round * f),
        };
      }
    }
    frames.push({ t, v, open: shape.open, wide: shape.wide, round: shape.round });
  }
  return frames;
}

// Alias mapping for external phoneme/viseme vocabularies (Rhubarb OVR
// codes, speech.cpp / Piper single-letter or IPA phonemes, ...).
// New IPA entries follow kokoro_alignment.py where they overlap:
// "ə"/"ɜ" -> E, "ɡ" -> kk, "ɒ" -> aa, "h" -> ih. Diphthongs map to a
// single documented onset code (one keyframe per input entry), matching
// kokoro_alignment.py's onset choices: "eɪ" -> E (A=eI), "aɪ" -> aa
// (I=aI), "aʊ" -> aa (W=aU), "oʊ" -> oh (O=oU), "ɔɪ" -> oh (Y=OI).
const VISEME_ALIASES = {
  "": "sil", sil: "sil", silence: "sil", x: "sil", rest: "sil", "_": "sil",
  p: "PP", b: "PP", m: "PP", pp: "PP",
  f: "FF", v: "FF", ff: "FF",
  th: "TH", "θ": "TH", "ð": "TH",
  t: "DD", d: "DD", dd: "DD",
  k: "kk", g: "kk", "ɡ": "kk", c: "kk", q: "kk", kk: "kk",
  sh: "CH", ch: "CH", j: "CH", zh: "CH", "ʃ": "CH", "ʒ": "CH", "tʃ": "CH", "dʒ": "CH",
  s: "SS", z: "SS", ss: "SS",
  n: "nn", l: "nn", nn: "nn", ng: "nn", "ŋ": "nn",
  r: "RR", rr: "RR", "ɹ": "RR", "ɾ": "RR",
  a: "aa", aa: "aa", "ɑ": "aa", "ɒ": "aa", "æ": "aa", "ʌ": "aa",
  "aɪ": "aa", "aʊ": "aa",
  e: "E", ee: "E", "ɛ": "E", "ə": "E", "ɜ": "E",
  "eɪ": "E",
  i: "ih", y: "ih", ih: "ih", "ɪ": "ih", h: "ih",
  o: "oh", oh: "oh", "ɔ": "oh",
  "oʊ": "oh", "ɔɪ": "oh",
  u: "ou", w: "ou", ou: "ou", oo: "ou", uw: "ou", "ʊ": "ou",
};

function canonicalViseme(raw) {
  if (typeof raw !== "string") return null;
  if (OVR_VISEMES.includes(raw)) return raw;
  // Strip IPA stress (ˈ U+02C8, ˌ U+02CC) and length (ː U+02D0) marks
  // before lookup, so e.g. "ˈa" -> aa and "iː" -> ih.
  const key = raw.trim().toLowerCase().replace(/[\u02C8\u02CC\u02D0]/g, "");
  // 'j' is ambiguous (IPA /j/ = y -> ih, English j -> CH); Rhubarb-style
  // vocabs do not emit bare 'j', so the English reading wins above.
  return VISEME_ALIASES[key] ?? (OVR_VISEMES.includes(raw.trim()) ? raw.trim() : null);
}

// normalizeExternalVisemes(arr)
// Validates/clamps an external phoneme/viseme timestamp array
// [{ t, v, open?, wide?, round? }] (t aliases: time/timestamp/start;
// v aliases: viseme/phoneme/code). Unknown codes fall back to 'sil',
// missing shapes are filled from VISEME_SHAPES, t is clamped to >= 0
// and entries are returned sorted by t. Non-array input -> [].
export function normalizeExternalVisemes(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const entry of arr) {
    if (!entry || typeof entry !== "object") continue;
    const tRaw = entry.t ?? entry.time ?? entry.timestamp ?? entry.start;
    const t = Number(tRaw);
    if (!Number.isFinite(t)) continue;
    const vRaw = entry.v ?? entry.viseme ?? entry.phoneme ?? entry.code;
    const v = canonicalViseme(vRaw) ?? "sil";
    const shape = VISEME_SHAPES[v];
    out.push({
      t: Math.max(0, t),
      v,
      open: entry.open === undefined ? shape.open : clamp01(entry.open),
      wide: entry.wide === undefined ? shape.wide : clamp01(entry.wide),
      round: entry.round === undefined ? shape.round : clamp01(entry.round),
    });
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

export default textToVisemes;
