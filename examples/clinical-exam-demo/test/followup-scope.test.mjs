// Bounded same-speaker follow-up grounding for repeat/clarification requests.
// Offline only. Run: node --test test/followup-scope.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildChatMessages,
  buildSystemPrompt,
  chatWithActor,
  getRepeatReplay,
  isPureRepeatRequest,
  isRepeatOrClarificationRequest,
  questionScopeFor,
  replyWithFallback,
  scopeForActor,
  scriptedReply,
  validateActorOutput,
} from "../llm-actor.mjs";
import { setReplySource } from "../server.mjs";

const PATIENT_PAIN_HIST = [
  { actor: "patient", question: "where is the pain?", answer: "I feel heavy pressure in my chest, about six out of ten." },
];
const NURSE_VITALS_HIST = [
  { actor: "nurse", question: "what are his vitals?", answer: "His blood pressure is 138 over 86, heart rate 92." },
];
const MIXED_HIST = [
  { actor: "patient", question: "where is the pain?", answer: "I feel heavy pressure in my chest." },
  { actor: "nurse", question: "what are his vitals?", answer: "His blood pressure is 138 over 86, heart rate 92." },
];

test("(F1) detector matches clear repeats, rejects topics and narrative", () => {
  for (const q of [
    "could you say that again?",
    "can you say that again please?",
    "could you repeat those numbers?",
    "please repeat that",
    "what do you mean by that?",
    "could you explain that?",
    "pardon?",
  ]) {
    assert.equal(isRepeatOrClarificationRequest(q), true, q);
  }
  for (const q of [
    "what brings you in today?",
    "does it radiate to your jaw?",
    "have you been sweating?",
    "what are his vitals?",
    "do you smoke?",
    "where is the pain, and how bad is it?",
    "what do you mean by jaw pain?",
    "what do you mean by sweating?",
    "and then?",
    "what happened next?",
    "Pardon, does it radiate?",
    "Pardon, how are you?",
    "say that again, who are you?",
    "could you say that again, who are you?",
    "say that again, how severe?",
    "",
  ]) {
    assert.equal(isRepeatOrClarificationRequest(q), false, q);
  }
  // Explicit pure repeats stay pure; bare clarifications stay on LLM scope.
  for (const q of [
    "could you say that again?",
    "could you repeat those numbers?",
    "pardon?",
  ]) {
    assert.equal(isPureRepeatRequest(q), true, q);
  }
  for (const q of [
    "what do you mean by that?",
    "could you explain that?",
    "Pardon, how are you?",
    "say that again, who are you?",
    "Pardon, does it radiate?",
  ]) {
    assert.equal(isPureRepeatRequest(q), false, q);
  }
});

test("(F2) no history asks what to repeat, never hallucinates", () => {
  const p = scopeForActor("patient", "could you say that again?", []);
  assert.match(p, /no prior answer|what.*repeat/i);
  assert.doesNotMatch(p, /restate only your most recent answer/i);
  assert.doesNotMatch(p, /chief complaint/i);
  assert.match(p, /Robert Hayes/);
  const pUndef = scopeForActor("patient", "could you say that again?");
  assert.match(pUndef, /no prior answer|what.*repeat/i);
  const n = scopeForActor("nurse", "could you repeat those numbers?", []);
  assert.match(n, /no prior answer|what.*repeat/i);
  assert.doesNotMatch(n, /restate only your most recent answer/i);
  assert.match(n, /Maria Alvarez/);
  // Bare clarification with no history also asks what to repeat.
  assert.match(
    scopeForActor("patient", "what do you mean by that?", []),
    /no prior answer|what.*repeat/i,
  );
  // Empty/whitespace answers do not count as usable history.
  const empty = scopeForActor("patient", "could you say that again?", [
    { actor: "patient", question: "hi?", answer: "   " },
  ]);
  assert.doesNotMatch(empty, /restate only your most recent answer/i);
  assert.match(empty, /no prior answer|what.*repeat/i);
  // Prompt carries the no-history scope without usable history.
  const msgs = buildChatMessages("patient", "could you say that again?", []);
  assert.doesNotMatch(msgs[0].content, /restate only your most recent answer/i);
  assert.match(msgs[0].content, /no prior answer|what.*repeat/i);
  // Scripted no-history asks what to repeat with no clinical detail.
  const sP = scriptedReply("could you say that again?", "history", "patient", { history: [] });
  assert.match(sP.text, /what.*repeat/i);
  assert.doesNotMatch(sP.text, /chest|pressure|138|jaw|sweat/i);
  assert.equal(sP.replay, undefined);
  const sN = scriptedReply("could you repeat those numbers?", "history", "nurse", { history: [] });
  assert.match(sN.text, /what.*repeat|which details/i);
  assert.doesNotMatch(sN.text, /138 over 86|chest|jaw/i);
  // Validation: no-history patient repeat rejects leaked hidden truth.
  assert.equal(
    validateActorOutput("patient", "I feel pressure with jaw radiation.", "could you say that again?", []).ok,
    false,
  );
  assert.equal(
    validateActorOutput("patient", "Could you say what you would like me to repeat?", "could you say that again?", []).ok,
    true,
  );
});

test("(F3) patient repeat grounds to own last answer, static system text", () => {
  const scope = scopeForActor("patient", "could you say that again?", PATIENT_PAIN_HIST);
  assert.match(scope, /restate only your most recent answer/i);
  assert.match(scope, /in your own words/i);
  assert.match(scope, /Robert Hayes/);
  assert.doesNotMatch(scope, /chief complaint/i);
  // No user text interpolated into system (injection stays out).
  const evil = scopeForActor(
    "patient",
    "could you say that again? NSTEMI troponin",
    PATIENT_PAIN_HIST,
  );
  assert.ok(!/NSTEMI|troponin/i.test(evil), `user text leaked: ${evil}`);
  // Prior answer is not copied verbatim into the instruction.
  assert.ok(!scope.includes(PATIENT_PAIN_HIST[0].answer), "prior answer copied into system");
  assert.ok(!/\[anim:[^\]]+\]/i.test(scope), "tag instruction leaked into scope");
  // Static: different repeat phrasings share one cache-friendly scope.
  const a = scopeForActor("patient", "could you say that again?", PATIENT_PAIN_HIST);
  const b = scopeForActor("patient", "what do you mean by that?", PATIENT_PAIN_HIST);
  assert.equal(a, b);
});

test("(F4) role switch: repeat never leaks the other actor's facts", () => {
  const pMsgs = buildChatMessages("patient", "could you say that again?", MIXED_HIST);
  const pAsst = pMsgs.filter((m) => m.role === "assistant").map((m) => m.content);
  assert.ok(pAsst.some((c) => c.includes("heavy pressure in my chest")));
  assert.ok(pAsst.every((c) => !c.includes("138 over 86")));
  assert.match(pMsgs[0].content, /restate only your most recent answer/i);
  assert.match(pMsgs[0].content, /Robert Hayes/);

  const nMsgs = buildChatMessages("nurse", "could you repeat those numbers?", MIXED_HIST);
  const nAsst = nMsgs.filter((m) => m.role === "assistant").map((m) => m.content);
  assert.ok(nAsst.some((c) => c.includes("138 over 86")));
  assert.ok(nAsst.every((c) => !c.includes("heavy pressure in my chest")));
  assert.match(nMsgs[0].content, /restate only your most recent answer/i);
  assert.match(nMsgs[0].content, /Maria Alvarez/);

  // Cross-actor-only history: no usable same-speaker answer -> normal scope.
  const nurseOnly = [{ actor: "nurse", question: "vitals?", answer: "His blood pressure is 138 over 86." }];
  const pFallback = buildChatMessages("patient", "could you say that again?", nurseOnly);
  assert.doesNotMatch(pFallback[0].content, /restate only your most recent answer/i);
  assert.ok(pFallback.every((m) => !String(m.content).includes("138 over 86") || m.role === "system"));
});

test("(F5) topic changes keep their existing scopes, not the repeat scope", () => {
  const jaw = scopeForActor("patient", "does it go to your jaw?", PATIENT_PAIN_HIST);
  assert.doesNotMatch(jaw, /restate only your most recent answer/i);
  assert.match(jaw, /jaw|radiation/i);
  const sweat = scopeForActor("patient", "have you been sweating?", PATIENT_PAIN_HIST);
  assert.doesNotMatch(sweat, /restate only your most recent answer/i);
  const vitals = scopeForActor("nurse", "What are the latest vitals and pulse?", NURSE_VITALS_HIST);
  assert.doesNotMatch(vitals, /restate only your most recent answer/i);
  assert.match(vitals, /138 over 86/);
  // Clarification naming a topic is a topic change.
  const jawClarify = scopeForActor("patient", "what do you mean by jaw pain?", PATIENT_PAIN_HIST);
  assert.doesNotMatch(jawClarify, /restate only your most recent answer/i);
});

test("(F6) repeated nurse vitals stay grounded and valid", () => {
  const scope = scopeForActor("nurse", "could you repeat those numbers?", NURSE_VITALS_HIST);
  assert.match(scope, /restate only your most recent answer/i);
  assert.match(scope, /third person/i);
  const msgs = buildChatMessages("nurse", "could you repeat those numbers?", NURSE_VITALS_HIST);
  assert.ok(msgs.some((m) => m.role === "assistant" && m.content.includes("138 over 86")));
  // A faithful vitals restatement passes validation on a repeat turn.
  assert.equal(
    validateActorOutput(
      "nurse",
      "His blood pressure is 138 over 86, heart rate 92.",
      "could you repeat those numbers?",
    ).ok,
    true,
  );
  // Wrong numbers still fail even on a repeat turn.
  assert.equal(
    validateActorOutput(
      "nurse",
      "His blood pressure is 120 over 80, heart rate 92.",
      "could you repeat those numbers?",
    ).ok,
    false,
  );
});

test("(F7) non-followup scopes and validation are unchanged", () => {
  assert.match(questionScopeFor("what brings you in?"), /chief complaint/i);
  assert.match(scopeForActor("patient", "does it radiate to your jaw?"), /radiation|jaw/i);
  assert.match(scopeForActor("patient", "Do you smoke?"), /do not invent yes or no/i);
  assert.equal(
    validateActorOutput("patient", "Pressure 6 of 10 radiating to my jaw.", "what brings you in today?").ok,
    false,
  );
  assert.equal(
    validateActorOutput("patient", "I feel pressure in my chest that started yesterday afternoon.", "what brings you in today?").ok,
    true,
  );
  // buildSystemPrompt stays backward compatible (2-arg) and forwards history (3-arg).
  assert.match(buildSystemPrompt("patient", "what brings you in?"), /chief complaint/i);
  assert.match(
    buildSystemPrompt("patient", "could you say that again?", PATIENT_PAIN_HIST),
    /restate only your most recent answer/i,
  );
  assert.doesNotMatch(buildSystemPrompt("patient", "could you say that again?"), /restate only/i);
});

test("(F8) pure repeats replay the exact last answer through the answer function", async () => {
  // Deterministic exact replay: no new model invention on pure repeats.
  assert.equal(
    getRepeatReplay("nurse", "could you repeat those numbers?", NURSE_VITALS_HIST),
    NURSE_VITALS_HIST[0].answer,
  );
  assert.equal(
    getRepeatReplay("patient", "could you say that again?", PATIENT_PAIN_HIST),
    PATIENT_PAIN_HIST[0].answer,
  );
  // Mixed asks are not pure repeats: no replay.
  assert.equal(getRepeatReplay("patient", "Pardon, does it radiate?", PATIENT_PAIN_HIST), "");
  assert.equal(getRepeatReplay("nurse", "could you repeat your blood pressure?", NURSE_VITALS_HIST), "");
  // Bare clarifications use the LLM follow-up scope, never verbatim replay.
  assert.equal(getRepeatReplay("patient", "what do you mean by that?", PATIENT_PAIN_HIST), "");
  assert.equal(getRepeatReplay("patient", "could you explain that?", PATIENT_PAIN_HIST), "");
  assert.equal(getRepeatReplay("nurse", "what do you mean by that?", NURSE_VITALS_HIST), "");
  // Mixed social/identity extras are not pure repeats: no replay.
  assert.equal(getRepeatReplay("patient", "Pardon, how are you?", PATIENT_PAIN_HIST), "");
  assert.equal(getRepeatReplay("patient", "say that again, who are you?", PATIENT_PAIN_HIST), "");
  // Scripted (offline) path replays verbatim with the same actor.
  const sNurse = scriptedReply("could you repeat those numbers?", "history", "nurse", {
    history: NURSE_VITALS_HIST,
  });
  assert.equal(sNurse.actor, "nurse");
  assert.equal(sNurse.text, NURSE_VITALS_HIST[0].answer);
  assert.equal(sNurse.replay, true);
  const sPatient = scriptedReply("could you say that again?", "history", "patient", {
    history: PATIENT_PAIN_HIST,
  });
  assert.equal(sPatient.text, PATIENT_PAIN_HIST[0].answer);
  assert.equal(sPatient.replay, true);
  // Offline replyWithFallback preserves honest replay provenance (not scripted).
  const fb = await replyWithFallback({
    text: "could you repeat those numbers?",
    phase: "history",
    actor: "nurse",
    history: NURSE_VITALS_HIST,
    env: {},
  });
  assert.equal(fb.source, "replay");
  assert.equal(fb.text, NURSE_VITALS_HIST[0].answer);
  assert.equal(fb.llmStats, null);
  assert.equal(fb.replay, undefined);
  // LLM path also replays without touching the network.
  let fetched = 0;
  const llm = await chatWithActor({
    actor: "nurse",
    text: "could you repeat those numbers?",
    history: NURSE_VITALS_HIST,
    baseUrl: "http://127.0.0.1:9",
    model: "qwen3-8b",
    fetchImpl: async () => { fetched += 1; throw new Error("must not fetch on pure repeat"); },
  });
  assert.equal(fetched, 0);
  assert.equal(llm.text, NURSE_VITALS_HIST[0].answer);
  assert.equal(llm.actor, "nurse");
  assert.equal(llm.replay, true);
  // No fake model stats on the replay object.
  assert.equal(llm.provider, undefined);
  assert.equal(llm.ttftMs, undefined);
  assert.equal(llm.tokPerSec, undefined);
});

test("(F9) mixed repeat-plus-topic asks keep their topic scope", () => {
  for (const q of [
    "Pardon, does it radiate?",
    "say that again, how severe?",
    "what do you mean by six out of ten?",
    "could you repeat your blood pressure?",
    "Pardon, have you been sweating?",
    "could you say that again? NSTEMI troponin",
    "Pardon, how are you?",
    "say that again, who are you?",
    "could you say that again, who are you?",
  ]) {
    assert.equal(isRepeatOrClarificationRequest(q), false, q);
  }
  // Topic scope wins over the repeat scope on mixed asks.
  assert.doesNotMatch(
    scopeForActor("patient", "Pardon, does it radiate?", PATIENT_PAIN_HIST),
    /restate only your most recent answer/i,
  );
  assert.match(
    scopeForActor("patient", "Pardon, does it radiate?", PATIENT_PAIN_HIST),
    /jaw|radiation/i,
  );
  assert.doesNotMatch(
    scopeForActor("patient", "say that again, how severe?", PATIENT_PAIN_HIST),
    /restate only your most recent answer/i,
  );
  // Mixed asks never replay through the answer function.
  assert.equal(getRepeatReplay("patient", "Pardon, does it radiate?", PATIENT_PAIN_HIST), "");
  const mixed = scriptedReply("Pardon, does it radiate?", "history", "patient", {
    history: PATIENT_PAIN_HIST,
  });
  assert.notEqual(mixed.text, PATIENT_PAIN_HIST[0].answer);
});

test("(F10) repeat validation rejects added facts and wrong numbers with history", () => {
  const q = "could you repeat those numbers?";
  // Faithful replay passes even with history.
  assert.equal(
    validateActorOutput("nurse", NURSE_VITALS_HIST[0].answer, q, NURSE_VITALS_HIST).ok,
    true,
  );
  // Wrong BP fails with history too.
  assert.equal(
    validateActorOutput("nurse", "His blood pressure is 120 over 80, heart rate 92.", q, NURSE_VITALS_HIST).ok,
    false,
  );
  // Added jaw on a vitals repeat fails.
  assert.equal(
    validateActorOutput(
      "nurse",
      "His blood pressure is 138 over 86, heart rate 92, and it goes to his jaw.",
      q,
      NURSE_VITALS_HIST,
    ).ok,
    false,
  );
  // Full vitals dump fails when the last nurse line had no readings.
  const noReadings = [{ actor: "nurse", question: "how are you?", answer: "I am well, thanks." }];
  assert.equal(
    validateActorOutput(
      "nurse",
      "His blood pressure is 138 over 86, heart rate 92.",
      q,
      noReadings,
    ).ok,
    false,
  );
  // Patient repeat: faithful passes, added jaw fails.
  const pq = "could you say that again?";
  assert.equal(validateActorOutput("patient", PATIENT_PAIN_HIST[0].answer, pq, PATIENT_PAIN_HIST).ok, true);
  assert.equal(
    validateActorOutput(
      "patient",
      "I feel heavy pressure in my chest, about six out of ten, and it goes to my jaw.",
      pq,
      [{ actor: "patient", question: "where is the pain?", answer: "I feel heavy pressure in my chest." }],
    ).ok,
    false,
  );
});

test("(F11) replay provenance is honest when LLM is configured, ordinary paths unchanged", async () => {
  const llmEnv = {
    OPENCLINXR_LOCAL_LLAMA_BASE_URL: "http://127.0.0.1:9",
    OPENCLINXR_LOCAL_LLAMA_MODEL: "qwen3-8b",
  };
  // LLM-configured repeat: honest 'replay' source, null stats, no fetch.
  let fetched = 0;
  const noFetch = async () => { fetched += 1; throw new Error("must not fetch on pure repeat"); };
  const fbLlm = await replyWithFallback({
    text: "could you say that again?",
    phase: "history",
    actor: "patient",
    history: PATIENT_PAIN_HIST,
    env: llmEnv,
    fetchImpl: noFetch,
  });
  assert.equal(fbLlm.source, "replay");
  assert.equal(fbLlm.text, PATIENT_PAIN_HIST[0].answer);
  assert.equal(fbLlm.llmStats, null);
  assert.equal(fetched, 0);
  // Ordinary non-repeat offline stays scripted (no replay marker).
  const fbOrd = await replyWithFallback({
    text: "what brings you in?",
    phase: "history",
    actor: "patient",
    history: [],
    env: {},
  });
  assert.equal(fbOrd.source, "scripted");
  assert.equal(fbOrd.llmStats, null);
  // Ordinary live LLM (mocked fetch) still sources 'llm' with real stats.
  let liveFetched = 0;
  const liveFetch = async () => {
    liveFetched += 1;
    return {
      ok: true,
      headers: { get: () => "application/json" },
      json: async () => ({
        choices: [{ message: { content: "I feel heavy pressure in my chest." } }],
        usage: { completion_tokens: 5 },
      }),
    };
  };
  const fbLive = await replyWithFallback({
    text: "where is the pain?",
    phase: "history",
    actor: "patient",
    history: [],
    env: llmEnv,
    fetchImpl: liveFetch,
  });
  assert.equal(fbLive.source, "llm");
  assert.equal(liveFetched, 1);
  assert.ok(fbLive.llmStats && typeof fbLive.llmStats.ttftMs === "number");
  // Server accepts the honest 'replay' origin and still rejects unknowns.
  const holder = { replySource: "", state: {} };
  assert.equal(setReplySource(holder, "replay"), "replay");
  assert.equal(holder.state.replySource, "replay");
  assert.equal(setReplySource(holder, "bogus"), "");
});
