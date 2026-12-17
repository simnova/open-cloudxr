// Tests for case-progress.mjs: conservative Q+A gating, patient
// 'pressure' vs BP, ECG order safety, negations, order-independence.
// Run: node --test test/case-progress.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { caseProgress } from "../case-progress.mjs";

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
