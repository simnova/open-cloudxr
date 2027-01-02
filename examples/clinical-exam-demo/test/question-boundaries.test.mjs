// Questions that share words with a history question but ask something else.
import { test } from "node:test";
import assert from "node:assert/strict";
import { respond } from "../responder.mjs";
import { routeActor, validateActorOutput } from "../llm-actor.mjs";
import {
  asksAggravatingFactor,
  fastScopeForActor,
  isExamConsentQuestion,
  questionScopeFor,
} from "../clinical-prompts.mjs";

test("asking to take a blood pressure still goes to the nurse, not the medication answer", () => {
  for (const q of [
    "Can I take your blood pressure?",
    "Let me take your blood pressure.",
    "Can you take his blood pressure?",
  ]) {
    assert.equal(routeActor(q, {}), "nurse", q);
    for (const answer of [respond(q).text, questionScopeFor(q), fastScopeForActor("patient", q)]) {
      assert.doesNotMatch(answer, /lisinopril/, q);
    }
  }
});

test("how the pain or breathing has changed is not a trigger question", () => {
  for (const q of [
    "Is the pain getting worse?",
    "Has it gotten worse since yesterday?",
    "Is your breathing worse?",
    "Is your breathing worse when you walk?",
    "Have you had worse pain than this?",
    "Do certain foods trigger your allergies?",
  ]) {
    assert.equal(asksAggravatingFactor(q), false, q);
  }
  assert.match(respond("Is your breathing worse when you walk?").text, /breath/);
  for (const q of ["What made it worse?", "What triggers it?", "What aggravates the pain?"]) {
    assert.equal(asksAggravatingFactor(q), true, q);
  }
});

test("asking whether an examined place hurts is not consent", () => {
  for (const q of ["Is it tender when I touch here?", "Does it hurt when I touch your chest?"]) {
    assert.equal(isExamConsentQuestion(q), false, q);
    assert.doesNotMatch(questionScopeFor(q), /Agree briefly/, q);
  }
  for (const q of ["Can I touch your chest?", "How does the cuff feel on your arm?"]) {
    assert.equal(isExamConsentQuestion(q), true, q);
    assert.equal(validateActorOutput("patient", "Sure, go ahead.", q).ok, true, q);
  }
});

test("arm, neck and shoulder symptoms still ask for the jaw, also in the plural", () => {
  for (const q of ["Any pain in your arms or shoulders?", "Do your arms tingle?", "Any weakness in your left arm?"]) {
    assert.match(questionScopeFor(q), /jaw/, q);
    assert.equal(validateActorOutput("patient", "Sure.", q).reason, "patient-radiation-omission", q);
  }
});
