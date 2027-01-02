import { test } from 'node:test';
import assert from 'node:assert/strict';
import { respond } from '../responder.mjs';
import { questionScopeFor, fastScopeForActor, asksAggravatingFactor } from '../clinical-prompts.mjs';
for (const question of ['What makes it worse?', 'Does anything make it worse?', 'Does anything bring it on?', 'Is it worse when you exert yourself?', 'Does it get worse when you walk?', 'Does walking make it worse?']) {
  test(question, () => {
    assert.equal(asksAggravatingFactor(question), true);
    assert.match(respond(question).text, /exert/i);
    assert.match(questionScopeFor(question), /[Tt]rigger/);
    assert.match(fastScopeForActor('patient', question), /[Tt]rigger/);
  });
}
for (const question of ['What makes it better?', 'Is it worse when you lie back?', 'Is it worse when you take a deep breath?', 'Do you exercise?', 'Did you walk here?']) {
  test(question, () => {
    assert.equal(asksAggravatingFactor(question), false);
    assert.match(respond(question).text, /do not have that information/i);
  });
}

import { caseProgress } from '../case-progress.mjs';
test('charts positive exertion answers and excludes denials', () => {
  for (const question of ['What makes it worse?', 'Does it get worse when you walk?']) {
    const positive = caseProgress([{ actor: 'patient', question, answer: 'The pressure gets worse when I walk.' }]);
    assert.match(JSON.stringify(positive.timeline), /exertional/);
    const negative = caseProgress([{ actor: 'patient', question, answer: "No, walking doesn't make it worse." }]);
    assert.doesNotMatch(JSON.stringify(negative.timeline), /exertional/);
  }
});
