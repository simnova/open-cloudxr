// Tests for case-progress.mjs: conservative Q+A gating, patient
// 'pressure' vs BP, ECG order safety, negations, order-independence.
// Run: node --test test/case-progress.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { caseProgress, isEcgOrderRequest } from "../case-progress.mjs";

const FULL_VITALS =
  "Blood pressure 138 over 86, heart rate 92, oxygen 97 percent, temperature 36 point 8 degrees.";

test("(C1) empty / invalid input stays intro with no findings", () => {
  for (const input of [[], undefined, null, "nope", [null, {}]]) {
    const r = caseProgress(input);
    assert.equal(r.vitalsRevealed, false);
    assert.equal(r.ecgRequested, false);
    assert.equal(r.phase, "intro");
    assert.deepEqual(r.timeline, []);
  }
});

test("(C2) broad opener captures chief complaint + onset, phase history", () => {
  const r = caseProgress([
    {
      actor: "patient",
      question: "What brings you in?",
      answer: "I've had chest pressure since yesterday.",
    },
  ]);
  assert.equal(r.phase, "history");
  assert.equal(r.vitalsRevealed, false);
  assert.equal(r.ecgRequested, false);
  const labels = r.timeline.map((t) => t.label);
  assert.ok(labels.includes("Chest"));
  assert.ok(labels.includes("Onset"));
  assert.ok(!labels.includes("Vitals") && !labels.includes("ECG"));
});

test("(C3) general nurse vitals request + reported values reveals vitals", () => {
  const r = caseProgress([
    { actor: "nurse", question: "Nurse, what are the vitals?", answer: FULL_VITALS },
  ]);
  assert.equal(r.vitalsRevealed, true);
  assert.equal(r.phase, "vitals");
  const vitals = r.timeline.find((t) => t.label === "Vitals");
  assert.ok(vitals);
  assert.match(vitals.value, /BP 138\/86/);
  assert.match(vitals.value, /HR 92/);
  assert.match(vitals.value, /SpO2 97%/);
  assert.match(vitals.value, /T 36\.8C/);
});

test("(C4) patient 'pressure' (pain 6/10) is not blood pressure", () => {
  const r = caseProgress([
    {
      actor: "patient",
      question: "Where is the pressure?",
      answer: "Pressure, 6 of 10, worse on exertion.",
    },
  ]);
  assert.equal(r.vitalsRevealed, false);
  assert.equal(r.phase, "history");
  assert.ok(!r.timeline.some((t) => t.label === "Vitals"));
  const chest = r.timeline.find((t) => t.label === "Chest");
  assert.ok(chest);
  assert.match(chest.value, /6\/10/);
});

test("(C5) vitals question without reported values reveals nothing", () => {
  const r = caseProgress([
    {
      actor: "nurse",
      question: "Nurse, what are the vitals?",
      answer: "I'm charting his vitals at the bedside.",
    },
  ]);
  assert.equal(r.vitalsRevealed, false);
  assert.equal(r.phase, "intro");
  assert.deepEqual(r.timeline, []);
});

test("(C6) volunteered vitals numbers without a vitals question stay gated", () => {
  const r = caseProgress([
    { actor: "nurse", question: "How are you feeling?", answer: FULL_VITALS },
  ]);
  assert.equal(r.vitalsRevealed, false);
  assert.ok(!r.timeline.some((t) => t.label === "Vitals"));
});

test("(C7) patient-side numbers never reveal the chart", () => {
  const r = caseProgress([
    {
      actor: "patient",
      question: "What is your blood pressure?",
      answer: "About 138 over 86, pulse around 92.",
    },
  ]);
  assert.equal(r.vitalsRevealed, false);
  assert.ok(!r.timeline.some((t) => t.label === "Vitals"));
});

test("(C8) explicit ECG order + confirmation marks ECG ordered, never results", () => {
  const r = caseProgress([
    {
      actor: "nurse",
      question: "Nurse, please order an ECG now.",
      answer: "The ECG is ordered and the stickers are on his chest.",
    },
  ]);
  assert.equal(r.ecgRequested, true);
  const ecg = r.timeline.find((t) => t.label === "ECG");
  assert.deepEqual(ecg, { label: "ECG", value: "Ordered" });
  const dump = JSON.stringify(r.timeline);
  assert.ok(!/normal|abnormal|result|NSTEMI|infarction|elevation/i.test(dump));
});

test("(C9) routine conversation never requests an ECG", () => {
  const turns = [
    { actor: "patient", question: "How are you today?", answer: "It started yesterday afternoon." },
    { actor: "nurse", question: "Can you check that?", answer: "I'm charting his vitals at the bedside." },
    { actor: "patient", question: "Check the deck please.", answer: "Pressure, 6 of 10, worse on exertion." },
  ];
  const r = caseProgress(turns);
  assert.equal(r.ecgRequested, false);
  assert.ok(!r.timeline.some((t) => t.label === "ECG"));
});

test("(C10) ECG question without confirmation, and 'no tests' lines, mark no order", () => {
  const r = caseProgress([
    {
      actor: "nurse",
      question: "Should we order an ECG?",
      answer: "It started yesterday afternoon.",
    },
    { actor: "nurse", question: "Any tests so far?", answer: "No tests yet." },
    { actor: "nurse", question: "We don't need an ECG, right?", answer: "Right, no ECG ordered." },
  ]);
  assert.equal(r.ecgRequested, false);
  assert.ok(!r.timeline.some((t) => t.label === "ECG"));
  assert.ok(!r.timeline.some((t) => /test/i.test(t.label) && /none|no /i.test(t.value)));
});

test("(C11) negated case statements are never affirmative", () => {
  const r = caseProgress([
    {
      actor: "nurse",
      question: "Nurse, what did he say about his pain?",
      answer: "He has pressure without radiation.",
    },
    {
      actor: "patient",
      question: "Are you sweating?",
      answer: "No sweating, denies diaphoresis.",
    },
    {
      actor: "patient",
      question: "Any trouble breathing?",
      answer: "No shortness of breath, breathing fine.",
    },
  ]);
  assert.ok(!r.timeline.some((t) => t.label === "Radiation"));
  assert.ok(!r.timeline.some((t) => t.label === "Sweating"));
  assert.ok(!r.timeline.some((t) => t.label === "Breathing"));
});

test("(C12) full case accumulates: radiation, breathing, meds, allergy", () => {
  const r = caseProgress([
    { actor: "patient", question: "Where is the pain?", answer: "Pressure, 6 of 10, worse on exertion." },
    { actor: "patient", question: "Does it spread to your jaw?", answer: "Yes, it goes to my left jaw." },
    { actor: "patient", question: "Are you sweating?", answer: "Yes, I am sweating a bit." },
    { actor: "patient", question: "Any trouble breathing?", answer: "A little short of breath walking in." },
    { actor: "patient", question: "What medications do you take?", answer: "I take lisinopril." },
    { actor: "patient", question: "Any allergies?", answer: "Penicillin gives me a rash." },
  ]);
  const byLabel = Object.fromEntries(r.timeline.map((t) => [t.label, t.value]));
  assert.equal(byLabel.Radiation, "Left jaw");
  assert.equal(byLabel.Sweating, "Present");
  assert.equal(byLabel.Breathing, "Short of breath walking");
  assert.equal(byLabel.Meds, "Lisinopril");
  assert.equal(byLabel.Allergy, "Penicillin (rash)");
  assert.equal(r.phase, "history");
});

test("(C13) progression is order-independent: history+vitals converge on summary", () => {
  const historyTurn = {
    actor: "patient",
    question: "Where is the pain?",
    answer: "Pressure, 6 of 10, worse on exertion.",
  };
  const vitalsTurn = {
    actor: "nurse",
    question: "Nurse, what are the vitals?",
    answer: FULL_VITALS,
  };
  const a = caseProgress([historyTurn, vitalsTurn]);
  const b = caseProgress([vitalsTurn, historyTurn]);
  assert.equal(a.phase, "summary");
  assert.deepEqual(a, b);
  assert.deepEqual(
    a.timeline.map((t) => t.label),
    ["Chest", "Vitals"],
  );
});

test("(C14) misleading phrasing: room pressure, heart problem, oxygen therapy", () => {
  const r = caseProgress([
    { actor: "patient", question: "Is the pressure in this room bad?", answer: "No, the room is fine." },
    { actor: "patient", question: "Could this be a heart problem?", answer: "I just feel pressure in my chest." },
    { actor: "nurse", question: "Does he need oxygen?", answer: "His oxygen is fine." },
  ]);
  assert.equal(r.vitalsRevealed, false);
  assert.equal(r.ecgRequested, false);
  assert.ok(!r.timeline.some((t) => t.label === "Vitals"));
  const dump = JSON.stringify(r.timeline);
  assert.ok(!/heart attack|NSTEMI|diagnos/i.test(dump));
});

test("(C15) partial vitals report only what was actually stated", () => {
  const r = caseProgress([
    {
      actor: "nurse",
      question: "Nurse, what is the blood pressure?",
      answer: "Blood pressure 138 over 86.",
    },
  ]);
  assert.equal(r.vitalsRevealed, true);
  const vitals = r.timeline.find((t) => t.label === "Vitals");
  assert.match(vitals.value, /BP 138\/86/);
  assert.ok(!/HR 92|SpO2|36\.8/.test(vitals.value));
});

test("(C16) timeline never states diagnosis, results, or advice", () => {
  const r = caseProgress([
    { actor: "patient", question: "What brings you in?", answer: "I've had chest pressure since yesterday." },
    { actor: "patient", question: "Does it spread to your jaw?", answer: "Yes, it goes to my left jaw." },
    { actor: "nurse", question: "Nurse, what are the vitals?", answer: FULL_VITALS },
    {
      actor: "nurse",
      question: "Nurse, please order an ECG.",
      answer: "The ECG is ordered.",
    },
  ]);
  const dump = JSON.stringify(r.timeline);
  assert.ok(
    !/nstemi|acs|infarction|heart attack|diagnos|normal|abnormal|stent|aspirin|take .*pill|should (take|go)|recommend/i.test(
      dump,
    ),
  );
  for (const entry of r.timeline) {
    assert.equal(typeof entry.label, "string");
    assert.equal(typeof entry.value, "string");
    assert.ok(entry.label.length > 0 && entry.value.length > 0);
  }
});

test("(C17) input is not mutated and long histories are tolerated", () => {
  const turns = Array.from({ length: 30 }, (_, i) => ({
    actor: i % 2 ? "nurse" : "patient",
    question: i === 29 ? "Nurse, what are the vitals?" : `routine check ${i}?`,
    answer: i === 29 ? FULL_VITALS : "Small talk.",
  }));
  const before = JSON.stringify(turns);
  const r = caseProgress(turns);
  assert.equal(JSON.stringify(turns), before);
  assert.equal(r.vitalsRevealed, true);
  assert.equal(r.phase, "vitals");
});

test("(C18) 'not sweating' denials never chart sweating (straight and curly)", () => {
  for (const answer of ["I'm not sweating.", "I’m not sweating."]) {
    const r = caseProgress([{ actor: "patient", question: "Are you sweating?", answer }]);
    assert.ok(!r.timeline.some((t) => t.label === "Sweating"), answer);
    assert.deepEqual(r.timeline, [], answer);
  }
});

test("(C19) 'not short of breath' denials never chart breathing (straight and curly)", () => {
  for (const answer of ["I'm not short of breath.", "I’m not short of breath."]) {
    const r = caseProgress([{ actor: "patient", question: "Any trouble breathing?", answer }]);
    assert.ok(!r.timeline.some((t) => t.label === "Breathing"), answer);
    assert.deepEqual(r.timeline, [], answer);
  }
});

test("(C20) \"doesn't go to my jaw\" denials never chart radiation (straight and curly)", () => {
  for (const answer of ["It doesn't go to my jaw.", "It doesn’t go to my jaw."]) {
    const r = caseProgress([
      { actor: "patient", question: "Does it spread to your jaw?", answer },
    ]);
    assert.ok(!r.timeline.some((t) => t.label === "Radiation"), answer);
    assert.deepEqual(r.timeline, [], answer);
  }
});

test("(C21) 'not allergic to penicillin' denials never chart allergy (straight and curly)", () => {
  for (const answer of ["No, I'm not allergic to penicillin.", "No, I’m not allergic to penicillin."]) {
    const r = caseProgress([{ actor: "patient", question: "Any allergies?", answer }]);
    assert.ok(!r.timeline.some((t) => t.label === "Allergy"), answer);
    assert.deepEqual(r.timeline, [], answer);
  }
});

test("(C22) \"don't take lisinopril\" denials never chart meds (straight and curly)", () => {
  for (const answer of ["No, I don't take lisinopril.", "No, I don’t take lisinopril."]) {
    const r = caseProgress([
      { actor: "patient", question: "What medications do you take?", answer },
    ]);
    assert.ok(!r.timeline.some((t) => t.label === "Meds"), answer);
    assert.deepEqual(r.timeline, [], answer);
  }
});

test("(C23) \"don't have any chest pain\" denials never chart chest (straight and curly)", () => {
  for (const answer of ["I don't have any chest pain.", "I don’t have any chest pain."]) {
    const r = caseProgress([{ actor: "patient", question: "Do you have chest pain?", answer }]);
    assert.ok(!r.timeline.some((t) => t.label === "Chest"), answer);
    assert.deepEqual(r.timeline, [], answer);
  }
});

test("(C24) \"didn't start yesterday, it was today\" reports Today, never Yesterday (straight and curly)", () => {
  for (const answer of [
    "It didn't start yesterday, it was today.",
    "It didn’t start yesterday, it was today.",
  ]) {
    const r = caseProgress([{ actor: "patient", question: "When did it start?", answer }]);
    assert.deepEqual(r.timeline, [{ label: "Onset", value: "Today" }], answer);
  }
});

test("(C25) negation stays in its clause: \"No, but I was sweating earlier\" charts sweating", () => {
  const r = caseProgress([
    { actor: "patient", question: "Are you sweating?", answer: "No, but I was sweating earlier." },
  ]);
  assert.deepEqual(r.timeline, [{ label: "Sweating", value: "Present" }]);
});

test("(C26) negation stays in its clause: \"I don't smoke, but I take lisinopril\" charts meds (straight and curly)", () => {
  for (const answer of [
    "I don't smoke, but I take lisinopril.",
    "I don’t smoke, but I take lisinopril.",
  ]) {
    const r = caseProgress([
      { actor: "patient", question: "What medications do you take?", answer },
    ]);
    assert.deepEqual(r.timeline, [{ label: "Meds", value: "Lisinopril" }], answer);
  }
});

const chart = (question, answer) =>
  caseProgress([{ actor: "patient", question, answer }]).timeline;

test("(C27) a denial covers every item in its comma list", () => {
  for (const [question, answer] of [
    ["Any sweating?", "No chest pain, sweating, or nausea."],
    ["Any sweating?", "No, sweating or chills."],
    ["Any sweating?", "I haven't had any fever, sweating or chills."],
    ["Any sweating?", "I haven’t had any fever, sweating or chills."],
    ["Does it spread to your jaw or arm?", "No, it doesn't go to my arm, jaw, or back."],
    ["Any shortness of breath?", "No sweating, wheeze, or dizziness."],
    ["Any drug allergies?", "No allergies to latex, penicillin, or sulfa."],
    ["What medications do you take?", "I don't take aspirin, lisinopril, or anything else."],
  ]) {
    assert.deepEqual(chart(question, answer), [], answer);
  }
});

test("(C28) a denial does not hide a finding stated after it", () => {
  const sweating = [{ label: "Sweating", value: "Present" }];
  for (const answer of [
    "No, just sweating a little.",
    "No nausea, some sweating.",
    "No fever, I'm sweating though.",
    "No chest pain, but sweating a lot.",
    "I can't sleep, sweating all night.",
    "No relief, sweating all night.",
  ]) {
    assert.deepEqual(chart("Any sweating?", answer), sweating, answer);
  }
  assert.deepEqual(chart("Any drug allergies?", "No allergies except penicillin."), [
    { label: "Allergy", value: "Penicillin" },
  ]);
  assert.deepEqual(chart("Do you take any pills?", "Nothing other than lisinopril."), [
    { label: "Meds", value: "Lisinopril" },
  ]);
  assert.deepEqual(chart("When did it start?", "Not yesterday, today."), [
    { label: "Onset", value: "Today" },
  ]);
});

const nurseVitals = (answer, question = "Nurse, what are the vitals?") =>
  caseProgress([{ actor: "nurse", question, answer }]);

test("(C29) vitals chart despite 'not right' about the stated number", () => {
  const r = nurseVitals(
    "No, that is not right. His blood pressure is 138 over 86.",
    "Is his blood pressure 120 over 80?",
  );
  assert.equal(r.vitalsRevealed, true);
  assert.equal(r.phase, "vitals");
  assert.deepEqual(r.timeline, [{ label: "Vitals", value: "BP 138/86" }]);
});

test("(C30) 'not' about eating does not hide BP and heart rate", () => {
  const r = nurseVitals(
    "His blood pressure is 138 over 86 and heart rate 92, and he has not eaten.",
    "Is his blood pressure 120 over 80?",
  );
  assert.deepEqual(r.timeline, [{ label: "Vitals", value: "BP 138/86, HR 92" }]);
});

test("(C31) 'not on oxygen' does not hide HR, SpO2 and decimal temperature", () => {
  const r = nurseVitals(
    "Heart rate is 92, oxygen 97 percent, temperature 36.8, not on oxygen.",
  );
  assert.deepEqual(r.timeline, [
    { label: "Vitals", value: "HR 92, SpO2 97%, T 36.8C" },
  ]);
});

test("(C32) a reading negated itself still charts nothing (straight and curly)", () => {
  for (const answer of [
    "His blood pressure is not 138 over 86.",
    "138 over 86 is incorrect.",
    "138 over 86 is wrong.",
    "I cannot confirm 138 over 86.",
    "I can't confirm 138 over 86.",
    "I can’t confirm 138 over 86.",
  ]) {
    const r = nurseVitals(answer);
    assert.equal(r.vitalsRevealed, false, answer);
    assert.deepEqual(r.timeline, [], answer);
  }
});

test("(C33) negation of fever does not hide the temperature reading", () => {
  for (const answer of [
    "He is not febrile at 36.8 degrees.",
    "No fever, temperature 36.8, heart rate 92.",
  ]) {
    const r = nurseVitals(answer);
    assert.equal(r.vitalsRevealed, true, answer);
    assert.match(r.timeline.find((t) => t.label === "Vitals").value, /T 36\.8C/, answer);
  }
  assert.match(
    nurseVitals("No fever, temperature 36.8, heart rate 92.").timeline[0].value,
    /HR 92/,
  );
});

test("(C34) negated HR/SpO2/temperature readings chart nothing", () => {
  for (const answer of [
    "His heart rate is not 92.",
    "Heart rate 92 is incorrect.",
    "Oxygen 97 percent is wrong.",
    "SpO2 is not 97.",
    "Temperature 36.8 is incorrect.",
    "I cannot confirm his heart rate is 92.",
    "I can’t confirm his heart rate is 92.",
  ]) {
    const r = nurseVitals(answer);
    assert.equal(r.vitalsRevealed, false, answer);
    assert.deepEqual(r.timeline, [], answer);
  }
});

test("(C35) a reading the nurse takes back or doubts charts nothing", () => {
  for (const answer of [
    "The monitor says 138 over 86 but that is wrong.",
    "138 over 86, heart rate 92, but that can't be right.",
    "138 over 86. That is not correct.",
    "138 over 86, but I'm not sure that's right.",
    "I'm not sure, maybe 138 over 86.",
    "I’m not certain, but it might be 138 over 86.",
    "I'm not sure if it is 138 over 86.",
    "138 over 86, but I'm not sure.",
  ]) {
    assert.deepEqual(nurseVitals(answer).timeline, [], answer);
  }
});

test("(C36) doubt or a correction about something else keeps the reading", () => {
  for (const answer of [
    "That is wrong. His blood pressure is 138 over 86.",
    "138 over 86, and that is right.",
    "138 over 86, not 120 over 80.",
    "I'm not sure about his diet, but his blood pressure is 138 over 86.",
    "I'm not sure. Let me check. It is 138 over 86.",
    "138 over 86. The chart you have is wrong.",
  ]) {
    assert.deepEqual(
      nurseVitals(answer).timeline,
      [{ label: "Vitals", value: "BP 138/86" }],
      answer,
    );
  }
});

test("ECG history questions never establish an order", () => {
  for (const question of ["Have you ever had an ECG?", "Have you had an ECG before?", "Have you ever had an EKG done?", "Did you have an ECG last year?"]) {
    assert.equal(isEcgOrderRequest(question), false, question);
    const result = caseProgress([{ actor: "nurse", question, answer: "I'll arrange the E C G now." }]);
    assert.equal(result.ecgRequested, false, question);
    assert.ok(!result.timeline.some(t => t.label === "ECG"), question);
  }
  for (const question of ["Nurse, let us order an ECG", "Can we get an ECG please?", "Can we have an ECG?", "Nurse, do the ECG now please."]) {
    assert.equal(isEcgOrderRequest(question), true, question);
    assert.equal(caseProgress([{ actor: "nurse", question, answer: "I'll arrange the E C G now." }]).ecgRequested, true, question);
  }
});

test("radiation wording shares the responder question classifier", () => {
  for (const question of ["Does the pain go anywhere else?", "Does the pain travel anywhere?", "Does the pain move anywhere?", "Does it go anywhere?"]) {
    const result = caseProgress([{ actor: "patient", question, answer: "It goes to my left jaw." }]);
    assert.equal(result.timeline.find(t => t.label === "Radiation")?.value, "Left jaw", question);
    assert.ok(!caseProgress([{ actor: "patient", question, answer: "No, it does not go anywhere." }]).timeline.some(t => t.label === "Radiation"));
  }
  assert.ok(!caseProgress([{ actor: "patient", question: "Did you travel anywhere recently?", answer: "It goes to my left jaw." }]).timeline.some(t => t.label === "Radiation"));
});
