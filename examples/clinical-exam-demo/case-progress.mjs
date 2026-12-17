// Reproducible clinical-scenario progress/dossier helper for the
// clinical-exam demo. Pure function over the bounded exam-holder history
// ([{ actor: 'patient'|'nurse', question, answer }]) used by the server/room
// layer to gate chart display and scenario phases.
//
// Conservative by design: every finding requires BOTH an explicit examinee
// question AND matching evidence in the actor's response. Volunteered,
// negated, or fallback lines never count. The timeline only restates
// information actually obtained: no test performed/result, no diagnosis, no
// medical advice, no invented details.
//
// Key distinctions:
//   - Patient "pressure" (chest pressure 6/10) is a symptom, never blood
//     pressure: vitals count only via a nurse turn whose question asks for
//     vitals/chart values AND whose answer reports real vitals numbers
//     (138 over 86, HR 92, SpO2 97%, temp 36.8C).
//   - Routine conversation never orders an ECG: the question must name the
//     ECG plus order/request intent, and the answer must confirm it. Lines
//     like "no tests yet" never mark an order (and no negative "Tests:
//     none" entry is ever emitted).
//   - Negated case statements ("without radiation", "denies sweating") are
//     never rendered as affirmative findings.
//   - Phase is order-independent: derived from the SET of findings, so
//     history-then-vitals and vitals-then-history converge on 'summary'.
//
// No I/O, no mutation of the input, no dependencies.

export const PHASES = ["intro", "history", "vitals", "summary"];

// Examinee explicitly asks the nurse for vitals/chart values. Bare
// "pressure" (chest pressure), "heart" (heart problem), or "oxygen"
// (therapy) deliberately do NOT match: they are symptoms, not a vitals
// request.
const Q_VITALS_RE =
  /(blood\s*pressure|\bvital signs?\b|\bvitals?\b|\bbp\b|heart\s*rate|\bpulse\b|spo2|oxygen\s*sat(uration)?|temperature|\btemp\b|\bchart\b)/i;

// Numeric vitals evidence in a spoken-word answer. The pain scale ("6 of
// 10") shares no numbers with these, so chest-pressure lines can never
// satisfy them.
const VITALS_PARTS = [
  { re: /\b138\s*(over|\/)\s*86\b/i, text: "BP 138/86" },
  { re: /(heart\s*rate|pulse|\bhr)[^\d]{0,12}92\b/i, text: "HR 92" },
  { re: /97\s*(?:percent|%)|spo2[^\d]{0,12}97|oxygen[^\d]{0,12}97/i, text: "SpO2 97%" },
  { re: /36\s*point\s*8\s*(degrees)?|36\.8/i, text: "T 36.8C" },
];

// ECG order: the question must name the ECG AND carry order/request intent
// ("order an ECG", "let's get an ECG", "ECG stat/please"). A bare mention
// ("is there an ECG machine?") or routine talk never matches.
const ECG_WORD_RE = /\becg\b|\bekg\b|electrocardiogram/i;
const ECG_ORDER_RE =
  /\b(order|ordered|ordering|request|get|do|perform|run|need|needed|stat|take|have|ask|please|arrange)\b|can we|could we|should we|let'?s|why don'?t we/i;
// Negated questions ("we don't need an ECG", "no ECG needed") never order.
const ECG_QUESTION_NEG_RE =
  /\bno\b[^.?!]{0,20}\b(ecg|ekg|tests?)\b|don'?t\s+(need|order|do)|not\s+(ordering|needed)|without\s+(an?\s+)?(ecg|ekg)/i;
// A mention of the equipment or a statement that a test is needed
// cannot establish that anyone has agreed to arrange it.
const ECG_CONFIRM_RE =
  /\b(?:is|was|has been|already) (?:ordered|requested)|\bi(?:[’']ve| have) (?:ordered|requested)|\bi(?:[’']ll| will) (?:get|arrange|order|request|set up)\b/i;
const ECG_ANSWER_NEG_RE =
  /\bno\b[^.?!]{0,25}\b(ecg|ekg|tests?|tracing)\b|(without|not|n't|never|denies?|denied)[^.?!]{0,25}\b(ecg|ekg|order)/i;

// Symptom topics: question patterns plus the answer evidence that must
// accompany them. Broad openers ("what brings you in?") count as asking
// for the chief complaint / onset.
const Q_BROAD_RE =
  /brings you in|what happened|chief complaint|what'?s wrong|how can i help|what can i do for you/i;
const Q_ONSET_RE =
  /how long|since when|when did|started|onset|duration|yesterday|today/i;
// Chest-discomfort question. May overlap a vitals question ("what is the
// blood pressure?"); the ANSWER rule below re-separates them.
const Q_CHEST_RE =
  /pain|pressure|ache|aching|hurt|sore|chest|tightness|discomfort/i;
const Q_RADIATE_RE = /radiat\w*|spread\w* (to|into)|jaw|neck|arm|shoulder/i;
const Q_SWEAT_RE = /sweat\w*|diaphor\w*|clammy|perspir\w*/i;
const Q_BREATH_RE = /breath\w*|shortness|winded|wheeze|dyspnea/i;
const Q_MEDS_RE =
  /meds|medications?|medicine|pills?|tablets?|prescription|drugs?|take any|taking|lisinopril/i;
const Q_ALLERGY_RE = /allerg\w*|penicillin|rash|hives|reaction/i;

// Answer evidence. Chest evidence requires symptom phrasing (pain scale,
// exertion, or the word "chest") and excludes BP-number reports so a nurse
// vitals answer never reads as a symptom finding.
const A_BP_NUM_RE = /138\s*(over|\/)\s*86/;
const A_CHEST_RE =
  /chest|tightness|pressure[^\d.]{0,8}6\s*(of|out of|\/)\s*10|6\s*(of|out of|\/)\s*10|worse on exertion|worse when/i;
const A_CHEST_NEG_RE =
  /\b(no|without|denies?|denied|negative for)\b[^.?!]{0,30}\b(chest|pressure|pain|tightness|discomfort)\b/i;
const A_RADIATE_RE = /jaw|radiat\w*/i;
const A_RADIATE_NEG_RE =
  /\b(no|without|denies?|denied|negative for)\b[^.?!]{0,30}\b(radiat\w*|jaw|spread)\b/i;
const A_SWEAT_RE = /sweat\w*|diaphor\w*|clammy|perspir\w*/i;
const A_SWEAT_NEG_RE =
  /\b(no|without|denies?|denied|negative for)\b[^.?!]{0,30}\b(sweat\w*|diaphor\w*|clammy)\b/i;
const A_BREATH_RE = /short of breath|winded|breathless|wheeze/i;
const A_BREATH_NEG_RE =
  /\b(no|without|denies?|denied|negative for)\b[^.?!]{0,30}\b(short of breath|winded|breathless|wheeze|dyspnea)\b/i;
const A_MEDS_RE = /lisinopril/i;
const A_ALLERGY_RE = /penicillin/i;

function str(value) {
  return String(value ?? "");
}

function normalizeTurn(turn) {
  if (!turn || typeof turn !== "object") return null;
  const question = str(turn.question).slice(0, 500);
  const answer = str(turn.answer).slice(0, 500);
  if (!question && !answer) return null;
  return { actor: turn.actor === "nurse" ? "nurse" : "patient", question, answer };
}

// Vitals count only from the nurse: the chart is hers to report. Requires
// an explicit vitals question plus at least one reported vitals number.
function vitalsPartsFor(turn) {
  if (turn.actor !== "nurse") return [];
  if (!Q_VITALS_RE.test(turn.question)) return [];
  if (/\b(?:not|incorrect|wrong|no reading|cannot confirm|can[’']t confirm)\b/i.test(turn.answer)) return [];
  return VITALS_PARTS.filter((p) => p.re.test(turn.answer)).map((p) => p.text);
}

function ecgOrderedIn(turn) {
  if (turn.actor !== "nurse") return false;
  if (!ECG_WORD_RE.test(turn.question)) return false;
  if (!ECG_ORDER_RE.test(turn.question)) return false;
  if (ECG_QUESTION_NEG_RE.test(turn.question)) return false;
  if (!ECG_CONFIRM_RE.test(turn.answer)) return false;
  if (ECG_ANSWER_NEG_RE.test(turn.answer)) return false;
  return true;
}

// caseProgress(turns) -> { vitalsRevealed, ecgRequested, phase, timeline }
// turns: bounded [{ actor: 'patient'|'nurse', question, answer }] as held
// by the exam holder. Pure: never mutates its input.
export function caseProgress(turns) {
  const list = (Array.isArray(turns) ? turns : [])
    .map(normalizeTurn)
    .filter(Boolean)
    .slice(-20);

  let onset = null;
  let chest = null;
  let radiation = null;
  let sweating = false;
  let breathing = null;
  let meds = null;
  let allergy = null;
  const vitalsFound = [];
  let ecgRequested = false;

  for (const turn of list) {
    const { question, answer } = turn;

    // Onset: explicit timing question (or broad opener) + "yesterday" in
    // the reply. Reports the most specific timing actually stated.
    if ((Q_ONSET_RE.test(question) || Q_BROAD_RE.test(question)) && /yesterday/i.test(answer)) {
      onset = /yesterday afternoon/i.test(answer) ? "Yesterday afternoon" : "Yesterday";
    } else if (
      (Q_ONSET_RE.test(question) || Q_BROAD_RE.test(question)) &&
      /\btoday\b/i.test(answer) &&
      onset === null
    ) {
      onset = "Today";
    }

    // Chest discomfort: symptom question (or broad opener) + symptom
    // phrasing in the reply. BP-number reports are excluded so vitals
    // answers never pose as symptoms; negated replies never count.
    if (
      (Q_CHEST_RE.test(question) || Q_BROAD_RE.test(question)) &&
      A_CHEST_RE.test(answer) &&
      !A_BP_NUM_RE.test(answer) &&
      !(A_CHEST_NEG_RE.test(answer) && !/6\s*(of|out of|\/)\s*10/i.test(answer))
    ) {
      const bits = [];
      bits.push(/tightness/i.test(answer) && !/pressure/i.test(answer) ? "Tightness" : "Pressure");
      if (/6\s*(of|out of|\/)\s*10/i.test(answer)) bits.push("6/10");
      if (/exertion|worse on exertion|worse when/i.test(answer)) bits.push("exertional");
      chest = bits.join(" ");
    }

    // Radiation: jaw/radiation asked AND stated; "without radiation" excluded.
    if (
      Q_RADIATE_RE.test(question) &&
      A_RADIATE_RE.test(answer) &&
      !A_RADIATE_NEG_RE.test(answer)
    ) {
      radiation = /left/i.test(answer) ? "Left jaw" : "Jaw";
    }

    // Sweating: asked AND confirmed; denials excluded.
    if (Q_SWEAT_RE.test(question) && A_SWEAT_RE.test(answer) && !A_SWEAT_NEG_RE.test(answer)) {
      sweating = true;
    }

    // Breathing: symptom question AND symptom phrasing ("short of breath",
    // "winded"). A vitals "oxygen 97 percent" alone never qualifies, and
    // denials never count.
    if (Q_BREATH_RE.test(question) && A_BREATH_RE.test(answer) && !A_BREATH_NEG_RE.test(answer)) {
      breathing = /walking|exertion|effort|stairs/i.test(answer)
        ? "Short of breath walking"
        : "Short of breath";
    }

    // Meds / allergy: named-drug evidence only, never inferred.
    if (Q_MEDS_RE.test(question) && A_MEDS_RE.test(answer)) {
      meds = "Lisinopril";
    }
    if (Q_ALLERGY_RE.test(question) && A_ALLERGY_RE.test(answer)) {
      allergy = /rash/i.test(answer) ? "Penicillin (rash)" : "Penicillin";
    }

    for (const part of vitalsPartsFor(turn)) {
      if (!vitalsFound.includes(part)) vitalsFound.push(part);
    }
    if (ecgOrderedIn(turn)) ecgRequested = true;
  }

  const vitalsRevealed = vitalsFound.length > 0;

  // Fixed clinical order regardless of turn order, so the monitor dossier
  // is stable across runs.
  const timeline = [];
  if (chest) timeline.push({ label: "Chest", value: chest });
  if (onset) timeline.push({ label: "Onset", value: onset });
  if (radiation) timeline.push({ label: "Radiation", value: radiation });
  if (sweating) timeline.push({ label: "Sweating", value: "Present" });
  if (breathing) timeline.push({ label: "Breathing", value: breathing });
  if (meds) timeline.push({ label: "Meds", value: meds });
  if (allergy) timeline.push({ label: "Allergy", value: allergy });
  if (vitalsRevealed) timeline.push({ label: "Vitals", value: vitalsFound.join(", ") });
  if (ecgRequested) timeline.push({ label: "ECG", value: "Ordered" });

  const historyCount =
    (chest ? 1 : 0) +
    (onset ? 1 : 0) +
    (radiation ? 1 : 0) +
    (sweating ? 1 : 0) +
    (breathing ? 1 : 0) +
    (meds ? 1 : 0) +
    (allergy ? 1 : 0);

  // Order-independent progression: 'summary' needs both symptom history
  // and revealed vitals, whichever came first.
  let phase = "intro";
  if (vitalsRevealed && historyCount > 0) phase = "summary";
  else if (vitalsRevealed) phase = "vitals";
  else if (historyCount > 0) phase = "history";

  return { vitalsRevealed, ecgRequested, phase, timeline };
}

export default caseProgress;
