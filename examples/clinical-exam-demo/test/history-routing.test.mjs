import { test } from 'node:test';
import assert from 'node:assert/strict';
import { respond } from '../responder.mjs';
import { questionScopeFor, scopeForActor, fastScopeForActor } from '../clinical-prompts.mjs';
import { routeActor } from '../llm-actor.mjs';
for (const q of ['What do you take for your blood pressure?', 'Do you take anything for your blood pressure?', 'Do you take medicine for blood pressure?', 'Is your blood pressure usually high?']) {
  test(q, () => {
    for (const options of [{}, { gazeActor: 'patient', preferGaze: true }]) assert.equal(routeActor(q, options), 'patient');
    assert.match(respond(q).text, /lisinopril/);
    assert.doesNotMatch(respond(q).text, /\d/);
    for (const scope of [questionScopeFor(q), scopeForActor('patient', q), fastScopeForActor('patient', q)]) assert.match(scope, /lisinopril/);
  });
}
for (const q of ['Do you use recreational drugs?', 'Do you use any illegal drugs?', 'Do you use street drugs?']) test(q, () => {
  assert.equal(respond(q).text, 'I do not have that information.');
  for (const scope of [questionScopeFor(q), scopeForActor('patient', q), fastScopeForActor('patient', q)]) assert.match(scope, /I do not have that information/);
});
