// Spoken-emphasis tests: Markdown emphasis (*x* / **x**) in a model reply
// must keep its words (markers stripped, never spoken), while real asterisk
// stage directions (*nods*, **points to chest**, ...) are still dropped.
// Goes through chatWithActor with a fake fetchImpl (no server/network).
// Run: node --test test/spoken-emphasis.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { chatWithActor } from "../llm-actor.mjs";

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

async function ask({ actor, text, reply }) {
  const { fetchImpl, state } = fakeLlm(reply);
  const result = await chatWithActor({
    actor,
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

test("emphasis keeps negated word: '*not* gone' is not inverted to 'gone'", async () => {
  const { result, calls } = await ask({
    actor: "patient",
    text: "Is the pressure gone?",
    reply: "It is *not* gone, I still feel pressure in my chest.",
  });
  assert.ok(result, "expected a spoken reply, got null");
  assert.equal(result.text, "It is not gone, I still feel pressure in my chest.");
  assert.ok(!result.text.includes("*"), `asterisk spoken: ${result.text}`);
  assert.equal(calls, 1, "must need only one model call");
});

test("emphasis keeps words: '**left jaw**' satisfies radiation grounding in one call", async () => {
  const { result, calls } = await ask({
    actor: "patient",
    text: "Where does it spread?",
    reply: "It goes to my **left jaw**.",
  });
  assert.ok(result, "expected a spoken reply, got null");
  assert.equal(result.text, "It goes to my left jaw.");
  assert.ok(!result.text.includes("*"), `asterisk spoken: ${result.text}`);
  assert.equal(calls, 1, "must need only one model call");
});

test("emphasis keeps vitals labels: nurse '**Blood pressure** ... **heart rate** ...' in one call", async () => {
  const { result, calls } = await ask({
    actor: "nurse",
    text: "What are the latest vitals?",
    reply: "**Blood pressure** 138/86, **heart rate** 92, oxygen 97%, temperature 36.8 C.",
  });
  assert.ok(result, "expected a spoken reply, got null");
  assert.equal(
    result.text,
    "Blood pressure 138 over 86, heart rate 92, oxygen 97 percent, temperature 36 point 8 degrees.",
  );
  assert.ok(!result.text.includes("*"), `asterisk spoken: ${result.text}`);
  assert.equal(calls, 1, "must need only one model call");
});

test("negations inside emphasis are always kept (not / no / never)", async () => {
  const cases = [
    {
      actor: "patient",
      text: "Is the pressure gone?",
      reply: "It is *not* gone, I still feel pressure in my chest.",
      mustKeep: /\bnot\b/,
    },
    {
      actor: "patient",
      text: "Is the pressure gone?",
      reply: "It is **never** gone, I still feel pressure in my chest.",
      mustKeep: /\bnever\b/,
    },
    {
      actor: "patient",
      text: "what brings you in?",
      reply: "I feel pressure in my chest and **no** relief since yesterday afternoon.",
      mustKeep: /\bno\b/,
    },
  ];
  for (const c of cases) {
    const { result, calls } = await ask(c);
    assert.ok(result, `expected a spoken reply for: ${c.reply}`);
    assert.match(result.text, c.mustKeep, `negation dropped from: ${result.text}`);
    assert.ok(!result.text.includes("*"), `asterisk spoken: ${result.text}`);
    assert.equal(calls, 1, `must need only one model call for: ${c.reply}`);
  }
});

test("real stage directions are still not spoken (*nods*, **points to chest**, *sighs heavily*, *winces*)", async () => {
  const cases = [
    "*nods* I still feel pressure in my chest since yesterday afternoon.",
    "**points to chest** I still feel pressure in my chest since yesterday afternoon.",
    "*sighs heavily* I still feel pressure in my chest since yesterday afternoon.",
    "I still feel pressure in my chest since yesterday afternoon. *winces*",
  ];
  const spoken = "I still feel pressure in my chest since yesterday afternoon.";
  for (const reply of cases) {
    const { result, calls } = await ask({
      actor: "patient",
      text: "what brings you in?",
      reply,
    });
    assert.ok(result, `expected a spoken reply for: ${reply}`);
    assert.equal(result.text, spoken);
    assert.ok(!result.text.includes("*"), `asterisk spoken: ${result.text}`);
    assert.ok(!/\b(nods|points|sighs|winces)\b/i.test(result.text), `stage direction spoken: ${result.text}`);
    assert.equal(calls, 1, `must need only one model call for: ${reply}`);
  }
});

test("bracket tags and (parentheses) stage directions still behave as before", async () => {
  const { result, calls } = await ask({
    actor: "patient",
    text: "what brings you in?",
    reply: "(sighs) I still feel pressure in my chest since yesterday afternoon. [nod] [anim:wave]",
  });
  assert.ok(result, "expected a spoken reply, got null");
  assert.equal(result.text, "I still feel pressure in my chest since yesterday afternoon.");
  assert.equal(result.anim, "wave");
  assert.ok(!result.text.includes("["), `bracket spoken: ${result.text}`);
  assert.equal(calls, 1);
});

test("diagnosis word inside emphasis is still redacted (**NSTEMI**)", async () => {
  const { result, calls } = await ask({
    actor: "patient",
    text: "what brings you in?",
    reply: "I still feel pressure in my chest since yesterday afternoon, not **NSTEMI**.",
  });
  assert.ok(result, "expected a spoken reply, got null");
  assert.ok(!result.text.includes("NSTEMI"), `diagnosis leaked: ${result.text}`);
  assert.ok(!result.text.includes("*"), `asterisk spoken: ${result.text}`);
  assert.match(result.text, /\ba heart problem\b/);
  assert.equal(calls, 1, "must need only one model call");
});

test("symptom words that double as action verbs are spoken when the sentence needs them", async () => {
  for (const [reply, expected] of [
    ["It is a *pressing* pain in my chest.", "It is a pressing pain in my chest."],
    ["I keep *coughing* at night.", "I keep coughing at night."],
    ["*Swallowing* hurts a little.", "Swallowing hurts a little."],
    ["It *presses* on my chest.", "It presses on my chest."],
    ["I get **shaking** chills with the chest pressure.", "I get shaking chills with the chest pressure."],
  ]) {
    const { result } = await ask({ actor: "patient", text: "How does it feel?", reply });
    assert.ok(result, `expected a spoken reply for: ${reply}`);
    assert.equal(result.text, expected);
  }
});

test("action spans are still dropped wherever they appear", async () => {
  const spoken = "I still feel pressure in my chest since yesterday afternoon.";
  for (const reply of [
    "*coughing* I still feel pressure in my chest since yesterday afternoon.",
    "I still feel pressure in my chest since yesterday afternoon. *clutching chest*",
    "I still feel pressure in my chest *touches chest* since yesterday afternoon.",
    "I still feel pressure in my chest *clutching his chest* since yesterday afternoon.",
  ]) {
    const { result } = await ask({ actor: "patient", text: "what brings you in?", reply });
    assert.ok(result, `expected a spoken reply for: ${reply}`);
    assert.equal(result.text, spoken);
  }
});
