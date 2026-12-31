import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeActor, replyWithFallback } from '../llm-actor.mjs';
import { fastScopeForActor } from '../clinical-prompts.mjs';
import { caseProgress } from '../case-progress.mjs';
for (const question of ['What is his oxygen?', "What's her oxygen level?", "What is the patient's oxygen?", 'oxygen reading?', "What is his O2 sat?", 'O2 saturation?', 'O2 level?', 'What are his sats?', 'SpO2?', 'What is the oxygen?']) {
  test(question, async () => {
    for (const gazeActor of [undefined, 'nurse']) assert.equal(routeActor(question, 'intro', { gazeActor }), 'nurse');
    const reply = await replyWithFallback({ actor: 'nurse', text: question });
    assert.match(reply.text, /oxygen 97 percent/);
    assert.match(fastScopeForActor('nurse', question), /97 percent/);
    assert.equal(caseProgress([{ actor: 'nurse', question, answer: 'His oxygen is 97 percent.' }]).vitalsRevealed, true);
  });
}
for (const question of ['Do you use oxygen at home?', 'Put him on oxygen', 'Is he on oxygen?', 'He sat up', 'Put the oxygen on him', 'Is his oxygen mask on?']) {
  test(question, async () => {
    assert.equal(caseProgress([{ actor: 'nurse', question, answer: 'His oxygen is 97 percent.' }]).vitalsRevealed, false);
    const reply = await replyWithFallback({ actor: 'nurse', text: question });
    assert.doesNotMatch(reply.text, /oxygen 97 percent/);
  });
}
