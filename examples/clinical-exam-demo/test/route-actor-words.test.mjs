// Regression tests for routeActor word-boundary routing: nurse-topic
// terms embedded inside unrelated English words ("disorders", "border",
// "impulse", "revitalized", "chartreuse") are patient history, not nurse
// topics. Offline only.
// Run: node --test test/route-actor-words.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { routeActor } from "../llm-actor.mjs";

test("(W1) 'disorders'/'border' history questions route to the patient", () => {
  const questions = [
    "Do you have any bleeding disorders?",
    "Any heart disorders in your family?",
    "Did the pain border on unbearable?",
    "Does he have a disordered sleep pattern?",
    "What were the results of the bleeding disorders panel?",
  ];
  for (const q of questions) {
    assert.equal(routeActor(q), "patient", q);
    assert.equal(routeActor(q, "history"), "patient", q);
    assert.equal(routeActor(q, "history", {}), "patient", q);
  }
  // The bleeding-disorders question also reaches the patient via the
  // gaze/last-actor fallbacks when no gaze lock (preferGaze) is active.
  const q = "Do you have any bleeding disorders?";
  assert.equal(routeActor(q, "history", { lastActor: "patient" }), "patient");
  assert.equal(routeActor(q, "history", { gazeActor: "patient" }), "patient");
  assert.equal(routeActor(q, "history", { gazeActor: "patient", preferGaze: false }), "patient");
});

test("(W2) genuine order/vitals/lab questions still route to the nurse", () => {
  assert.equal(routeActor("Any orders for him?", "history"), "nurse");
  assert.equal(routeActor("What is ordered?", "history"), "nurse");
  assert.equal(routeActor("What were the lab results?", "history"), "nurse");
  assert.equal(routeActor("What are his vitals?", "history"), "nurse");
  assert.equal(routeActor("What are his vital signs?", "history"), "nurse");
  // Clinical-topic terms checked for the same substring problem keep
  // their genuine nurse forms: pulse (incl. pulses/pulselessness) and
  // chart/charted/charting.
  assert.equal(routeActor("What is his pulse?", "history"), "nurse");
  assert.equal(routeActor("What is on his chart?", "history"), "nurse");
  assert.equal(routeActor("What is charted about his pain?", "history"), "nurse");
  assert.equal(routeActor("Is anyone charting today?", "history"), "nurse");
});

test("(W3) other embedded nurse terms route to the patient", () => {
  // pulse inside impulse; vital inside revitalized/vitality; chart
  // inside charter/chartreuse/flowchart.
  const questions = [
    "Do you have trouble with impulse control?",
    "Do you feel revitalized after resting?",
    "Has your vitality changed lately?",
    "Did you sign the charter form?",
    "Is the sputum chartreuse?",
    "Did you finish the flowchart for discharge?",
  ];
  for (const q of questions) {
    assert.equal(routeActor(q, "history"), "patient", q);
  }
});

test("(W4) routing priority is unchanged: addressee and gaze lock still win", () => {
  // Explicit addressee beats the patient topic.
  assert.equal(routeActor("Nurse, does he have any bleeding disorders?", "history"), "nurse");
  // A preferGaze speech-target lock still beats the clinical topic.
  assert.equal(
    routeActor("Do you have any bleeding disorders?", "history", { gazeActor: "nurse", preferGaze: true }),
    "nurse",
  );
  // Clinical topic still beats a non-locked gaze for genuine nurse topics.
  assert.equal(routeActor("What are his vitals?", "history", { gazeActor: "patient" }), "nurse");
});
