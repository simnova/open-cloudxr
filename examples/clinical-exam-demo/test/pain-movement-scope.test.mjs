// Pain-with-movement questions (pleuritic / positional history): when the
// learner asks whether a breath, arm movement, lean, lie-back, sit-up or
// head turn changes the pain, the patient must answer the question with
// the uncharted-history deferral — the case has no pleuritic or positional
// finding — instead of agreeing to perform the movement, stating exertion,
// or stating walking breathlessness. Plain movement instructions still
// comply. Offline only: every builder here is synchronous and pure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  FAST_SYSTEM_PROMPTS,
  GUARDRAIL,
  SYSTEM_PROMPTS,
  buildSystemPrompt,
  fastScopeForActor,
  questionScopeFor,
  scopeForActor,
} from "../clinical-prompts.mjs";

const SLOW_ENV = Object.freeze({});
const FAST_ENV = Object.freeze({ CLINIC_FAST_DIALOG: "1" });
const DEFERRED_RE = /I don.t have that information|I do not have that information/i;
const COMPLY_RE = /Comply politely|Comply briefly|I'll try that now|I'll lift it up|Sure, I'll/i;

const PAIN_MOVEMENT_QUESTIONS = [
  "Does it hurt when you take a deep breath?",
  "Does it hurt when you breathe in?",
  "Does the pain get worse when you take a deep breath?",
  "Is it worse when you lie back?",
  "Does it hurt when you raise your arm?",
  "Does it hurt when you lift your arm?",
  "Does it hurt when you lean forward?",
  "Does it hurt when you sit up?",
  "Does it hurt when you turn your head?",
  "Is the pain better when you lie back?",
  "Does breathing in make the pain worse?",
  "Does lying back make the pain worse?",
];

test("pain linked to a breath/movement/position defers as uncharted in both paths", () => {
  for (const q of PAIN_MOVEMENT_QUESTIONS) {
    const fast = fastScopeForActor("patient", q, []);
    assert.match(fast, DEFERRED_RE, `fast patient ${JSON.stringify(q)}`);
    assert.match(fast, /do not invent/i, `fast patient ${JSON.stringify(q)}`);
    assert.doesNotMatch(fast, COMPLY_RE, `fast patient ${JSON.stringify(q)}`);
    assert.doesNotMatch(fast, /walking|worse on exertion|short of breath when/i, `fast patient ${JSON.stringify(q)}`);

    const shared = questionScopeFor(q);
    assert.match(shared, DEFERRED_RE, `questionScopeFor ${JSON.stringify(q)}`);
    assert.match(shared, /do not invent/i, `questionScopeFor ${JSON.stringify(q)}`);
    assert.doesNotMatch(shared, COMPLY_RE, `questionScopeFor ${JSON.stringify(q)}`);
    assert.doesNotMatch(shared, /walking|worse on exertion|shortness of breath when walking/i, `questionScopeFor ${JSON.stringify(q)}`);

    const slow = scopeForActor("patient", q, []);
    assert.match(slow, DEFERRED_RE, `slow patient ${JSON.stringify(q)}`);
    assert.doesNotMatch(slow, COMPLY_RE, `slow patient ${JSON.stringify(q)}`);
  }
});

test("compound instruction plus pain question addresses the pain question", () => {
  const q = "Take a deep breath. Does that hurt?";
  assert.match(fastScopeForActor("patient", q, []), DEFERRED_RE);
  assert.doesNotMatch(fastScopeForActor("patient", q, []), COMPLY_RE);
  assert.match(questionScopeFor(q), DEFERRED_RE);
  assert.doesNotMatch(questionScopeFor(q), COMPLY_RE);
  assert.match(scopeForActor("patient", q, []), DEFERRED_RE);
  assert.doesNotMatch(scopeForActor("patient", q, []), COMPLY_RE);
});

test("plain movement instructions still comply in both paths", () => {
  const instructions = [
    "Take a slow deep breath for me.",
    "Can you raise your left arm?",
    "Can you lean forward a little?",
    "Lie back please.",
  ];
  for (const q of instructions) {
    assert.match(fastScopeForActor("patient", q, []), /I'll|I will/i, `fast ${JSON.stringify(q)}`);
    assert.doesNotMatch(fastScopeForActor("patient", q, []), DEFERRED_RE, `fast ${JSON.stringify(q)}`);
    assert.match(questionScopeFor(q), /Comply|I'll|I will/i, `questionScopeFor ${JSON.stringify(q)}`);
    assert.doesNotMatch(questionScopeFor(q), DEFERRED_RE, `questionScopeFor ${JSON.stringify(q)}`);
    assert.match(scopeForActor("patient", q, []), /Comply|I'll|I will/i, `slow ${JSON.stringify(q)}`);
  }
});

test("exertion, radiation, severity and shortness-of-breath questions keep their scopes", () => {
  for (const q of ["Does it hurt when you walk?", "Is it worse on the stairs?"]) {
    assert.match(fastScopeForActor("patient", q, []), /walking makes it worse/i, `fast ${JSON.stringify(q)}`);
    assert.match(questionScopeFor(q), /worse on exertion/i, `questionScopeFor ${JSON.stringify(q)}`);
    assert.doesNotMatch(fastScopeForActor("patient", q, []), DEFERRED_RE, `fast ${JSON.stringify(q)}`);
  }
  assert.match(fastScopeForActor("patient", "Does the pain radiate to your left jaw?", []), /left jaw/i);
  assert.match(questionScopeFor("Does the pain radiate to your left jaw?"), /left jaw/i);
  assert.doesNotMatch(fastScopeForActor("patient", "Does the pain go to your arm?", []), DEFERRED_RE);
  assert.match(fastScopeForActor("patient", "how bad is the pain on a scale?", []), /six out of ten/i);
  assert.match(questionScopeFor("how bad is the pain on a scale?"), /six out of ten|6 out of 10/i);
  assert.match(fastScopeForActor("patient", "do you get short of breath?", []), /short of breath when I walk/i);
  assert.match(questionScopeFor("do you get short of breath?"), /shortness of breath when walking/i);
});

test("nurse scopes for pain-with-movement questions never become first person", () => {
  for (const q of PAIN_MOVEMENT_QUESTIONS) {
    const fast = fastScopeForActor("nurse", q, []);
    assert.match(fast, /he can describe it best/i, `fast nurse ${JSON.stringify(q)}`);
    assert.doesNotMatch(fast, /first person|I've|my chest|I'll try/i, `fast nurse ${JSON.stringify(q)}`);

    const slow = scopeForActor("nurse", q, []);
    assert.match(slow, /he can describe it best/i, `slow nurse ${JSON.stringify(q)}`);
    assert.doesNotMatch(slow, COMPLY_RE, `slow nurse ${JSON.stringify(q)}`);
    assert.doesNotMatch(slow, /left jaw|six out of ten|6 out of 10|lisinopril|penicillin/i, `slow nurse ${JSON.stringify(q)}`);
  }
});

test("system prompt text stays byte-identical (cached fast prefix)", () => {
  const sha256 = (s) => createHash("sha256").update(s).digest("hex");
  assert.equal(sha256(GUARDRAIL), "135f4da30624e4dfd1cf52a220d12e9faebb6293f77d5dac05ad05c26f111104");
  assert.equal(sha256(SYSTEM_PROMPTS.patient), "a36fa28a23f19632d355a5375b1827e149f1daf84828f11b83d7252c951ef2a9");
  assert.equal(sha256(SYSTEM_PROMPTS.nurse), "1262db9b127ddfa6a08bb4005d0555c248bfe82b6ac06f894c3346e610f7c49e");
  assert.equal(sha256(FAST_SYSTEM_PROMPTS.patient), "e343cb19a7c22358b142126b62c0144cac0b4c614c188eaf7ebe647e4c52638f");
  assert.equal(sha256(FAST_SYSTEM_PROMPTS.nurse), "725a71173024b80b3c1d911f684b70dbdece169e18e6aa14f96bb778ca5b79b9");
  for (const actor of ["patient", "nurse"]) {
    for (const q of PAIN_MOVEMENT_QUESTIONS) {
      assert.equal(buildSystemPrompt(actor, q, [], FAST_ENV), FAST_SYSTEM_PROMPTS[actor]);
    }
  }
});
