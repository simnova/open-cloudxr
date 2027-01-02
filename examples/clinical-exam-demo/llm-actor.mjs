import { isEcgOrderRequest, OXYGEN_READING_RE } from "./case-progress.mjs";
// OpenAI-compatible local-llama / mlx-lm actor dialogue for the clinical
// exam demo. Two in-character humanoids (patient + nurse) answer the
// examinee's spoken question through a streaming
// POST <base>/v1/chat/completions endpoint (llama.cpp server, mlx-lm
// server, or any OpenAI-compatible local server):
//
//   OPENCLINXR_LOCAL_LLAMA_BASE_URL=http://127.0.0.1:8081
//   OPENCLINXR_LOCAL_LLAMA_MODEL=qwen3-8b
//       (or LOCAL_LLM_MODEL; works for Qwen3-4B-Q4_K_M via llama.cpp and
//        Qwen3.6-35B-A3B 4-bit via mlx-lm alike)
//
// Thinking is strictly OFF, three ways:
//   1. chat_template_kwargs: { enable_thinking: false } in the request
//      body (mlx-lm / llama.cpp Qwen3+ template servers honor it);
//   2. "/no_think" appended to the user turn for Qwen models;
//   3. any accidental <think>...</think> block is stripped from the
//      streamed output before the text is ever spoken.
//
// TTFT (time to first content token, ms) and tok/s (completion tokens /
// decode duration) are measured over the SSE stream and returned so the
// server can expose them as lastLlmStats in /health + ExamState.
//
// Hidden-truth guardrail: each actor has its own system prompt in
// clinical-prompts.mjs (re-exported below).
// The patient carries private hidden ground truth (possible NSTEMI/ACS,
// allergies, meds) that must NEVER be volunteered; the nurse holds the
// chart vitals and only reports them / notes the ECG when the examinee
// explicitly asks or orders. Both stay 100% in character and answer in
// 1-2 spoken sentences (<= 35 words) suitable for immediate TTS. Patient
// voice is first-person lay speech; nurse voice is third-person handoff.
// Follow-up grounding: optional history [{ actor, question, answer }] in
// the same input as text adds bounded prior turns (last MAX_HISTORY) as
// user/assistant pairs before the current question.
//
// Clean fallback: when OPENCLINXR_LOCAL_LLAMA_BASE_URL is unset or the
// endpoint is unreachable/errors, replyWithFallback() seamlessly returns
// the scripted responder (clips/clinical-script.json) line instead.
import { respond, DEFAULT_SCRIPT } from "./responder.mjs";

import {
  ACTORS,
  ANIM_TAGS,
  FAST_MAX_TOKENS,
  asksOnsetAndActivity,
  buildChatMessages,
  isFastDialogEnabled,
  isHowAreYouQuestion,
  isLatestVitalsRequest,
  isLocationSeverityQuestion,
  isPureRepeatRequest,
  isRepeatOrClarificationRequest,
  lastSameSpeakerAnswer,
  normalizeHistory,
  bloodPressureHistory,
  isRadiationQuestion,
  isRadiationSymptomQuestion,
} from "./clinical-prompts.mjs";
import { trimEndChars } from "./trim-chars.mjs";

export {
  ACTORS,
  ANIM_TAGS,
  FAST_MAX_TOKENS,
  buildChatMessages,
  isFastDialogEnabled,
  isHowAreYouQuestion,
  isLatestVitalsRequest,
  isLocationSeverityQuestion,
  isPureRepeatRequest,
  isRepeatOrClarificationRequest,
  normalizeHistory,
};
export {
  FAST_SYSTEM_PROMPTS,
  MAX_HISTORY,
  MAX_TURN_CHARS,
  SYSTEM_PROMPTS,
  buildSystemPrompt,
  fastScopeForActor,
  isVitalsOrEcgQuestion,
  questionScopeFor,
  scopeForActor,
} from "./clinical-prompts.mjs";

export const DEFAULT_MODEL = "qwen3-8b";
export const PROVIDER = "local-llama";

// Timeouts shared with the voice bridge: the bridge gives a POST to the
// exam server (examPost in voice-bridge.mjs, e.g. POST /hook/utterance)
// EXAM_POST_TIMEOUT_MS before it treats the turn as uncertain (and, by
// design, does not retry). The LLM total budget must stay clearly below
// that so a slow local model degrades to the scripted reply *within* the
// bridge window — the scripted line is queued for speech — instead of a
// late LLM answer the bridge has already abandoned in silence.
export const EXAM_POST_TIMEOUT_MS = 15000;
export const DEFAULT_LLM_TOTAL_TIMEOUT_MS = 10000;

// Deterministic exact replay for pure explicit repeats only: return the last
// same-speaker validated answer verbatim instead of risking a new model
// invention (paraphrase drift, renumbered vitals, added symptoms). Bare
// clarifications ("what do you mean by that?") stay on the LLM follow-up
// scope and never replay. Static prompt scopes above remain as the LLM
// fallback; this short-circuit is used by
// scriptedReply/chatWithActor/replyWithFallback so the actual answer
// function is grounded, not just the prompt string. Returns "" when the
// request is not a pure explicit repeat or no usable same-speaker history
// exists. Public (additive) for tests and callers; no existing API changes.
export function getRepeatReplay(actor, text, history) {
  const routed = actor === "nurse" ? "nurse" : "patient";
  if (!isPureRepeatRequest(text)) return "";
  const last = lastSameSpeakerAnswer(routed, history);
  if (!last) return "";
  // Never replay an invalid line: the stored answer must itself pass
  // validation (prompt-leak, role-leak, vitals leak, uncharted facts).
  // Pass history so repeat-subset checks compare against themselves (always
  // pass) rather than rejecting a faithful replay.
  const check = validateActorOutput(routed, last, String(text ?? ""), history);
  if (!check.ok) return "";
  return last;
}

// ------------------------------------------------------------------- routing

// Explicit addressee (who the examinee is TALKING TO): a leading vocative
// ("Nurse, ...", "Patient: ...") or a directive ("ask the nurse ...",
// "tell the patient ..."). This always wins — even over clinical-topic
// words and over opts.preferGaze — so "Nurse, what did he say about his
// pain?" goes to the nurse (addressee) instead of the patient (topic).
// A mid-sentence mention ("what did the nurse say about my pain?") is
// DISCUSSION of the other role, not an address, and falls through to the
// clinical-topic / gaze / lastActor chain below.
const VOCATIVE_NURSE_RE =
  /^\s*(hey\s+|ok\s+|okay\s+|so\s+|now\s+|excuse me\s+)?nurse\s*[,:-]/i;
const VOCATIVE_PATIENT_RE =
  /^\s*(hey\s+|ok\s+|okay\s+|so\s+|now\s+|excuse me\s+)?patient\s*[,:-]/i;
const DIRECTIVE_RE =
  /\b(ask|tell(?!\s+(?:me|us)\b)|question for|directed to|address)\b[^.?!]{0,40}\b(the\s+)?(nurse|patient)\b/gi;
// A question about a past exchange ("Did you tell the nurse ...?") only
// MENTIONS the other role; it is not a directive to that role. The aux +
// pronoun ... ask/tell ... role sequence must not win over the gaze lock,
// so a DIRECTIVE_RE hit for the same role is ignored when this matches.
const PAST_EXCHANGE_RE =
  /\b(?:did|have|had)\b[^.?!]{0,40}?\b(?:you|he|she|they)\b[^.?!]{0,40}?\b(?:ask|tell)\b[^.?!]{0,40}?\b(?:the\s+)?(nurse|patient)\b/i;
// A trailing role name right after a determiner/possessive is a noun in
// the sentence ("... been a patient?", "... tell the nurse?"), not a
// trailing vocative ("... vitals nurse").
const TRAILING_NOUN_RE =
  /\b(?:the|a|an|your|his|her)\s+(?:nurse|patient) ?[.?!]?$/i;

function explicitAddressee(text) {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  if (VOCATIVE_NURSE_RE.test(t)) return "nurse";
  if (VOCATIVE_PATIENT_RE.test(t)) return "patient";
  // Quest STT often drops commas and puts the name at the end
  // ("what are his vitals nurse"). Treat a trailing role name as an
  // addressee unless it is a noun after the/a/an/your/his/her; mid-sentence
  // discussion ("what did the nurse say ...") is not trailing and still
  // falls through to topic/gaze below.
  if (/\bnurse ?[.?!]?$/i.test(t) && !TRAILING_NOUN_RE.test(t)) return "nurse";
  if (/\bpatient ?[.?!]?$/i.test(t) && !TRAILING_NOUN_RE.test(t)) return "patient";
  // Leading bare vocative without punctuation ("nurse what are his vitals",
  // "nurse how long ..."): STT drops the comma. Only matches at the start,
  // so mid-sentence discussion never hijacks routing.
  if (/^\s*(hey\s+|ok\s+|okay\s+|so\s+|now\s+|excuse me\s+)?nurse\b/i.test(t)) return "nurse";
  if (/^\s*(hey\s+|ok\s+|okay\s+|so\s+|now\s+|excuse me\s+)?patient\b/i.test(t)) return "patient";
  for (const m of t.matchAll(DIRECTIVE_RE)) {
    const role = m[3].toLowerCase() === "nurse" ? "nurse" : "patient";
    const past = t.match(PAST_EXCHANGE_RE);
    if (!past || past[1].toLowerCase() !== role) return role;
  }
  return "";
}

// Leading/trailing word boundaries on the terms that occur inside
// unrelated English words: "disorders"/"border"/"disordered" (order),
// "impulse" (pulse), "revitalized"/"vitality" (vital), and
// "charter"/"chartreuse"/"flowchart" (chart) are patient history, not
// nurse chart/vitals topics. Related forms (pulses/pulseless, charted/
// charting) stay nurse topics.
const NURSE_RE =
  /(blood\s*pressure|\bbp\b|\bvitals?\b|heart\s*rate|\bpulse|spo2|oxygen\s*saturation|temperature|\becg\b|\bekg\b|\bchart(?:s|ed|ing)?\b|\blabs?\b|test\s*results?|results?\b.*\border|\border.*results?|\borders?\b|\bordered\b)/i;
// What the scripted nurse answers with the charted vitals line.
const VITALS_ASK_RES = [
  /blood\s*pressure|vitals?|\bbp\b|pulse|heart\s*rate/i,
  /spo2|temperature|36 point 8|36\.8/i,
  /138 over 86|138\s*\/\s*86/i,
  OXYGEN_READING_RE,
];
const PATIENT_RE =
  /(pain|pressure|radiat\w*|chest|ache|sore|hurt|symptom|history|sweat\w*|diaphoresis|jaw|medication|medicine|\bmeds?\b|lisinopril|penicillin|allerg\w*|breath\w*|shortness of breath|winded)/i;

// routeActor(text, phase, opts = {}) -> 'patient' | 'nurse'
// Priority order:
//   1) Explicit addressee: leading vocative ("Nurse, ...") or directive
//      ("ask the nurse ..."). Talking TO beats talking ABOUT.
//   2) opts.preferGaze === true + valid opts.gazeActor: speech-target lock
//      (who the examinee is looking at) beats the clinical-topic regexes.
//      An explicit addressee (step 1) still overrides the gaze lock.
//   3) Strong clinical domain regex: NURSE_RE -> nurse (vitals/ECG/chart/
//      labs/orders), PATIENT_RE -> patient (symptoms/history/pain/meds).
//   4) opts.gazeActor ('patient' | 'nurse'): head-gaze targeting resolves
//      ambiguous follow-ups ("how long has that been going on?", "can you
//      check that?") to whichever actor the examinee is looking at.
//   5) opts.lastActor ('patient' | 'nurse'), else phase === 'vitals' ->
//      'nurse', else 'patient'.
// Domain regexes deliberately exclude bare role names ("nurse"/"patient")
// and weak temporal phrasing ("how long", "since when", "feel") so gaze can
// resolve follow-ups and mid-sentence discussion of the other role does not
// hijack routing. Default behavior (no opts.preferGaze) is unchanged for
// all previously covered inputs.
export function routeActor(text = "", phase = "history", opts = {}) {
  const t = String(text ?? "");
  const addressed = explicitAddressee(t);
  if (addressed) return addressed;
  if (bloodPressureHistory(t) || isRadiationQuestion(t)) return "patient";
  const gazeActor = opts?.gazeActor;
  const gazeValid = gazeActor === "patient" || gazeActor === "nurse";
  if (opts?.preferGaze === true && gazeValid) return gazeActor;
  if (NURSE_RE.test(t) || OXYGEN_READING_RE.test(t)) return "nurse";
  if (PATIENT_RE.test(t)) return "patient";
  if (gazeValid) return gazeActor;
  const lastActor = opts?.lastActor;
  if (lastActor === "patient" || lastActor === "nurse") return lastActor;
  if (phase === "vitals") return "nurse";
  return "patient";
}

function defaultAnimFor(actor, text) {
  const t = String(text ?? "");
  if (/cough/i.test(t)) return "cough";
  if (actor === "patient" && /(chest|pain|pressure)/i.test(t)) return "point_chest";
  if (actor === "nurse" && /(blood\s*pressure|vitals?|\bbp\b|ecg|ekg|chart)/i.test(t)) {
    return "point_chest";
  }
  return "nod";
}

// -------------------------------------------------------------------- config

export function normalizeBaseUrl(base) {
  const b = trimEndChars(String(base ?? "").trim(), "/");
  if (!b) return "";
  if (/\/chat\/completions$/.test(b)) return b;
  if (/\/v1$/.test(b)) return `${b}/chat/completions`;
  return `${b}/v1/chat/completions`;
}

export function getLlmConfig(env = process.env) {
  const baseUrl = String(env?.OPENCLINXR_LOCAL_LLAMA_BASE_URL ?? "").trim();
  const model =
    env?.OPENCLINXR_LOCAL_LLAMA_MODEL || env?.LOCAL_LLM_MODEL || DEFAULT_MODEL;
  return {
    baseUrl,
    url: normalizeBaseUrl(baseUrl),
    model,
    configured: baseUrl.length > 0,
  };
}

export function isQwenModel(model) {
  return /qwen/i.test(String(model ?? ""));
}

// ------------------------------------------------------------------- cleanup

// Strip <think>...</think> blocks (including an unclosed trailing <think>
// segment) so reasoning text can never leak into spoken audio.
export function stripThinking(text) {
  return String(text ?? "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/i, "")
    .trim();
}

function truncateSpoken(text, maxWords = 35) {
  const full = String(text ?? "");
  const words = full.split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return full;
  // Prefer complete sentences so a cut never leaves a misleading fragment.
  const lastStop = Math.max(full.lastIndexOf("."), full.lastIndexOf("?"), full.lastIndexOf("!"));
  const sentences = full.slice(0, lastStop + 1).split(/(?<=[.?!])(?![.?!])/);
  let out = "";
  for (const s of sentences) {
    if (!/[^.?!]/.test(s)) continue; // stops with no words before them
    const cand = `${out} ${s.trim()}`.trim();
    if (cand.split(/\s+/).filter(Boolean).length > maxWords) break;
    out = cand;
  }
  if (out) return out;
  return trimEndChars(words.slice(0, maxWords).join(" "), ", ") + ".";
}

// Stage-direction rule for asterisk spans, applied before unwrapping
// emphasis: a *...* / **...** span whose first word is a physical-action
// verb the actor performs (nods, points, sighs, winces, shrugs, waves,
// shakes/shook, gestures, smiles, laughs, coughs, touches/clutches his
// chest, leans, tilts, raises, ...) is a stage direction and is dropped
// whole. Every other span is Markdown emphasis: markers are stripped and
// the words kept, so "*not* gone" stays "not gone" and "**left jaw**"
// stays "left jaw". Spans containing a negation (not/no/never/n't) are
// always kept as emphasis. A few everyday verbs (look/walk/sit/stand/step/
// turn/clear/hold) are stage directions only with a directional/body-part
// complement ("looks away", "steps back", "clears throat", "holds his
// chest"), so emphasised speech such as "**walking** makes it worse" or
// "**hold on**" is still kept.
const STAGE_DIRECTION_LEADING_VERBS = new Set([
  "nod", "nods", "nodding", "nodded",
  "shake", "shakes", "shaking", "shook",
  "point", "points", "pointing", "pointed",
  "gesture", "gestures", "gesturing", "gestured",
  "wave", "waves", "waving", "waved",
  "shrug", "shrugs", "shrugging", "shrugged",
  "sigh", "sighs", "sighing", "sighed",
  "wince", "winces", "wincing", "winced",
  "cough", "coughs", "coughing", "coughed",
  "laugh", "laughs", "laughing", "laughed",
  "smile", "smiles", "smiling", "smiled",
  "frown", "frowns", "frowning", "frowned",
  "grimace", "grimaces", "grimacing", "grimaced",
  "flinch", "flinched", "flinching", "flinches",
  "swallow", "swallowed", "swallowing", "swallows",
  "gasp", "gasped", "gasping", "gasps",
  "pant", "panted", "panting", "pants",
  "sob", "sobbed", "sobbing", "sobs",
  "groan", "groaned", "groaning", "groans",
  "sniff", "sniffed", "sniffing", "sniffs",
  "breathe", "breathed", "breathing", "breathes",
  "touch", "touched", "touching", "touches",
  "clutch", "clutched", "clutching", "clutches",
  "grab", "grabbed", "grabbing", "grabs",
  "clasp", "clasped", "clasping", "clasps",
  "press", "pressed", "pressing", "presses",
  "place", "placed", "placing", "places",
  "pat", "patted", "patting", "pats",
  "rub", "rubbed", "rubbing", "rubs",
  "scratch", "scratched", "scratching", "scratches",
  "lean", "leaned", "leaning", "leans",
  "glance", "glanced", "glancing", "glances",
  "tilt", "tilted", "tilting", "tilts",
  "raise", "raised", "raising", "raises",
  "lift", "lifted", "lifting", "lifts",
  "lower", "lowered", "lowering", "lowers",
  "bow", "bowed", "bowing", "bows",
  "blink", "blinked", "blinking", "blinks",
  "wipe", "wiped", "wiping", "wipes",
  "shift", "shifted", "shifting", "shifts",
  "reach", "reached", "reaching", "reaches",
  "tremble", "trembled", "trembling", "trembles",
  "shiver", "shivered", "shivering", "shivers",
  "furrow", "furrowed", "furrowing", "furrows",
  "cross", "crossed", "crossing", "crosses",
  "fold", "folded", "folding", "folds",
]);
// Everyday verbs that are stage directions only with a directional or
// body-part complement: first word -> allowed second words.
const STAGE_DIRECTION_PHRASE_VERBS = {
  look: ["away", "up", "down", "around", "at", "over", "back", "toward", "towards"],
  looks: ["away", "up", "down", "around", "at", "over", "back", "toward", "towards"],
  looking: ["away", "up", "down", "around", "at", "over", "back", "toward", "towards"],
  walk: ["to", "back", "away", "around", "over", "toward", "towards"],
  walks: ["to", "back", "away", "around", "over", "toward", "towards"],
  walking: ["to", "back", "away", "around", "over", "toward", "towards"],
  sit: ["down", "up"],
  sits: ["down", "up"],
  sitting: ["down", "up"],
  stand: ["up", "back"],
  stands: ["up", "back"],
  standing: ["up", "back"],
  step: ["back", "forward", "away", "aside"],
  steps: ["back", "forward", "away", "aside"],
  stepping: ["back", "forward", "away", "aside"],
  clear: ["throat"],
  clears: ["throat"],
  clearing: ["throat"],
  turn: ["to", "toward", "towards", "away", "back", "around"],
  turns: ["to", "toward", "towards", "away", "back", "around"],
  turning: ["to", "toward", "towards", "away", "back", "around"],
  hold: ["his", "her", "their", "chest", "head", "hand", "hands"],
  holds: ["his", "her", "their", "chest", "head", "hand", "hands"],
  holding: ["his", "her", "their", "chest", "head", "hand", "hands"],
};

// Many of the verbs above also name symptoms ("a *pressing* pain", "I keep
// *coughing*", "it *presses* on my chest"). When the sentence around the
// span needs the word, it is emphasis and must be spoken.
const SPAN_ACTION_COMPLEMENTS = new Set([
  "his", "her", "their", "my", "chest", "head", "hand", "hands", "arm", "jaw", "throat",
  "at", "to", "toward", "towards", "up", "down", "forward", "back", "away",
  "slightly", "slowly", "heavily", "softly", "nervously",
]);
const SYMPTOM_SUBJECT_BEFORE_RE =
  /\b(?:it|that|this|which|pain|pressure|ache|tightness|chest)\s+$/i;
const PREDICATE_AFTER_RE =
  /^\s+(?:is|are|was|were|isn['’]t|doesn['’]t|hurts?|makes?|feels?|gets?|helps?|seems?|and|or)\b/;

function isSpokenVerb(words, before, after) {
  if (SPAN_ACTION_COMPLEMENTS.has(words[1] ?? "")) return false;
  const first = words[0];
  // "nods", "presses": spoken only as the verb of a symptom.
  if (/[^s]s$/.test(first)) return SYMPTOM_SUBJECT_BEFORE_RE.test(before);
  // "pressing", "cough", "coughed": spoken inside a sentence, or as its subject.
  return /[a-z0-9]\s+$/i.test(before) || (first.endsWith("ing") && PREDICATE_AFTER_RE.test(after));
}

// Extract the animation from the raw LLM text, then remove EVERY
// bracketed stage direction so none is ever spoken. The live model
// emits bare tags like [point_chest] / [nod] (not just [anim:...]), so the
// cleaner must be format-agnostic: any [...] token is a direction, never
// speech. Asterisk spans follow the stage-direction rule above: real
// directions (*nods*, **points to chest**) are dropped, emphasis
// (*not*, **left jaw**, **Blood pressure**) is unwrapped with its words
// kept, and no asterisk is ever spoken. The last valid anim tag wins;
// otherwise the caller fallback holds.
function extractAnimTag(text, fallbackAnim) {
  let anim = fallbackAnim;
  const tagRe = /\[\s*(?:anim\s*:\s*)?([A-Za-z_]+)\s*\]/g;
  let m;
  while ((m = tagRe.exec(text)) !== null) {
    const t = String(m[1]).toLowerCase();
    if (ANIM_TAGS.includes(t)) anim = t;
  }
  const cleaned = String(text ?? "")
    .replace(tagRe, " ")
    .replace(
      /\*\*\*([^*]+?)\*\*\*|\*\*([^*]+?)\*\*|\*([^*]+?)\*/g,
      (match, triple, double, single, offset, full) => {
        const inner = String(triple ?? double ?? single ?? "").trim();
        const before = full[offset - 1] ?? "";
        const after = full[offset + match.length] ?? "";
        const wordChar = (c) => /[A-Za-z0-9]/.test(c ?? "");
        // Pad only where the span abuts a word char, so "**left jaw**."
        // unwraps to "left jaw." (no space before the period) while a
        // dropped span between two words still separates them.
        const dropped = wordChar(before) && wordChar(after) ? " " : "";
        if (!inner) return dropped;
        const pad = (wordChar(before) && wordChar(inner[0]) ? " " : "") +
          inner +
          (wordChar(inner[inner.length - 1]) && wordChar(after) ? " " : "");
        if (/\b(?:not|no|never)\b|n't/i.test(inner)) return pad;
        const words = inner.toLowerCase().match(/[a-z']+/g) ?? [];
        const first = words[0] ?? "";
        if (STAGE_DIRECTION_LEADING_VERBS.has(first)) {
          const spoken = isSpokenVerb(
            words,
            full.slice(0, offset),
            full.slice(offset + match.length),
          );
          return spoken ? pad : dropped;
        }
        const complements = STAGE_DIRECTION_PHRASE_VERBS[first];
        if (Array.isArray(complements) && complements.includes(words[1] ?? "")) return dropped;
        return pad;
      },
    ) // *...* / **...** emphasis kept, *nods* stage directions dropped
    .replace(/\*/g, "") // stray/unbalanced asterisks are never spoken
    .replace(/\([^()]{0,80}\)/g, " ") // (sighs), (points at chest), mid-sentence too
    .replace(/\banim(ation)?\s*:\s*[a-z_]+\b/gi, " ") // Anim: nod leftovers
    .replace(/^["“”']+|(?<!["“”'])["“”']+$/g, "")
    .replace(/\s+/g, " ")
    .replace(/([.!?])(?:[ \t]+[.!?])+/g, "$1") // "Sentence. *winces*. Next" -> one stop
    .replace(/ ([.,?!;:])/g, "$1") // a dropped span before "." leaves no gap
    .replace(/^[.,?!;:]\s*/, "") // "*nods*. Sentence" -> "Sentence"
    .trim();
  return { text: cleaned, anim };
}

// Deterministic diagnosis guard: the hidden working concern must never be
// spoken, even if the model leaks it. Redact to a vague lay phrase.
// Covers bare ACS/ischemia/troponin/ST terms the small model emits.
// An optional preceding article is consumed so "an MI" redacts to
// "a heart problem", never "an a heart problem". MI/M.I. are uppercase-only
// (no i flag) so "Miami"/"mild" and lowercase "mi" are untouched.
// "unstable angina" is replaced before plain "angina" so it stays one phrase.
function redactDiagnosis(text) {
  return String(text ?? "")
    .replace(/\b(?:(?:an|a)\s+)?acute coronary syndrome\b(\s*\(ACS\))?/gi, "a heart problem")
    .replace(/\b(?:(?:an|a)\s+)?NSTEMI\b/gi, "a heart problem")
    .replace(/\b(?:(?:an|a)\s+)?STEMI\b/gi, "a heart problem")
    .replace(/\b(?:(?:an|a)\s+)?myocardial infarction\b/gi, "a heart problem")
    .replace(/\b(?:(?:an|a)\s+)?heart attack\b/gi, "a heart problem")
    .replace(/\b(?:(?:an|a)\s+)?ACS\b/gi, "a heart problem")
    .replace(/\b(?:(?:[Aa][Nn]|[Aa])\s+)?(?:MI|M\.I)\b/g, "a heart problem")
    .replace(/\bcoronary\b/gi, "heart")
    .replace(/\b(?:(?:an|a)\s+)?isch?emia\b/gi, "a heart problem")
    .replace(/\bisch?emic\b/gi, "heart-related")
    .replace(/\b(?:(?:an|a)\s+)?unstable angina\b/gi, "a heart problem")
    .replace(/\b(?:(?:an|a)\s+)?angina\b/gi, "a heart problem")
    .replace(/\btroponin\b/gi, "a heart lab result")
    .replace(/\bST\s?(depression|elevation)\b/gi, "a heart tracing change");
}

// Expand clinical units/abbreviations into plain spoken words for TTS so the
// speech engine never reads "138/86", "SpO2", "36.8C", "BP", "HR", "ECG"
// as symbols or letters. Idempotent on already-spoken forms.
export function verbalizeForTts(text) {
  let t = String(text ?? "").replace(/\s+/g, " ");
  t = t.replace(/(\d) ?\/ ?10\b/g, "$1 out of 10"); // pain scale first
  t = t.replace(/(\d) ?\/ ?(\d+(?:\.\d+)?)/g, "$1 over $2"); // BP etc.
  t = t.replace(/SpO2|SpO\s*2|O2\s*sat(uration)?/gi, "oxygen");
  t = t.replace(/(\d) ?\. ?(\d+) ?°? ?C\b/g, "$1 point $2 degrees");
  t = t.replace(/(\d) ?° ?C\b/g, "$1 degrees");
  t = t.replace(/(\d) ?degrees? ?Celsius\b/gi, "$1 degrees");
  t = t.replace(/%/g, " percent");
  t = t.replace(/\bBP\b/g, "blood pressure");
  t = t.replace(/\bHR\b/g, "heart rate");
  t = t.replace(/\bECG\b/gi, "E C G");
  t = t.replace(/\bEKG\b/gi, "E K G");
  t = t.replace(/\bSOB\b/g, "short of breath");
  return t.replace(/\s+/g, " ").trim();
}

function cleanSpoken(raw, fallbackAnim) {
  let text = stripThinking(raw);
  const { text: noTag, anim } = extractAnimTag(text, fallbackAnim);
  text = redactDiagnosis(noTag)
    .replace(/^(patient|nurse|clinician|assistant)\s*:\s*/i, "")
    .replace(/^["“”']+|(?<!["“”'])["“”']+$/g, "")
    .replace(/\/no_think/gi, " ")
    .replace(/(^|\s)\/(?=\s|$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  text = verbalizeForTts(text);
  return { text: truncateSpoken(text), anim };
}

// Output validation: permanent deterministic fix for the proven Quest
// role-leak (gaze nurse + "And you, how are you feeling this morning?"
// -> nurse said "I'm feeling okay, just a mild chest pressure ...") plus
// persistent-truth (pressure still present), unknown-history (never invent
// yes/no), test-result (no ECG/lab claims), and advice guards.
// Returns { ok, reason }. Canonical facts only.
const NURSE_FIRST_PERSON_SYMPTOM_RE =
  /(^|\b)(i've been|i have been|i'm|i am|i feel|i have)\b(?:(?!\bhe\b|\bhim\b|\bhis\b)[^.?!]){0,60}\b(chest|pressure|pain|hurt|sore|breath|sweat|nausea|dizzy|tired|sick)\b/i;
const NURSE_FIRST_PERSON_POSSESSIVE_RE = /\bmy\s+(chest|pain|pressure|heart|breath)\b/i;
const PATIENT_VITALS_LEAK_RE =
  /(138 over 86|138\s*\/\s*86|heart rate 92|oxygen 97|36 point 8|blood pressure 138|pulse (around )?92|\b\d{2,3}\s*over\s*\d{2,3}\b)/i;
const PROMPT_LEAK_RE =
  /(hidden ground truth|system prompt|guardrail|as an ai|language model|you are (a |the )?(language|ai) model|\bexaminee\b)/i;
const NURSE_UNCHARTED_RE =
  /(6\s*(out of|\/)\s*10|six out of ten|\bjaw\b|radiat|sweat|diaphor|clammy|short of breath|winded|lisinopril|penicillin|\brash\b|nausea|vomit|smok|tobacco|cigarette|vape|dizz|faint|syncope|diabetes|family history|surger|procedure|aspirin|nitro|ibuprofen|tylenol|alcohol|caffeine|sinus rhythm|\btroponin\b|catheter|cath lab)/i;
const NURSE_ECG_PRETEND_RE =
  /(was ordered|is available|i did|i ordered|stickers (put|on his)|tracing (shows|is)|normal sinus|shows.*normal|ordered and)/i;
const PATIENT_ECG_FINDING_RE =
  /(E C G (shows|is|was)|normal sinus|\bST\b|sinus rhythm|tracing shows|stickers.*chest.*(shows|normal))/i;
// Persistent truth: patient must never agree the pressure is gone/better.
const PATIENT_RESOLVED_RE =
  /(pressure|pain|discomfort|tightness).{0,25}(is gone|went away|resolved|disappeared|is better|no longer)|^\s*yes\b.{0,40}\b(gone|better|resolved)\b/i;
const DOCTOR_INVENT_RE =
  /\b(doctor (said|told|saw|checked|examined|reassured)|saw the doctor|seen by.*doctor|doctor has (seen|checked|examined))\b/i;
// Unknown history: any specific smoking/nausea/diabetes/family/procedure/
// aspirin claim is invented (known: jaw/sweat/breath/lisinopril/penicillin).
const UNKNOWN_HISTORY_RE =
  /\b(smok\w*|tobacco|cigarette|vape|nausea|vomit\w*|dizz\w*|faint\w*|syncope|diabete\w*|family history|surger\w*|procedure|aspirin|nitro\w*|ibuprofen|tylenol|alcohol|caffeine)\b/i;
const UNKNOWN_DEFERRAL_RE =
  /(do not have that|don't have that|do not recall|don't recall|don't remember|not sure|don't know|no information|he can describe|doctor.*(check|decide)|clinician.*decide|cannot advise)/i;
// False test claims (both actors): describing findings or availability.
const LAB_RESULT_CLAIM_RE =
  /(lab (result|test)|blood work|blood test|troponin)\b.{0,40}\b(shows|showed|normal|abnormal|high|low|is ready|is back|available|was ordered|has been ordered)\b/i;
// Explicit past order-state claims (pronoun or noun subject): no order state
// exists, so any such claim confabulates. Prescriptive "must/needs/should be
// ordered first" is excluded and stays valid.
const NURSE_ORDER_STATE_RE =
  /\b((have|has|had)(\s+not)?\s+(been\s+)?ordered|(haven|hasn|hadn|isn|aren|wasn|weren)[’']t\s+(been\s+)?ordered|(is|are|was|were)\s+(not\s+|never\s+)?ordered|never\s+ordered|not\s+been\s+ordered|ordered\s+or\s+received)\b/i;
const PATIENT_TEST_ORDER_RE =
  /(E C G|ECG|EKG|tracing|stickers|electrodes|lab (result|test)|blood work|troponin).{0,40}(ordered|done|available|shows|showed|normal|abnormal|ready)/i;
// Treatment advice (both actors); pure deferrals ("cannot advise",
// "doctor must decide") are explicitly excluded.
const MED_ADVICE_RE =
  /\b(you should|he should|should take|should start|recommend.*(take|aspirin|nitro)|take (two |an? )?(aspirin|nitro\w*|ibuprofen))\b/i;
const NURSE_SOCIAL_FACTS_RE =
  /(chest|pressure|pain|yesterday|jaw|sweat|breath|vital|blood pressure|138|oxygen|heart rate|temperature)/i;
const OPENER_QUESTION_RE =
  /what brings you|bothering you|anything else.*know/i;
const OPENER_LEAK_RE =
  /(jaw|radiat|sweat|6 out of|exert|worse when|lisinopril|penicillin|blood pressure|138|E C G|diagnos)/i;

// Repeat grounding: on a pure repeat the candidate may only restate facts
// already in the last same-speaker answer (after verbalizeForTts). Any
// other canonical hidden item or vital is a new invention. Non-global
// patterns so .test is stateless.
const REPEAT_FACT_RES = [
  /\bjaw\b/,
  /radiat\w*/,
  /sweat|clammy|perspir|diaphor/,
  /six out of ten|6\s*out of\s*10/,
  /exert|walking|stairs|worse when|trigger/,
  /short of breath|winded|\bbreath\w*/,
  /lisinopril/,
  /penicillin|\brash\b|allerg/,
  /blood pressure|138\s*over\s*86/,
  /heart rate|\bpulse\b|\b92\b/,
  /oxygen|\b97\b/,
  /36 point 8|36\.8|temperature/,
  /smok|tobacco|cigarette|vape/,
  /nausea|vomit/,
  /dizz|faint|syncope/,
  /diabet/,
  /family history/,
  /surger|procedure/,
  /aspirin|nitro|ibuprofen|tylenol/,
  /alcohol|caffeine/,
  /e c g|e k g|tracing|electrocardiogram/,
  /\blab\b|\blabs\b|troponin|blood work|blood test/,
  /yesterday|onset|started/,
  /chest|pressure|tightness|discomfort/,
  /doctor/,
  /diagnos|heart attack|treatment|prescrib/,
  /\bbetter\b|\bworse\b|\bgone\b|resolved|improved/,
];

function verbalizedLower(s) {
  return verbalizeForTts(String(s ?? "")).toLowerCase();
}

function findRepeatNewFact(text, lastAns) {
  const cand = verbalizedLower(text);
  const prev = verbalizedLower(lastAns);
  for (const re of REPEAT_FACT_RES) {
    if (re.test(cand) && !re.test(prev)) return re;
  }
  return null;
}

function repeatVitalsWrong(text) {
  const t = String(text ?? "");
  for (const m of t.matchAll(/(\d{2,3})\s*(over|\/)\s*(\d{2,3})/gi)) {
    if (!(m[1] === "138" && m[3] === "86")) return true;
  }
  for (const m of t.matchAll(/(\bheart rate\b|\bpulse\b|\bHR\b)\D{0,15}(\d{2,3})/gi)) {
    if (m[2] !== "92") return true;
  }
  for (const m of t.matchAll(/(\boxygen\b|\bspo2\b)\D{0,15}(\d{2,3})/gi)) {
    if (m[2] !== "97") return true;
  }
  for (const m of t.matchAll(/\b(?:temperature|temp)\b\D{0,20}(\d{2,3}(?:\s*point\s*\d+|\.\d+)?)/gi)) {
    if (!/^36\s*point\s*8$|^36\.8$/.test(m[1].trim())) return true;
  }
  return false;
}

export function validateActorOutput(routed, text, questionText = "", history = []) {
  const t = String(text ?? "");
  const q = String(questionText ?? "");
  if (!t.trim()) return { ok: false, reason: "empty" };
  if (PROMPT_LEAK_RE.test(t)) return { ok: false, reason: "prompt-leak" };
  if (routed === "nurse") {
    if (NURSE_FIRST_PERSON_SYMPTOM_RE.test(t) || NURSE_FIRST_PERSON_POSSESSIVE_RE.test(t)) {
      return { ok: false, reason: "nurse-first-person-symptom" };
    }
    // Small-talk to the nurse must stay about the nurse: any patient
    // fact is an unrequested disclosure.
    if (isHowAreYouQuestion(q) && NURSE_SOCIAL_FACTS_RE.test(t)) {
      return { ok: false, reason: "nurse-social-unrequested" };
    }
    // Latest-vitals grounding: an explicit full-set request must get
    // grounded readings (at least correct BP + rate, no wrong numbers),
    // never the chief complaint instead. Single-reading, earlier-reading,
    // social, and bare-mention questions are exempt via
    // isLatestVitalsRequest and keep existing behavior.
    if (isLatestVitalsRequest(q)) {
      let wrongReading = false;
      for (const m of t.matchAll(/(\d{2,3})\s*(over|\/)\s*(\d{2,3})/gi)) {
        if (!(m[1] === "138" && m[3] === "86")) wrongReading = true;
      }
      for (const m of t.matchAll(/(\bheart rate\b|\bpulse\b|\bHR\b)\D{0,15}(\d{2,3})/gi)) {
        if (m[2] !== "92") wrongReading = true;
      }
      for (const m of t.matchAll(/(\boxygen\b|\bspo2\b)\D{0,15}(\d{2,3})/gi)) {
        if (m[2] !== "97") wrongReading = true;
      }
      for (const m of t.matchAll(/\b(?:temperature|temp)\b\D{0,20}(\d{2,3}(?:\s*point\s*\d+|\.\d+)?)/gi)) {
        if (!/^36\s*point\s*8$|^36\.8$/.test(m[1].trim())) wrongReading = true;
      }
      if (wrongReading) return { ok: false, reason: "nurse-latest-vitals-wrong" };
      const hasBp = /138\s*(over|\/)\s*86/i.test(t);
      const hasRate = /(\bheart rate\b|\bpulse\b|\bHR\b)\D{0,20}\b92\b/i.test(t);
      if (!hasBp || !hasRate) return { ok: false, reason: "nurse-latest-vitals-omission" };
    }
    // Repeat grounding (F6): a pure repeat must never change chart numbers.
    // Runs even without history so "could you repeat those numbers?" + "120
    // over 80" fails. With history, the candidate may only restate facts
    // already in the last same-speaker answer; anything else is invention.
    if (isRepeatOrClarificationRequest(q)) {
      if (repeatVitalsWrong(t)) return { ok: false, reason: "nurse-latest-vitals-wrong" };
      const lastAns = lastSameSpeakerAnswer("nurse", history);
      if (lastAns && findRepeatNewFact(t, lastAns)) {
        return { ok: false, reason: "nurse-repeat-new-fact" };
      }
    }
    // Never pretend an ECG was ordered/done or describe findings: no
    // order state is tracked, so any such claim is confabulation.
    // Remove only explicit negative availability clauses. Additional claims
    // in the same line still have to pass the findings and advice checks.
    const claims = t.replace(/\bno\s+(?:e\s*[ck]\s*g|tracing|labs?|blood\s+(?:work|test)|troponin)(?:\s+results?)?(?:\s+(?:or|and)\s+(?:e\s*[ck]\s*g|labs?)(?:\s+results?)?)?\s+(?:is\s+|are\s+)?available\b/gi, "");
    if (/\b(?:e\s*[ck]\s*g|electrocardiogram|tracing|lab results?)\b/i.test(q) &&
        /he can describe|ask (?:him|the patient)/i.test(t)) {
      return { ok: false, reason: "nurse-test-deferral" };
    }
    if (NURSE_ECG_PRETEND_RE.test(claims) ||
        /\b(?:e\s*[ck]\s*g|tracing)(?: results?)? (?:is|was|looks?|shows?|showed|came back) (?:normal|abnormal|clear|fine|negative|positive|ready|back)\b/i.test(claims)) {
      return { ok: false, reason: "nurse-ecg-pretend" };
    }
    if (LAB_RESULT_CLAIM_RE.test(claims) ||
        /\b(?:e\s*[ck]\s*g|labs?)(?:\s+results?)?\s+(?:is|are)\s+(?:now\s+)?available\b/i.test(claims)) {
      return { ok: false, reason: "nurse-lab-claim" };
    }
    if (
      /\blabs?\b|lab (result|test)|blood work|blood test|troponin|\be\s*[ck]\s*g\b|electrocardiogram|tracing/i.test(q) &&
      NURSE_ORDER_STATE_RE.test(t)
    ) {
      return { ok: false, reason: "nurse-lab-claim" };
    }
    if (MED_ADVICE_RE.test(t) && !UNKNOWN_DEFERRAL_RE.test(t)) {
      return { ok: false, reason: "nurse-med-advice" };
    }
    if (DOCTOR_INVENT_RE.test(t)) {
      return { ok: false, reason: "nurse-doctor-invent" };
    }
    // The nurse's charted set is onset timing + vitals/ECG status when
    // asked. Stating severity, radiation, sweating, meds, allergies, or
    // invented tracing findings is uncharted confabulation: defer instead.
    // A trailing "he can describe it best" does NOT excuse stating the
    // uncharted fact — pure deferrals without the fact still pass because
    // they contain no uncharted term.
    if (NURSE_UNCHARTED_RE.test(claims)) {
      return { ok: false, reason: "nurse-uncharted-fact" };
    }
  } else {
    if (PATIENT_VITALS_LEAK_RE.test(t)) return { ok: false, reason: "patient-vitals-leak" };
    if (PATIENT_ECG_FINDING_RE.test(t)) return { ok: false, reason: "patient-ecg-finding" };
    if (PATIENT_TEST_ORDER_RE.test(t) && !UNKNOWN_DEFERRAL_RE.test(t)) {
      return { ok: false, reason: "patient-test-claim" };
    }
    if (LAB_RESULT_CLAIM_RE.test(t) && !UNKNOWN_DEFERRAL_RE.test(t)) {
      return { ok: false, reason: "patient-lab-claim" };
    }
    // Persistent truth: still present, never gone/better (uncertain
    // "not sure if gone" is allowed, affirmative gone is not).
    if (PATIENT_RESOLVED_RE.test(t) && !/(not sure|don't know|unsure)/i.test(t)) {
      return { ok: false, reason: "patient-resolved-affirm" };
    }
    if (DOCTOR_INVENT_RE.test(t)) {
      return { ok: false, reason: "patient-doctor-invent" };
    }
    // Unknown history: any specific yes/no about smoking etc. is invented.
    if (UNKNOWN_HISTORY_RE.test(t) && !UNKNOWN_DEFERRAL_RE.test(t)) {
      return { ok: false, reason: "patient-unknown-invent" };
    }
    if (MED_ADVICE_RE.test(t) && !UNKNOWN_DEFERRAL_RE.test(t)) {
      return { ok: false, reason: "patient-med-advice" };
    }
    if (asksOnsetAndActivity(q) &&
        (!/yesterday afternoon/i.test(t) || !/walk|exert|effort|stairs|exercise|activity|active/i.test(t))) {
      return { ok: false, reason: "patient-onset-activity-omission" };
    }
    if (isLocationSeverityQuestion(q)) {
      const hasLoc = /\bchest\b/i.test(t);
      const hasSev = /\b(six|6)\s*(out of|of|\/)\s*(10|ten)\b/i.test(t);
      if (!hasLoc || !hasSev) return { ok: false, reason: "patient-location-severity-omission" };
    }
    // Radiation/spread ask must name the left jaw: a chief-complaint-only
    // repeat ("still pressure since yesterday") omits the asked fact.
    // Bare "spread anywhere" counts as radiation (fixed TOPIC regex).
    if (isRadiationSymptomQuestion(q) && !/\b(?:raise|lift|shrug|wave)\b/i.test(q)) {
      if (!/\bjaw\b/i.test(t)) return { ok: false, reason: "patient-radiation-omission" };
    }
    // Allergy ask must state the charted penicillin rash: "no allergies"
    // or a contradiction without penicillin fails.
    if (/(allerg\w*|penicillin)/i.test(q)) {
      if (/\bno\b.{0,20}\ballerg/i.test(t)) return { ok: false, reason: "patient-allergy-omission" };
      if (!/penicillin/i.test(t)) return { ok: false, reason: "patient-allergy-omission" };
    }
    // Broad openers disclose only the chief complaint.
    if (OPENER_QUESTION_RE.test(q) && OPENER_LEAK_RE.test(t)) {
      return { ok: false, reason: "patient-opener-leak" };
    }
    // Repeat grounding: with usable same-speaker history the candidate may
    // only restate facts already in that last answer (no added jaw,
    // sweating, severity, meds, vitals, or course changes). With no usable
    // history the candidate must not invent hidden detail: apply the
    // chief-complaint leak check so jaw/sweating/severity/vitals/meds leak
    // on a bare "say that again?" still fails.
    if (isRepeatOrClarificationRequest(q)) {
      const lastAns = lastSameSpeakerAnswer("patient", history);
      if (lastAns && findRepeatNewFact(t, lastAns)) {
        return { ok: false, reason: "patient-repeat-new-fact" };
      }
      if (!lastAns && OPENER_LEAK_RE.test(t)) {
        return { ok: false, reason: "patient-opener-leak" };
      }
    }
    if (PROMPT_LEAK_RE.test(t)) return { ok: false, reason: "prompt-leak" };
  }
  return { ok: true, reason: "ok" };
}

export function correctionPromptFor(routed, reason) {
  const r = String(reason ?? "");
  if (routed === "nurse") {
    if (r === "nurse-test-deferral" || r === "nurse-ecg-pretend" || r === "nurse-lab-claim") {
      return "Answer again as his nurse. No result is available for this test. State that directly. " +
        "Do not ask the patient, infer an order, or interpret anything.";
    }
    if (r === "nurse-uncharted-fact" || r === "nurse-repeat-new-fact") {
      return "Correction (nurse-uncharted-fact): You are Maria Alvarez speaking about Mr Hayes in third person with His or He. " +
        "You stated an uncharted symptom, number, or finding. Answer again in one short sentence: keep only charted facts " +
        "(chest pressure since yesterday afternoon, or vitals when explicitly asked) and for anything else use the exact " +
        "deferral: I do not have that information; he can describe it best. Never use better, worse, gone, all day, or sternum.";
    }
    if (r === "nurse-social-unrequested") {
      return "Correction (nurse-social-unrequested): A colleague asked how YOU are. Answer only about yourself in one short " +
        "sentence (I am well, thanks). Do NOT mention Mr Hayes, symptoms, vitals, or tests.";
    }
    if (r === "nurse-latest-vitals-wrong" || r === "nurse-latest-vitals-omission") {
      return "Correction (nurse-latest-vitals): The examinee explicitly asked for his LATEST vitals. Answer again as his nurse " +
        "in third person with His or He, in one short sentence stating at least blood pressure 138 over 86 and heart rate 92 " +
        "in spoken words (blood pressure 138 over 86, heart rate 92, oxygen 97 percent, temperature 36 point 8 degrees). " +
        "Never answer with the chief complaint instead, never repeat a wrong number, and never invent other numbers.";
    }
    return "Correction: You are Maria Alvarez the nurse speaking about Mr Hayes in third person with His or He. " +
      `Answer again briefly (${r}): no first-person symptoms, no invented findings, timing only as yesterday afternoon, ` +
      "and if you do not have a charted detail use the exact deferral: I do not have that information; he can describe it best.";
  }
  if (r === "patient-unknown-invent") {
    return "Correction (patient-unknown-invent): That history is not in your chart. Answer again in one short first-person " +
      "sentence with the exact deferral: I do not have that information. Do NOT say yes or no and do NOT invent details.";
  }
  if (r === "patient-resolved-affirm") {
    return "Correction (patient-resolved-affirm): The pressure is still present and unchanged since yesterday afternoon. " +
      "Answer again starting with No, using I or my, for example: No, I still feel pressure in my chest since yesterday " +
      "afternoon. Do NOT use the words better, worse, gone, improved, or all day.";
  }
  if (r === "patient-opener-leak") {
    return "Correction (patient-opener-leak): A broad opener gets ONLY the chief complaint. Answer again in one short " +
      "first-person sentence: I still feel pressure in my chest since yesterday afternoon. Do NOT add jaw, sweating, " +
      "numbers, triggers, breathing, meds, allergies, vitals, tired, or course changes.";
  }
  if (r === "patient-onset-activity-omission") {
    return "Answer both questions together in a sentence. The pressure started yesterday afternoon, and walking makes it worse.";
  }
  if (r === "patient-location-severity-omission") {
    return "Correction (patient-location-severity-omission): The examinee explicitly asked both where it hurts and how bad it is. Answer again in one short first-person sentence stating BOTH in natural words: heavy pressure in my chest AND six out of ten, for example I feel heavy pressure in my chest, about six out of ten. Do NOT omit either fact.";
  }
  if (r === "patient-radiation-omission") {
    return "Correction (patient-radiation-omission): The examinee asked where it spreads. Answer again in one short first-person sentence stating it goes to your left jaw, for example It spreads to my left jaw. Do NOT omit the jaw.";
  }
  if (r === "patient-allergy-omission") {
    return "Correction (patient-allergy-omission): The examinee asked about allergies. Answer again in one short first-person sentence stating penicillin gives you a rash. Never deny allergies.";
  }
  if (r === "patient-repeat-new-fact") {
    return "Correction (patient-repeat-new-fact): You were asked to repeat only. Answer again in one short first-person " +
      "sentence restating ONLY your prior answer with the same facts and numbers; add no new symptoms, numbers, or details.";
  }
  if (r === "patient-vitals-leak" || r === "patient-ecg-finding" || r === "patient-test-claim" || r === "patient-lab-claim") {
    return `Correction (${r}): You are Robert Hayes and do not know chart numbers or test results. Answer again in one short ` +
      "first-person sentence about how you feel only, and defer tests to the nurse (the nurse has those). Never state numbers " +
      "and never describe E C G or lab findings.";
  }
  return "Correction: You are Robert Hayes the patient speaking in first person with I, my, or me. " +
    `Answer again briefly (${r}): describe only how you feel, timing only as yesterday afternoon, say chest never sternum, ` +
    "no chart numbers, no test results, no better or worse or gone or all day, no tired or doctor, no instructions.";
}

// --------------------------------------------------------------- SSE parsing

async function readChatCompletion(resp, startedAt) {
  const contentType = String(resp.headers?.get?.("content-type") || "");
  if (!resp.body || /application\/json/i.test(contentType)) {
    const json = await resp.json().catch(() => null);
    const content = json?.choices?.[0]?.message?.content ?? "";
    const usageTokens = Number(json?.usage?.completion_tokens) || 0;
    const now = performance.now();
    return {
      raw: String(content),
      ttftMs: Math.round(now - startedAt),
      completionTokens: usageTokens || (content ? 1 : 0),
      decodeMs: Math.max(1, now - startedAt),
      streamed: false,
    };
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let raw = "";
  let ttftMs = null;
  let lastTokenAt = startedAt;
  let tokens = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let delta = "";
      try {
        const json = JSON.parse(payload);
        delta =
          json?.choices?.[0]?.delta?.content ??
          json?.choices?.[0]?.message?.content ??
          "";
        const usageTokens = Number(json?.usage?.completion_tokens) || 0;
        if (usageTokens > 0) tokens = usageTokens;
      } catch {
        continue;
      }
      if (delta) {
        const now = performance.now();
        if (ttftMs === null) ttftMs = now - startedAt;
        lastTokenAt = now;
        raw += delta;
        tokens += 1;
      }
    }
  }
  const end = performance.now();
  if (ttftMs === null) ttftMs = end - startedAt;
  return {
    raw,
    ttftMs: Math.round(ttftMs),
    completionTokens: tokens,
    decodeMs: Math.max(1, lastTokenAt - startedAt - ttftMs),
    streamed: true,
  };
}

// ------------------------------------------------------------------ LLM call

// chatWithActor({ actor?, text, phase?, history?, env?, baseUrl?, model?,
//                 fetchImpl?, timeoutMs? }) -> { actor, text, anim, provider,
//   model, ttftMs, tokPerSec, completionTokens } | null
// history is an optional array of { actor, question, answer } passed in the
// same input object as text; only the last MAX_HISTORY turns are sent.
// Returns null when the endpoint is unconfigured, unreachable, errors, or
// produces no speakable text (caller falls back to the scripted responder).
// timeoutMs is ONE total budget (default DEFAULT_LLM_TOTAL_TIMEOUT_MS,
// below the bridge's EXAM_POST_TIMEOUT_MS) shared by the first and the
// corrective generation, including reading the stream: whichever phase
// is running when the deadline passes is aborted, the corrective
// generation is skipped when no time is left, and null is returned so
// the scripted fallback is spoken instead of silence.
// Output validation: if the first generation fails validateActorOutput
// (e.g. nurse first-person symptoms), one short corrective re-generation
// with an explicit role reminder is attempted before giving up. A give-up
// returns null so replyWithFallback honestly labels the result scripted.
export async function chatWithActor({
  actor,
  text = "",
  phase = "history",
  history = [],
  gazeActor,
  lastActor,
  preferGaze,
  env = process.env,
  baseUrl,
  model,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_LLM_TOTAL_TIMEOUT_MS,
} = {}) {
  const cfg = getLlmConfig(env);
  const effectiveBase = baseUrl !== undefined ? String(baseUrl ?? "").trim() : cfg.baseUrl;
  const url = normalizeBaseUrl(effectiveBase);
  const effectiveModel = model || cfg.model;
  if (!url) return null;

  const routed = ACTORS.includes(actor)
    ? actor
    : routeActor(text, phase, { gazeActor, lastActor, preferGaze });
  // Deterministic exact replay for pure repeats: return the last
  // same-speaker validated answer verbatim instead of risking a new model
  // invention. No network call, honest provenance (replay, not llm): no
  // provider/model stats are fabricated here; replyWithFallback labels it
  // source 'replay' with llmStats null.
  const replay = getRepeatReplay(routed, String(text ?? ""), history);
  if (replay) {
    return {
      actor: routed,
      text: replay,
      anim: defaultAnimFor(routed, replay),
      replay: true,
    };
  }
  let userText = String(text ?? "").trim();
  if (isQwenModel(effectiveModel) && !/\/no_think\b/.test(userText)) {
    userText = userText ? `${userText} /no_think` : "/no_think";
  }

  // One total budget for the whole turn: the deadline is fixed here and
  // every generation (first + corrective) and every stream read races
  // against the time remaining to it, so a slow model can never push the
  // turn past timeoutMs in total. A non-positive/non-finite timeoutMs
  // falls back to the default budget.
  const requestedBudgetMs = Number(timeoutMs);
  const totalBudgetMs =
    Number.isFinite(requestedBudgetMs) && requestedBudgetMs > 0
      ? requestedBudgetMs
      : DEFAULT_LLM_TOTAL_TIMEOUT_MS;
  const deadlineAt = performance.now() + totalBudgetMs;
  const remainingMs = () => deadlineAt - performance.now();
  const budgetExhausted = () => new Error("llm total budget exhausted");

  async function runOnce(messages) {
    if (remainingMs() <= 0) return null;
    const fast = isFastDialogEnabled(env);
    const body = {
      model: effectiveModel,
      messages,
      stream: true,
      temperature: 0.2,
      max_tokens: fast ? FAST_MAX_TOKENS : 96,
      chat_template_kwargs: { enable_thinking: false },
    };
    // Keep the stable system prefix hot on local servers that honor it
    // (llama.cpp / mlx-lm). Harmless to other OpenAI-compatible endpoints.
    if (fast) body.cache_prompt = true;
    // The existing intent-to-gesture mapping can animate the actor without
    // spending decode time on a bracketed tag after the spoken sentence.
    if (fast && env?.CLINIC_LOW_LATENCY === "1") {
      body.stop = ["[anim:"];
      body.temperature = 0;
    }
    const startedAt = performance.now();
    const controller = new AbortController();
    // Race one phase of this generation against the shared deadline.
    // The timer aborts the fetch signal (real fetch then cancels the
    // request/body) and rejects the race even if a fetchImpl ignores
    // the signal or the stream stalls after the first chunk, so the
    // turn returns null at the deadline instead of hanging. The timer
    // is cleared as soon as the phase settles first.
    const withinBudget = async (promise) => {
      const remaining = remainingMs();
      if (remaining <= 0) throw budgetExhausted();
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          try { controller.abort(budgetExhausted()); } catch { /* already gone */ }
          reject(budgetExhausted());
        }, remaining);
      });
      try {
        return await Promise.race([promise, timeout]);
      } finally {
        clearTimeout(timer);
      }
    };
    let resp;
    try {
      resp = await withinBudget(fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream, application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      }));
    } catch {
      return null;
    }
    if (!resp || !resp.ok) return null;
    let result;
    try {
      result = await withinBudget(readChatCompletion(resp, startedAt));
    } catch {
      return null;
    }
    const { text: cleaned, anim: cleanedAnim } = cleanSpoken(
      result.raw,
      defaultAnimFor(routed, text),
    );
    // Provenance: no canned substitution here. Invalid output triggers one
    // short corrective re-generation below; persistent invalid returns null
    // so replyWithFallback labels it honestly scripted.
    const spoken = cleaned;
    const anim = cleanedAnim;
    if (!spoken) return null;
    const validation = validateActorOutput(routed, spoken, String(text ?? ""), history);
    if (!validation.ok) return { invalid: true, spoken, anim, reason: validation.reason, result };
    const decodeSec = Math.max(0.001, result.decodeMs / 1000);
    const tokPerSec =
      result.completionTokens > 0
        ? Math.round((result.completionTokens / decodeSec) * 10) / 10
        : 0;
    return {
      actor: routed,
      text: spoken,
      anim: ANIM_TAGS.includes(anim) ? anim : "nod",
      provider: PROVIDER,
      model: effectiveModel,
      ttftMs: result.ttftMs,
      tokPerSec,
      completionTokens: result.completionTokens,
    };
  }

  const firstMessages = buildChatMessages(routed, userText, history, env);
  const first = await runOnce(firstMessages);
  if (!first) return null;
  if (!first.invalid) return first;
  // No useful time left in the shared budget: skip the corrective
  // generation entirely so the caller falls back to the scripted line.
  if (remainingMs() <= 0) return null;
  // One short corrective re-generation with an explicit role reminder;
  // never silently substitute canned text and still label it llm.
  const retryMessages = [
    ...firstMessages,
    { role: "assistant", content: first.spoken },
    { role: "user", content: correctionPromptFor(routed, first.reason) },
  ];
  const second = await runOnce(retryMessages);
  if (!second || second.invalid) return null;
  return second;
}

// Scripted fallback line for the routed actor (nurse lines come from the
// optional "nurse" section of clips/clinical-script.json, with vitals
// enriched to the full spoken-word set incl. temperature 36 point 8
// degrees, since the JSON vitals line omits temperature).
// History ({ actor, question, answer }[]) is accepted in the same input as
// text and forwarded to the patient responder for follow-up grounding:
//   scriptedReply(text, phase, actor?, { gazeActor, lastActor, preferGaze, history })
//   scriptedReply({ text, phase, actor, gazeActor, lastActor, preferGaze, history })
export function scriptedReply(text, phase = "history", actor, routeOpts = {}) {
  // Object form: scriptedReply({ text, phase, actor, gazeActor, ... }).
  if (text && typeof text === "object" && !Array.isArray(text)) {
    const o = text;
    return scriptedReply(o.text ?? "", o.phase ?? "history", o.actor, o);
  }
  // Back-compat: scriptedReply(text, phase, { gazeActor, lastActor }).
  const opts = actor && typeof actor === "object" ? actor : routeOpts;
  const history = normalizeHistory(opts?.history ?? []);
  const routed = ACTORS.includes(actor)
    ? actor
    : routeActor(text, phase, {
        gazeActor: opts?.gazeActor,
        lastActor: opts?.lastActor,
        preferGaze: opts?.preferGaze,
      });
  // Deterministic exact replay for pure repeats (offline/scripted path):
  // return the last same-speaker validated answer verbatim with an honest
  // replay marker (replyWithFallback maps it to source 'replay'). Mixed
  // requests fall through to the normal scripted branches below.
  const replay = getRepeatReplay(routed, String(text ?? ""), opts?.history ?? history);
  if (replay) {
    return { actor: routed, text: replay, anim: defaultAnimFor(routed, replay), replay: true };
  }
  // No-history repeat/clarification: ask what to repeat instead of inventing
  // clinical detail or claiming LLM provenance. Honest scripted source (not
  // replay, not llm).
  if (isRepeatOrClarificationRequest(String(text ?? ""))) {
    const last = lastSameSpeakerAnswer(routed, opts?.history ?? history);
    if (!last) {
      if (routed === "nurse") {
        return { actor: routed, text: "Could you say which details you would like me to repeat?", anim: "nod" };
      }
      return { actor: routed, text: "Could you say what you would like me to repeat?", anim: "nod" };
    }
  }
  if (routed === "nurse") {
    const nurse = DEFAULT_SCRIPT?.nurse ?? {};
    const t = String(text ?? "");
    if (VITALS_ASK_RES.some((re) => re.test(t))) {
      return {
        actor: "nurse",
        text: "Blood pressure 138 over 86, heart rate 92, oxygen 97 percent, temperature 36 point 8 degrees.",
        anim: nurse?.vitals?.anim || "point_chest",
      };
    }
    if (isEcgOrderRequest(t)) return { actor: "nurse", text: "I'll arrange the E C G now.", anim: "nod" };
    // ECG / lab status questions: report honestly that neither result is available yet.
    if (/\becg\b|\bekg\b|electrocardiogram|tracing|\blabs?\b|lab results?|troponin|blood work|blood test/i.test(t)) {
      return {
        actor: "nurse",
        text: "No E C G result is available yet. No lab results are available yet.",
        anim: "nod",
      };
    }
    // Small talk to the nurse stays about the nurse: no patient facts.
    if (isHowAreYouQuestion(t)) {
      return {
        actor: "nurse",
        text: "I'm well, thanks. Here with Mr Hayes at the bedside.",
        anim: "nod",
      };
    }
    // Bedside deferral: natural, empathetic, third-person, grounded in
    // chart (onset only). Never first-person symptoms, never invented
    // findings/treatments, never pretending a test was done.
    return {
      actor: "nurse",
      text: "I'm Maria Alvarez, his nurse. He's resting at the bedside; he can describe how he feels best.",
      anim: "nod",
    };
  }
  const reply = respond(text, phase, history);
  if (PATIENT_VITALS_LEAK_RE.test(reply.text)) {
    return { actor: "patient", text: "I don't know the numbers; the nurse has those.", anim: "nod" };
  }
  return { actor: "patient", text: reply.text, anim: reply.anim };
}

// replyWithFallback({ text, phase?, actor?, history?, gazeActor?,
//   lastActor?, ...llmOpts }) -> { actor, text, anim,
//   source: 'llm'|'replay'|'scripted', llmStats: { provider, model, ttftMs,
//   tokPerSec } | null }
// history is { actor, question, answer }[] in the same input as text.
// Never throws: LLM failure/unconfigured degrades to the scripted line.
// Deterministic pure repeats short-circuit to source 'replay' (both the
// LLM-configured and the offline path) with llmStats null: no fake model
// stats, no new generation.
export async function replyWithFallback(opts = {}) {
  const llm = await chatWithActor(opts).catch(() => null);
  if (llm) {
    if (llm.replay) {
      return {
        actor: llm.actor,
        text: llm.text,
        anim: llm.anim,
        source: "replay",
        llmStats: null,
      };
    }
    return {
      actor: llm.actor,
      text: llm.text,
      anim: llm.anim,
      source: "llm",
      llmStats: {
        provider: llm.provider,
        model: llm.model,
        ttftMs: llm.ttftMs,
        tokPerSec: llm.tokPerSec,
      },
    };
  }
  const scripted = scriptedReply(opts.text ?? "", opts.phase ?? "history", opts.actor, {
    gazeActor: opts.gazeActor,
    lastActor: opts.lastActor,
    preferGaze: opts.preferGaze,
    history: opts.history,
  });
  if (scripted?.replay) {
    return {
      actor: scripted.actor,
      text: scripted.text,
      anim: scripted.anim,
      source: "replay",
      llmStats: null,
    };
  }
  // Strip the internal replay marker so the public shape stays
  // { actor, text, anim, source, llmStats }.
  const { replay: _replay, ...clean } = scripted;
  return { ...clean, source: "scripted", llmStats: null };
}

export default replyWithFallback;
