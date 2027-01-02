import { test } from "node:test";
import assert from "node:assert/strict";
import { replyWithFallback } from "../llm-actor.mjs";
import { caseProgress } from "../case-progress.mjs";

for (const text of ["What is your blood pressure?", "What's your heart rate?", "What are your vitals?"]) {
  test(`scripted patient defers ${text}`, async () => {
    const reply = await replyWithFallback({ text, actor: "patient", phase: "history", env: {} });
    assert.match(reply.text, /nurse/i);
    assert.doesNotMatch(reply.text, /\d/);
    const progress = caseProgress([{ actor: reply.actor, question: text, answer: reply.text }]);
    assert.equal(progress.vitalsRevealed, false);
    assert.ok(!progress.timeline.some((entry) => entry.label === "Vitals"));
    const nurse = await replyWithFallback({ text, actor: "nurse", phase: "history", env: {} });
    assert.equal(nurse.text, "Blood pressure 138 over 86, heart rate 92, oxygen 97 percent, temperature 36 point 8 degrees.");
  });
}

test("scripted patient retains hypertension history", async () => {
  const reply = await replyWithFallback({ text: "Do you have high blood pressure?", actor: "patient", phase: "history", env: {} });
  assert.match(reply.text, /blood pressure/i);
  assert.doesNotMatch(reply.text, /nurse/i);
});
