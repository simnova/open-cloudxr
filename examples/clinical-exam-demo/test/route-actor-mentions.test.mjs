// Regression tests for routeActor role-mention routing: a question that
// only talks ABOUT the nurse/patient (past exchange, or a trailing noun)
// must be answered by the person the learner is speaking to (gaze lock),
// not hijacked by the mentioned role. Genuine directives and vocatives
// still win over the gaze lock. Offline only.
// Run: node --test test/route-actor-mentions.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { routeActor } from "../llm-actor.mjs";

test("(M1) past-exchange mentions of the nurse fall through to the patient gaze lock", () => {
  const questions = [
    "Did you tell the nurse about your chest pain?",
    "Did you tell the nurse?",
    "What did you tell the nurse?",
    "Did you ask the nurse for water?",
    "When did you first tell the nurse about this pain?",
  ];
  for (const q of questions) {
    assert.equal(
      routeActor(q, "history", { preferGaze: true, gazeActor: "patient" }),
      "patient",
      q,
    );
  }
});

test("(M2) mentions of the patient fall through to the nurse gaze lock", () => {
  const cases = [
    // Past exchange about the patient.
    "Did you ask the patient about allergies?",
    // Trailing role name as a noun after "a".
    "How long have you been a patient?",
  ];
  for (const q of cases) {
    assert.equal(
      routeActor(q, "history", { preferGaze: true, gazeActor: "nurse" }),
      "nurse",
      q,
    );
  }
});

test("(M3) genuine directives and vocatives still win over the opposite gaze lock", () => {
  const nurseCases = [
    "Ask the nurse for an ECG",
    "Can you ask the nurse to come over?",
    "ask the nurse to check the chart",
    "Nurse, did he tell you about the pain?",
    "nurse what are his vitals",
    "what are his vitals nurse",
  ];
  for (const q of nurseCases) {
    assert.equal(
      routeActor(q, "history", { preferGaze: true, gazeActor: "patient" }),
      "nurse",
      q,
    );
  }
  const patientCases = [
    "Can you tell the patient to breathe deeply?",
    "Patient, where does it hurt?",
  ];
  for (const q of patientCases) {
    assert.equal(
      routeActor(q, "history", { preferGaze: true, gazeActor: "nurse" }),
      "patient",
      q,
    );
  }
});
