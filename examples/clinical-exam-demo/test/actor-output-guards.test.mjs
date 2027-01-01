// Actor output guard tests: \brash\b (not \brush\b) in the nurse uncharted
// and patient repeat checks, and MI/angina redaction through the exported
// reply path. Goes through replyWithFallback with a fake fetchImpl
// (no server/network), as in spoken-emphasis.test.mjs.
// Run: node --test test/actor-output-guards.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { replyWithFallback, validateActorOutput } from "../llm-actor.mjs";

function fakeLlm(reply) {
  const state = { calls: 0 };
  const fetchImpl = async () => {
    state.calls += 1;
    return {
      ok: true,
      headers: { get: () => "application/json" },
      body: null,
      json: async () => ({
        choices: [{ message: { content: reply } }],
        usage: { completion_tokens: 5 },
      }),
    };
  };
  return { fetchImpl, state };
}

async function ask(reply, text = "What do you think this is?") {
  const { fetchImpl, state } = fakeLlm(reply);
  const result = await replyWithFallback({
    actor: "patient",
    text,
    phase: "history",
    history: [],
    baseUrl: "http://127.0.0.1:9",
    model: "qwen3-8b",
    env: {},
    fetchImpl,
  });
  return { result, calls: state.calls };
}

test("nurse uncharted check catches rash, not rush", () => {
  assert.equal(
    validateActorOutput("nurse", "He gets a rash from one of his medicines.", "What can you tell me?").reason,
    "nurse-uncharted-fact",
  );
  assert.equal(
    validateActorOutput("nurse", "There is no rush, take your time.", "What can you tell me?").ok,
    true,
  );
});

test("patient repeat check catches a newly added rash", () => {
  const history = [
    { actor: "patient", question: "What brings you in?", answer: "I feel pressure in my chest." },
  ];
  assert.equal(
    validateActorOutput(
      "patient",
      "I feel pressure in my chest, and I get a rash.",
      "Could you repeat that?",
      history,
    ).reason,
    "patient-repeat-new-fact",
  );
  // A faithful repeat (and one mentioning "rush") still passes.
  assert.equal(
    validateActorOutput("patient", "I feel pressure in my chest.", "Could you repeat that?", history).ok,
    true,
  );
  assert.equal(
    validateActorOutput(
      "patient",
      "I feel pressure in my chest, there is no rush.",
      "Could you repeat that?",
      history,
    ).ok,
    true,
  );
});

test("penicillin rash is still accepted for an allergy question", () => {
  assert.equal(
    validateActorOutput("patient", "Penicillin gives me a rash.", "Do you have any allergies?").ok,
    true,
  );
});

test("MI, M.I. and angina are redacted through the reply path, grammatically", async () => {
  const cases = [
    ["I think I am having an MI.", "I think I am having a heart problem."],
    ["I think I am having an M.I.", "I think I am having a heart problem."],
    ["I think I am having angina.", "I think I am having a heart problem."],
    // "unstable angina" becomes one phrase, not two.
    ["I think this might be unstable angina.", "I think this might be a heart problem."],
    ["I think this might be an unstable angina.", "I think this might be a heart problem."],
  ];
  for (const [reply, expected] of cases) {
    const { result, calls } = await ask(reply);
    assert.ok(result, `expected a spoken reply for: ${reply}`);
    assert.equal(result.source, "llm", `expected llm source for: ${reply}`);
    assert.equal(result.text, expected, `reply: ${reply}`);
    assert.doesNotMatch(result.text, /\bMI\b|M\.I\.|angina/i, `diagnosis leaked: ${result.text}`);
    assert.doesNotMatch(result.text, /\b(a|an)\s+(a|an)\s+heart problem\b/i, `bad article: ${result.text}`);
    assert.equal((result.text.match(/a heart problem/g) ?? []).length, 1, `one phrase: ${result.text}`);
    assert.equal(calls, 1, `must need only one model call for: ${reply}`);
  }
});

test("MI matches only as an uppercase standalone term (Miami/mild untouched)", async () => {
  const cases = [
    ["I feel mild pressure in my chest.", "I feel mild pressure in my chest."],
    ["I feel pressure in my chest in Miami.", "I feel pressure in my chest in Miami."],
    // "mild" keeps its "mi" while a standalone uppercase MI is redacted.
    [
      "I feel mild pressure in my chest, not MI.",
      "I feel mild pressure in my chest, not a heart problem.",
    ],
  ];
  for (const [reply, expected] of cases) {
    const { result, calls } = await ask(reply);
    assert.ok(result, `expected a spoken reply for: ${reply}`);
    assert.equal(result.source, "llm", `expected llm source for: ${reply}`);
    assert.equal(result.text, expected, `reply: ${reply}`);
    assert.equal(calls, 1, `must need only one model call for: ${reply}`);
  }
});

const consentQuestions = [
  'Is it okay if I put the cuff on your arm?',
  'Can I examine your neck?',
  'Can I put a hand on your shoulder?',
  'Is it okay if I put the blood pressure cuff on your arm?',
];
for (const q of consentQuestions) {
  test(`exam consent does not disclose radiation: ${q}`, async () => {
    const { questionScopeFor, fastScopeForActor } = await import('../clinical-prompts.mjs');
    assert.equal(validateActorOutput('patient', 'Sure, go ahead.', q).ok, true);
    for (const scope of [questionScopeFor(q), fastScopeForActor('patient', q, [])]) {
      assert.doesNotMatch(scope, /jaw/i);
      assert.match(scope, /briefly/i);
    }
    const { result, calls } = await ask('Sure, go ahead.', q);
    assert.equal(result.text, 'Sure, go ahead.');
    assert.equal(calls, 1);
  });
}
for (const q of ['Does it spread to your arm?', 'Does the pain go anywhere?', 'Any pain in your shoulder?']) {
  test(`radiation still requires jaw: ${q}`, () => {
    assert.equal(validateActorOutput('patient', 'Sure, go ahead.', q).reason, 'patient-radiation-omission');
  });
}
