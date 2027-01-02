import { isRecreationalDrugQuestion, bloodPressureHistory, isRadiationQuestion, asksAggravatingFactor, isPainWithMovementQuestion } from "./clinical-prompts.mjs";
// Pure scripted patient responder for the clinical exam demo.
// Maps a clinician utterance (+ current exam phase, + optional bounded
// conversation history) to the next patient line from
// clips/clinical-script.json. No I/O beyond loading the script once at
// module init; createResponder(script) allows injection in tests.
//
// History contract (shared with llm-actor.mjs): an optional array of
// { actor, question, answer } turns passed alongside `text` in the same
// input. Only the last MAX_HISTORY turns are consulted, so follow-ups
// ("how long?", "does it spread?", "and the breathing?") resolve against
// recent context without unbounded growth. Bare-follow-up echoing is scoped
// to the patient's own turns so nurse vitals are never echoed as patient
// speech.
import { readFileSync } from "node:fs";

export const DEFAULT_SCRIPT = JSON.parse(
  readFileSync(new URL("./clips/clinical-script.json", import.meta.url), "utf8"),
);

export const MAX_HISTORY = 6;
export const MAX_TURN_CHARS = 200;

// Several short patterns read as one: true when any of them matches.
const anyOf = (...patterns) => ({
  test: (text) => patterns.some((pattern) => pattern.test(text)),
});
const VITALS_RE = /(blood\s*pressure|\bvitals?\b|\bpulse\b|heart\s*rate|\bbp\b)/i;
// Whole words only, so "ache" inside "teacher" (or "headache") and other
// embedded substrings never count as a pain ask.
const PAIN_RE =
  /\b(?:pains?|painful|pressure|aching|achy|aches?|hurt|hurts|hurting|sore|soreness|chest|tight|tightness)\b/i;
// Unknown-history topics, mirroring clinical-prompts.mjs: the case chart
// has no answer for these, so the scripted patient must defer rather than
// invent a yes/no (or fall through to the onset line).
const UNKNOWN_HISTORY_RE = anyOf(
  /smok\w*|tobacco|cigarettes?|vap\w*|alcohol|caffeine/i,
  /nausea|vomit\w*|dizz\w*|faint\w*|syncope|diabet\w*/i,
  /family\s+history|surger\w*|procedures?/i,
  /aspirin|nitro\w*|ibuprofen|tylenol/i,
);
// Pain places the case does not cover. A mention of one of these defers
// unless the question also mentions a covered place/symptom (chest,
// pressure, jaw, neck, arm, shoulder), in which case the pain line stands.
// "back" counts only as a body part: "did the pain come back?" is a pain ask.
const UNCOVERED_PLACE_RE = anyOf(
  /\b(?:headaches?|stomachaches?|backaches?|bellyaches?)\b/i,
  /\b(?:heads?|stomach|belly|abdomen|legs?)\b/i,
  /\b(?:your|the|lower|upper)\s+back\b/i,
  /\bback\s+(?:pains?|aches?|hurts?|hurting|sore)\b/i,
);
const COVERED_MENTION_RE =
  /\b(?:chest|pressure|jaw|neck|arms?|shoulders?)\b/i;
const UNKNOWN_DEFERRAL = { text: "I do not have that information.", anim: "nod" };
const BREATH_RE = /(breath|breathing|shortness|winded|wheeze|oxygen)/i;
const SWEAT_RE = /(sweat\w*|diaphor\w*|clammy|perspir\w*)/i;
const MEDS_RE =
  /(meds|medications?|medicine|pills?|tablets?|prescription|drugs?|take any|taking)/i;
// A blood-pressure pill/medication ask is a meds question, not a vitals
// measurement. Requiring a pill/medication word (in either order) keeps
// "what is the blood pressure?" and "I am taking your blood pressure now"
// on the vitals line.
const BP_MEDS_RE =
  /((blood\s*pressure|\bbp\b)[^.?!]*\b(pills?|tablets?|medications?|medicines?|meds?)\b|\b(pills?|tablets?|medications?|medicines?|meds?)\b[^.?!]*\b(blood\s*pressure|\bbp\b))/i;
// Follow-up / grounding patterns (all map onto existing script lines so
// long-standing expectations stay stable). Body-part words match whole
// words (allowing a plural -s) so "arm" inside "pharmacy"/"alarm" does
// not trigger the pain line.
const RADIATE_RE =
  /(\bradiat\w*|\bspread\w*\s+(?:to|into)\b|\b(?:jaw|neck|arm|shoulder)s?\b)/i;
const ALLERGY_RE = /(allerg\w*|penicillin|rash|hives|reaction)/i;
// Topics with their own charted line, which the pain's onset must not answer.
const OTHER_TOPIC_RE = anyOf(BREATH_RE, SWEAT_RE, ALLERGY_RE, MEDS_RE);
// Symptom-timing asks ("when did the pain start?", "how long have you had
// this pain?") get the onset line. A bare "today"/"yesterday" is NOT a
// timing ask ("Did you eat today?" must defer, not claim onset), so those
// words alone never match here. "how long" needs a symptom/this/that/it
// referent (or to stand alone as a follow-up) so unrelated durations cannot
// claim onset. Each sentence is checked on its own.
const HOW_LONG_RE = /\bhow long\b/i;
const HOW_LONG_ALONE_RE = /\bhow long$/i;
const TIMED_THING_RE =
  /\b(?:pains?|pressure|chest|aches?|hurts?|tightness|discomfort|symptoms?|this|that|it)\b/i;
const WHEN_RE = /\bwhen\b/i;
const BEGIN_RE = /\b(?:start|started|begin|began|come on)\b/i;
const ONSET_WORD_RE = /\b(?:since when|onset|duration)\b/i;
const ONSET_RE = {
  test: (text) =>
    text.split(/[.?!]/).some((sentence) => {
      const s = sentence.trim();
      if (ONSET_WORD_RE.test(s) || HOW_LONG_ALONE_RE.test(s)) return true;
      const begin = s.search(BEGIN_RE);
      // "it started" is timing; "what started the pain?" asks for the cause.
      if (begin >= 0 && (WHEN_RE.test(s) || TIMED_THING_RE.test(s.slice(0, begin)))) return true;
      return HOW_LONG_RE.test(s) && TIMED_THING_RE.test(s);
    }),
};
// "how much" is severity only with a pain/symptom word, which PAIN_RE
// already matches ("how much pain?", "how much does it hurt?"); a bare
// "how much do you drink?" is not a severity ask and defers below. The
// remaining severity phrases ("how bad", scale, ...) stay unconditional.
const SEVERITY_RE = /(how (bad|severe)|scale|out of (ten|10)|severity|rate .* pain)/i;
// Broad openers get the charted chief complaint (intro line), not the
// deferral reserved for unrecognised specific questions.
const BROAD_OPENER_RE =
  /\bwhat brings you\b|\bhow are you\b|\bbothering you\b|\bwhat happened\b|\bchief complaint\b|\bwhat'?s wrong\b|\bhow can i help\b|\bwhat can i do for you\b/i;

function pick(line) {
  return { text: line.text, anim: line.anim };
}

// Keep only the last MAX_HISTORY well-formed turns; truncate long fields
// so a runaway transcript cannot blow up prompts or latency.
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

// Accept both legacy positional args and the object form:
//   respond(text, phase, history?)
//   respond({ text, phase, history })
function parseRespondArgs(text, phase, history) {
  if (text && typeof text === "object" && !Array.isArray(text)) {
    return {
      text: text.text ?? "",
      phase: text.phase ?? "history",
      history: normalizeHistory(text.history),
    };
  }
  const ph = phase && typeof phase === "object" && !Array.isArray(phase)
    ? (phase.phase ?? "history")
    : (phase ?? "history");
  const hist = Array.isArray(phase?.history)
    ? normalizeHistory(phase.history)
    : normalizeHistory(history);
  return { text: text ?? "", phase: ph, history: hist };
}

// respond(text, phase, history?) -> { text, anim }
// Keyword matches win in this order: blood-pressure meds, vitals, unknown-history / uncovered-place deferral, symptom-timing
// (onset), pain / severity / radiate, breath, sweat, allergy, meds, broad
// opener (intro line), intro phase, explicit summary / neutral summary turn, history-grounded
// follow-up echo, then the deferral for anything unrecognised.
// (Blood-pressure meds precede vitals so "blood pressure pills" is a meds
// ask; allergy precedes meds so an explicit allergy/reaction ask is not
// shadowed by "medications"/"drugs". The deferral precedes pain, meds and
// onset so an uncharted topic — smoking, aspirin, a headache — is never
// answered with a charted finding or the timing line, and never charts a
// false finding downstream.)
//
// History only refines ambiguous follow-ups (pronouns, "how long?", "and
// that?"); it never changes a direct keyword hit, so existing callers see
// identical output when history is omitted.
export function createResponder(script = DEFAULT_SCRIPT) {
  return function respond(text = "", phase = "history", history) {
    const args = parseRespondArgs(text, phase, history);
    const t = String(args.text ?? "");
    const ph = args.phase;
    const hist = args.history;
    if (isPainWithMovementQuestion(t) || /what makes it better/i.test(t)) return { ...UNKNOWN_DEFERRAL };
    if (asksAggravatingFactor(t)) return pick(script.history.pain);
    if (isRecreationalDrugQuestion(t)) return { ...UNKNOWN_DEFERRAL };
    if (bloodPressureHistory(t)) return { text: bloodPressureHistory(t), anim: "nod" };
    if (isRadiationQuestion(t) && !UNCOVERED_PLACE_RE.test(t)) return { text: "It goes to my left jaw.", anim: "nod" };
    if (BP_MEDS_RE.test(t)) return pick(script.history.meds);
    if (VITALS_RE.test(t)) return pick(script.vitals);
    // Unknown history / uncovered pain place: defer, never invent a yes/no
    // or a finding. Checked before pain, meds and onset (and allergy) so
    // e.g. "Do you take aspirin?" and "Do you have a headache?" cannot fall
    // through to the lisinopril, penicillin, pain or timing lines.
    if (
      UNKNOWN_HISTORY_RE.test(t) ||
      (UNCOVERED_PLACE_RE.test(t) && !COVERED_MENTION_RE.test(t))
    ) {
      return { ...UNKNOWN_DEFERRAL };
    }
    // Symptom timing before pain/severity: "when did the pain start?" and
    // "how long have you had this pain?" ask for onset, not severity.
    // Non-timing pain asks ("did the pain come back?", "how painful is
    // it?", "how bad?") do not match ONSET_RE and stay on the pain line.
    // Timing asks about medicines, the allergy, breathing or sweating keep
    // their own line below: the case dates only the pain.
    if (ONSET_RE.test(t) && (PAIN_RE.test(t) || !OTHER_TOPIC_RE.test(t))) {
      return pick(script.history.default);
    }
    if (PAIN_RE.test(t) || SEVERITY_RE.test(t)) return pick(script.history.pain);
    // Radiation / jaw follow-ups belong to the pain story. A bare "does it
    // spread?" is only meaningful after pain context; without any pain
    // context in history we still answer the pain line (clinically safest
    // grounded default), keeping the reply short and consistent.
    if (RADIATE_RE.test(t)) return pick(script.history.pain);
    if (BREATH_RE.test(t)) return pick(script.history.breath);
    // Sweating/diaphoresis is hidden truth: disclose only when asked.
    if (SWEAT_RE.test(t)) return { text: "Yes, I've been sweaty with this pressure.", anim: "nod" };
    // Allergy is hidden truth: disclose only when explicitly asked.
    // Checked before meds so "allergic to any medications?", "drug
    // allergies?" and "a reaction to any medication?" are not shadowed
    // by the generic meds words they contain.
    if (ALLERGY_RE.test(t)) return { text: "Penicillin gives me a rash.", anim: "nod" };
    if (MEDS_RE.test(t)) return pick(script.history.meds);
    // Broad openers still get the charted complaint, never the deferral.
    if (BROAD_OPENER_RE.test(t)) return pick(script.intro);
    if (ph === "intro") return pick(script.intro);
    if (/\b(?:summari[sz]e|summary|recap)\b/i.test(t)) return pick(script.summary);
    // A closing remark ("Thank you, that is all.") is not a question.
    const remark = t.replace(/\bthat(?:'s| is) (?:all|everything|it)\b/gi, "");
    if (ph === "summary" && !/[?]|\b(?:who|what|when|where|why|how|do|does|did|is|are|have|has|can|could|any|tell)\b/i.test(remark)) {
      return pick(script.summary);
    }
    // Bare follow-ups ("and then?", "how about that?") stay grounded in
    // the most recent same-speaker (patient) answer instead of jumping
    // topics or echoing the nurse's vitals through the patient's mouth.
    // If there is no patient history, fall back to the neutral default
    // rather than repeating the other actor's vitals as patient speech.
    if (hist.length > 0 && /^(and|what about|how about|then|else|again)\b/i.test(t.trim())) {
      const own = hist.filter((h) => h.actor !== "nurse");
      if (own.length > 0) {
        const last = own[own.length - 1].answer.trim();
        if (last) return { text: last, anim: "nod" };
      }
      return pick(script.history.default);
    }
    // Catch-all: an unrecognised question outside the intro / neutral summary
    // phase lines defers — it must never answer with the onset line, which
    // reads as a false yes to a finding the case does not contain.
    return { ...UNKNOWN_DEFERRAL };
  };
}

export const respond = createResponder();
export default respond;
