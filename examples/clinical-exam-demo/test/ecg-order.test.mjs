import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scriptedReply, validateActorOutput } from '../llm-actor.mjs';
import { scopeForActor, fastScopeForActor } from '../clinical-prompts.mjs';
import { caseProgress } from '../case-progress.mjs';
for (const question of ['Nurse, let us order an ECG', 'Nurse, please order an ECG now.', 'Can we get an ECG please?']) {
  test(question, () => {
    const reply = scriptedReply(question, 'history', 'nurse');
    assert.equal(reply.text, "I'll arrange the E C G now.");
    assert.equal(validateActorOutput('nurse', reply.text, question).ok, true);
    assert.equal(caseProgress([{ actor: 'nurse', question, answer: reply.text }]).ecgRequested, true);
    for (const scope of [scopeForActor, fastScopeForActor]) assert.match(scope('nurse', question, []), /Agree to arrange/);
  });
}
for (const question of ['Is the ECG back?', 'What did the ECG show?', 'Did you order an ECG?', "We don't need an ECG"]) {
  test(question, () => assert.match(scriptedReply(question, 'history', 'nurse').text, /No E C G result/));
}

import { createExamHolder, applyUtterance, applyAdvance, setClientGaze } from '../server.mjs';
test('ECG orders register through the encounter with and without nurse gaze', async () => {
  for (const gaze of ['', 'nurse']) for (const question of ['Nurse, let us order an ECG', 'Nurse, please order an ECG now.', 'Can we get an ECG please?']) {
    const holder = createExamHolder();
    applyAdvance(holder); applyAdvance(holder);
    if (gaze) setClientGaze(holder, 'ecg-test', { gazeActor: gaze, immersive: true });
    await applyUtterance(holder, 'examinee', question, { thinkingDelayMs: 0 });
    assert.equal(holder.state.ecgRequested, true);
  }
});
