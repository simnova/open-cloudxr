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
// Hidden-truth guardrail: each actor has its own system prompt below.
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

export const ACTORS = ["patient", "nurse"];
export const ANIM_TAGS = ["idle", "breathe", "nod", "cough", "point_chest", "wave"];
export const DEFAULT_MODEL = "qwen3-8b";
export const PROVIDER = "local-llama";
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
const GUARDRAIL =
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
  "only for onset or duration. State severity as six out of ten when asked. " +
  "Walking or exertion makes the pressure worse. Do not invent fatigue, a change over time, " +
  "appetite, palpitations, specific anatomy other than chest and left jaw, or doctor visits. " +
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
    "triggers, breathing, medication, or allergy details. " + GUARDRAIL,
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
    "can describe it best rather than guessing. There is no ECG or lab order state: " +
    "never claim a test was ordered, has been ordered, was not ordered, or is available, " +
    "even when the examinee asks for or orders one; say no result is available yet and one " +
    "must be ordered first. Until asked do not mention it. " + GUARDRAIL,
};

// Question-scoped disclosure: exactly one of these scope lines is
// appended to the prompt for the CURRENT question so the model answers only
// the topic asked. A broad opener (no specific topic keywords) is scoped to
// the chief complaint alone, which is what stops "what brings you in?" from
// leaking jaw radiation + sweating in the first turn.
const TOPIC_SCOPES = [
  { re: /(smok\w*|tobacco|cigarette|vape|nausea|vomit\w*|dizz\w*|faint\w*|syncope|diabete\w*|family history|surger\w*|procedure|aspirin|nitro\w*|ibuprofen|tylenol|alcohol|caffeine)/i, scope: "The examinee asks about history you do not have. Do NOT invent yes or no and do NOT repeat the symptom as your own claim. Use the exact deferral: patient says I do not have that information; nurse says I do not have that information, he can describe it best. Do not add other facts." },
  { re: /(how long|since when|when did|started|onset|yesterday|duration|how old|\bage\b)/i, scope: "The examinee is asking about onset/timing (and possibly age). State only when it started (yesterday afternoon) and the patient's age/sex (58-year-old male) if asked. If the question also suggests improvement or a wrong start time, start with No and say it is still here, unchanged. Never use better, worse, gone, improved, or all day. Do not volunteer radiation, sweating, severity numbers, triggers, breathing, medications, allergies, vitals, or test results." },
  { re: /\b(?:raise|lift|shrug|lean\s+forward|turn\s+your\s+head|wave)\b/i, scope: "The examinee is asking you to perform a brief physical exam movement. Comply politely in one short first-person sentence (for example, Okay, I'll lift it up now.). Do not volunteer symptoms, radiation, vitals, or test results." },
  { re: /(radiat\w*|spread\w*|jaw|neck|\barm\b|shoulder)/i, scope: "The examinee is asking about radiation/spread of the discomfort. Answer only about where it goes (left jaw) if directly asked. Do not volunteer sweating, severity numbers, medications, allergies, vitals, or test results." },
  { re: /(sweat\w*|diaphoresis|clammy|perspir\w*)/i, scope: "The examinee is asking about sweating. Confirm it briefly in lay words. Do not volunteer other symptoms, medications, allergies, vitals, or test results." },
  { re: /(how (bad|much|severe)|scale|out of (ten|10)|severity|rate .* pain|6\s*(of|out of|\/)\s*10)/i, scope: "The examinee is asking about severity. State only the severity (6 out of 10). Do not volunteer other symptoms, medications, allergies, vitals, or test results." },
  { re: /(exert\w*|exercise|worse when|trigger|effort|walk\w*|stairs|activity)/i, scope: "The examinee is asking about triggers. State only that it is worse on exertion. Do not volunteer other symptoms, medications, allergies, vitals, or test results." },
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

export function questionScopeFor(text) {
  const t = String(text ?? "");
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

function asksOnsetAndActivity(text) {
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

function lastSameSpeakerAnswer(actor, history) {
  const hist = sameSpeakerHistory(actor, history);
  for (let j = hist.length - 1; j >= 0; j--) {
    const a = String(hist[j]?.answer ?? "").trim();
    if (a) return a.slice(0, MAX_TURN_CHARS);
  }
  return "";
}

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
    return `${base} ${NURSE_ROLE_GUARD}`;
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
  return `${base} ${PATIENT_ROLE_GUARD}`;
}

// Concise fast-dialog scopes: short dynamic suffix only (no role guard,
// role safety already lives in the stable FAST_SYSTEM_PROMPTS prefix).
// Each branch stays well under ~60 tokens while naming the exact charted
// facts the validator requires. Slow path above is unchanged.
const FAST_BROAD_SCOPE =
  "Chief complaint only in first person with contraction: I've got pressure in my chest since yesterday afternoon. Mention nothing else.";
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
  { re: /(radiat\w*|spread\w*|jaw|neck|\barm\b|shoulder)/i, scope: "Radiation only in first person: it goes to my left jaw. Mention nothing else." },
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
    if (isHowAreYouQuestion(t)) return "Answer only about you, the nurse. No patient details.";
    if (/\becg\b|\bekg\b|electrocardiogram|tracing/i.test(t)) {
      return "No E C G result is available yet.";
    }
    if (/\blabs?\b|lab (result|test)|blood work|blood test|troponin/i.test(t)) {
      return "No lab result is available yet.";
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
    if (/oxygen|spo2|saturation/i.test(t)) readings.push("oxygen is 97 percent");
    if (/\btemp(?:erature)?\b/i.test(t)) readings.push("temperature is 36 point 8 degrees");
    if (readings.length) return "His " + readings.join(" and ") + ".";
    if (/what brings|chief complaint|presenting|why is he here|onset|how long|when did|what did he say/i.test(t)) {
      return "He reported chest pressure since yesterday afternoon. Only give that history.";
    }
    return "Say you do not have that information; he can describe it best.";
  } else {
    if (asksOnsetAndActivity(t)) return "In first person, one sentence: I've had this pressure since yesterday afternoon and walking makes it worse.";
    if (/sweat|clammy|perspir|damp|diaphor/i.test(t) && /jaw|radiat|spread|travel|go anywhere|move anywhere/i.test(t)) {
      return "Answer both in first person: I've been sweating and it goes to my left jaw. Mention nothing else.";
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
    // Positioning/compliance asks win over symptom topics (e.g. deep breath
    // also matches breath): comply briefly, add nothing else.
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
  /\b(ask|tell|question for|directed to|address)\b[^.?!]{0,40}\b(the\s+)?(nurse|patient)\b/i;

function explicitAddressee(text) {
  const t = String(text ?? "");
  if (VOCATIVE_NURSE_RE.test(t)) return "nurse";
  if (VOCATIVE_PATIENT_RE.test(t)) return "patient";
  // Quest STT often drops commas and puts the name at the end
  // ("what are his vitals nurse"). Treat a trailing role name as an
  // addressee; mid-sentence discussion ("what did the nurse say ...")
  // is not trailing and still falls through to topic/gaze below.
  if (/\bnurse\s*[.?!]?\s*$/i.test(t)) return "nurse";
  if (/\bpatient\s*[.?!]?\s*$/i.test(t)) return "patient";
  // Leading bare vocative without punctuation ("nurse what are his vitals",
  // "nurse how long ..."): STT drops the comma. Only matches at the start,
  // so mid-sentence discussion never hijacks routing.
  if (/^\s*(hey\s+|ok\s+|okay\s+|so\s+|now\s+|excuse me\s+)?nurse\b/i.test(t)) return "nurse";
  if (/^\s*(hey\s+|ok\s+|okay\s+|so\s+|now\s+|excuse me\s+)?patient\b/i.test(t)) return "patient";
  const m = t.match(DIRECTIVE_RE);
  if (m) return m[3].toLowerCase() === "nurse" ? "nurse" : "patient";
  return "";
}

const NURSE_RE =
  /(blood\s*pressure|\bbp\b|vitals?|heart\s*rate|pulse|spo2|oxygen\s*saturation|temperature|\becg\b|\bekg\b|chart|\blabs?\b|test\s*results?|results?\b.*\border|\border.*results?|orders?\b|ordered\b)/i;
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
  const gazeActor = opts?.gazeActor;
  const gazeValid = gazeActor === "patient" || gazeActor === "nurse";
  if (opts?.preferGaze === true && gazeValid) return gazeActor;
  if (NURSE_RE.test(t)) return "nurse";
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
  const b = String(base ?? "").trim().replace(/\/+$/, "");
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
  const words = String(text ?? "").split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return String(text ?? "");
  // Prefer complete sentences so a cut never leaves a misleading fragment.
  const sentences = String(text ?? "").match(/[^.?!]+[.?!]+/g);
  if (sentences) {
    let out = "";
    for (const s of sentences) {
      const cand = `${out} ${s.trim()}`.trim();
      if (cand.split(/\s+/).filter(Boolean).length > maxWords) break;
      out = cand;
    }
    if (out) return out;
  }
  return words.slice(0, maxWords).join(" ").replace(/[,\s]+$/, "") + ".";
}

// Extract the animation from the raw LLM text, then remove EVERY
// bracketed/asterisk stage direction so none is ever spoken. The live model
// emits bare tags like [point_chest] / [nod] (not just [anim:...]), so the
// cleaner must be format-agnostic: any [...] token is a direction, never
// speech. The last valid anim tag wins; otherwise the caller fallback holds.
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
    .replace(/\*\*?([^*]+)\*\*?/g, " ") // *nods*, **points**, etc.
    .replace(/\([^()]{0,80}\)/g, " ") // (sighs), (points at chest), mid-sentence too
    .replace(/\banim(ation)?\s*:\s*[a-z_]+\b/gi, " ") // Anim: nod leftovers
    .replace(/^["“”']+|["“”']+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return { text: cleaned, anim };
}

// Deterministic diagnosis guard: the hidden working concern must never be
// spoken, even if the model leaks it. Redact to a vague lay phrase.
// Covers bare ACS/ischemia/troponin/ST terms the small model emits.
function redactDiagnosis(text) {
  return String(text ?? "")
    .replace(/\bacute coronary syndrome\b(\s*\(ACS\))?/gi, "a heart problem")
    .replace(/\bNSTEMI\b/gi, "a heart problem")
    .replace(/\bSTEMI\b/gi, "a heart problem")
    .replace(/\bmyocardial infarction\b/gi, "a heart problem")
    .replace(/\bheart attack\b/gi, "a heart problem")
    .replace(/\bACS\b/gi, "a heart problem")
    .replace(/\bcoronary\b/gi, "heart")
    .replace(/\bisch?emia\b/gi, "a heart problem")
    .replace(/\bisch?emic\b/gi, "heart-related")
    .replace(/\bunstable angina\b/gi, "a heart problem")
    .replace(/\btroponin\b/gi, "a heart lab result")
    .replace(/\bST\s?(depression|elevation)\b/gi, "a heart tracing change");
}

// Expand clinical units/abbreviations into plain spoken words for TTS so the
// speech engine never reads "138/86", "SpO2", "36.8C", "BP", "HR", "ECG"
// as symbols or letters. Idempotent on already-spoken forms.
export function verbalizeForTts(text) {
  let t = String(text ?? "");
  t = t.replace(/(\d)\s*\/\s*10\b/g, "$1 out of 10"); // pain scale first
  t = t.replace(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/g, "$1 over $2"); // BP etc.
  t = t.replace(/SpO2|SpO\s*2|O2\s*sat(uration)?/gi, "oxygen");
  t = t.replace(/(\d+)\s*\.\s*(\d+)\s*°?\s*C\b/g, "$1 point $2 degrees");
  t = t.replace(/(\d+)\s*°\s*C\b/g, "$1 degrees");
  t = t.replace(/(\d+)\s*degrees?\s*Celsius\b/gi, "$1 degrees");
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
    .replace(/^["“”']+|["“”']+$/g, "")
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
  /(6\s*(out of|\/)\s*10|six out of ten|\bjaw\b|radiat|sweat|diaphor|clammy|short of breath|winded|lisinopril|penicillin|\brush\b|nausea|vomit|smok|tobacco|cigarette|vape|dizz|faint|syncope|diabetes|family history|surger|procedure|aspirin|nitro|ibuprofen|tylenol|alcohol|caffeine|sinus rhythm|\btroponin\b|catheter|cath lab)/i;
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
  /penicillin|\brush\b|allerg/,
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
    const claims = t.replace(/\bno\s+(?:e\s*[ck]\s*g|tracing|labs?|blood\s+(?:work|test)|troponin)(?:\s+results?)?\s+(?:is\s+|are\s+)?available\b/gi, "");
    if (/\b(?:e\s*[ck]\s*g|electrocardiogram|tracing|lab results?)\b/i.test(q) &&
        /he can describe|ask (?:him|the patient)/i.test(t)) {
      return { ok: false, reason: "nurse-test-deferral" };
    }
    if (NURSE_ECG_PRETEND_RE.test(claims) ||
        /\b(?:e\s*[ck]\s*g|tracing)(?: results?)? (?:is|was|looks?|shows?|showed|came back) (?:normal|abnormal|clear|fine|negative|positive|ready|back)\b/i.test(claims)) {
      return { ok: false, reason: "nurse-ecg-pretend" };
    }
    if (LAB_RESULT_CLAIM_RE.test(claims)) {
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
    if (/(radiat\w*|spread\w*|jaw|neck|\barm\b|shoulder)/i.test(q) && !/\b(?:raise|lift|shrug|wave)\b/i.test(q)) {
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
  timeoutMs = 30000,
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

  async function runOnce(messages) {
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
    let resp;
    try {
      resp = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream, application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return null;
    }
    if (!resp || !resp.ok) return null;
    let result;
    try {
      result = await readChatCompletion(resp, startedAt);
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
    if (/(blood\s*pressure|vitals?|\bbp\b|pulse|heart\s*rate|spo2|temperature|36 point 8|36\.8|138 over 86|138\s*\/\s*86)/i.test(t)) {
      return {
        actor: "nurse",
        text: "Blood pressure 138 over 86, heart rate 92, oxygen 97 percent, temperature 36 point 8 degrees.",
        anim: nurse?.vitals?.anim || "point_chest",
      };
    }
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
