// Scripted-patient unknown-history deferral: when the LLM is off/fails,
// questions the case does not cover must defer with "I do not have that
// information." instead of returning a false chest finding or the timing
// line, and must chart nothing in caseProgress. Offline only.
// Run: node --test test/responder-unknown-history.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { respond } from "../responder.mjs";
import { scriptedReply } from "../llm-actor.mjs";
import { caseProgress } from "../case-progress.mjs";

const DEFERRAL = { text: "I do not have that information.", anim: "nod" };
const PAIN_LINE = "Pressure, 6 of 10, worse on exertion.";
const ONSET_LINE = "It started yesterday afternoon.";
const INTRO_LINE = "I've had chest pressure since yesterday.";
const NURSE_VITALS_LINE =
  "Blood pressure 138 over 86, heart rate 92, oxygen 97 percent, temperature 36 point 8 degrees.";

function exchange(q, phase = "history", history) {
  const answer = history ? respond(q, phase, history) : respond(q, phase);
  const progress = caseProgress([{ actor: "patient", question: q, answer: answer.text }]);
  return { answer, progress };
}

test("uncovered pain places defer and chart nothing", () => {
  for (const q of [
    "Do you have a headache?",
    "Any stomach ache?",
    "Does your back hurt?",
    "Any belly pain?",
    "Does your leg hurt?",
    "Is your abdomen sore?",
    "Does your head hurt?",
    "Any backache?",
    "Do you have a stomachache?",
  ]) {
    const { answer, progress } = exchange(q);
    assert.deepEqual(answer, DEFERRAL, q);
    assert.deepEqual(progress.timeline, [], `timeline for ${q}`);
  }
});

test("unknown-history topics defer (before meds/onset) and chart nothing", () => {
  for (const q of [
    "Do you smoke?",
    "Do you have diabetes?",
    "Any surgery?",
    "Do you take aspirin?",
    "Any nausea or vomiting?",
    "Do you get dizzy or faint?",
    "Any family history of heart disease?",
    "Any family history of jaw pain?",
    "Any family history of radiating chest pain?",
    "Have you had any procedures?",
    "Do you take nitro?",
    "Do you take ibuprofen?",
    "Do you take Tylenol?",
    "Do you drink alcohol?",
    "Do you drink caffeine?",
    "How long have you smoked?",
  ]) {
    const { answer, progress } = exchange(q);
    assert.deepEqual(answer, DEFERRAL, q);
    assert.deepEqual(progress.timeline, [], `timeline for ${q}`);
  }
});

test("pain words match as whole words: teacher is not a pain ask", () => {
  assert.notEqual(respond("Are you a teacher?", "history").text, PAIN_LINE);
  assert.notEqual(respond("Which pharmacy do you use?", "history").text, PAIN_LINE);
});

test("covered mentions alongside an uncovered place keep the pain line", () => {
  for (const q of [
    "Does your back hurt, or is it chest pressure?",
    "Does your head hurt and go to your jaw?",
    "Any pain in your leg or arm?",
  ]) {
    assert.equal(respond(q, "history").text, PAIN_LINE, q);
  }
});

test("unchanged charted questions keep their scripted lines", () => {
  assert.equal(respond("where is the pain?", "history").text, PAIN_LINE);
  assert.equal(respond("does your chest ache?", "history").text, PAIN_LINE);
  assert.equal(respond("any pain in your arms?", "history").text, PAIN_LINE);
  assert.equal(respond("does it radiate to your jaw?", "history").text, "It goes to my left jaw.");
  assert.equal(
    respond("how long has this been going on?", "history").text,
    "It started yesterday afternoon.",
  );
  assert.equal(respond("what medication do you take?", "history").text, "I take lisinopril.");
  assert.equal(respond("any allergies?", "history").text, "Penicillin gives me a rash.");
  const hist = [
    { actor: "patient", question: "where is the pain?", answer: PAIN_LINE },
  ];
  assert.equal(respond("and then?", "history", hist).text, PAIN_LINE);
});

test("summary keeps history answers and direct vitals remain unchanged", () => {
  assert.equal(
    respond("Do you smoke?", "summary").text,
    DEFERRAL.text,
  );
  assert.equal(
    respond("where is the pain?", "summary").text,
    PAIN_LINE,
  );
  assert.equal(
    respond("what is the blood pressure?", "history").text,
    "About 138 over 86, pulse around 92.",
  );
  assert.equal(
    respond("Do you take blood pressure pills?", "history").text,
    "I take lisinopril.",
  );
});

test("everyday wording still reaches the charted lines", () => {
  for (const q of [
    "Is it painful?",
    "Is it hurting now?",
    "Any soreness?",
    "How painful is it?",
    "Did the pain come back?",
  ]) {
    assert.equal(respond(q, "history").text, PAIN_LINE, q);
  }
  assert.equal(respond("Let's go back to when it started", "history").text, "It started yesterday afternoon.");
  for (const q of ["Any back pain?", "Is your lower back sore?", "Does the pain go through to your back?"]) {
    assert.deepEqual(respond(q, "history"), DEFERRAL, q);
  }
});

test("unrecognised questions defer (never the onset line) and chart nothing", () => {
  for (const q of [
    "Do you have a fever?",
    "Do you have asthma?",
    "Are you diabetic?",
    "Did your father have a heart attack?",
    "How old are you?",
    "Did you pass out?",
    "Did you eat today?",
    "How much do you drink?",
  ]) {
    const { answer, progress } = exchange(q);
    assert.deepEqual(answer, DEFERRAL, q);
    assert.deepEqual(progress.timeline, [], `timeline for ${q}`);
  }
});

test("caseProgress charts no Onset for \"Did you eat today?\"", () => {
  const { answer, progress } = exchange("Did you eat today?");
  assert.deepEqual(answer, DEFERRAL);
  assert.ok(!progress.timeline.some((t) => t.label === "Onset"));
  assert.deepEqual(progress.timeline, []);
});

test("symptom-timing questions get onset; non-timing pain asks stay on pain", () => {
  for (const q of [
    "When did the pain start?",
    "How long have you had this pain?",
    "How long have you had this pressure?",
    "how long has this been going on?",
    "Let's go back to when it started",
  ]) {
    assert.equal(respond(q, "history").text, ONSET_LINE, q);
  }
  for (const q of [
    "Did the pain come back?",
    "How painful is it?",
    "How bad is it?",
    "How much pain do you have?",
    "How much does it hurt?",
  ]) {
    assert.equal(respond(q, "history").text, PAIN_LINE, q);
  }
});

test("broad openers give the charted complaint, not the deferral", () => {
  for (const q of ["What brings you in today?", "How are you feeling?"]) {
    assert.equal(respond(q, "history").text, INTRO_LINE, q);
  }
});

test("scripted nurse gives charted vitals for oxygen saturation/level", () => {
  for (const q of [
    "What's the oxygen saturation?",
    "What is his oxygen level?",
    "What's his SpO2?",
  ]) {
    const explicit = scriptedReply(q, "history", "nurse");
    assert.equal(explicit.actor, "nurse", q);
    assert.equal(explicit.text, NURSE_VITALS_LINE, q);
    const routed = scriptedReply(q, "history");
    assert.equal(routed.actor, "nurse", q);
    assert.equal(routed.text, NURSE_VITALS_LINE, q);
  }
});

test("timing questions about medicines, allergy, breath or sweat never get the pain's onset", () => {
  for (const q of [
    "When did you start taking your medication?",
    "How long have you been taking that medication?",
    "How long have you had this allergy?",
    "When did that rash start?",
    "When did the sweating start?",
    "When did it get hard to breathe, and when did the breathing trouble start?",
  ]) {
    assert.notEqual(respond(q, "history").text, ONSET_LINE, q);
  }
  assert.equal(respond("What started the pain?", "history").text, PAIN_LINE);
  // Naming the pain still asks for its onset, whatever else is mentioned.
  assert.equal(respond("Did the pain start before the sweating?", "history").text, ONSET_LINE);
});

test("history topics remain available after vitals", () => {
  const questions = ["Where is the pain?", "Are you winded?", "Have you been sweating?", "Any allergies?", "Do you take medications?", "When did it start?", "Do you smoke?"];
  for (const phase of ["intro", "vitals", "summary"]) {
    for (const q of questions) assert.deepEqual(respond(q, phase), respond(q, "history"), `${phase}: ${q}`);
  }
  for (const phase of ["vitals", "summary"]) {
    assert.deepEqual(respond("Do you have a fever?", phase), DEFERRAL);
    assert.notEqual(respond("Thank you, that is all.", phase).text, "About 138 over 86, pulse around 92.");
    assert.match(respond("Please summarize", phase).text, /One day/);
  }
});

test("allergy charts after pain and nurse vitals", () => {
  const turns = [{ actor: "patient", question: "Where is the pain?", answer: respond("Where is the pain?", "history").text },
    { actor: "nurse", question: "Nurse, what are the vitals?", answer: NURSE_VITALS_LINE }];
  const answer = scriptedReply("Any allergies?", "summary", "patient", turns);
  assert.equal(answer.text, "Penicillin gives me a rash.");
  turns.push({ actor: "patient", question: "Any allergies?", answer: answer.text });
  assert.ok(caseProgress(turns).timeline.some(t => t.label === "Allergy"));
});

test("a closing remark in summary gets the summary, a question still defers", () => {
  const summary = respond("Please summarize", "summary").text;
  for (const remark of ["Thank you, that is all.", "That's all, thanks.", "Okay."]) {
    assert.equal(respond(remark, "summary").text, summary, remark);
  }
  assert.deepEqual(respond("Is that all you drink?", "summary"), DEFERRAL);
});

test("positional pain defers", () => { assert.match(respond("When you lie back does it hurt?").text, /do not have that information/); });

test("family history is not a radiation question in the LLM path", async () => {
  const { isRadiationQuestion } = await import("../clinical-prompts.mjs");
  assert.equal(isRadiationQuestion("Any family history of jaw pain?"), false);
  assert.equal(isRadiationQuestion("Any family history of radiating chest pain?"), false);
  assert.equal(isRadiationQuestion("Does your pain radiate to your jaw?"), true);
});
