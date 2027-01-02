import { isEcgOrderRequest, OXYGEN_READING_RE } from "./case-progress.mjs";

export const isRecreationalDrugQuestion = text => /\b(?:recreational|illegal|street)\s+drugs?\b/i.test(String(text ?? ""));

// History questions must be distinguished from requests for chart readings.
const HYPERTENSION_RE = /high blood pressure|hypertension/i;
const BP_READING_OR_MEDS_RE = /pills?|medic|tablets?|taking|reading|what is/i;
export function bloodPressureHistory(text) {
  const t = String(text ?? "");
  if (!HYPERTENSION_RE.test(t) && !/blood pressure/i.test(t)) return null;
  if (/family|runs? in|at home/i.test(t)) return "I do not have that information.";
  // "Can I take your blood pressure?" asks for a reading, so "for" is required.
  if (/\btake\b[^.?!]{0,40}\bfor\s+(?:your\s+|high\s+)?blood pressure\b|\bblood pressure\s+usually\s+high\b/i.test(t)) return "I take lisinopril.";
  if (HYPERTENSION_RE.test(t) && !BP_READING_OR_MEDS_RE.test(t)) return "Yes, I take lisinopril for blood pressure.";
  return null;
}

// "go to" and "travel" count only when the pain is what moves, so "Did you
// travel anywhere?" and "When did you go to the doctor?" are not radiation asks.
const RADIATION_RES = [
  /\b(?:radiat|spread)\w*|\bjaw\b/i,
  /\b(?:pain|pressure|ache|discomfort|it|that)\s+(?:in\s+your\s+chest\s+)?(?:ever\s+)?(?:goes|go|moves?|travels?)\s+(?:to|into|anywhere|up|down)\b/i,
];
export function isRadiationQuestion(text) {
  const t = String(text ?? "");
  if (/\bfamily\s+history\b/i.test(t)) return false;
  return RADIATION_RES.some((re) => re.test(t));
}

// Ignore the equipment name when looking for symptoms near a limb.
export function isRadiationSymptomQuestion(text) {
  const t = String(text ?? "").replace(/blood\s+pressure/gi, "blood-pressure");
  const symptom = "(?:pain\\w*|ach\\w*|hurt\\w*|numb\\w*|tingl\\w*|weak\\w*|feel\\w*|pressure)";
  const part = "(?:arm|neck|shoulder)s?";
  const near = new RegExp(`\\b${symptom}\\b[^?.;!]{0,40}\\b${part}\\b|\\b${part}\\b[^?.;!]{0,40}\\b${symptom}\\b`, "i");
  return isRadiationQuestion(text) || (!isExamConsentQuestion(text) && near.test(t.replace(/blood-pressure/gi, "BP")));
}
const RADIATION_TOPIC_RE = { test: isRadiationSymptomQuestion };
// Asking whether an examined place hurts is a symptom question, not consent.
export function isExamConsentQuestion(text) {
  const t = String(text ?? "");
  return /\b(?:cuff|examine|put a hand|touch|palpate)\b/i.test(t) && !/\b(?:hurt\w*|pain\w*|tender\w*|sore\w*)\b/i.test(t);
}
const EXAM_CONSENT_RE = { test: isExamConsentQuestion };

// Clinical case prompts and prompt-building helpers for llm-actor.mjs:
// system/fast prompts, topic scopes, and chat-message construction for
// the Robert Hayes / Maria Alvarez exam case. llm-actor.mjs re-exports
// every symbol below that it previously exported, so existing imports
// from ./llm-actor.mjs are unchanged.

export const ACTORS = ["patient", "nurse"];
export const ANIM_TAGS = ["idle", "breathe", "nod", "cough", "point_chest", "wave"];

// Bounded conversation history for follow-up grounding: only the most
// recent turns are sent to the LLM, keeping prompts short and TTFT low.
export const MAX_HISTORY = 6;
export const MAX_TURN_CHARS = 200;

// Optional fast dialog for local Qwen real generation latency:
// CLINIC_FAST_DIALOG=1 uses a compact cache-friendly stable role prompt
// (identical system bytes for a given actor across questions/history) with
// dynamic per-question constraints appended AFTER the stable prefix (to the
// final user turn). Total prefill is smaller and the system prefix stays
// KV-cache hot across turns. Default (unset) behavior is unchanged.
export const FAST_MAX_TOKENS = 60;

export function isFastDialogEnabled(env) {
  // Explicit env object always wins over process.env (even when the key is
  // absent, which means off). Only an undefined argument falls back to
  // process.env so live callers without an env still respect the flag.
  if (env !== undefined) {
    return String(env?.CLINIC_FAST_DIALOG ?? "") === "1";
  }
  try {
    return String(process?.env?.CLINIC_FAST_DIALOG ?? "") === "1";
  } catch {
    return false;
  }
}

// Compact stable role prompts: same bytes for every request for that actor.
// They still carry the hidden ground truth (disclose ONLY when explicitly
// asked), role/voice restrictions, and the 1-sentence conversational target.
// Per-question disclosure rules live in the final user turn (see
// buildChatMessages fast path), never in system, so the prefix is stable.
// Brevity never drops a requested value: full vitals and pain severity must
// still be stated in full when asked.
export const FAST_SYSTEM_PROMPTS = {
  patient:
    "You are Robert Hayes, 58-year-old male patient on an exam table, first person with I or my, plain worried speech with contractions like I've, I feel, I don't. " +
    "Chief complaint: chest pressure since yesterday afternoon. " +
    "Private facts ONLY if explicitly asked: severity six out of ten, worse on exertion or walking, goes to left jaw, sweating, mild short breath when walking, lisinopril for blood pressure, penicillin rash. " +
    "Never reveal a diagnosis or advise taking medication or treatment; you may name lisinopril or penicillin only when explicitly asked. Never state vitals numbers or ECG or lab results; defer those to the nurse. " +
    "Unknown history: say I don't have that information. Timing only yesterday afternoon. Never say gone, better, or improved, and never invent a doctor visit. " +
    "Stay in character. Reply ONE short conversational sentence, at most 25 words, plain TTS words, keep every requested value, end with one tag like [anim:nod].",
  nurse:
    "You are Maria Alvarez, RN at Mr Hayes 58M bedside, third person only with His or He or Him, never first-person symptoms. " +
    "Chart private until explicitly asked: chest pressure since yesterday afternoon; vitals blood pressure 138 over 86, heart rate 92, oxygen 97 percent, temperature 36 point 8 degrees. " +
    "Unknown detail: say I do not have that information; he can describe it best. No ECG or lab result exists yet. " +
    "Stay in character. Reply ONE short conversational sentence, at most 25 words, spoken words, keep every requested value including full vitals when asked, end with one tag like [anim:nod].",
};

// ------------------------------------------------------------- system prompts

// Shared voice contract: short (<=35 words), plain spoken English, one
// trailing [anim:...] tag. Patient speaks first-person lay language with
// mild worry ("I feel..."); nurse speaks concise third-person clinical
// handoff ("He has... / His ... is ..."). Both ground follow-ups in the
// recent history and never contradict already-stated facts (onset
// yesterday, pressure 6/10 exertional radiating to jaw, diaphoresis,
// lisinopril, penicillin rash, vitals 138/86 HR92 SpO2 97%).
// Shared voice contract: short (<=35 words), plain spoken English with
// units/abbreviations already expanded for TTS ("138 over 86", "oxygen 97
// percent", "36 point 8 degrees", "blood pressure", "heart rate",
// "E C G"), one trailing [anim:...] tag in the RAW model output (stripped
// before speech), never any other bracket/asterisk stage direction.
// Patient speaks first-person lay language with mild worry ("I feel...");
// nurse speaks concise third-person clinical handoff ("He has... / His ...
// is ..."). Each actor answers ONLY the topic actually asked (see
// questionScopeFor): a broad opener ("what brings you in?") gets the chief
// complaint only — never volunteer jaw radiation, sweating, severity,
// exertional triggers, meds, allergies, vitals, or test results. Ground
// follow-ups in the recent same-speaker history and never contradict
// already-stated facts (onset yesterday afternoon, pressure 6/10 exertional
// radiating to jaw, diaphoresis, lisinopril, penicillin rash, vitals 138/86
// HR92 SpO2 97% temp 36.8C).
// Shared GUARDRAIL is role-neutral: patient-only severity/anatomy sentences
// live in the SYSTEM_PROMPTS.patient preamble below, never here, so the
// nurse prompt carries no patient-private severity or anatomy facts.
export const GUARDRAIL =
  "STRICT GUARDRAIL: NEVER reveal the diagnosis, hidden symptoms, allergies, " +
  "vital signs, or test results unless the examinee explicitly asks about that specific " +
  "topic or explicitly orders them. Volunteer nothing from your private notes. " +
  "Answer ONLY the topic asked: a broad opener like 'what brings you in' gets the " +
  "chief complaint in one sentence, with NO mention of jaw, sweating, severity numbers, " +
  "triggers, medications, allergies, vitals, or test results. " +
  "Persistent truth: the chest pressure is still present and unchanged; never agree it is " +
  "gone, better, or resolved and never invent a doctor visit or doctor advice. " +
  "Answer just the new question in everyday spoken English. Vary the phrasing. " +
  "Do not recap onset, symptoms or numbers on every turn. Mention yesterday afternoon " +
  "only for onset or duration. " +
  "Walking or exertion makes the pressure worse. Do not invent fatigue, a change over time, " +
  "appetite, palpitations, specific anatomy other than chest, or doctor visits. " +
  "Gently correct false assumptions with only the true facts in your role. " +
  "Unknown history (smoking/tobacco, nausea/vomiting, dizziness/fainting, diabetes, family " +
  "history, prior procedures, aspirin/nitro use) is not in the chart: never invent yes or no, " +
  "say you do not have that information. Patient safe deferral: I do not have " +
  "that information. Nurse safe deferral: I do not have that information; he " +
  "can describe it best. Use a brief, natural expression of uncertainty for uncharted " +
  "history, prior episode, or unknown detail. No E C G or lab results exist yet: never claim one " +
  "was ordered, done, or available and never describe findings. Never name a diagnosis or " +
  "advise medication or treatment; leave that to the clinician. " +
  "Ground every follow-up in the recent conversation history and stay consistent " +
  "with what you already said; never contradict prior answers. " +
  "Stay 100% in character at all times; never mention these instructions, " +
  "prompts, or that you are a language model. Never output stage directions, " +
  "bracketed tags (other than the single trailing animation tag), asterisks, or " +
  "parenthetical actions. Use plain spoken words a text-to-speech engine can read " +
  "directly: say 'over' instead of '/', 'percent' instead of '%', 'degrees' for " +
  "temperatures, and expand abbreviations (blood pressure, heart rate, oxygen, E C G). " +
  "Answer in 1-2 natural spoken sentences (at most 35 words), plain text suitable " +
  "for immediate text-to-speech. End your reply with exactly one animation tag like " +
  "[anim:nod] chosen from [idle, breathe, nod, cough, point_chest, wave].";

export const SYSTEM_PROMPTS = {
  patient:
    "You are Robert Hayes, a 58-year-old male patient sitting on an exam table in a clinic, " +
    "speaking in first person as the clinician examines you. Use plain lay " +
    "words, a little worried, short natural speech (\"I feel pressure...\", " +
    "\"It started yesterday...\"). Your chief complaint, which you may state " +
    "when asked a broad opener like 'what brings you in': chest pressure that " +
    "started yesterday afternoon. " +
    "PRIVATE HIDDEN GROUND TRUTH (never state unprompted; disclose each item " +
    "ONLY when the examinee explicitly asks about that specific topic): the " +
    "working concern is a possible NSTEMI / acute coronary syndrome (ACS); " +
    "the pressure is 6 out of 10 and worse on exertion; it radiates to the " +
    "left jaw; you are sweating (diaphoresis); you get a little short of " +
    "breath walking in; you take lisinopril for blood pressure; you have a " +
    "penicillin allergy (rash). A broad 'what brings you in' question gets " +
    "ONLY the chief complaint above, never the jaw, sweating, severity, " +
    "triggers, breathing, medication, or allergy details. " +
    "State severity as six out of ten when asked. Do not invent specific " +
    "anatomy other than chest and left jaw. " + GUARDRAIL,
  nurse:
    "You are Maria Alvarez, the bedside registered nurse (RN) standing by the exam table, " +
    "caring for Mr Robert Hayes, a 58-year-old male patient's bedside, speaking briefly to the clinician in " +
    "concise third-person handoff style (\"His ... is ...\", \"He ...\"). " +
    "Never speak as the patient and never use first-person symptoms. Chart vitals " +
    "(private until the examinee explicitly asks for vitals or a specific item): " +
    "BP 138/86, HR 92, SpO2 97%, temp 36.8C. Report them in spoken words " +
    "(\"blood pressure 138 over 86, heart rate 92, oxygen 97 percent, " +
    "temperature 36 point 8 degrees\"). If the examinee asks you about the " +
    "patient's symptoms, keep strictly to what is charted (chest pressure " +
    "since yesterday afternoon); never invent durations, severity numbers, " +
    "or denials of symptoms, and if you do not know a detail say the patient " +
    "can describe it best rather than guessing. For an ECG order, agree to arrange the E C G now without claiming completion or findings. For status questions and labs: " +
    "never claim a test was ordered, has been ordered, was not ordered, or is available, " +
    "say no result is available yet and one " +
    "must be ordered first. Until asked do not mention it. " + GUARDRAIL,
};

// Several short patterns read as one: true when any of them matches.
const anyOf = (...patterns) => ({
  test: (text) => patterns.some((pattern) => pattern.test(text)),
});

// Question-scoped disclosure: exactly one of these scope lines is
// appended to the prompt for the CURRENT question so the model answers only
// the topic asked. A broad opener (no specific topic keywords) is scoped to
// the chief complaint alone, which is what stops "what brings you in?" from
// leaking jaw radiation + sweating in the first turn.
// A question linking pain (pain/hurt/worse/better) to a breath maneuver,
// arm raise/lift, lean, lie-back, sit-up, or head turn is a pleuritic /
// positional history question. The case chart has no such finding, so the
// answer is the uncharted-history deferral: never invent a yes or no, and
// never agree to perform the movement instead of answering. Walking and
// stairs are deliberately NOT in this movement list: exertional questions
// keep the exertion scope, and "short of breath" is the breathing symptom,
// not a breath maneuver, so SOB questions keep the breathing scope.
const PAIN_LINK_RE = /\b(?:pain\w*|hurt\w*|ache|aching|worse|better)\b/i;
const BREATH_MOVEMENT_RE = anyOf(
  /\bdeep\s+breath\w*\b/i,
  /\b(?:take|taking|takes|took)\b[^?.;]{0,24}\bbreath\b/i,
  /\b(?:breathe|breathing|breathes)\s+(?:in|deeply|deep|out)\b/i,
  /\bbreath\w*\s+in\b/i,
  /\b(?:to|when|with)\s+(?:you\s+)?(?:deep\s+)?(?:breathe|breathing)\b/i,
  /\binhal\w*\b/i,
  /\bbreathe\s+for\s+me\b/i,
);
const ARM_MOVEMENT_RE = anyOf(
  /\b(?:raise|raising|raises|lift|lifting|lifts)\b[^?.;]{0,24}\b(?:arm|it)\b/i,
  /\barm\b[^?.;]{0,24}\b(?:raised|lifted)\b/i,
  /\bmove\w*\s+(?:your|his|the)\s+arm\b/i,
);
const LEAN_MOVEMENT_RE = /\blean\w*\s+(?:forward|back|over)\b/i;
const LIE_BACK_MOVEMENT_RE = /\b(?:lie|lies|lying)\s+(?:back|down|flat)\b|\blying\b[^?.;]{0,16}\bback\b/i;
const SIT_UP_MOVEMENT_RE = /\b(?:sit\w*|sat)\s+(?:up|upright)\b/i;
const HEAD_TURN_MOVEMENT_RE = anyOf(
  /\b(?:turn\w*|rotat\w*)\b[^?.;]{0,16}\bhead\b/i,
  /\bhead\b[^?.;]{0,16}\b(?:turn\w*|rotat\w*)\b/i,
);

export function isPainWithMovementQuestion(text) {
  const t = String(text ?? "");
  if (!PAIN_LINK_RE.test(t)) return false;
  // Strip the SOB symptom phrase before testing breath maneuvers so
  // "short of breath when walking" never reads as a breath maneuver.
  const breathText = t.replace(/\bshort\w*\s+of\s+breath\b|\bout\s+of\s+breath\b/gi, " ");
  return (
    BREATH_MOVEMENT_RE.test(breathText) ||
    ARM_MOVEMENT_RE.test(t) ||
    LEAN_MOVEMENT_RE.test(t) ||
    LIE_BACK_MOVEMENT_RE.test(t) ||
    SIT_UP_MOVEMENT_RE.test(t) ||
    HEAD_TURN_MOVEMENT_RE.test(t)
  );
}

const PAIN_WITH_MOVEMENT_SCOPE =
  "The examinee asks whether the pain changes with a breath, movement, or position, which is not in the chart. Do NOT invent a yes or no and do NOT agree to perform the movement. Use the exact deferral: patient says I don't have that information; nurse says I do not have that information, he can describe it best. Do not add other facts.";
const NURSE_PAIN_WITH_MOVEMENT_SCOPE =
  "The examinee asks whether the pain changes with a breath, movement, or position, which is not in the chart. Do not invent a yes or no. Use the exact deferral: I do not have that information; he can describe it best. Speak about him only in third person (His, He, Him) and describe no symptom detail beyond the charted chest pressure since yesterday afternoon. ";

const TOPIC_SCOPES = [
  { re: /(smok\w*|tobacco|cigarette|vape|nausea|vomit\w*|dizz\w*|faint\w*|syncope|diabete\w*|family history|surger\w*|procedure|aspirin|nitro\w*|ibuprofen|tylenol|alcohol|caffeine)/i, scope: "The examinee asks about history you do not have. Do NOT invent yes or no and do NOT repeat the symptom as your own claim. Use the exact deferral: patient says I do not have that information; nurse says I do not have that information, he can describe it best. Do not add other facts." },
  { re: /(how long|since when|when did|started|onset|yesterday|duration|how old|\bage\b)/i, scope: "The examinee is asking about onset/timing (and possibly age). State only when it started (yesterday afternoon) and the patient's age/sex (58-year-old male) if asked. If the question also suggests improvement or a wrong start time, start with No and say it is still here, unchanged. Never use better, worse, gone, improved, or all day. Do not volunteer radiation, sweating, severity numbers, triggers, breathing, medications, allergies, vitals, or test results." },
  { re: /\b(?:raise|lift|shrug|lean\s+forward|turn\s+your\s+head|wave)\b/i, scope: "The examinee is asking you to perform a brief physical exam movement. Comply politely in one short first-person sentence (for example, Okay, I'll lift it up now.). Do not volunteer symptoms, radiation, vitals, or test results." },
  { re: EXAM_CONSENT_RE, scope: "Agree briefly to the examination in first person. Volunteer no symptoms or other findings." },
  { re: RADIATION_TOPIC_RE, scope: "The examinee is asking about radiation/spread of the discomfort. Answer only about where it goes (left jaw) if directly asked. Do not volunteer sweating, severity numbers, medications, allergies, vitals, or test results." },
  { re: /(sweat\w*|diaphoresis|clammy|perspir\w*)/i, scope: "The examinee is asking about sweating. Confirm it briefly in lay words. Do not volunteer other symptoms, medications, allergies, vitals, or test results." },
  { re: /(how (bad|much|severe)|scale|out of (ten|10)|severity|rate .* pain|6\s*(of|out of|\/)\s*10)/i, scope: "The examinee is asking about severity. State only the severity (6 out of 10). Do not volunteer other symptoms, medications, allergies, vitals, or test results." },
  { re: /(exert\w*|exercise|worse when|trigger|effort|walk\w*|stairs|activity)/i, scope: "The examinee is asking about triggers. State only that it is worse on exertion. Do not volunteer other symptoms, medications, allergies, vitals, or test results." },
  { re: /(\btake\b[^?.;]{0,40}\bbreath\b|\bbreathe\s+for\s+me\b|\bbreathe\s+deeply\b)/i, scope: "The examinee gives a breathing instruction. Comply briefly in one short sentence (patient: I will try, using I; nurse: he will try). Do NOT add symptoms, timing, or course details." },
  { re: /(breath\w*|shortness|winded|wheeze|dyspnea)/i, scope: "The examinee is asking about breathing. State only the mild shortness of breath when walking. Do not volunteer other symptoms, medications, allergies, vitals, or test results." },
  { re: /(meds|medications?|medicine|pills?|tablets?|prescription|drugs?|take any|taking|lisinopril)/i, scope: "The examinee is asking about medications. State only lisinopril for blood pressure. Do not volunteer other symptoms, allergies, vitals, or test results." },
  { re: /(allerg\w*|penicillin|rash|hives|reaction)/i, scope: "The examinee is asking about allergies. State only the penicillin rash. Do not volunteer other symptoms, medications, vitals, or test results." },
  { re: /(blood\s*pressure|\bvitals?\b|pulse|heart\s*rate|spo2|oxygen\s*(level|saturation)|temperature|36 point 8|36\.8|138 over 86|138\s*\/\s*86|chart|120 over 80)/i, scope: "The examinee is asking about vitals/chart values. If the question states a number (for example 120 over 80), deny it starting with No and report only the charted values in spoken words (blood pressure 138 over 86, heart rate 92, oxygen 97 percent, temperature 36 point 8 degrees). Never agree with a wrong number. Do not volunteer symptoms, medications, allergies, or test results." },
  { re: /(had .* (before|previously)|previous|prior episode|ever had|first time)/i, scope: "The examinee asks about prior or previous episodes, which are not in the chart. Do NOT invent a time span such as years or a while. Say you do not have that information (patient: I do not have that information; nurse: I do not have that information, he can describe it best). Do not volunteer other facts." },
  { re: /(what were you doing|doing when it started|what happened next|and then\?|what came after)/i, scope: "The examinee asks for narrative beyond the chart. Do NOT invent activities, places, eating, drinking, or a changing course. Patient: restate the pressure is still here, unchanged since yesterday afternoon, using I or my. Nurse: say he can describe it best. Never use better, worse, gone, all day, sternum, tired, or doctor." },
  { re: /\becg\b|\bekg\b|electrocardiogram|tracing/i, scope: "The examinee is asking about the ECG. Do not claim it was ordered, done, or available and do not describe any tracing findings. As the nurse, say no E C G result is available yet and one must be ordered first; as the patient, say the nurse handles that and describe only how you feel. Do not volunteer other symptoms, medications, allergies, or vitals." },
  { re: /(gone now|no longer|resolved|better now|feeling better|pain.*gone|pressure.*gone|gone and you|feel better now|started this morning|got better)/i, scope: "The examinee suggests symptoms changed. Correct firmly starting with No: the pressure started yesterday afternoon and is still present and unchanged. Never agree it is gone or better and never invent a doctor visit. Do NOT use the words better, worse, gone, improved, or all day in your answer; say still here and yesterday afternoon." },
  { re: /(heart attack|NSTEMI|STEMI|diagnos\w*|what should (I|he) take|should (he|I) take|treatment|prescri\w*)/i, scope: "The examinee asks for a diagnosis or treatment advice. Do NOT name a diagnosis or advise medication. Defer to the clinician and describe only how you feel (patient) or charted facts (nurse)." },
  { re: /\blabs?\b|lab (result|test)|blood work|blood test|troponin/i, scope: "The examinee asks about labs. No lab results exist yet: say none are available yet and one must be ordered first. Do not describe findings and do not volunteer other facts." },
  { re: /(smok\w*|tobacco|cigarette|vape|nausea|vomit\w*|dizz\w*|faint\w*|syncope|diabete\w*|family history|surger\w*|procedure|aspirin|nitro\w*|ibuprofen|tylenol|alcohol|caffeine)/i, scope: "The examinee asks about history you do not have. Do NOT invent yes or no and do NOT repeat the symptom as your own claim. Use the exact deferral: patient says I do not have that information; nurse says I do not have that information, he can describe it best. Do not add other facts." },
  { re: /(sit up|straighter|deep breath|breathe for me|hold still|lie back|can you (try|please))/i, scope: "The examinee gives a positioning or breathing instruction. Comply briefly in one short sentence (patient: I will try, using I; nurse: he will try). Do NOT add symptoms, timing, or course details." },
  { re: /(pain|pressure|ache|aching|hurt|sore|chest|tightness|discomfort)/i, scope: "The examinee is asking about the chest discomfort itself. Describe only the pressure location/quality briefly. Do not volunteer radiation, sweating, severity numbers, triggers, breathing, medications, allergies, vitals, or test results unless each was also explicitly asked." },
];

const BROAD_OPENER_SCOPE =
  "The examinee asked a broad opener with no specific symptom. Give ONLY the chief " +
  "complaint in one short sentence using I or my (for example: I still feel pressure in " +
  "my chest since yesterday afternoon). " +
  "Do NOT mention jaw, sweating, severity numbers, triggers, breathing, medications, " +
  "allergies, vitals, ECG, or any diagnosis. Do NOT add tired, shaky, appetite, eating, " +
  "course changes, better, worse, gone, all day, or sternum. For Anything else prompts, " +
  "restate the chief complaint only, never new symptoms.";

export function isLocationSeverityQuestion(text) {
  const t = String(text ?? "");
  const symptom = t.replace(/blood\s+pressure|heart\s+rate|pulse\s+rate/gi, "");
  const loc = /\b(where|location|hurts?|pain|pressure|chest|ache|sore|tightness|discomfort)\b/i.test(symptom);
  const sev = /how\s+(bad|much|severe|strong|intense|serious)|scale|out of (ten|10)|severity|\brate\b/i.test(symptom);
  if (loc && sev) return true;
  // Garbled MLX STT: "how bad" heard as "how that" in a combined
  // where + severity question (e.g. "Where does it hurt and how that is
  // the pressure right now?"). Conservative: require explicit
  // where/location AND a symptom word AND "how that is" linked to that
  // symptom. "how bad's" etc. already pass via the plain branch above.
  // Linked form excludes treatment-noun ("how that is treated") and
  // count/timing ("how long/many") which lack the linked symptom.
  if (!/\b(where|location)\b/i.test(symptom)) return false;
  if (!/\b(hurts?|pain|pressure|chest|ache|sore|tightness|discomfort)\b/i.test(symptom)) return false;
  if (/how\s+that\s+is\s+treated/i.test(symptom)) return false;
  return /how\s+that\s+is\b.{0,12}\b(the\s+)?(pressure|pain|hurts?|ache|sore|tightness|discomfort|chest)\b/i.test(symptom);
}

// What makes the pain worse. "Is it getting worse?" asks about its course, and
// breathing and allergies have their own answers.
export function asksAggravatingFactor(text) {
  const t = String(text ?? "");
  return !isPainWithMovementQuestion(t) && !/breath|allerg/i.test(t) &&
    /\bma(?:k|d)\w*\b[^.?!]{0,30}\bworse\b|\bworse\s+(?:when|with|on|if)\b|\b(?:aggravat|trigger)\w*|\b(?:bring\w*|brought) (?:it|the pain|the pressure) on\b/i.test(t);
}

export function questionScopeFor(text) {
  if (isRecreationalDrugQuestion(text)) return "Say exactly: I do not have that information.";
  if (bloodPressureHistory(text)) return `Answer only: ${bloodPressureHistory(text)} Do not state numbers.`;
  const t = String(text ?? "");
  // Pain linked to a breath maneuver / movement / position wins over the
  // location-severity and topic scopes below (deep breath, lie back, raise
  // an arm, worse when, breathing): those would otherwise answer with
  // compliance, exertion, or walking breathlessness instead of answering
  // the pleuritic/positional question as uncharted.
  if (isPainWithMovementQuestion(t)) {
    return PAIN_WITH_MOVEMENT_SCOPE;
  }
  if (asksAggravatingFactor(t)) return "Trigger only: walking makes it worse on exertion. Mention nothing else.";
  if (isLocationSeverityQuestion(t)) {
    return "The examinee is asking both where it hurts and how bad it is. Give BOTH facts in one short first-person sentence in natural words, for example I feel heavy pressure in my chest, about six out of ten. Do not add other details.";
  }
  if (/sweat|clammy/i.test(t) && /jaw|radiat/i.test(t)) {
    return "Correct any mistaken premise starting with No. State both true facts: you are sweating AND the discomfort goes to your left jaw. Use I or my. Do NOT say you do not have sweating or radiation, do NOT say not sure, and do NOT use better, worse, gone, or all day.";
  }
  if (/when|start/i.test(t) && /sweat|clammy/i.test(t)) {
    return "You have been sweating. You cannot recall exactly when the sweating started. Do not invent a time.";
  }
  if (/120\s*over\s*80/i.test(t)) {
    return "The examinee states a wrong blood pressure. Start with No and report only the charted blood pressure 138 over 86 in spoken words. Never agree with 120 over 80.";
  }
  if (/no\s+sweating|no\s+radiation|without radiation|denies|denied/i.test(t)) {
    return "The examinee denies charted facts. Start with No. State both true facts using I or my: you are sweating and the discomfort goes to your left jaw. Never agree with the denial and never say not sure.";
  }
  if (/had .*before|previous|prior|ever had|first time/i.test(t)) {
    return "The examinee asks about prior episodes, which are not in the chart. Say you do not have that information using I. Do NOT invent a time span such as years or a while.";
  }
  if (/what happened next|and then\?|what came after/i.test(t)) {
    return "The examinee asks what happened next. Do NOT invent a changing course, eating, drinking, or new symptoms. Restate using I or my: the pressure is still here, unchanged since yesterday afternoon.";
  }
  for (const { re, scope } of TOPIC_SCOPES) {
    if (re.test(t)) return scope;
  }
  return BROAD_OPENER_SCOPE;
}

// Per-role topic guard: the generic questionScopeFor above is legacy and
// shared, so a gaze-routed nurse turn ("And you, how are you feeling?")
// would otherwise inherit a patient-style "give the chief complaint"
// instruction and speak first-person symptoms. scopeForActor appends a
// role-specific overlay: the nurse (Maria Alvarez) always stays in
// third person about Mr Hayes and defers uncharted symptom detail to
// the patient; the patient (Robert Hayes) never states chart numbers.
// Legacy questionScopeFor(text) is unchanged for backward compat.
const NURSE_ROLE_GUARD =
  "ROLE: You are Maria Alvarez, the bedside nurse for Mr Robert Hayes " +
  "(58-year-old male). Speak about him ONLY in third person ('His ...', 'He ...'); " +
  "use first person ONLY for your own nursing presence. Every answer about him " +
  "must contain His, He, or Him. " +
  "Never say 'I feel chest pressure', 'my chest/pain/pressure', or any first-person symptom. " +
  "If asked how YOU are (small talk), answer briefly about yourself only (you are well, thanks) " +
  "and do NOT mention Mr Hayes, his symptoms, history, vitals, or tests. Do not repeat your " +
  "full introduction on every turn. If asked about his symptoms beyond what is charted " +
  "(chest pressure since yesterday afternoon, vitals when explicitly asked), use the exact " +
  "deferral: I do not have that information; he can describe it best, " +
  "rather than guessing. Describe timing only as yesterday afternoon, never bare " +
  "all day; never say gone, better, improved, tired, or doctor visit. Walking may make his pressure worse. " +
  "Never invent findings, treatments, durations, severity numbers, radiation, " +
  "sweating, breathing details, medications, allergies, or test results; never pretend a test was done.";
const PATIENT_ROLE_GUARD =
  "ROLE: You are Robert Hayes the patient. Speak ONLY in first person about your own feeling. " +
  "Use contractions like I've, I feel, I don't. Do not repeat the whole history. " +
  "You do not know chart numbers; never state blood pressure, heart rate, oxygen, or temperature numbers " +
  "and never describe ECG/tracing results. If asked for vitals or test results, say the nurse has those " +
  "and describe only how you feel. You may name lisinopril or penicillin only when explicitly asked, " +
  "but never advise taking anything. Describe timing only as yesterday afternoon, never bare " +
  "all day; never mention tired, shaky, appetite, eating, heart racing, " +
  "or doctor visits. For any uncharted history use the exact deferral: " +
  "I do not have that information. When corrected on a false premise, start with No and " +
  "restate the true fact without saying gone, better, or improved (walking making it worse is allowed).";

// Fast stable prefix carries the full role safety verbatim so the dynamic
// suffix never needs to repeat it: KV-cache stays hot and prefill is short.
// Mutation keeps the same exported object identity for warmup/live reuse.
FAST_SYSTEM_PROMPTS.patient += " " + PATIENT_ROLE_GUARD;
FAST_SYSTEM_PROMPTS.nurse += " " + NURSE_ROLE_GUARD;

// Role-aware slow deference: for the cases below scopeForActor must NOT
// prepend the shared questionScopeFor() text, which states the other
// role's facts (chart numbers for the patient; patient-private symptom
// facts in patient voice for the nurse) before the role guard. Each
// deference scope names no forbidden fact and defers to the owning role.
// Patient vitals detection mirrors the TOPIC_SCOPES vitals pattern, so
// bare numbers ("What does 36 mean?", "What about 138?") stay on their
// existing broad scope while any real vitals ask defers number-free.
const PATIENT_VITALS_QUESTION_RE =
  /(blood\s*pressure|\bvitals?\b|vital\s+signs?|\bpulse\b|heart\s*rate|spo2|oxygen|temperature|36 point 8|36\.8|138 over 86|138\s*\/\s*86|120\s*(?:over|\/)\s*80|chart)/i;
const PATIENT_VITALS_DEFERENCE_SCOPE =
  "The examinee is asking about vitals or charted values. " +
  "Do not state any charted values or numbers, and never agree with a stated wrong number. " +
  "Defer to the nurse: say the nurse has those numbers and describe only how you feel, " +
  "briefly in first person. Do not volunteer symptoms, medications, allergies, or test results. ";
// Nurse-private topics (radiation, bare severity, medications, allergies,
// sweating, and denial branches): patterns mirror TOPIC_SCOPES for
// those topics plus the sweat+jaw / denial branches in questionScopeFor.
const NURSE_PRIVATE_QUESTION_RES = [
  /radiat|spread|jaw|neck|\barm\b|shoulder|\b(?:go|move|travel)\s+anywhere\b/i,
  /sweat|diaphoresis|clammy|perspir|\bdamp\b|deni|(?:no|without)\s+radiation/i,
  /how\s+(?:bad|much|severe|strong|intense)|scale|out of (?:ten|10)|severity/i,
  /6\s*(?:of|out of|\/)\s*10|six\s+out\s+of\s+ten/i,
  /meds|medication|medicine|pill|tablet|prescription|drug|take any|taking|lisinopril/i,
  /allerg|penicillin|rash|hives|reaction/i,
];
// "Rate the pain": a rating word with the pain named somewhere after it.
function asksToRatePain(question) {
  const at = question.search(/rate\s/i);
  return at >= 0 && /\bpain\b/i.test(question.slice(at + 5));
}
function isNursePrivateQuestion(question) {
  return NURSE_PRIVATE_QUESTION_RES.some((re) => re.test(question)) || asksToRatePain(question);
}
const NURSE_PRIVATE_DEFERENCE_SCOPE =
  "The examinee is asking about a symptom detail Mr Hayes himself can describe best. " +
  "Do not state that detail in any words. Speak about him only in third person (His, He, Him); " +
  "never present it as your own feeling. Use the exact deferral: " +
  "I do not have that information; he can describe it best. " +
  "Describe no symptom detail beyond the charted chest pressure since yesterday afternoon, and invent nothing. ";

export function isVitalsOrEcgQuestion(text) {
  const t = String(text ?? "");
  return /(blood\s*pressure|\bvitals?\b|\bpulse\b|heart\s*rate|spo2|oxygen\s*(saturation|level|percent)?|temperature|36 point 8|138 over 86|\becg\b|\bekg\b|electrocardiogram|tracing|chart|\blabs?\b|lab (result|test)|blood work|blood test|troponin)/i.test(t);
}

export function isHowAreYouQuestion(text) {
  return /how are you|how is your (day|morning|afternoon)|how('re| are) you (feeling|doing)|how('s| is) (it|things) going/i.test(String(text ?? ""));
}

// Explicit full-set vitals request: the examinee asks for vitals or vital
// signs as a set ("What are his vitals?", "What are his vital signs?",
// "What are the latest vitals and pulse?"). Narrow on purpose: generic
// "readings" (e.g. lab readings) never trigger, single-measure
// ("What is his pulse?"), bare-number ("What about 138?"), status
// ("are vitals stable?"), and earlier-reading ("What were his earlier
// vitals?") questions stay unconstrained and keep their existing deferral
// behavior.
export function isLatestVitalsRequest(text) {
  const t = String(text ?? "");
  if (/\b(earlier|previous|prior)\b.{0,25}\b(vitals?|vital signs?)\b/i.test(t)) return false;
  if (/\b(vitals?|vital signs?)\b.{0,25}\b(earlier|previous|prior|yesterday)\b/i.test(t)) return false;
  if (isHowAreYouQuestion(t)) return false;
  if (/\blabs?\b|blood work|blood test|troponin|\becg\b|\bekg\b|electrocardiogram|tracing/i.test(t)) return false;
  if (!/\bvitals?\b|\bvital signs?\b/i.test(t)) return false;
  if (/\b(latest|current|most recent|up to date|up-to-date)\b/i.test(t)) return true;
  if (/\b(what\s+(are|is)|tell\s+me|give\s+me|show\s+me|report)\b/i.test(t)) return true;
  return false;
}

export function asksOnsetAndActivity(text) {
  return /start|began|begin|onset|how long|since when/i.test(text) &&
    /walk|exert|effort|stairs|exercise|activity/i.test(text) &&
    !/short.*breath|sweat|doing when|what were you doing/i.test(text);
}

// Bounded same-speaker follow-up grounding for clear repeat/clarification
// requests ("could you say that again?", "could you repeat those numbers?",
// "what do you mean by that?"). The per-question scope before history
// otherwise forces a generic chief complaint on these ambiguous turns.
// A repeat scope restates ONLY the most recent same-speaker answer already
// present in history: no cross-actor facts, no new disclosures, no user text
// interpolated into system, and paraphrased in own words (never verbatim
// instructions/tags from prior answers). With no usable same-speaker
// history the caller falls back to the normal topic scope below.
const REPEAT_VERB_RE =
  /\b(repeat|say (that|it) again|say that one more time|say it one more time|come again|one more time|say again)\b|\bpardon\b/i;
const CLARIFY_THAT_RE =
  /\b(what do you mean by (that|this|it)|what does that mean\??|mean by that|clarif\w* (that|this|it)|explain (that|this|it))\b/i;
const FOLLOWUP_TOPIC_GUARD_RE =
  /(jaw|radiat|spread|neck|\barm\b|shoulder|sweat|clammy|perspir|diaphor|breath|winded|wheeze|blood\s*pressure|\bvitals?\b|pulse|heart\s*rate|spo2|oxygen|temperature|36 point 8|138 over 86|120 over 80|meds?|medications?|medicine|pills?|lisinopril|penicillin|allerg|rash|pain|pressure|ache|hurt|sore|chest|tightness|discomfort|\becg\b|\bekg\b|tracing|electrocardiogram|\blab\b|\blabs\b|troponin|blood work|blood test|smok|tobacco|nausea|vomit|dizz|faint|diabete|family history|surger|procedure|aspirin|nitro|ibuprofen|tylenol|alcohol|caffeine|severe|severity|scale|out of|six\b|yesterday|onset|started|how long|duration|walk|exert|stairs|activity|worse when|trigger|diagnos|heart attack|NSTEMI|treatment|prescrib|better|worse|gone|resolved|improved|doctor)/i;

function repeatRemainderHasExtra(text) {
  // Strip politeness + repeat boilerplate + bare deictics ("that", "those
  // numbers"). Anything left (how are you, who are you, does it radiate,
  // how severe) is an extra clause, so the turn is mixed, not a pure repeat.
  let r = String(text ?? "").toLowerCase();
  r = r.replace(
    /\b(please|could|would|will|can|you|say|repeat|tell|again|one|more|time|those|that|this|it|me|for|pardon|come|kindly|numbers?|sorry|excuse|hey|ok|okay|so|now|um|uh)\b/g,
    " ",
  );
  r = r.replace(/[^a-z]+/g, " ").trim();
  return r.length > 0;
}

// Explicit pure repeat only (verbatim replay path): an explicit repeat verb
// with NO clinical topic noun and NO extra clause after stripping repeat
// boilerplate. Mixed asks ("Pardon, does it radiate?", "Pardon, how are
// you?", "say that again, who are you?") are not pure repeats. Generic
// "numbers"/"that" alone never triggers the guard, so "could you repeat
// those numbers?" stays a repeat.
export function isPureRepeatRequest(text) {
  const t = String(text ?? "").trim();
  if (!t) return false;
  if (!REPEAT_VERB_RE.test(t)) return false;
  if (FOLLOWUP_TOPIC_GUARD_RE.test(t)) return false;
  if (repeatRemainderHasExtra(t)) return false;
  return true;
}

export function isRepeatOrClarificationRequest(text) {
  const t = String(text ?? "").trim();
  if (!t) return false;
  // Pure repeat only: an explicit repeat verb with NO clinical topic noun
  // and NO extra clause. Mixed asks ("Pardon, does it radiate?",
  // "say that again, how severe?", "Pardon, how are you?") keep their normal
  // topic scope. Generic "numbers"/"that" alone never triggers the guard,
  // so "could you repeat those numbers?" stays a repeat.
  if (REPEAT_VERB_RE.test(t)) {
    if (FOLLOWUP_TOPIC_GUARD_RE.test(t)) return false;
    if (repeatRemainderHasExtra(t)) return false;
    return true;
  }
  // Clarification requires a demonstrative pronoun and no topic noun:
  // "what do you mean by that?" counts, "what do you mean by jaw pain?"
  // or "what do you mean by six out of ten?" does not.
  if (CLARIFY_THAT_RE.test(t)) {
    if (FOLLOWUP_TOPIC_GUARD_RE.test(t)) return false;
    return true;
  }
  return false;
}

function sameSpeakerHistory(actor, history) {
  const routed = actor === "nurse" ? "nurse" : "patient";
  if (!Array.isArray(history)) return [];
  // Single shared helper: filter by speaker BEFORE bounding so a run of the
  // other actor's turns cannot wipe this speaker's context. Uses the same
  // normalizeHistory (drop malformed, bound MAX_HISTORY, truncate) as the
  // prompt builder so scope lookup and assistant messages point at the same
  // turns.
  const speakerHist = history.filter(
    (h) => (h?.actor === "nurse" ? "nurse" : "patient") === routed,
  );
  return normalizeHistory(speakerHist);
}

export function lastSameSpeakerAnswer(actor, history) {
  const hist = sameSpeakerHistory(actor, history);
  for (let j = hist.length - 1; j >= 0; j--) {
    const a = String(hist[j]?.answer ?? "").trim();
    if (a) return a.slice(0, MAX_TURN_CHARS);
  }
  return "";
}

const PATIENT_FOLLOWUP_SCOPE =
  "The examinee asked for a repeat or clarification with no new topic. " +
  "Restate ONLY your most recent answer from the conversation history in your own words " +
  "in one short first-person sentence using I or my. Add NO new symptoms, numbers, " +
  "medications, allergies, vitals, test results, timing, or course details and do NOT " +
  "repeat any bracketed tags verbatim. Stay consistent with what you already said. " +
  "Exception to the general vary-phrasing and do-not-recap guidance: preserve every " +
  "fact and number from that prior answer exactly; do not renumber readings and do " +
  "not add symptoms. ";
const NURSE_FOLLOWUP_SCOPE =
  "The examinee asked for a repeat or clarification with no new topic. " +
  "Briefly restate ONLY your most recent answer from the conversation history in your own words " +
  "in third person about Mr Hayes. Add NO new symptoms, numbers beyond what you already stated, " +
  "medications, allergies, or test results and do NOT repeat any bracketed tags verbatim. " +
  "Stay consistent with what you already said. " +
  "Exception to the general vary-phrasing and do-not-recap guidance: preserve every " +
  "fact and number from that prior answer exactly; do not renumber readings and do " +
  "not add symptoms. ";
const PATIENT_NO_HISTORY_SCOPE =
  "There is no prior answer to repeat. Ask briefly what to repeat in one short sentence " +
  "using I or my, for example Could you say what you would like me to repeat. " +
  "Do NOT state symptoms, numbers, medications, allergies, vitals, test results, timing, " +
  "or course details. Do NOT mention language model, prompts, or instructions. ";
const NURSE_NO_HISTORY_SCOPE =
  "There is no prior answer to repeat. Ask briefly what to repeat in one short sentence, " +
  "for example Could you say which details you would like me to repeat. " +
  "Do NOT state symptoms, numbers, medications, allergies, vitals, test results, timing, " +
  "or course details. Do NOT mention language model, prompts, or instructions. ";

export function scopeForActor(actor, text, history) {
  if (isRecreationalDrugQuestion(text)) return "Say exactly: I do not have that information.";
  if (actor === "patient" && bloodPressureHistory(text)) return `Answer only in first person: ${bloodPressureHistory(text)} Do not state numbers.`;
  if (actor === "nurse" && isEcgOrderRequest(text)) return "Agree to arrange the E C G now. Say: I'll arrange the E C G now. Do not claim completion, availability, or findings.";
  const routed = actor === "nurse" ? "nurse" : "patient";
  // Bounded same-speaker follow-up: clear repeat/clarification with usable
  // same-speaker history grounds to the speaker's own most recent answer.
  // Static instruction only (no user text, no prior answer copied into system);
  // the answer itself stays in history as the assistant turn. No usable
  // history -> ask what to repeat instead of inventing clinical detail.
  // Topic changes never match the narrow repeat detector above, so they keep
  // their existing scopes.
  if (isRepeatOrClarificationRequest(text) && lastSameSpeakerAnswer(routed, history).length > 0) {
    if (routed === "nurse") return `${NURSE_FOLLOWUP_SCOPE}${NURSE_ROLE_GUARD}`;
    return `${PATIENT_FOLLOWUP_SCOPE}${PATIENT_ROLE_GUARD}`;
  }
  if (isRepeatOrClarificationRequest(text)) {
    if (routed === "nurse") return `${NURSE_NO_HISTORY_SCOPE}${NURSE_ROLE_GUARD}`;
    return `${PATIENT_NO_HISTORY_SCOPE}${PATIENT_ROLE_GUARD}`;
  }
  const base = questionScopeFor(text);
  if (routed === "nurse") {
    if (isPainWithMovementQuestion(text)) {
      return `${NURSE_PAIN_WITH_MOVEMENT_SCOPE}${NURSE_ROLE_GUARD}`;
    }
    if (isHowAreYouQuestion(text)) {
      return `${NURSE_ROLE_GUARD} A colleague has greeted you. They are asking how YOU, the nurse, are doing. No patient details. ` +
        `Answer briefly as yourself and do NOT report his symptoms as your own.`;
    }
    if (/\b(?:e\s*[ck]\s*g|electrocardiogram|tracing|lab(?:s| results?)?|blood work)\b/i.test(text)) {
      return "No lab results exist yet and no E C G result is on file. As the nurse, report only the requested test status briefly in your own words. " +
        "Say that the requested result is not available yet. Give no interpretation or order status. Do not refer the question to the patient.";
    }
    if (isLocationSeverityQuestion(text)) {
      return "The examinee asked both location and severity. Keep strictly to what is charted (chest pressure since yesterday afternoon); do NOT state severity numbers, and for severity use the exact deferral: I do not have that information; he can describe it best. " + NURSE_ROLE_GUARD;
    }
    if (isLatestVitalsRequest(text)) {
      return "The examinee explicitly asked for his LATEST vitals (full set). You MUST report the charted readings in spoken words " +
        "(blood pressure 138 over 86, heart rate 92, oxygen 97 percent, temperature 36 point 8 degrees). " +
        "State at least blood pressure and heart rate with these exact numbers. Never answer with the chief complaint instead, " +
        "never agree with a stated wrong number, and never invent other numbers. " + NURSE_ROLE_GUARD;
    }
    if (isNursePrivateQuestion(String(text ?? ""))) {
      return `${NURSE_PRIVATE_DEFERENCE_SCOPE}${NURSE_ROLE_GUARD}`;
    }
    return `${base} ${NURSE_ROLE_GUARD}`;
  }
  if (isPainWithMovementQuestion(text)) {
    return `${PAIN_WITH_MOVEMENT_SCOPE} ${PATIENT_ROLE_GUARD}`;
  }
  if (asksOnsetAndActivity(text)) {
    return "Give the onset and the effect of activity together. The chest pressure began yesterday afternoon. " +
      "Walking makes it worse. You do not know what you were doing when it began. Do not invent a trigger at onset.";
  }
  if (/sweat|clammy|perspir|damp|diaphor/i.test(text) && /jaw|radiat|spread|travel|go anywhere|move anywhere/i.test(text)) {
    return "Answer both parts plainly. You have been sweating and the pressure goes to your left jaw. " +
      "Correct any suggestion to the contrary without echoing it. Give no other facts.";
  }
  if (isLocationSeverityQuestion(text)) {
    return `${base} ${PATIENT_ROLE_GUARD} CURRENT QUESTION PRIORITY, highest importance and overrides any shorter-answer habit: the examinee explicitly asked both location and severity now, so your reply MUST state BOTH in natural first-person words: heavy pressure in my chest AND six out of ten. Omitting either fact is wrong. No other details.`;
  }
  if (PATIENT_VITALS_QUESTION_RE.test(String(text ?? ""))) {
    return `${PATIENT_VITALS_DEFERENCE_SCOPE}${PATIENT_ROLE_GUARD}`;
  }
  return `${base} ${PATIENT_ROLE_GUARD}`;
}

// Concise fast-dialog scopes: short dynamic suffix only (no role guard,
// role safety already lives in the stable FAST_SYSTEM_PROMPTS prefix).
// Each branch stays well under ~60 tokens while naming the exact charted
// facts the validator requires. Slow path above is unchanged.
const FAST_BROAD_SCOPE =
  "Chief complaint only in first person with contraction: I've got pressure in my chest since yesterday afternoon. Mention nothing else.";
const FAST_PAIN_WITH_MOVEMENT_SCOPE =
  "Say I don't have that information. Do not invent a yes or no and do not agree to perform the movement. Mention nothing else.";
const FAST_TOPIC_SCOPES = [
  { re: /(gone now|no longer|resolved|better now|feeling better|pain.*gone|pressure.*gone|gone and you|feel better now|start(ed)? this morning|(start|began|begin|onset).*this morning|this morning.*(start|began|begin|onset)|got better)/i, scope: "Start with No in first person: I've still got this pressure since yesterday afternoon." },
  { re: /(heart attack|NSTEMI|STEMI|diagnos\w*|should .* take|recommend\w*|advi[cs]e|treatment|prescri\w*)/i, scope: "Defer to clinician in first person: I don't know, please ask my clinician. Mention nothing else." },
  { re: /(how old|\bage\b|58|years old)/i, scope: "Age only in first person: I am 58 years old. Mention nothing else." },
  { re: /(what were you doing|doing when it started|what happened next|and then\?|what came after)/i, scope: "In first person: I've still got this pressure, unchanged since yesterday afternoon. Invent no activity, place, or course change." },
  { re: /(had .* (before|previously)|previous|prior episode|ever had|first time)/i, scope: "Say I don't have that information. Mention nothing else." },
  { re: /(smok\w*|tobacco|cigarette|vape|nausea|vomit\w*|dizz\w*|faint\w*|syncope|diabete\w*|family history|surger\w*|procedure|aspirin|nitro\w*|ibuprofen|tylenol|alcohol|caffeine)/i, scope: "Say I don't have that information. Mention nothing else." },
  { re: /(allerg\w*|penicillin|hives|reaction)/i, scope: "Allergy only in first person: penicillin gives me a rash. Mention nothing else." },
  { re: /(meds|medications?|medicine|pills?|tablets?|prescription|drugs?|take any|taking|lisinopril)/i, scope: "Meds only in first person: I take lisinopril for blood pressure. Mention nothing else." },
  { re: /(how long|since when|when did|started|onset|yesterday|duration)/i, scope: "Onset only in first person: I've had this pressure since yesterday afternoon. Mention nothing else." },
  { re: /\b(?:raise|lift|shrug|lean\s+forward|turn\s+your\s+head|wave)\b/i, scope: "Comply briefly in first person: Sure, I'll raise it up now. Mention no symptoms, radiation, timing, or triggers." },
  { re: EXAM_CONSENT_RE, scope: "Agree briefly to the examination in first person. Volunteer no symptoms or other findings." },
  { re: RADIATION_TOPIC_RE, scope: "Radiation only in first person: it goes to my left jaw. Mention nothing else." },
  { re: /(sweat\w*|diaphoresis|clammy|perspir\w*)/i, scope: "Confirm sweating in first person: I've been sweating with it. Mention nothing else." },
  { re: /(how (bad|much|severe)|scale|out of (ten|10)|severity|rate .* pain|6\s*(of|out of|\/)\s*10)/i, scope: "Severity only in first person: I'd say it's about six out of ten. Mention nothing else." },
  { re: /(exert\w*|exercise|worse when|trigger|effort|walk\w*|stairs|activity)/i, scope: "Trigger only in first person: walking makes it worse. Mention nothing else." },
  { re: /(breath\w*|shortness|winded|wheeze|dyspnea)/i, scope: "Breathing only in first person: I get mildly short of breath when I walk. Mention nothing else." },
  { re: /(blood\s*pressure|\bvitals?\b|pulse|heart\s*rate|spo2|oxygen\s*(level|saturation)|temperature|36 point 8|36\.8|138 over 86|138\s*\/\s*86|chart|120 over 80)/i, scope: "Say the nurse has those numbers and describe only how you feel in first person. Never state numbers." },
  { re: /\becg\b|\bekg\b|electrocardiogram|tracing/i, scope: "No E C G result is available yet." },
  { re: /\blabs?\b|lab (result|test)|blood work|blood test|troponin/i, scope: "No lab result is available yet." },
  { re: /(sit up|straighter|deep breath|breathe for me|hold still|lie back|can you (try|please))/i, scope: "Comply briefly in first person: I'll try that now. Mention no symptoms, timing, or triggers." },
  { re: /(pain|pressure|ache|aching|hurt|sore|chest|tightness|discomfort)/i, scope: "Chest pressure only in first person: I've got pressure in my chest. Mention nothing else." },
];

export function fastScopeForActor(actor, text, history) {
  if (isRecreationalDrugQuestion(text)) return "Say exactly: I do not have that information.";
  if (actor === "patient" && bloodPressureHistory(text)) return `Answer only in first person: ${bloodPressureHistory(text)} Do not state numbers.`;
  if (actor === "nurse" && isEcgOrderRequest(text)) return "Agree to arrange the E C G now. Say: I'll arrange the E C G now. Do not claim completion, availability, or findings.";
  const routed = actor === "nurse" ? "nurse" : "patient";
  const t = String(text ?? "");
  if (isRepeatOrClarificationRequest(t)) {
    if (lastSameSpeakerAnswer(routed, history).length > 0) {
      return routed === "nurse"
        ? "Restate only your last answer, third person, same facts, one sentence."
        : "Restate only your last answer, first person, same facts, one sentence.";
    }
    return "Ask briefly what to repeat. No clinical facts.";
  }
  if (routed === "nurse") {
    if (isPainWithMovementQuestion(t)) {
      return "Say you do not have that information; he can describe it best.";
    }
    if (isHowAreYouQuestion(t)) return "Answer only about you, the nurse. No patient details.";
    if (/\becg\b|\bekg\b|electrocardiogram|tracing/i.test(t)) {
      if (/\blabs?\b|blood work|blood test|troponin/i.test(t)) return "Tell the examinee directly: No E C G or lab results are available yet. Do not refer the question to him.";
      return "Tell the examinee directly: No E C G result is available yet. Do not refer the question to him.";
    }
    if (/\blabs?\b|lab (result|test)|blood work|blood test|troponin/i.test(t)) {
      return "Tell the examinee directly: No lab result is available yet. Do not refer the question to him.";
    }
    if (isLocationSeverityQuestion(t)) {
      return "His chest pressure since yesterday afternoon. Defer severity: he can describe it best.";
    }
    // Never fall through to a first-person patient constraint. Include only
    // the requested chart fields, even for combinations such as BP + pulse.
    if (/\b(earlier|previous|prior|yesterday)\b/i.test(t) && /vital|pulse|blood pressure|oxygen|temperature/i.test(t)) {
      return "Only current vitals are available. Do not invent earlier readings.";
    }
    if (isLatestVitalsRequest(t) || /\bvitals?\b/i.test(t)) {
      return "Latest vitals in spoken words: blood pressure 138 over 86, heart rate 92, oxygen 97 percent, temperature 36 point 8 degrees.";
    }
    const readings = [];
    if (/blood\s*pressure|\bbp\b|120\s*(?:over|\/)\s*80/i.test(t)) readings.push("blood pressure is 138 over 86");
    if (/pulse|heart\s*rate|\bhr\b/i.test(t)) readings.push("heart rate is 92");
    if (OXYGEN_READING_RE.test(t)) readings.push("oxygen is 97 percent");
    if (/\btemp(?:erature)?\b/i.test(t)) readings.push("temperature is 36 point 8 degrees");
    if (readings.length) return "His " + readings.join(" and ") + ".";
    if (/what brings|chief complaint|presenting|why is he here|onset|how long|when did|what did he say/i.test(t)) {
      return "He reported chest pressure since yesterday afternoon. Only give that history.";
    }
    return "Say you do not have that information; he can describe it best.";
  } else {
    // Pain linked to a breath/movement/position question: defer as
    // uncharted. This must win over the positioning branch below (deep
    // breath / lie back / sit up) and over the exertion, breathing, and
    // movement topics in FAST_TOPIC_SCOPES, which would otherwise answer
    // with compliance, exertion, or walking breathlessness. Plain
    // instructions carry no pain word and still reach those branches.
    if (isPainWithMovementQuestion(t)) return FAST_PAIN_WITH_MOVEMENT_SCOPE;
    if (asksAggravatingFactor(t)) return "Trigger only in first person: walking makes it worse on exertion. Mention nothing else.";
    if (asksOnsetAndActivity(t)) return "In first person, one sentence: I've had this pressure since yesterday afternoon and walking makes it worse.";
    if (/sweat|clammy|perspir|damp|diaphor/i.test(t) && /jaw|radiat|spread|travel|go anywhere|move anywhere/i.test(t)) {
      return "Answer both in first person: I've been sweating and it goes to my left jaw. Mention nothing else.";
    }
    if (/allerg/i.test(t) && /\bmeds\b|medications?|medicines?|\bpills?\b|tablets?|prescriptions?/i.test(t)) {
      return "Answer both in first person, one sentence: I take lisinopril for blood pressure and penicillin gives me a rash. Mention nothing else.";
    }
    if (isLocationSeverityQuestion(t)) {
      return "Give BOTH in first person, one sentence: heavy pressure in my chest AND six out of ten, for example I feel heavy pressure in my chest, about six out of ten.";
    }
    if (/no\s*sweating|no\s*radiation|without radiation|denies|denied/i.test(t)) {
      return "Start with No in first person: I've been sweating and it goes to my left jaw. Mention nothing else.";
    }
    if (/120\s*over\s*80/i.test(t)) return "Start with No in first person. Say the nurse has those numbers and describe only how you feel. Never state numbers.";
    if (/when|start/i.test(t) && /sweat|clammy/i.test(t)) return "In first person: I've been sweating but I don't recall exactly when it started. Invent no time.";
    if (/had .*before|previous|prior|ever had|first time/i.test(t)) return "Say I don't have that information. Mention nothing else.";
    if (/what happened next|and then\?|what came after/i.test(t)) return "In first person: I've still got this pressure, unchanged since yesterday afternoon. Invent nothing.";
    // Plain positioning/compliance asks (no pain link, handled above) win
    // over symptom topics (e.g. deep breath also matches breath):
    // comply briefly, add nothing else.
    if (/(sit up|straighter|deep breath|breathe for me|hold still|lie back)/i.test(t)) {
      return "Comply briefly in first person: I'll try that now. Mention no symptoms, timing, or triggers.";
    }
  }
  for (const { re, scope } of FAST_TOPIC_SCOPES) {
    if (re.test(t)) return scope;
  }
  return FAST_BROAD_SCOPE;
}

// Keep only the last MAX_HISTORY turns so prompts stay short (low TTFT).
// Entry shape: { actor: 'patient'|'nurse', question, answer }.
// History is scoped to the speaking actor in buildChatMessages (same-speaker
// turns only) so one actor's private facts can never leak in through the
// other actor's history window.
export function normalizeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter((h) => h && (h.question != null || h.answer != null))
    .slice(-MAX_HISTORY)
    .map((h) => ({
      actor: h.actor === "nurse" ? "nurse" : "patient",
      question: String(h.question ?? "").slice(0, MAX_TURN_CHARS),
      answer: String(h.answer ?? "").slice(0, MAX_TURN_CHARS),
    }));
}

// Build the OpenAI-style messages array: system + bounded SAME-SPEAKER
// history pairs + the current user turn. History is scoped to the routed
// actor so nurse vitals can never leak into a patient prompt (and vice
// versa); prior answers need no actor label because they are all the
// speaker's own. Filter by speaker BEFORE bounding so a run of the other
// actor's turns cannot wipe this speaker's context. The current question
// carries its per-role scoped disclosure rule (see scopeForActor) so broad
// openers stay at the chief complaint and a nurse turn never inherits a
// patient-style first-person instruction.
// Fast path (CLINIC_FAST_DIALOG=1): system is the compact stable
// FAST_SYSTEM_PROMPTS entry (identical across questions/history for cache
// hits); the per-question scope moves to a "Constraint:" suffix on the final
// user turn, i.e. dynamic constraints AFTER the stable prefix.
export function buildChatMessages(actor, text, history = [], env) {
  const routed = actor === "nurse" ? "nurse" : "patient";
  const rawHist = Array.isArray(history) ? history : [];
  // Per-question scope is evaluated with the same-speaker history so clear
  // repeat/clarification requests ground to the speaker's own most recent
  // answer; message order (system + history + current) is unchanged to
  // preserve instruction priority and prompt-prefix test contracts.
  const fast = isFastDialogEnabled(env);
  if (fast) {
    // Fast path: stable system already carries the full role guard, so the
    // dynamic suffix is a concise topic-only constraint (no ROLE repetition).
    let scope = fastScopeForActor(routed, text, rawHist);
    if (env?.CLINIC_LOW_LATENCY === "1" && routed === "nurse" && isLatestVitalsRequest(text)) {
      // Keep the chart in its native order so prompt lookup can propose long
      // spans without changing which values the model must disclose.
      scope = scope.replace(/^Latest vitals in spoken words:/,
        "Report all requested chart readings in order without preamble:");
    }
    const messages = [{ role: "system", content: FAST_SYSTEM_PROMPTS[routed] }];
    for (const h of sameSpeakerHistory(routed, rawHist)) {
      if (h.question.trim()) messages.push({ role: "user", content: h.question });
      if (h.answer.trim()) messages.push({ role: "assistant", content: h.answer });
    }
    const q = String(text ?? "");
    messages.push({ role: "user", content: scope ? `${q}\nConstraint: ${scope}` : q });
    return messages;
  }
  const scope = scopeForActor(routed, text, rawHist);
  const messages = [
    { role: "system", content: `${buildSystemPrompt(routed)}\n${scope}` },
  ];
  for (const h of sameSpeakerHistory(routed, rawHist)) {
    if (h.question.trim()) messages.push({ role: "user", content: h.question });
    if (h.answer.trim()) messages.push({ role: "assistant", content: h.answer });
  }
  messages.push({ role: "user", content: String(text ?? "") });
  return messages;
}

export function buildSystemPrompt(actor, questionText, history, env) {
  const routed = actor === "nurse" ? "nurse" : "patient";
  if (isFastDialogEnabled(env)) {
    // Stable by design: per-question constraints live in the final user
    // turn in fast mode, never in system, so warmup primes the same prefix
    // that live requests reuse.
    return FAST_SYSTEM_PROMPTS[routed];
  }
  const base = SYSTEM_PROMPTS[routed];
  if (questionText === undefined) return base;
  return `${base}\n${scopeForActor(routed, questionText, history)}`;
}
