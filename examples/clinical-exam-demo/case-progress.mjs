import { isRadiationQuestion } from "./clinical-prompts.mjs";
import { asksAggravatingFactor } from "./clinical-prompts.mjs";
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
// Oxygen readings. "his oxygen mask" and "the oxygen on him" are therapy.
const OXYGEN_READING_RES = [
  /\b(?:his|her|patient[’']s)\s+oxygen\b(?!\s+(?:mask|tank|therapy|flow|on|off)\b)/i,
  /\bwhat(?:[’']s|\s+is)\s+the\s+(?:patient[’']s\s+)?oxygen\b(?!\s+(?:mask|tank|therapy|flow)\b)/i,
  /\boxygen\s*(?:sat|saturation|level|reading)\b|\bo2\s*(?:sat|saturation|level)\b|\bsats\b|\bspo2\b/i,
];
export const OXYGEN_READING_RE = {
  test: (text) => OXYGEN_READING_RES.some((re) => re.test(String(text ?? ""))),
};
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
const A_RADIATE_RE = /jaw|radiat\w*/i;
const A_SWEAT_RE = /sweat\w*|diaphor\w*|clammy|perspir\w*/i;
const A_BREATH_RE = /short of breath|winded|breathless|wheeze/i;
const A_MEDS_RE = /lisinopril/i;
const A_ALLERGY_RE = /penicillin/i;

// Negation cues, covering "not" and "n't" contractions (don't, doesn't,
// didn't, ...) written with either a straight or a curly apostrophe. A cue
// only negates evidence that follows it in the same clause, so "I don't
// smoke, but I take lisinopril" still counts the meds clause and "No, but
// I was sweating earlier" still counts sweating.
const NEGATION_RE =
  /\b(no|not|never|without|none|nothing|nor|deny|denies|denied|negative for)\b|n[’']t\b/i;

// Statement boundaries: sentence punctuation and contrast words. Negation
// never crosses these, so "No allergies except penicillin" counts penicillin.
// A "." between digits is a decimal point (36.8), not a sentence end.
const STATEMENT_SPLIT_RE =
  /\.(?!\d)|[;:!?—]+|\b(?:but|except(?:\s+for)?|other\s+than|apart\s+from|aside\s+from|besides)\b/i;

// A denial of a noun list: "No chest pain, sweating, or nausea".
const LIST_DENIAL_RE = /\b(?:no|without|deny|denies|denied|negative for)\s+\w/i;
// "No relief, sweating all night" complains; it does not deny sweating.
const NOT_A_DENIAL_RE = /\bno\s+(?:relief|change|better|improvement|idea|doubt)\b/i;
// A comma clause that makes its own statement ("I'm sweating", "just a
// little sweating", "today") instead of continuing the list before it.
const OWN_STATEMENT_RE =
  /^(?:and\s+)?(?:i|it|he|she|we|they|you|my|the|there|that|this|yes|yeah|just|only|mostly|mainly|now|although|though|however|still|sometimes|actually|also|maybe|some|a\s+(?:little|bit|lot)|today|yesterday)\b/i;

// Comma clauses of each statement, each marked denied when an earlier
// clause's negation carries over the list it belongs to. "No X, Y, or Z"
// always carries; "not"/"n't"/"never" carry only when an "or"/"nor" shows
// the clauses are one list, so "I can't sleep, sweating all night" still
// counts sweating.
function clausesOf(text) {
  const out = [];
  for (const statement of String(text).split(STATEMENT_SPLIT_RE)) {
    const clauses = (statement ?? "")
      .split(",")
      .map((clause) => clause.trim())
      .filter(Boolean);
    let carry = false;
    clauses.forEach((clause, i) => {
      if (i > 0 && OWN_STATEMENT_RE.test(clause)) carry = false;
      out.push({ text: clause, denied: carry });
      if (carry || !NEGATION_RE.test(clause) || NOT_A_DENIAL_RE.test(clause)) return;
      const rest = clauses.slice(i + 1);
      const end = rest.findIndex((c) => OWN_STATEMENT_RE.test(c));
      const list = end < 0 ? rest : rest.slice(0, end);
      carry =
        LIST_DENIAL_RE.test(clause) ||
        list.some((c) => /\b(?:or|nor)\b/i.test(c));
    });
  }
  return out;
}

// Clauses in which the evidence occurs without a negation that covers it.
// Evidence merely mentioned in a denial ("I'm not sweating", "No chest
// pain, sweating, or nausea") never counts as a positive finding.
function positiveClauses(text, evidenceRe) {
  const flags = evidenceRe.flags.includes("g") ? evidenceRe.flags : `${evidenceRe.flags}g`;
  const re = new RegExp(evidenceRe.source, flags);
  const positives = [];
  for (const { text: clause, denied } of clausesOf(text)) {
    if (denied) continue;
    re.lastIndex = 0;
    for (let match; (match = re.exec(clause)) !== null; ) {
      if (!NEGATION_RE.test(clause.slice(0, match.index))) {
        positives.push(clause);
        break;
      }
      if (re.lastIndex === match.index) re.lastIndex += 1;
    }
  }
  return positives;
}

function str(value) {
  return String(value ?? "");
}

function normalizeTurn(turn) {
  if (!turn || typeof turn !== "object") return null;
  const question = str(turn.question).slice(0, 2000);
  const answer = str(turn.answer).slice(0, 2000);
  if (!question && !answer) return null;
  return { actor: turn.actor === "nurse" ? "nurse" : "patient", question, answer };
}

// Vitals negation is decided per reading, inside its own clause: a
// "not"/"wrong" about something else ("that is not right. BP is 138...",
// "... has not eaten", "not on oxygen") must not hide a reported value,
// while a negation governing the value itself ("is not 138...", "138...
// is wrong", "cannot confirm 138...") still blocks that reading only.
function wordsOf(text) {
  return text.toLowerCase().match(/[a-z\d]+(?:[’'][a-z]+)?/g) ?? [];
}

function isNegationCue(word) {
  return (
    word === "not" ||
    word === "no" ||
    word === "never" ||
    word === "cannot" ||
    word === "unable" ||
    word === "incorrect" ||
    word === "wrong" ||
    /n[’']t$/.test(word)
  );
}

// Words that may sit between a negation and the value it negates without
// becoming the thing negated ("no blood pressure 138...", "not his
// temperature 36.8"). A symptom word is not filler: in "not febrile at
// 36.8" the negation governs "febrile", and the temperature is reported.
const VITALS_FILLER_WORDS = new Set([
  "blood", "pressure", "heart", "rate", "pulse", "oxygen", "saturation",
  "spo2", "temperature", "temp", "bp", "hr",
  "is", "are", "was", "were", "been", "his", "her", "their", "the", "a", "an",
]);

function prefixNegatesReading(prefix) {
  const words = wordsOf(prefix);
  let cueIdx = -1;
  for (let i = words.length - 1; i >= 0; i -= 1) {
    if (isNegationCue(words[i])) {
      cueIdx = i;
      break;
    }
  }
  if (cueIdx < 0) return false;
  const cue = words[cueIdx];
  const between = words.slice(cueIdx + 1);
  if (cue === "incorrect" || cue === "wrong") return between.length <= 2;
  // "cannot confirm ...", "can't confirm ...", "no reading of ...",
  // "don't have a reading of ..."
  if (between.slice(0, 4).some((w) => w === "reading" || w.startsWith("confirm"))) {
    return true;
  }
  return between.length <= 4 && between.every((w) => VITALS_FILLER_WORDS.has(w));
}

function readingNegated(clauseText, match) {
  // Negation between a label and its number: "heart rate is not 92".
  // Blank the digit in "spo2" so the value digit is the one found.
  const interior = match[0].replace(/spo2/i, "spo ");
  const digitIdx = interior.search(/\d/);
  const beforeDigit = digitIdx >= 0 ? interior.slice(0, digitIdx) : interior;
  if (wordsOf(beforeDigit).some(isNegationCue)) return true;
  if (prefixNegatesReading(clauseText.slice(0, match.index))) return true;
  // A predicate right after the value, stopped at the next reading:
  // "138 over 86 is wrong", but not "92 ... is wrong" hiding the BP before it.
  const suffix = clauseText.slice(match.index + match[0].length);
  const segment = suffix.split(
    /\d|\b(?:blood\s+pressure|heart\s*rate|pulse|oxygen|temperature|temp|spo2)\b/i,
  )[0];
  return (
    /\b(?:incorrect|wrong|inaccurate)\b/i.test(segment) ||
    /\bnot\s+(?:correct|right|accurate)\b/i.test(segment) ||
    /^\s*(?:is|was|are|were)\s+not\b/i.test(segment)
  );
}

function clauseHasPositiveReading(clauseText, re) {
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  const regex = new RegExp(re.source, flags);
  for (let match; (match = regex.exec(clauseText)) !== null; ) {
    if (!readingNegated(clauseText, match)) return true;
    if (regex.lastIndex === match.index) regex.lastIndex += 1;
  }
  return false;
}

// A carried list denial only hides vitals when the denial itself was about
// a vitals value/reading. "No fever, temperature 36.8" still reports the
// temperature; "No 138 over 86, heart rate 92, or ..." reports neither.
function denialOriginReportsVitals(clauses, idx) {
  let j = idx;
  while (j >= 0 && clauses[j].denied) j -= 1;
  if (j < 0) return false;
  const origin = clauses[j].text;
  return (
    VITALS_PARTS.some((p) => p.re.test(origin)) ||
    /\b(?:reading|confirm\w*|incorrect|wrong)\b/i.test(origin)
  );
}

// "... but that is wrong", "That can't be right": takes back what was just said.
const RETRACTION_RE =
  /^(?:(?:and|or|so|actually|sorry|no|although|though|which)\s+)*(?:(?:i\s+think|i[’']m\s+not\s+sure)\s+)?(?:(?:if|that|this|it|those|these|they|which)\b[’']?s?\s*)+(?:\w+(?:[’']t)?\s+){0,3}?(?:wrong|incorrect|inaccurate|(?:right|correct|accurate))\b/i;
const DOUBT_RE = /(?:\bnot|n[’']t)\s+(?:\w+\s+)?(?:sure|certain)\b|\b(?:unsure|uncertain)\b/i;
// A clause that is only doubt ("I'm not sure") is about the reading beside it;
// "I'm not sure about his diet" is about something else.
const BARE_DOUBT_RE = new RegExp(`(?:${DOUBT_RE.source}|\\bdon[’']t\\s+know)\\s*$`, "i");

function takesBackReading(clause) {
  if (BARE_DOUBT_RE.test(clause)) return true;
  if (!RETRACTION_RE.test(clause)) return false;
  // "That is right" confirms; it needs a negative word to take anything back.
  return DOUBT_RE.test(clause) || wordsOf(clause).some(isNegationCue) || /\binaccurate\b/i.test(clause);
}

const reportsVitals = (clause) => VITALS_PARTS.some((part) => part.re.test(clause));

// Readings the nurse doubts or takes back in a neighbouring clause. Taking
// back covers the unbroken run of readings just before it.
function withdrawnClauses(clauses) {
  const withdrawn = new Set();
  clauses.forEach(({ text }, idx) => {
    if (reportsVitals(text)) {
      const before = clauses[idx - 1]?.text;
      if (DOUBT_RE.test(text) || (before && BARE_DOUBT_RE.test(before) && !reportsVitals(before))) {
        withdrawn.add(idx);
      }
      return;
    }
    if (!takesBackReading(text)) return;
    for (let i = idx - 1; i >= 0 && reportsVitals(clauses[i].text); i -= 1) withdrawn.add(i);
  });
  return withdrawn;
}

// Vitals count only from the nurse: the chart is hers to report. Requires
// an explicit vitals question plus at least one reported vitals number.
function vitalsPartsFor(turn) {
  if (turn.actor !== "nurse") return [];
  if (!Q_VITALS_RE.test(turn.question) && !OXYGEN_READING_RE.test(turn.question)) return [];
  const clauses = clausesOf(turn.answer);
  const withdrawn = withdrawnClauses(clauses);
  const found = new Set();
  clauses.forEach((clause, clauseIdx) => {
    if (withdrawn.has(clauseIdx)) return;
    if (clause.denied && denialOriginReportsVitals(clauses, clauseIdx)) return;
    for (const part of VITALS_PARTS) {
      if (!found.has(part.text) && clauseHasPositiveReading(clause.text, part.re)) {
        found.add(part.text);
      }
    }
  });
  return VITALS_PARTS.filter((p) => found.has(p.text)).map((p) => p.text);
}

export function isEcgOrderRequest(text) {
  return ECG_WORD_RE.test(text) && ECG_ORDER_RE.test(text) &&
    !/\b(?:have|has)\s+you\s+(?:ever\s+)?had\b|\bdid\s+you\s+have\b/i.test(text) &&
    !ECG_QUESTION_NEG_RE.test(text) && !/\b(did|have|has|was|were|is)\b[^.?!]*\b(order|ordered|ordering)\b/i.test(text);
}

function ecgOrderedIn(turn) {
  if (turn.actor !== "nurse") return false;
  if (!isEcgOrderRequest(turn.question)) return false;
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

    // Onset: explicit timing question (or broad opener) + timing in the
    // reply. Negated timings never count ("didn't start yesterday, it was
    // today" reports Today). Reports the most specific timing stated.
    if (
      (Q_ONSET_RE.test(question) || Q_BROAD_RE.test(question)) &&
      positiveClauses(answer, /yesterday/i).length
    ) {
      onset = positiveClauses(answer, /yesterday afternoon/i).length
        ? "Yesterday afternoon"
        : "Yesterday";
    } else if (
      (Q_ONSET_RE.test(question) || Q_BROAD_RE.test(question)) &&
      positiveClauses(answer, /\btoday\b/i).length &&
      onset === null
    ) {
      onset = "Today";
    }

    // Chest discomfort: symptom question (or broad opener) + symptom
    // phrasing in the reply. BP-number reports are excluded so vitals
    // answers never pose as symptoms; negated replies never count. As
    // before, a pain rating beside chest evidence in one clause still
    // counts even when a negation cue precedes that clause.
    const chestEvidenceClauses = positiveClauses(answer, A_CHEST_RE);
    const chestClauses = chestEvidenceClauses.length
      ? chestEvidenceClauses
      : clausesOf(answer)
          .map((clause) => clause.text)
          .filter(
            (clause) => A_CHEST_RE.test(clause) && /6\s*(of|out of|\/)\s*10/i.test(clause),
          );
    if (
      (Q_CHEST_RE.test(question) || Q_BROAD_RE.test(question) || asksAggravatingFactor(question)) &&
      chestClauses.length &&
      !A_BP_NUM_RE.test(answer)
    ) {
      const chestText = chestClauses.join(", ");
      const bits = [];
      bits.push(/tightness/i.test(chestText) && !/pressure/i.test(chestText) ? "Tightness" : "Pressure");
      if (/6\s*(of|out of|\/)\s*10/i.test(chestText)) bits.push("6/10");
      if (/exertion|worse on exertion|worse when|walk\w*.*worse|worse.*walk/i.test(chestText)) bits.push("exertional");
      chest = bits.join(" ");
    }

    // Radiation: jaw/radiation asked AND stated in a non-negated clause;
    // "without radiation" and "doesn't go to my jaw" excluded.
    const radiationClauses = positiveClauses(answer, A_RADIATE_RE);
    if ((Q_RADIATE_RE.test(question) || isRadiationQuestion(question)) && radiationClauses.length) {
      radiation = /left/i.test(radiationClauses.join(" ")) ? "Left jaw" : "Jaw";
    }

    // Sweating: asked AND confirmed in a non-negated clause; denials excluded.
    if (Q_SWEAT_RE.test(question) && positiveClauses(answer, A_SWEAT_RE).length) {
      sweating = true;
    }

    // Breathing: symptom question AND symptom phrasing ("short of breath",
    // "winded") in a non-negated clause. A vitals "oxygen 97 percent" alone
    // never qualifies, and denials never count.
    const breathingClauses = positiveClauses(answer, A_BREATH_RE);
    if (Q_BREATH_RE.test(question) && breathingClauses.length) {
      breathing = /walking|exertion|effort|stairs/i.test(breathingClauses.join(" "))
        ? "Short of breath walking"
        : "Short of breath";
    }

    // Meds / allergy: named-drug evidence in a non-negated clause only,
    // never inferred ("don't take lisinopril" / "not allergic to
    // penicillin" never count, but a later "but" clause may).
    if (Q_MEDS_RE.test(question) && positiveClauses(answer, A_MEDS_RE).length) {
      meds = "Lisinopril";
    }
    const allergyClauses = positiveClauses(answer, A_ALLERGY_RE);
    if (Q_ALLERGY_RE.test(question) && allergyClauses.length) {
      allergy = /rash/i.test(allergyClauses.join(" ")) ? "Penicillin (rash)" : "Penicillin";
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
