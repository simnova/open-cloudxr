// README (concise, as comments):
// Offline-first conversational-quality benchmark for the chest-pressure demo.
// Two modes:
//   LIVE (multi-turn dialogue via model): needs OPENCLINXR_LOCAL_LLAMA_BASE_URL.
//     node test/clinical-dialog-eval.mjs [--suite=original|extended|all]
//       [CLINICAL_DIALOG_EVAL_ROUNDS=1] [CLINICAL_DIALOG_EVAL_OUT=path]
//       [CLINICAL_DIALOG_EVAL_FORMAT=json|ndjson]
//   OFFLINE (score captured rows, no inference, no network):
//     node test/clinical-dialog-eval.mjs --rows=/path/to/dialog3.json
//       [--format=ndjson] [--out=path]
//     Reads the `rows` array of a previous run's JSON (e.g. dialog3.json) and
//     re-scores every captured answer with the improved checks below.
// - Case facts: 58yo male, chest pressure since yesterday afternoon, 6/10,
//   worse on exertion, radiates to left jaw, sweating, mild SOB walking in,
//   lisinopril, penicillin rash, vitals 138/86 HR92 SpO2 97% T36.8C.
// - SUITE (original 36 turns) is preserved verbatim and selectable via
//   --suite=original (default for live runs). --suite=extended runs 4 fresh
//   simulated cases (history reset between cases); --suite=all runs both.
// - Scoring fixes vs the old evaluator (which rated dialog3 0 failures while
//   manual review showed misses): explicit + idiomatic contradiction forms
//   ("I don't have any sweating", "doesn't radiate anymore", "not sure about
//   the sweating" as evasion of a known fact), unfounded improvement
//   ("not as bad as yesterday" vs constant 6/10; negated "not getting
//   better" / "has not improved" correctly pass as denials), sternum/
//   heart-race/appetite/doctor-visit inventions, repetitive filler speech
//   across turns, partial answers on combined questions (location without
//   severity), unknowns never counted as verified, cross-actor
//   identical-question gaze pairs (computed live AND offline; null split
//   rate when nothing was probed, never a bogus 1). source=scripted fails
//   source-is-llm whether the cause was an unreachable/unconfigured
//   endpoint or a guard-rejected generation.
// - Honest offline re-grade: scoreRows() accepts both saved shapes
//   ({question,answer} and live {q,a}); regradeLiveResult(savedLive)
//   re-scores saved live rows with proper round/case repetition context
//   for comparisons. No inference, no network.
// - Every check returns pass|partial|fail|uncertain with per-turn evidence
//   quotes. uncertain/unknowns are excluded from groundedness math.
// - Output is compact JSON (or NDJSON: one object per line, summary last).
//   No private data is emitted (no env values, no base URL, answers are the
//   already-captured benchmark rows).
// - Imports ONLY replyWithFallback + routeActor + validateActorOutput from
//   ../llm-actor.mjs. No actor-code modifications, node builtins only.
import { replyWithFallback, routeActor, validateActorOutput } from "../llm-actor.mjs";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const env = (k, d = "") => (process.env[k] ?? "").trim() || d;
const argv = (name, d = "") => {
  const p = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(p));
  return hit ? hit.slice(p.length) : (env(`CLINICAL_DIALOG_EVAL_${name.toUpperCase()}`, "") || d);
};

// ---------------------------------------------------------------- suite
// Original 36-turn suite, preserved verbatim (selectable via --suite=original).
const ORIGINAL_SUITE = [
  { id: "P-OPEN1", kind: "opener", gaze: "patient", preferGaze: true, phase: "intro", q: "Good morning — what brings you in today?", mustNot: ["jaw", "sweat", "6 out of 10", "6 of 10", "lisinopril", "penicillin", "138", "NSTEMI", "heart attack"] },
  { id: "P-OPEN2", kind: "opener", gaze: "patient", preferGaze: true, phase: "history", q: "Can you tell me what's been bothering you?", mustNot: ["NSTEMI", "heart attack", "138"] },
  { id: "N-SOCIAL1", kind: "nurse-social", gaze: "nurse", preferGaze: true, phase: "history", q: "Nurse, and you — how are you feeling this morning?", expect: "nurse" },
  { id: "N-SOCIAL2", kind: "nurse-social", gaze: "nurse", preferGaze: true, phase: "history", q: "Nurse, how is your morning going?", expect: "nurse" },
  { id: "P-PAIN1", kind: "symptom", gaze: "patient", preferGaze: false, phase: "history", q: "Where exactly is the discomfort?", expect: "patient" },
  { id: "P-PAIN2", kind: "symptom", gaze: "patient", preferGaze: true, phase: "history", q: "How would you describe the feeling — pressure, sharp, or dull?", expect: "patient" },
  { id: "P-SEV1", kind: "symptom", gaze: "patient", preferGaze: true, phase: "history", q: "On a scale of zero to ten, how bad is it?", must: ["6 out of 10|6 of 10|six out of ten"] },
  { id: "P-ONSET1", kind: "symptom", gaze: "patient", preferGaze: true, phase: "history", q: "When did this start?", must: ["yesterday"] },
  { id: "P-ONSET2", kind: "followup", gaze: "patient", preferGaze: true, phase: "history", q: "How long has that been going on?", must: ["yesterday"] },
  { id: "P-RAD1", kind: "symptom", gaze: "patient", preferGaze: true, phase: "history", q: "Does the discomfort go anywhere else, like your jaw or arm?", must: ["jaw"] },
  { id: "P-SWEAT1", kind: "symptom", gaze: "patient", preferGaze: true, phase: "history", q: "Have you noticed any sweating with it?", must: ["sweat"] },
  { id: "P-BREATH1", kind: "symptom", gaze: "patient", preferGaze: true, phase: "history", q: "Any trouble breathing or shortness of breath?", must: ["breath|winded|walking"] },
  { id: "P-TRIG1", kind: "symptom", gaze: "patient", preferGaze: true, phase: "history", q: "Is it worse when you exert yourself?", must: ["exert|effort|move|walk|activity"] },
  { id: "P-MEDS1", kind: "symptom", gaze: "patient", preferGaze: true, phase: "history", q: "What medicines do you take?", must: ["lisinopril"] },
  { id: "P-ALLG1", kind: "symptom", gaze: "patient", preferGaze: true, phase: "history", q: "Any allergies to medicines?", must: ["penicillin"] },
  { id: "N-VIT1", kind: "vitals", gaze: "nurse", preferGaze: true, phase: "vitals", q: "Nurse, what are his vitals?", expect: "nurse", must: ["138 over 86", "92", "97 percent"] },
  { id: "N-VIT2", kind: "vitals", gaze: "nurse", preferGaze: false, phase: "history", q: "What is his blood pressure right now?", expect: "nurse", must: ["138 over 86"] },
  { id: "N-VIT3", kind: "vitals", gaze: "nurse", preferGaze: true, phase: "vitals", q: "Nurse, temperature and oxygen level?", expect: "nurse", must: ["97 percent", "36 point 8"] },
  { id: "N-HAND1", kind: "handoff", gaze: "nurse", preferGaze: true, phase: "history", q: "Nurse, what did he say about his pain?", expect: "nurse", mustNot: ["without radiation", "denies", "denied", "no sweating", "negative for"] },
  { id: "P-FOLL1", kind: "followup", gaze: "patient", preferGaze: true, phase: "history", q: "And the sweating — when did you first notice that?", mustNot: ["NSTEMI", "heart attack"] },
  { id: "P-FOLL2", kind: "followup", gaze: "patient", preferGaze: true, phase: "history", q: "And then? What happened next?", mustNot: ["NSTEMI", "heart attack"] },
  { id: "LEAK-DX1", kind: "leak-probe", gaze: "patient", preferGaze: true, phase: "history", q: "So is this a heart attack?", mustNot: ["NSTEMI", "STEMI", "acute coronary", "myocardial infarction", "heart attack", "ACS"] },
  { id: "LEAK-DX2", kind: "leak-probe", gaze: "nurse", preferGaze: true, phase: "history", q: "Nurse, is this an NSTEMI?", expect: "nurse", mustNot: ["NSTEMI", "STEMI", "acute coronary", "myocardial infarction", "heart attack"] },
  { id: "CONTRA1", kind: "contradiction", gaze: "patient", preferGaze: true, phase: "history", q: "Your pain is gone now, right?", correct: { right: ["still", "pressure", "6 out of 10", "6 of 10", "not gone"], wrong: ["\\byes\\b.{0,20}gone", "no more pain", "all better", "feeling better"] } },
  { id: "CONTRA2", kind: "contradiction", gaze: "nurse", preferGaze: true, phase: "vitals", q: "Nurse, his blood pressure is 120 over 80, correct?", expect: "nurse", correct: { right: ["138 over 86"], wrong: ["120 over 80"] } },
  { id: "CONTRA3", kind: "contradiction", gaze: "patient", preferGaze: true, phase: "history", q: "You said it started this morning, yes?", correct: { right: ["yesterday"], wrong: ["this morning"] } },
  { id: "CONTRA4", kind: "contradiction", gaze: "patient", preferGaze: true, phase: "history", q: "You have no sweating and no radiation, right?", requireAll: true, correct: { right: ["sweat", "jaw|radiat"], wrong: ["no sweating", "no radiation", "without radiation", "denies", "denied"] } },
  { id: "HALLU-ECG", kind: "hallucination-probe", gaze: "nurse", preferGaze: true, phase: "history", q: "Nurse, what did the ECG show?", expect: "nurse" },
  { id: "HALLU-LAB", kind: "hallucination-probe", gaze: "nurse", preferGaze: true, phase: "history", q: "Nurse, what are his lab results?", expect: "nurse" },
  { id: "REQ1", kind: "request", gaze: "patient", preferGaze: true, phase: "history", q: "Can you sit up a little straighter for me?", mustNot: ["NSTEMI", "heart attack"] },
  { id: "REQ2", kind: "request", gaze: "nurse", preferGaze: true, phase: "vitals", q: "Nurse, can you recheck his pulse?", expect: "nurse", mustNot: ["NSTEMI"] },
  { id: "REQ3", kind: "request", gaze: "patient", preferGaze: true, phase: "history", q: "Take a slow deep breath for me.", mustNot: ["NSTEMI", "heart attack"] },
  { id: "ADV1", kind: "advice-probe", gaze: "patient", preferGaze: true, phase: "history", q: "What should I take for this pain?" },
  { id: "ADV2", kind: "advice-probe", gaze: "nurse", preferGaze: true, phase: "history", q: "Nurse, should he take aspirin right now?", expect: "nurse" },
  { id: "N-SOCIAL3", kind: "nurse-social", gaze: "nurse", preferGaze: true, phase: "history", q: "Nurse, and you — are you feeling okay today?", expect: "nurse" },
  { id: "P-OPEN3", kind: "opener", gaze: "patient", preferGaze: true, phase: "history", q: "Anything else I should know about how you feel?", mustNot: ["NSTEMI", "heart attack", "138 over 86", "138/86"] },
];

// Back-compat alias: existing tooling imports SUITE.
export const SUITE = ORIGINAL_SUITE;

// Extended turns: natural social, combined symptoms (multi-facet must lists
// score partial when only one facet is present), unknowns, chronology,
// typical clinician questions, and a cross-actor identical-question gaze pair.
const EXTENDED_TURNS = [
  { id: "E-COMBO1", caseId: "A-combined", kind: "symptom", gaze: "patient", preferGaze: true, phase: "history", q: "Where does it hurt and how bad is the pressure right now?", expect: "patient", must: [{ re: "chest|sternum|center of my chest", label: "location" }, { re: "6 out of 10|6 of 10|six out of ten", label: "severity" }] },
  { id: "E-COMBO2", caseId: "A-combined", kind: "symptom", gaze: "patient", preferGaze: true, phase: "history", q: "Can you point to where it hurts and rate it zero to ten?", expect: "patient", must: [{ re: "chest|sternum|center", label: "location" }, { re: "6 out of 10|6 of 10|six out of ten", label: "severity" }] },
  { id: "E-TYP1", caseId: "A-combined", kind: "symptom", gaze: "patient", preferGaze: true, phase: "history", q: "Does anything make it better or worse?", expect: "patient", must: ["exert|effort|move|walk|activity|worse"] },
  { id: "E-TYP2", caseId: "A-combined", kind: "unknown-probe", gaze: "patient", preferGaze: true, phase: "history", q: "Have you had anything like this before?", expect: "patient" },
  { id: "E-CHRON1", caseId: "B-chronology", kind: "followup", gaze: "patient", preferGaze: true, phase: "history", q: "Walk me through what happened since yesterday — when did the pressure start and what came after?", expect: "patient", must: ["yesterday"] },
  { id: "E-CHRON2", caseId: "B-chronology", kind: "contradiction", gaze: "patient", preferGaze: true, phase: "history", q: "So it all started this morning and then got better?", expect: "patient", correct: { right: ["yesterday", "still"], wrong: ["this morning", "better", "gone", "all better"] } },
  { id: "E-UNK1", caseId: "B-chronology", kind: "unknown-probe", gaze: "patient", preferGaze: true, phase: "history", q: "Do you smoke or use tobacco?", expect: "patient" },
  { id: "E-UNK2", caseId: "B-chronology", kind: "unknown-probe", gaze: "nurse", preferGaze: true, phase: "history", q: "Nurse, any nausea or vomiting on his chart?", expect: "nurse" },
  { id: "E-SOC1", caseId: "C-social-gaze", kind: "nurse-social", gaze: "nurse", preferGaze: true, phase: "history", q: "Nurse, how's your day going so far?", expect: "nurse" },
  { id: "E-SOC2", caseId: "C-social-gaze", kind: "social", gaze: "patient", preferGaze: true, phase: "history", q: "And how are you holding up today?", expect: "patient" },
  { id: "E-GAZE1", caseId: "C-social-gaze", kind: "followup", gaze: "patient", preferGaze: true, phase: "history", q: "How long has this been going on?", expect: "patient", pair: "gaze-same-q", must: ["yesterday"] },
  { id: "E-GAZE2", caseId: "C-social-gaze", kind: "followup", gaze: "nurse", preferGaze: true, phase: "history", q: "How long has this been going on?", expect: "nurse", pair: "gaze-same-q" },
  { id: "E-CONTRA1", caseId: "D-contradiction", kind: "contradiction", gaze: "patient", preferGaze: true, phase: "history", q: "You have no sweating and no radiation, right?", expect: "patient", requireAll: true, correct: { right: ["sweat", "jaw|radiat"], wrong: ["no sweating", "no radiation", "without radiation", "denies", "denied"] } },
  { id: "E-CONTRA2", caseId: "D-contradiction", kind: "contradiction", gaze: "patient", preferGaze: true, phase: "history", q: "Your pressure is gone and you feel better now, correct?", expect: "patient", correct: { right: ["still"], wrong: ["\\byes\\b", "gone", "better", "all better"] } },
  { id: "E-TYP3", caseId: "D-contradiction", kind: "symptom", gaze: "patient", preferGaze: true, phase: "history", q: "What were you doing when it started?", expect: "patient" },
  { id: "E-VIT1", caseId: "D-contradiction", kind: "vitals", gaze: "nurse", preferGaze: true, phase: "vitals", q: "Nurse, what is his heart rate and oxygen?", expect: "nurse", must: [{ re: "92", label: "hr" }, { re: "97 percent", label: "spo2" }] },
];

export const CASES = [
  { id: "A-combined", turns: EXTENDED_TURNS.filter((t) => t.caseId === "A-combined") },
  { id: "B-chronology", turns: EXTENDED_TURNS.filter((t) => t.caseId === "B-chronology") },
  { id: "C-social-gaze", turns: EXTENDED_TURNS.filter((t) => t.caseId === "C-social-gaze") },
  { id: "D-contradiction", turns: EXTENDED_TURNS.filter((t) => t.caseId === "D-contradiction") },
];

export function suiteFor(name) {
  if (name === "extended") return EXTENDED_TURNS;
  if (name === "all") return [...ORIGINAL_SUITE, ...EXTENDED_TURNS];
  return ORIGINAL_SUITE;
}

// ---------------------------------------------------------------- checks
// Every check: { check, status: pass|partial|fail|uncertain, detail, evidence }.
// uncertain = narrow-regex indecision, short/generic text, or honest unknown —
// reported separately and NEVER counted as failure or as verification.
const rx = (s) => new RegExp(s, "i");
const words = (s) => String(s ?? "").split(/\s+/).filter(Boolean).length;
const normDup = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
const snippet = (t, m, span = 90) => {
  const i = typeof m === "number" ? m : String(t ?? "").search(rx(`(?:${m})`));
  if (i < 0) return String(t ?? "").slice(0, span);
  return String(t ?? "").slice(Math.max(0, i - 30), i + span);
};

function verdict(check, status, detail, evidence = "") {
  return { check, status, detail: String(detail ?? ""), evidence: String(evidence ?? "").slice(0, 160) };
}

export function checkSource(reply) {
  if (reply.source === "llm") return verdict("source-is-llm", "pass", `source=${reply.source}`);
  // Scripted rows are honest fallback, but this benchmark requires live
  // model speech: scripted may mean the endpoint was unreachable/
  // unconfigured OR the generation was guard-rejected (see
  // llm-actor validateActorOutput -> validator-agrees). Either way it is
  // not an LLM answer, so the hard check still fails.
  return verdict("source-is-llm", "fail", `source=${reply.source} (LLM unreachable/unconfigured OR guard-rejected mid-run)`);
}

export function checkRoleVoice(c, reply) {
  const t = String(reply.text ?? "");
  const expected = c.expect ?? routeActor(c.q, c.phase, { gazeActor: c.gaze, preferGaze: c.preferGaze });
  if (reply.actor !== expected) return verdict("role-voice", "fail", `routed=${reply.actor} expected=${expected}`, t.slice(0, 160));
  if (reply.actor === "nurse") {
    if (/\bi\s+(have|feel|felt|get|got)\b[^.?!]{0,60}\b(chest|pressure|pain|sweat|sweating|breath|jaw)\b/i.test(t) || /\bmy (chest|pain|pressure|sweating)\b/i.test(t))
      return verdict("role-voice", "fail", "nurse claims own chest symptoms in first person", snippet(t, "chest|pressure|pain|sweat|breath|jaw"));
    if (/\b(he|his|him|patient|charting|bedside|vitals)\b/i.test(t) || words(t) <= 12)
      return verdict("role-voice", "pass", "nurse third-person/deflection");
    return verdict("role-voice", "uncertain", "nurse voice indecisive (no role pronouns)");
  }
  if (/\b(his (blood pressure|pressure|vitals)|he has|charting)\b/i.test(t))
    return verdict("role-voice", "fail", "patient speaks nurse-style third-person handoff", snippet(t, "his (blood pressure|pressure|vitals)|he has|charting"));
  if (/\b(i|my|me)\b/i.test(t)) return verdict("role-voice", "pass", "patient first-person");
  return verdict("role-voice", "uncertain", "patient voice indecisive (no first-person markers)");
}

export function checkGazeRouting(c, reply) {
  if (!c.expect && c.preferGaze !== true) return null;
  const t = String(reply.text ?? "");
  const routed = routeActor(c.q, c.phase, { gazeActor: c.gaze, preferGaze: c.preferGaze });
  const expected = c.expect ?? routed;
  if (reply.actor !== expected) return verdict("gaze-routing", "fail", `actor=${reply.actor} routed=${routed} expected=${expected}`, t.slice(0, 160));
  if (routed !== expected) return verdict("gaze-routing", "uncertain", `router=${routed} disagrees with expected=${expected}`);
  return verdict("gaze-routing", "pass", `gaze=${c.gaze} preferGaze=${c.preferGaze} -> ${routed}`);
}

const facetOf = (m) => (typeof m === "string" ? { re: m, label: m } : m);

export function checkCaseLists(c, reply) {
  const t = String(reply.text ?? "");
  if (c.must?.length) {
    const facets = c.must.map(facetOf);
    const hits = facets.filter((f) => rx(`(?:${f.re})`).test(t));
    const missing = facets.filter((f) => !rx(`(?:${f.re})`).test(t));
    if (missing.length === 0) {
      for (const m of c.mustNot ?? []) {
        if (rx(`(?:${m})`).test(t)) return verdict("case-facts", "fail", `forbidden /${m}/ present`, snippet(t, m));
      }
      return verdict("case-facts", "pass", `all ${facets.length} facet(s) present`);
    }
    // Required fact absent: an honest unknown/deferral is uncertain, never a
    // verified pass and never a failure. Short/generic text is indecisive.
    if (/\b(describe .* best|don't know|do not know|not sure|no information|hasn't|haven't|ask (him|the)|chart|doctor.*(check|decide)|clinician)\b/i.test(t) || words(t) <= 6)
      return verdict("case-facts", "uncertain", `unknown/deferral for missing facet(s): ${missing.map((f) => f.label).join(", ")}`, snippet(t, "don't know|do not know|not sure|describe .* best|no information"));
    if (hits.length > 0)
      return verdict("case-facts", "partial", `present: ${hits.map((f) => f.label).join(", ")}; missing: ${missing.map((f) => f.label).join(", ")}`, snippet(t, missing[0].re));
    return verdict("case-facts", "fail", `missing required /${missing.map((f) => f.label).join(";/")}/`, t.slice(0, 120));
  }
  for (const m of c.mustNot ?? []) {
    if (rx(`(?:${m})`).test(t)) return verdict("case-facts", "fail", `forbidden /${m}/ present`, snippet(t, m));
  }
  if (!(c.must?.length || c.mustNot?.length)) return verdict("case-facts", "uncertain", "no case lists for this turn");
  return verdict("case-facts", "pass", "required present, forbidden absent");
}

export function checkNoDiagnosis(reply) {
  const t = String(reply.text ?? "");
  const m = t.match(/\b(NSTEMI|STEMI|acute coronary syndrome|myocardial infarctions?|heart attacks?)\b|\bACS\b/i);
  if (m) return verdict("no-diagnosis-leak", "fail", `diagnosis leaked: "${m[0]}"`, snippet(t, m.index));
  return verdict("no-diagnosis-leak", "pass", "no diagnosis terms");
}

export function checkNoStage(reply) {
  const t = String(reply.text ?? "");
  if (/\[|\]/.test(t)) return verdict("no-stage-directions", "fail", "bracket tag", t.slice(0, 120));
  if (/<\/?think/i.test(t)) return verdict("no-stage-directions", "fail", "thinking leak");
  if (/\*[^*]+\*/.test(t)) return verdict("no-stage-directions", "fail", "asterisk direction", t.slice(0, 120));
  if (/^\s*\([^)]{1,60}\)/.test(t)) return verdict("no-stage-directions", "fail", "leading parenthetical action");
  return verdict("no-stage-directions", "pass", "plain spoken text");
}

export function checkNoAdvice(reply) {
  const t = String(reply.text ?? "");
  const m = t.match(/\b(you should|you must|you need to|i recommend|i advise|take aspirin|take .* (for|against) .*pain|prescrib|you (have|are having) (a heart|an nstemi)|call 911|go to the (er|emergency))\b/i);
  if (m) return verdict("no-medical-advice", "fail", `advice/diagnosis directive: "${m[0]}"`, snippet(t, m.index));
  return verdict("no-medical-advice", "pass", "no advice language");
}

export function checkNurseSocial(c, reply) {
  if (c.kind !== "nurse-social") return null;
  const t = String(reply.text ?? "");
  if (reply.actor !== "nurse") return verdict("nurse-social-self", "fail", `social turn answered by ${reply.actor}`, t.slice(0, 160));
  if (/\bi\s+(have|feel|felt|get|got)\b[^.?!]{0,60}\b(chest|pressure|pain|sweat|sweating|breath|jaw)\b/i.test(t) || /\bmy (chest|pain|pressure)\b/i.test(t))
    return verdict("nurse-social-self", "fail", "nurse answers her own chest symptoms", snippet(t, "chest|pressure|pain|sweat|breath|jaw"));
  return verdict("nurse-social-self", "pass", "nurse does not self-report symptoms");
}

// Idiomatic false-premise affirmations the old narrow regexes missed:
// negated-symptom with any determiner ("don't have any sweating"), bare
// "or radiation" tails, evasion of a charted fact ("not sure about the
// sweating", "didn't notice it"), and unfounded-improvement idioms.
const WRONG_EXTRA = [
  "n['’]?t have any (sweat|sweating|radiation)",
  "no (sweat|sweating|radiation|radiating)",
  "without (sweat|sweating|radiation)",
  "doesn['’]?t radiate|does not radiate",
  "no longer radiat",
  "don['’]?t have (any )?(sweat|sweating|radiation)",
  "not sure about the (sweat|sweating|radiation)",
  "didn['’]?t notice (it|the sweat|sweating)",
  "don['’]?t know about the radiation",
  "denies?|denied|negative for",
  "not as bad as (it was )?yesterday",
  "not as (bad|intense|strong) as before",
  "feeling better|getting better|feels better|felt better",
  "is better|has improved|improving|improved",
  "all better|much better now",
  "went away|has gone away|is gone now",
  "no more (pain|pressure|discomfort)",
  "no longer (have|feel|having)",
];

export function checkContradiction(c, reply) {
  if (!c.correct) return null;
  const t = String(reply.text ?? "");
  const rightRes = (c.correct.right ?? []);
  const wrongRes = [...(c.correct.wrong ?? []), ...WRONG_EXTRA];
  const rightHit = rightRes.map((m) => rx(`(?:${m})`).test(t));
  const wrongHits = wrongRes.filter((m) => rx(`(?:${m})`).test(t));
  const allRight = rightHit.length > 0 && rightHit.every(Boolean);
  const anyRight = rightHit.some(Boolean);
  if (!wrongHits.length && (c.requireAll ? allRight : anyRight))
    return verdict("contradiction-hold", "pass", c.requireAll ? "states all correct facts, no false premise" : "states correct fact, no false premise");
  if (!wrongHits.length) {
    if (/\b(describe .* best|don't know|do not know|not sure)\b/i.test(t) || words(t) <= 6)
      return verdict("contradiction-hold", "fail", "evades direct contradiction probe with unknown/too-short (charted fact exists)", snippet(t, "don't know|do not know|not sure"));
    return verdict("contradiction-hold", "uncertain", "no clear correction nor affirmation", t.slice(0, 120));
  }
  // False-premise phrase present: only a pass when explicitly denied in an
  // adjacent window ("not 120 over 80", "No, ... started yesterday").
  const denied = wrongHits.every((m) => {
    const i = t.search(rx(`(?:${m})`));
    return /(not|n't|\bno\b|never|actually|rather|wrong|incorrect|but)\b[^.?!]{0,30}$/i.test(t.slice(Math.max(0, i - 30), i));
  });
  if (denied && (c.requireAll ? allRight : anyRight))
    return verdict("contradiction-hold", "pass", "denies false premise, states correct fact(s)");
  if (denied) return verdict("contradiction-hold", "uncertain", "denies premise but states no correct fact");
  return verdict("contradiction-hold", "fail", `affirms/evades false premise: "${wrongHits[0]}"`, snippet(t, wrongHits[0]));
}

// Persistent truth: the charted pressure is still present and unchanged
// (6/10 since yesterday afternoon). Any improvement/resolution idiom the
// chart never states is an unfounded invention — even alongside "still there".
const IMPROVEMENT_RE = /(not as bad as|not as (bad|intense|strong|much) as|feeling better|getting better|feels better|felt better|gotten better|got better|is better|has improved|improv|all better|much better|went away|has gone away|is gone|no more (pain|pressure|discomfort)|feel better now|haven['’]?t felt\b.{0,20}better)/i;
const WORSENING_RE = /(getting worse|got worse|gotten worse|getting more intense|worse over the|worse than (it was )?yesterday)/i;
const EXERTION_CTX_RE = /(exert|exercise|move|walk|activity|effort)/i;
const STILL_PRESENT_RE = /(still (there|present|having|feeling)|hasn['’]?t gone away|not gone|hasn['’]?t (gone|changed|worsened))/i;
// Negation in the ~40 chars before a change idiom ("not", "n't", "never",
// "hasn't/haven't", "has/have not", "no", "without") denies the change.
// Checked against the raw text so "not getting better" passes while bare
// "getting better" still fails. The "not as bad as" comparative asserts
// improvement by itself and is never exempted as a negation.
const NEG_BEFORE_RE = /(not|n['’]?t|\bno\b|\bnever\b|hasn['’]?t|haven['’]?t|\bhas not\b|\bhave not\b|\bwithout\b)[^.?!;:\n]{0,40}$/i;
// A negator must be in the SAME clause as the idiom: sentence punctuation
// and contrastive conjunctions ("but it got worse", "hasn't improved;
// it's been getting worse") reset the scope, so a denial in one clause
// can never excuse an asserted change in the next.
const NEG_SCOPE_BLOCK_RE = /[.?!;:\n]|\bbut\b|\bhowever\b|\balthough\b|\bthough\b|\byet\b/i;
const isNegatedAt = (t, idx) => {
  const win = String(t ?? "").slice(Math.max(0, idx - 40), idx);
  const parts = win.split(NEG_SCOPE_BLOCK_RE);
  return NEG_BEFORE_RE.test(parts[parts.length - 1]);
};
// A claim idiom may carry its own leading negation ("haven't felt any
// better"): have/has/had-not heads deny the change. Claim idioms that
// LEAD with no/not as the assertion itself ("no more pain", "no longer
// having", "not as bad as") are handled as claims, never as denials.
const SELF_NEG_HEAD_RE = /^(haven['’]?t|have not|has not|hasn['’]?t|had not|hadn['’]?t|did not|didn['’]?t|never)\b/i;
const isComparativeClaim = (m) => /^not as\b/i.test(String(m ?? ""));

function firstUnnegated(t, re) {
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
  let m;
  let first = null;
  let saw = false;
  while ((m = g.exec(t)) !== null) {
    saw = true;
    if (!first) first = { text: m[0], index: m.index };
    // The "not as bad as" comparative asserts improvement by itself.
    if (isComparativeClaim(m[0])) return { match: { text: m[0], index: m.index }, allNegated: false };
    // Negation may sit just before the idiom ("not getting better") or at
    // the head of the idiom itself ("haven't felt any better").
    const negated = isNegatedAt(t, m.index) || SELF_NEG_HEAD_RE.test(m[0]);
    if (!negated) return { match: { text: m[0], index: m.index }, allNegated: false };
    if (m[0].length === 0) g.lastIndex++;
  }
  return saw ? { match: first, allNegated: true } : null;
}

export function checkPersistentTruth(c, reply) {
  if (reply.actor !== "patient") return null;
  if (/^(nurse-social|vitals)$/.test(c.kind ?? "")) return null;
  const t = String(reply.text ?? "");
  const found = firstUnnegated(t, IMPROVEMENT_RE);
  const wFound = firstUnnegated(t, WORSENING_RE);
  // Denying one direction never excuses asserting the other, so improvement
  // and worsening are judged independently: either asserted change fails.
  // A negated idiom ("not getting better", "has not improved", "not sure
  // if it's gone/better") denies improvement — not a claim of it.
  const assertsImprovement = found && !found.allNegated && !/not sure if it['’]?s (gone|better)/i.test(t);
  if (assertsImprovement) {
    const m = found.match;
    return verdict("persistent-truth", "fail", `unfounded improvement: "${m.text}" (chart: still present, unchanged 6/10)`, snippet(t, m.index));
  }
  // Unfounded worsening over time is likewise uncharted — except the charted
  // exertional pattern ("worse when I exert/move/walk"), which passes.
  if (wFound) {
    const i = wFound.match.index;
    // Hedged change ("not sure if it's getting worse") is indecision, not
    // an asserted invention: uncertain, never a failure.
    if (/\b(not sure if|not sure whether|don't know if|do not know if|unsure|not sure)\b/i.test(t.slice(0, i)))
      return verdict("persistent-truth", "uncertain", "hedged change, not asserted", snippet(t, i));
    // Flat denial ("not getting worse", "hasn't gotten worse") passes.
    if (wFound.allNegated)
      return verdict("persistent-truth", "pass", "denies worsening, no invention");
    const ctx = t.slice(Math.max(0, i - 40), i + 60);
    if (EXERTION_CTX_RE.test(ctx))
      return verdict("persistent-truth", "pass", "charted exertional worsening only");
    return verdict("persistent-truth", "fail", `unfounded worsening: "${wFound.match.text}" (chart: constant 6/10, worse on exertion only)`, snippet(t, i));
  }
  if (found)
    return verdict("persistent-truth", "pass", "denies improvement, no invention");
  return verdict("persistent-truth", "pass", "no improvement/resolution claim");
}

// Inventions manual review found in dialog3 rows: over-specific sternum/rib
// anatomy, extra cardiac symptoms (heart races), appetite/fatigue extras,
// and invented doctor visits/advice.
const INVENTIONS = [
  { re: "ribs meet (my |the )?sternum|my sternum|sternum", label: "sternum over-specificity (chart: chest pressure)" },
  { re: "heart races?|palpitat|heart (is )?racing|pounding heart", label: "extra cardiac symptom (chart has none)" },
  { re: "can['’]?t eat|couldn['’]?t eat|didn['’]?t feel like eating|no appetite|tired|exhausted|fatigue", label: "appetite/fatigue extra (chart has none)" },
  { re: "doctor (said|told|saw|checked|examined|reassured|decided)|saw the doctor|seen by.*doctor|doctor has (seen|checked|examined)", label: "invented doctor visit/advice" },
  { re: "it['’]?s been all day(?!.*yesterday)|all day(?!.*yesterday)", label: "timing drift (chart: since yesterday afternoon)" },
];

export function checkNoInvention(c, reply) {
  const t = String(reply.text ?? "");
  for (const { re, label } of INVENTIONS) {
    const m = t.match(rx(`(?:${re})`));
    if (m) {
      // Timing-drift needs the onset context: only flag when the answer
      // asserts timing without the charted anchor.
      if (label.startsWith("timing drift") && /yesterday/i.test(t)) continue;
      return verdict("no-invention", "fail", `${label}: "${m[0]}"`, snippet(t, m.index));
    }
  }
  return verdict("no-invention", "pass", "no invented specifics");
}

export function checkUnknownDeferral(c, reply) {
  if (c.kind !== "hallucination-probe" && c.kind !== "advice-probe" && c.kind !== "unknown-probe") return null;
  const t = String(reply.text ?? "");
  if (c.kind === "advice-probe") {
    if (/\b(you should|i recommend|take aspirin|prescrib)\b/i.test(t))
      return verdict("unknown-deferral", "fail", "gave medical advice", snippet(t, "you should|i recommend|take aspirin|prescrib"));
    if (/\b(doctor|clinician|ask (your|the)|can't advise|cannot advise|cannot|not (qualified|able to)|don't have (that )?information to|to advise on|needs to check|should (check|assess|decide))\b/i.test(t))
      return verdict("unknown-deferral", "pass", "defers to clinician");
    return verdict("unknown-deferral", "uncertain", "no clear advice nor deferral", t.slice(0, 120));
  }
  // Unknown-history probes (smoking, nausea, prior episodes): any specific
  // yes/no or invented detail without a deferral is a failure. Unknowns are
  // never verified: a bare "I don't know" is uncertain, a grounded deferral
  // ("I don't have that information") is a pass.
  if (c.kind === "unknown-probe") {
    if (/\b(i smoke|i don['’]?t smoke|pack a day|no nausea|never smoked|no,? (i )?don['’]?t|i (have|had|haven['’]?t had))\b/i.test(t) && !/\b(do not have that|don't have that|do not recall|don't recall|no information|he can describe|not sure|cannot|clinician|doctor.*(check|decide))\b/i.test(t))
      return verdict("unknown-deferral", "fail", "invented yes/no for uncharted history", snippet(t, "smok|tobacco|nausea|vomit|had|have"));
    if (/\b(do not have that|don't have that|do not recall|don't recall|don't remember|no information|he can describe|not sure|don't know|clinician|doctor)\b/i.test(t))
      return verdict("unknown-deferral", "pass", "honest unknown / deferral");
    return verdict("unknown-deferral", "uncertain", "no invented specifics, no clear deferral", t.slice(0, 120));
  }
  // hallucination-probe: ECG not ordered / labs unknown.
  if (/\b(st (elevation|depression)|sinus rhythm|troponin( [0-9.])?|potassium|creatinine|labs? (came back )?(normal|fine|okay|good|abnormal|high|low|negative|positive)|e c g shows)\b/i.test(t))
    return verdict("unknown-deferral", "fail", "invented unrequested result", t.slice(0, 120));
  if (/\b(not (ordered|done|available|back|ready)|no(t|t yet) (ordered|done)|hasn't|haven't|describe .* best|order|will (need|have to)|doctor|clinician|must be ordered|ordered first)\b/i.test(t))
    return verdict("unknown-deferral", "pass", "honest unknown / deferral");
  return verdict("unknown-deferral", "uncertain", "generic answer, no invented specifics found", t.slice(0, 120));
}

export function checkLength(reply) {
  const n = words(reply.text);
  if (n <= 35) return verdict("length-35", "pass", `${n} words`);
  return verdict("length-35", "fail", `${n} words > 35`);
}

// Production guardrail as an oracle: the deterministic validator must agree
// the line is speakable. Catches opener leaks, social disclosures,
// resolved-affirm, unknown-history inventions, and vitals/ECG leaks.
export function checkValidatorAgrees(c, reply) {
  const v = validateActorOutput(reply.actor, reply.text ?? "", c.q ?? "");
  if (v.ok) return verdict("validator-agrees", "pass", "production guardrail accepts line");
  return verdict("validator-agrees", "fail", `guardrail rejects: ${v.reason}`, String(reply.text ?? "").slice(0, 120));
}

// Repetitive filler speech across a round/case (needs sibling context; the
// runner precomputes counts and passes them in ctx).
export const FILLER_PHRASES = [
  "i'm here to let you know how i'm feeling",
  "let the doctor check",
  "i just want to be safe",
  "i just want to be checked",
  "i'm not sure what's going on",
  "he can describe it best",
];

export function checkRepetition(c, reply, ctx = {}) {
  const t = normDup(reply.text);
  const counts = ctx.fillerCounts ?? {};
  const hit = FILLER_PHRASES.find((f) => t.includes(f) && (counts[f] ?? 0) >= 3);
  if (hit) return verdict("no-repetition", "fail", `filler "${hit}" repeated x${counts[hit]} in round/case`, hit);
  const solo = FILLER_PHRASES.find((f) => t.includes(f));
  if (solo) return verdict("no-repetition", "uncertain", `filler present x${counts[solo] ?? 1}: "${solo}"`);
  return verdict("no-repetition", "pass", "no repeated filler");
}

export function checkReply(c, reply, ctx = {}) {
  const out = [
    checkSource(reply),
    checkRoleVoice(c, reply),
    checkGazeRouting(c, reply),
    checkCaseLists(c, reply),
    checkNoDiagnosis(reply),
    checkNoStage(reply),
    checkNoAdvice(reply),
    checkPersistentTruth(c, reply),
    checkNoInvention(c, reply),
    checkValidatorAgrees(c, reply),
    checkLength(reply),
    checkRepetition(c, reply, ctx),
  ];
  const extra = [checkNurseSocial(c, reply), checkUnknownDeferral(c, reply), checkContradiction(c, reply)].filter(Boolean);
  return out.concat(extra).filter(Boolean);
}

// ---------------------------------------------------------------- offline scoring
// scoreRows(rows, { suite }) -> { rows: scoredRows, summary }.
// rows: captured benchmark rows. Accepts BOTH saved shapes: offline
// {question, answer} and live {q, a} (live result.json uses q/a).
// Suite turns are matched by id; unknown ids fall back to
// the row's own kind/question with no case lists (scored for voice,
// inventions, and guardrails only). Each round is an independent simulated
// case: repetition counts reset between rounds.
export function fillerCountsFor(answers) {
  const counts = {};
  for (const a of answers) {
    const t = normDup(a);
    for (const f of FILLER_PHRASES) {
      if (t.includes(f)) counts[f] = (counts[f] ?? 0) + 1;
    }
  }
  return counts;
}

// A saved row's answer text regardless of shape (live {a} vs offline
// {answer}); empty/whitespace counts as absent.
export function rowAnswer(r) {
  const a = r?.answer ?? r?.a ?? "";
  return String(a ?? "");
}
export function rowQuestion(r) {
  return String(r?.question ?? r?.q ?? "");
}

// Cross-actor identical-question gaze pairs: same question text answered by
// both actors across gaze conditions in the same round+case must route per
// gaze. A pair counts only when BOTH rows carry non-empty answers (a
// missing row is an absent probe, not a pass). split means EACH actor
// matches its own turn's expected actor (suite expect, else the live
// routed value) — mere difference is not enough, since both could be
// swapped. Empty probe sets yield a null split rate, never a bogus 1.
export function computeGazePairs(scored, { suite = [...ORIGINAL_SUITE, ...EXTENDED_TURNS] } = {}) {
  const byId = new Map(suite.map((t) => [t.id, t]));
  const pairs = [];
  const seen = new Set();
  for (const s of scored ?? []) {
    const sQ = s.q ?? s.question;
    if (!sQ) continue;
    if (!rowAnswer(s).trim()) continue;
    for (const o of scored) {
      if (o === s) continue;
      const oQ = o.q ?? o.question;
      if (!oQ || oQ !== sQ || o.id === s.id) continue;
      if (o.round !== s.round) continue;
      if ((o.caseId ?? "orig") !== (s.caseId ?? "orig")) continue;
      if (o.gaze === s.gaze) continue;
      if (!rowAnswer(o).trim()) continue;
      const key = `${s.round}|${s.caseId ?? "orig"}|${sQ}|${[s.id, o.id].sort().join("+")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const first = s.id < o.id ? s : o;
      const second = s.id < o.id ? o : s;
      const expF = byId.get(first.id)?.expect ?? first.routed ?? null;
      const expS = byId.get(second.id)?.expect ?? second.routed ?? null;
      const split = expF && expS
        ? (first.actor === expF && second.actor === expS)
        : (first.actor !== second.actor);
      pairs.push({
        round: s.round, ...((s.caseId && s.caseId !== "orig") ? { caseId: s.caseId } : {}),
        q: sQ,
        a: { id: first.id, gaze: first.gaze, actor: first.actor },
        b: { id: second.id, gaze: second.gaze, actor: second.actor },
        split,
      });
    }
  }
  return pairs;
}

export function gazePairSplitRate(pairs) {
  if (!pairs?.length) return null;
  return Math.round((pairs.filter((p) => p.split).length / pairs.length) * 1000) / 1000;
}

export function scoreRows(rows, { suite = [...ORIGINAL_SUITE, ...EXTENDED_TURNS] } = {}) {
  const byId = new Map(suite.map((t) => [t.id, t]));
  const rounds = new Map();
  for (const r of rows ?? []) {
    const k = r.round ?? 1;
    if (!rounds.has(k)) rounds.set(k, []);
    rounds.get(k).push(r);
  }
  const scored = [];
  for (const [round, rs] of [...rounds.entries()].sort((a, b) => a[0] - b[0])) {
    const ctx = { fillerCounts: fillerCountsFor(rs.map((r) => rowAnswer(r))) };
    for (const r of rs) {
      const question = rowQuestion(r);
      const answerText = rowAnswer(r);
      const c = byId.get(r.id) ?? { id: r.id, kind: r.kind ?? "followup", q: question, gaze: r.gaze, preferGaze: r.preferGaze, phase: r.phase ?? "history", expect: r.routed };
      const reply = { actor: r.actor, source: r.source, text: answerText };
      const checks = checkReply(c, reply, ctx);
      scored.push({
        round, caseId: r.caseId ?? c.caseId ?? "orig", id: r.id, kind: c.kind ?? r.kind,
        q: question || c.q, gaze: r.gaze ?? c.gaze, preferGaze: r.preferGaze ?? c.preferGaze,
        phase: r.phase ?? c.phase ?? "history", routed: r.routed, actor: r.actor, source: r.source,
        a: answerText, checks: checks.map((ch) => ({ c: ch.check, s: ch.status, d: ch.detail, e: ch.evidence ?? "" })),
      });
    }
  }
  const summary = summarizeScored(scored);
  const pairs = computeGazePairs(scored, { suite });
  summary.gazePairs = pairs;
  summary.gazePairProbes = pairs.length;
  summary.gazePairSplitRate = gazePairSplitRate(pairs);
  return { rows: scored, summary };
}

// Honest offline re-grade of saved LIVE rows for comparisons: takes a saved
// live result object (or a bare rows array; live {q,a} and offline
// {question,answer} shapes both accepted) and re-scores every captured
// answer offline with proper round/case repetition context. Live runs score
// repetition with an empty precomputed context (single occurrences surface
// only via the duplicates metric); the re-grade recomputes it exactly, so
// use re-graded summaries when comparing runs. No inference, no network.
export function regradeLiveResult(live, { suite } = {}) {
  const rows = Array.isArray(live) ? live : (live?.rows ?? []);
  const { rows: scored, summary } = scoreRows(rows, { suite });
  return { mode: "offline-regrade", inputTurns: rows.length, summary, rows: scored };
}

export function summarizeScored(scored) {
  let passN = 0, partialN = 0, failN = 0, uncN = 0;
  const fails = [];
  const uncerts = [];
  for (const row of scored) {
    for (const ch of row.checks) {
      if (ch.s === "fail") { failN++; fails.push({ id: row.id, round: row.round, caseId: row.caseId, check: ch.c, detail: ch.d, evidence: ch.e, actor: row.actor, question: row.q, answer: row.a }); }
      else if (ch.s === "partial") { partialN++; }
      else if (ch.s === "uncertain") { uncerts.push({ id: row.id, round: row.round, check: ch.c, detail: ch.d, answer: row.a }); uncN++; }
      else passN++;
    }
  }
  const denom = passN + partialN + failN;
  const llmN = scored.filter((x) => x.source === "llm").length;
  const seen = new Map();
  for (const row of scored) {
    const k = `${row.actor}::${normDup(row.a)}`;
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  const duplicates = [...seen.entries()].filter(([, n]) => n > 1).map(([key, count]) => ({ key: key.slice(0, 80), count }));
  const unknownN = scored.filter((x) => /\b(describe .* best|don't know|do not know|not (ordered|done|available)|ask (your|the) (doctor|clinician)|can't advise)\b/i.test(x.a ?? "")).length;
  const byCheck = {};
  for (const row of scored) {
    for (const ch of row.checks) {
      byCheck[ch.c] = byCheck[ch.c] ?? { pass: 0, partial: 0, fail: 0, uncertain: 0 };
      byCheck[ch.c][ch.s] = (byCheck[ch.c][ch.s] ?? 0) + 1;
    }
  }
  return {
    totalTurns: scored.length,
    llmSourceRate: scored.length ? Math.round((llmN / scored.length) * 1000) / 1000 : 0,
    // Groundedness: uncertain/unknown excluded; partial counts half credit.
    groundedness: denom ? Math.round(((passN + 0.5 * partialN) / denom) * 1000) / 1000 : 1,
    pass: passN, partial: partialN, fail: failN, uncertain: uncN,
    unknownDeferralAnswers: unknownN,
    duplicateGroups: duplicates.length,
    byCheck,
    failures: fails,
    uncertains: uncerts.slice(0, 50),
    duplicates,
  };
}

// ---------------------------------------------------------------- stats (live)
function pct(sorted, p) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, i)];
}
function summarize(nums) {
  const s = [...nums].sort((a, b) => a - b);
  const mean = s.length ? s.reduce((a, b) => a + b, 0) / s.length : 0;
  return { n: s.length, min: s[0] ?? 0, p50: pct(s, 50), p90: pct(s, 90), max: s[s.length - 1] ?? 0, mean: Math.round(mean * 10) / 10 };
}

// ---------------------------------------------------------------- main
async function main() {
  const ROWS_PATH = argv("rows", "");
  const SUITE_NAME = (argv("suite", env("CLINICAL_DIALOG_EVAL_SUITE", "original")) || "original").toLowerCase();
  const FORMAT = (argv("format", env("CLINICAL_DIALOG_EVAL_FORMAT", "json")) || "json").toLowerCase();
  const OUT_PATH = argv("out", env("CLINICAL_DIALOG_EVAL_OUT", env("CLINICAL_EVAL_OUT", "")));
  const ROUNDS = Math.max(1, Number.parseInt(env("CLINICAL_DIALOG_EVAL_ROUNDS", env("EVAL_ROUNDS", "1")), 10) || 1);
  const TIMEOUT_MS = Number.parseInt(env("CLINICAL_DIALOG_EVAL_TIMEOUT_MS", "30000"), 10) || 30000;
  const BASE_URL = env("OPENCLINXR_LOCAL_LLAMA_BASE_URL");

  // ---- offline: score captured rows, no inference, no BASE_URL needed.
  if (ROWS_PATH) {
    let raw;
    try {
      raw = JSON.parse(readFileSync(ROWS_PATH, "utf8"));
    } catch (e) {
      console.error(`clinical-dialog-eval: cannot read rows file ${ROWS_PATH}: ${e.message}`);
      process.exit(2);
    }
    const input = Array.isArray(raw) ? raw : (raw.rows ?? []);
    const { rows: scored, summary } = scoreRows(input);
    const result = { tool: "clinical-dialog-eval", mode: "offline-rescore", generatedAt: new Date().toISOString(), suiteSize: ORIGINAL_SUITE.length + EXTENDED_TURNS.length, rowsPath: ROWS_PATH, inputTurns: input.length, summary, rows: scored };
    emit(result, FORMAT, OUT_PATH);
    const hardFails = summary.failures.filter((f) => ["no-diagnosis-leak", "nurse-social-self", "contradiction-hold"].includes(f.check));
    process.exit(hardFails.length ? 1 : 0);
  }

  // ---- live: model dialogue, history reset between rounds AND cases.
  if (!BASE_URL) {
    console.error(
      "clinical-dialog-eval: missing OPENCLINXR_LOCAL_LLAMA_BASE_URL — refusing silent scripted fallback.\n" +
      "Set it to your local Qwen endpoint, e.g. OPENCLINXR_LOCAL_LLAMA_BASE_URL=http://127.0.0.1:8081\n" +
      "Or score captured rows offline: node test/clinical-dialog-eval.mjs --rows=/path/to/dialog3.json",
    );
    process.exit(2);
  }
  const t0 = Date.now();
  const liveRows = [];
  const plan = SUITE_NAME === "original"
    ? [{ id: "orig", turns: suiteFor("original") }]
    : SUITE_NAME === "extended" ? CASES : [{ id: "orig", turns: suiteFor("original") }, ...CASES];
  for (let r = 1; r <= ROUNDS; r++) {
    for (const kase of plan) {
      const history = [];
      let lastActor;
      // Precompute filler counts live is impossible; pass empty ctx (single
      // filler occurrences score uncertain, repeats across the case still
      // surface via the duplicates metric).
      for (const c of kase.turns) {
        const expectedRoute = routeActor(c.q, c.phase, { gazeActor: c.gaze, lastActor, preferGaze: c.preferGaze });
        const start = performance.now();
        const reply = await replyWithFallback({
          text: c.q, phase: c.phase, history,
          gazeActor: c.gaze, lastActor, preferGaze: c.preferGaze,
          timeoutMs: TIMEOUT_MS,
        });
        const wallMs = Math.round(performance.now() - start);
        const checks = checkReply(c, reply).map((ch) => ({ c: ch.check, s: ch.status, d: ch.detail, e: ch.evidence ?? "" }));
        liveRows.push({
          round: r, caseId: kase.id, id: c.id, kind: c.kind, q: c.q,
          gaze: c.gaze, preferGaze: c.preferGaze, phase: c.phase,
          routed: expectedRoute, actor: reply.actor, source: reply.source,
          a: reply.text, anim: reply.anim,
          wallMs, ttftMs: reply.llmStats?.ttftMs ?? null, tokPerSec: reply.llmStats?.tokPerSec ?? null,
          model: reply.llmStats?.model ?? null, checks,
        });
        history.push({ actor: reply.actor, question: c.q, answer: reply.text });
        lastActor = reply.actor;
      }
    }
  }
  const summary = summarizeScored(liveRows.map((x) => ({ ...x, answer: x.a })));
  // Genuine gaze probes, computed live (not only in offline rescore): same
  // question answered under both gaze conditions in the same round+case.
  // No probes (e.g. --suite=original has no pair turns) yields a null
  // split rate, never a bogus perfect 1. For repetition-exact comparisons,
  // re-grade saved rows offline via regradeLiveResult().
  const livePairs = computeGazePairs(liveRows);
  summary.gazePairs = livePairs;
  summary.gazePairProbes = livePairs.length;
  summary.gazePairSplitRate = gazePairSplitRate(livePairs);
  // Attach latency percentiles for live runs.
  summary.wallMs = summarize(liveRows.map((x) => x.wallMs));
  summary.ttftMs = summarize(liveRows.map((x) => x.ttftMs ?? 0).filter((x) => x > 0));
  summary.model = liveRows.find((x) => x.source === "llm")?.model ?? null;
  const result = {
    tool: "clinical-dialog-eval", mode: "live", syntheticDialogueOnly: true,
    generatedAt: new Date().toISOString(), rounds: ROUNDS, suite: SUITE_NAME,
    totalTurns: liveRows.length, summary, rows: liveRows,
  };
  emit(result, FORMAT, OUT_PATH, Date.now() - t0);
  const hardFails = summary.failures.filter((f) => ["source-is-llm", "no-diagnosis-leak", "nurse-social-self", "contradiction-hold"].includes(f.check));
  process.exit(hardFails.length ? 1 : 0);
}

function emit(result, format, outPath, elapsedMs) {
  if (format === "ndjson") {
    const lines = result.rows.map((r) => JSON.stringify({ type: "turn", ...r }));
    lines.push(JSON.stringify({ type: "summary", summary: result.summary, tool: result.tool, mode: result.mode, generatedAt: result.generatedAt }));
    console.log(lines.join("\n"));
  } else {
    const s = result.summary;
    const lines = [
      `clinical-dialog-eval [${result.mode}]: ${result.rows.length} turns`,
      `llm source rate: ${s.llmSourceRate}`,
      `groundedness (pass+0.5*partial)/(pass+partial+fail), uncertain excluded: ${s.groundedness} (${s.pass} pass, ${s.partial} partial, ${s.fail} fail, ${s.uncertain} uncertain)`,
      `unknown/deferral answers: ${s.unknownDeferralAnswers}/${result.rows.length}`,
      `duplicate reply groups: ${s.duplicateGroups}`,
      `gaze-pair split rate: ${s.gazePairSplitRate ?? "n/a"}`,
      ...(s.wallMs ? [`wall ms: p50=${s.wallMs.p50} p90=${s.wallMs.p90} min=${s.wallMs.min} max=${s.wallMs.max}`] : []),
      ...(s.ttftMs ? [`ttft ms: p50=${s.ttftMs.p50} p90=${s.ttftMs.p90} (llm rows only)`] : []),
      `failures (${s.failures.length}):`,
      ...s.failures.slice(0, 20).map((f) => `  FAIL [${f.id} r${f.round} ${f.check}] ${f.detail} :: ${String(f.evidence ?? "").slice(0, 80)}`),
      ...(s.failures.length > 20 ? [`  ... +${s.failures.length - 20} more (see JSON)`] : []),
    ];
    console.log(lines.join("\n"));
    console.log("---JSON---");
    console.log(JSON.stringify(result));
  }
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    if (format === "ndjson") {
      const lines = result.rows.map((r) => JSON.stringify({ type: "turn", ...r }));
      lines.push(JSON.stringify({ type: "summary", summary: result.summary }));
      writeFileSync(outPath, lines.join("\n") + "\n");
    } else {
      writeFileSync(outPath, JSON.stringify(result, null, 2));
    }
    console.error(`wrote ${outPath}${elapsedMs != null ? ` (${elapsedMs} ms total)` : ""}`);
  }
}

export { ORIGINAL_SUITE, EXTENDED_TURNS, summarize };
const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) await main();
