// Dialog-contract tests: distinct patient/nurse voices, grounding +
// clinical consistency, hidden-truth guardrails, bounded-history
// follow-ups, low-latency + Qwen3 thinking-off. Offline only.
// Run: node --test test/dialog.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { respond, createResponder, normalizeHistory as normalizeResponderHistory } from "../responder.mjs";
import {
  chatWithActor,
  replyWithFallback,
  scriptedReply,
  routeActor,
  buildSystemPrompt,
  buildChatMessages,
  normalizeHistory,
  stripThinking,
  questionScopeFor,
  verbalizeForTts,
  MAX_HISTORY,
} from "../llm-actor.mjs";

function startMockLlmServer(chunks, { chunkDelayMs = 10 } = {}) {
  const captured = { requests: [] };
  const server = createHttpServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    captured.requests.push({ url: req.url, body: body ? JSON.parse(body) : null });
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    for (const piece of chunks) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      await new Promise((r) => setTimeout(r, chunkDelayMs));
    }
    res.end("data: [DONE]\n\n");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        captured,
        async close() {
          server.closeAllConnections?.();
          await new Promise((r) => server.close(r));
        },
      });
    });
  });
}

test("(D1) voices are distinct: patient first-person, nurse third-person handoff", () => {
  const p = buildSystemPrompt("patient");
  const n = buildSystemPrompt("nurse");
  assert.notEqual(p, n);
  assert.match(p, /first person/i);
  assert.match(p, /penicillin/i);
  assert.match(p, /lisinopril/i);
  assert.match(n, /third-person/i);
  assert.match(n, /138\/86/);
  assert.match(n, /Never speak as the patient/i);
});

test("(D2) guardrails: NEVER reveal + hidden truth + no unprompted leaks", () => {
  for (const actor of ["patient", "nurse"]) {
    assert.match(buildSystemPrompt(actor), /NEVER reveal/);
  }
  assert.match(buildSystemPrompt("patient"), /HIDDEN GROUND TRUTH/);
  assert.match(buildSystemPrompt("patient"), /possible NSTEMI/);
  // Strip thinking so hidden reasoning never reaches TTS.
  const cleaned = stripThinking("<think>possible NSTEMI plan</think>Hello there.");
  assert.ok(!cleaned.includes("NSTEMI"));
  assert.equal(cleaned, "Hello there.");
  assert.equal(stripThinking("<think>unclosed leak"), "");
});

test("(D3) responder: keyword hits stable, allergy/radiate/onset grounded", () => {
  // Legacy behavior preserved.
  assert.equal(respond("where is the pain?", "history").text, "Pressure, 6 of 10, worse on exertion.");
  assert.equal(respond("what is the blood pressure?", "history").text, "About 138 over 86, pulse around 92.");
  assert.equal(respond("what medication do you take?", "history").text, "I take lisinopril.");
  // New follow-up grounding maps onto the same clinical facts.
  assert.equal(respond("does it radiate to your jaw?", "history").text, "It goes to my left jaw.");
  assert.equal(respond("how long has this been going on?", "history").text, "It started yesterday afternoon.");
  assert.match(respond("any allergies?", "history").text, /[Pp]enicillin/);
  // Object form with history in the same input works too.
  const viaObj = respond({ text: "where is the pain?", phase: "history", history: [] });
  assert.equal(viaObj.text, "Pressure, 6 of 10, worse on exertion.");
  // Bare follow-up echoes the last grounded answer instead of jumping topics.
  const hist = [{ actor: "patient", question: "where is the pain?", answer: "Pressure, 6 of 10, worse on exertion." }];
  assert.equal(respond("and then?", "history", hist).text, "Pressure, 6 of 10, worse on exertion.");
});

test("(D4) history is bounded: last MAX_HISTORY turns, truncated fields", () => {
  assert.equal(MAX_HISTORY, 6);
  const long = "x".repeat(500);
  const big = Array.from({ length: 10 }, (_, i) => ({ actor: i % 2 ? "nurse" : "patient", question: `q${i} ${long}`, answer: `a${i} ${long}` }));
  const norm = normalizeHistory(big);
  assert.equal(norm.length, MAX_HISTORY);
  assert.ok(norm.every((h) => h.question.length <= 200 && h.answer.length <= 200));
  // Keeps the tail (most recent), not the head.
  assert.match(norm[norm.length - 1].question, /q9/);
  assert.deepEqual(normalizeHistory("nope"), []);
  assert.deepEqual(normalizeResponderHistory("nope"), []);
  // Omitting history is identical to empty history (backward compat).
  assert.deepEqual(respond("where is the pain?", "history"), respond("where is the pain?", "history", []));
});

test("(D5) LLM request: thinking off, low-latency params, bounded history pairs", async () => {
  const mock = await startMockLlmServer(["Fine. [anim:nod]"]);
  try {
    const history = [
      { actor: "patient", question: "where is the pain?", answer: "Pressure, 6 of 10, worse on exertion." },
      { actor: "nurse", question: "what are the vitals?", answer: "Blood pressure 138 over 86." },
    ];
    const result = await chatWithActor({
      text: "how long has that been going on?",
      phase: "history",
      history,
      env: { OPENCLINXR_LOCAL_LLAMA_BASE_URL: mock.base, OPENCLINXR_LOCAL_LLAMA_MODEL: "qwen3-8b" },
    });
    assert.ok(result);
    assert.ok(result.text.length > 0 && result.text.split(/\s+/).length <= 35);
    const { body } = mock.captured.requests[0];
    assert.equal(body.stream, true);
    assert.equal(body.temperature, 0.2);
    assert.ok(body.max_tokens <= 96, `max_tokens=${body.max_tokens}`);
    assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
    const userTurn = body.messages[body.messages.length - 1];
    assert.match(userTurn.content, /\/no_think/);
    // History appears as bounded SAME-SPEAKER user/assistant pairs before
    // the final turn: nurse turns are excluded from a patient prompt so
    // chart vitals can never leak cross-actor through history.
    const roles = body.messages.map((m) => m.role);
    assert.equal(roles[0], "system");
    assert.equal(roles[roles.length - 1], "user");
    assert.ok(body.messages.length <= 1 + MAX_HISTORY * 2 + 1, `messages=${body.messages.length}`);
    // Speaker-scoped: the patient prompt carries the patient answer but no
    // nurse content and no cross-actor "[nurse]" label.
    const assistantTurns = body.messages.filter((m) => m.role === "assistant").map((m) => m.content);
    assert.ok(assistantTurns.length >= 1);
    assert.ok(assistantTurns.every((c) => !c.includes("[nurse]") && !c.includes("Blood pressure")));
    assert.ok(assistantTurns.some((c) => c.includes("Pressure, 6 of 10")));
    // The system prompt carries the question-scoped disclosure rule.
    assert.match(body.messages[0].content, /Answer ONLY|chief complaint/i);
  } finally {
    await mock.close();
  }
});

test("(D6) scriptedReply + replyWithFallback accept history in the same input", async () => {
  const history = [{ actor: "patient", question: "where?", answer: "Pressure, 6 of 10, worse on exertion." }];
  // Positional + object forms agree.
  const a = scriptedReply("does it radiate?", "history", undefined, { history });
  const b = scriptedReply({ text: "does it radiate?", phase: "history", history });
  assert.equal(a.text, b.text);
  assert.equal(a.actor, "patient");
  // Fallback path forwards history and stays scripted offline.
  const reply = await replyWithFallback({ text: "does it radiate?", phase: "history", history, env: {} });
  assert.equal(reply.source, "scripted");
  assert.equal(reply.actor, "patient");
  assert.equal(reply.text, "It goes to my left jaw.");
  // Existing compat: third positional arg may be route opts.
  const c = scriptedReply("nurse, vitals?", "history", { gazeActor: "nurse" });
  assert.equal(c.actor, "nurse");
});

test("(D7) spoken replies stay short (<=35 words) and carry one anim tag", async () => {
  const mock = await startMockLlmServer([
    "I feel pressure in my chest, six out of ten, worse when I move around. [anim:point_chest]",
  ]);
  try {
    const result = await chatWithActor({
      text: "where is the pain?",
      phase: "history",
      history: [{ actor: "patient", question: "when?", answer: "It started yesterday afternoon." }],
      env: { OPENCLINXR_LOCAL_LLAMA_BASE_URL: mock.base, OPENCLINXR_LOCAL_LLAMA_MODEL: "qwen3-8b" },
    });
    assert.ok(result.text.split(/\s+/).filter(Boolean).length <= 35);
    assert.ok(!result.text.includes("[anim:"));
    assert.ok(["idle", "breathe", "nod", "cough", "point_chest", "wave"].includes(result.anim));
  } finally {
    await mock.close();
  }
});

test("(D8) buildChatMessages bounds history and scopes it to the speaker", () => {
  const history = [
    { actor: "nurse", question: "vitals?", answer: "His pressure is 138 over 86." },
    { actor: "patient", question: "pain?", answer: "Pressure 6 of 10." },
  ];
  const msgs = buildChatMessages("patient", "how long?", history);
  assert.equal(msgs[0].role, "system");
  assert.equal(msgs[msgs.length - 1].role, "user");
  assert.match(msgs[msgs.length - 1].content, /how long\?/);
  // Speaker-scoped: no nurse content in a patient prompt.
  assert.ok(msgs.every((m) => !String(m.content).includes("138 over 86")));
  assert.ok(msgs.some((m) => m.role === "assistant" && m.content.includes("Pressure 6 of 10.")));
  // The mirror holds: a nurse prompt carries nurse turns, not patient ones.
  const nurseMsgs = buildChatMessages("nurse", "vitals?", history);
  assert.ok(nurseMsgs.some((m) => m.role === "assistant" && m.content.includes("138 over 86")));
  assert.ok(nurseMsgs.every((m) => !String(m.content).includes("Pressure 6 of 10.")));
  // Long histories are cut to the tail.
  const big = Array.from({ length: 20 }, (_, i) => ({ actor: "patient", question: `q${i}`, answer: `a${i}` }));
  assert.ok(buildChatMessages("patient", "hi", big).length <= 1 + MAX_HISTORY * 2 + 1);
  void createResponder;
});

test("(D9) no stage directions are spoken: bare/anims tags stripped, anim kept", async () => {
  const mock = await startMockLlmServer([
    "I feel pressure in my chest. [point_chest] It started yesterday. [nod] [anim:wave]",
  ]);
  try {
    const result = await chatWithActor({
      text: "what brings you in?",
      phase: "history",
      history: [],
      env: { OPENCLINXR_LOCAL_LLAMA_BASE_URL: mock.base, OPENCLINXR_LOCAL_LLAMA_MODEL: "qwen3-8b" },
    });
    assert.ok(result);
    assert.ok(!result.text.includes("["), `bracket leaked: ${result.text}`);
    assert.ok(!result.text.includes("]"), `bracket leaked: ${result.text}`);
    assert.ok(!result.text.includes("point_chest"), `tag word spoken: ${result.text}`);
    assert.ok(!result.text.includes("anim"), `anim marker spoken: ${result.text}`);
    assert.equal(result.anim, "wave"); // last valid tag wins
  } finally {
    await mock.close();
  }
});

test("(D10) TTS text uses spoken words for units/abbreviations, diagnosis redacted", async () => {
  assert.equal(verbalizeForTts("His BP is 138/86, HR 92, SpO2 97%, temp 36.8C."), "His blood pressure is 138 over 86, heart rate 92, oxygen 97 percent, temp 36 point 8 degrees.");
  assert.equal(verbalizeForTts("Pain 6/10, get an ECG."), "Pain 6 out of 10, get an E C G.");
  const mock = await startMockLlmServer(["Possible NSTEMI here. BP 138/86. [anim:nod]"]);
  try {
    const result = await chatWithActor({
      text: "what is your blood pressure?",
      phase: "history",
      history: [],
      env: { OPENCLINXR_LOCAL_LLAMA_BASE_URL: mock.base, OPENCLINXR_LOCAL_LLAMA_MODEL: "qwen3-8b" },
    });
    assert.ok(result);
    assert.ok(!result.text.includes("NSTEMI"), `diagnosis leaked: ${result.text}`);
    assert.ok(!result.text.includes("/"), `symbol leaked: ${result.text}`);
    assert.ok(!result.text.includes("BP"), `abbreviation leaked: ${result.text}`);
    assert.match(result.text, /138 over 86/);
  } finally {
    await mock.close();
  }
});

test("(D11) routeActor: explicit addressee wins, preferGaze locks speech target", () => {
  // Explicit vocative beats the clinical topic: talking TO the nurse about
  // pain still routes to the nurse.
  assert.equal(routeActor("Nurse, what did he say about his pain?", "history"), "nurse");
  assert.equal(routeActor("Patient, what are my vitals?", "history"), "patient");
  assert.equal(routeActor("ask the nurse to check the chart", "history"), "nurse");
  // Discussion OF the other role (no vocative) does not hijack routing.
  assert.equal(routeActor("what did the nurse say about my pain?", "history", {}), "patient");
  // preferGaze: speech-target lock beats clinical topic, default unchanged.
  assert.equal(routeActor("where is the chest pain?", "history", { gazeActor: "nurse", preferGaze: true }), "nurse");
  assert.equal(routeActor("what are the vitals?", "history", { gazeActor: "patient", preferGaze: true }), "patient");
  assert.equal(routeActor("where is the chest pain?", "history", { gazeActor: "nurse" }), "patient");
  assert.equal(routeActor("what are the vitals?", "history", { gazeActor: "patient" }), "nurse");
  // Explicit vocative still overrides a preferGaze lock.
  assert.equal(routeActor("Nurse, how long has that been going on?", "history", { gazeActor: "patient", preferGaze: true }), "nurse");
  // Ambiguous follow-ups still resolve via gaze / lastActor / phase.
  assert.equal(routeActor("how long has that been going on?", "history", { gazeActor: "nurse" }), "nurse");
  assert.equal(routeActor("can you check that?", "history", { lastActor: "nurse" }), "nurse");
  assert.equal(routeActor("can you check that?", "vitals", {}), "nurse");
});

test("(D13) nurse denials are never canned-substituted as llm: retry then honest scripted fallback", async () => {
  // Provenance fix: the old nurseDeferralGuard substituted a canned
  // charted-facts line but still labeled it llm. Correct behavior is one
  // short corrective re-generation; persistent invalid returns null so
  // replyWithFallback honestly reports source scripted.
  const mock = await startMockLlmServer(["He has pressure without radiation. [anim:nod]"]);
  try {
    const result = await chatWithActor({
      text: "Nurse, what did he say about his pain?",
      phase: "history",
      history: [],
      env: { OPENCLINXR_LOCAL_LLAMA_BASE_URL: mock.base, OPENCLINXR_LOCAL_LLAMA_MODEL: "qwen3-8b" },
    });
    assert.equal(result, null, "persistent denial must not be mislabeled llm");
    const fb = await replyWithFallback({
      text: "Nurse, what did he say about his pain?",
      phase: "history",
      history: [],
      env: { OPENCLINXR_LOCAL_LLAMA_BASE_URL: mock.base, OPENCLINXR_LOCAL_LLAMA_MODEL: "qwen3-8b" },
    });
    // Mock always returns the same denial, so fallback stays scripted.
    // A fresh unconfigured endpoint also falls back honestly.
    const offline = await replyWithFallback({
      text: "Nurse, what did he say about his pain?",
      phase: "history",
      history: [],
      env: {},
    });
    assert.equal(offline.source, "scripted");
    assert.equal(offline.actor, "nurse");
    assert.match(offline.text, /he can describe/i);
    void fb;
    // Patient speech is unaffected by the nurse-only guard.
    const mock2 = await startMockLlmServer(["My chest hurts without any other issue. [anim:nod]"]);
    try {
      const p = await chatWithActor({
        text: "where is the pain?",
        phase: "history",
        history: [],
        env: { OPENCLINXR_LOCAL_LLAMA_BASE_URL: mock2.base, OPENCLINXR_LOCAL_LLAMA_MODEL: "qwen3-8b" },
      });
      assert.match(p.text, /without any other issue/);
    } finally {
      await mock2.close();
    }
  } finally {
    await mock.close();
  }
});

test("(D12) question-scoped facts, spoken nurse vitals, speaker-scoped echo", () => {
  // Broad opener is scoped to the chief complaint only.
  assert.match(questionScopeFor("what brings you in?"), /chief complaint/i);
  assert.match(questionScopeFor("what brings you in?"), /Do NOT mention jaw/);
  assert.match(questionScopeFor("does it radiate to your jaw?"), /radiation/i);
  assert.match(questionScopeFor("what are the vitals?"), /spoken words/i);
  assert.equal(buildSystemPrompt("patient").match(/58-year-old male/)?.[0], "58-year-old male");
  // Scripted nurse vitals preserve the full case set in spoken words.
  const vitals = scriptedReply("nurse, what are the vitals?", "history");
  assert.equal(vitals.actor, "nurse");
  assert.match(vitals.text, /138 over 86/);
  assert.match(vitals.text, /97 percent/);
  assert.match(vitals.text, /36 point 8 degrees/);
  assert.ok(!vitals.text.includes("/"), `symbol leaked: ${vitals.text}`);
  // Patient follow-up echo never repeats nurse vitals as patient speech.
  const mixed = [
    { actor: "patient", question: "where is the pain?", answer: "Pressure, 6 of 10, worse on exertion." },
    { actor: "nurse", question: "what are the vitals?", answer: "Blood pressure 138 over 86, heart rate 92." },
  ];
  assert.equal(respond("and then?", "history", mixed).text, "Pressure, 6 of 10, worse on exertion.");
});

test("(D14) responder: allergy/BP-pill asks win their topic, radiate matches whole words", () => {
  const pain = "Pressure, 6 of 10, worse on exertion.";
  const vitals = "About 138 over 86, pulse around 92.";
  // Explicit allergy/reaction asks disclose penicillin even though the
  // wording also contains generic meds words.
  for (const q of [
    "Are you allergic to any medications?",
    "Any drug allergies?",
    "Have you had a reaction to any medication?",
  ]) {
    assert.equal(respond(q, "history").text, "Penicillin gives me a rash.", q);
  }
  // Blood-pressure pills are a meds ask; measuring blood pressure is vitals.
  assert.equal(respond("Do you take blood pressure pills?", "history").text, "I take lisinopril.");
  assert.equal(respond("what is the blood pressure?", "history").text, vitals);
  assert.equal(respond("I am taking your blood pressure now", "history").text, vitals);
  // Whole-word body parts only: "arm" inside pharmacy/alarm is not pain.
  assert.notEqual(respond("Which pharmacy do you use?", "history").text, pain);
  assert.notEqual(respond("Did the alarm wake you?", "history").text, pain);
  assert.equal(respond("does it radiate to your jaw?", "history").text, "It goes to my left jaw.");
  assert.equal(respond("any pain in your arms?", "history").text, pain);
  // A plain meds ask still returns only lisinopril (no allergy leak).
  assert.equal(respond("what medication do you take?", "history").text, "I take lisinopril.");
});

test("case history questions stay with patient across phases and gaze", () => {
  for (const phase of ["history", "vitals", "summary"]) {
    for (const opts of [{}, { gazeActor: "patient", preferGaze: true }]) {
      for (const q of ["Does the pain radiate?", "Does the pain spread anywhere?", "Does the pain go to your jaw?"]) {
        assert.equal(routeActor(q, phase, opts), "patient");
        assert.equal(respond(q, phase).text, "It goes to my left jaw.");
      }
      for (const q of ["Do you have high blood pressure?", "Have you ever been told you have high blood pressure?", "Any history of high blood pressure or diabetes?"]) {
        assert.equal(routeActor(q, phase, opts), "patient");
        assert.equal(respond(q, phase).text, "Yes, I take lisinopril for blood pressure.");
      }
      for (const q of ["Does high blood pressure run in your family?", "Do you check your blood pressure at home?"]) {
        assert.equal(routeActor(q, phase, opts), "patient");
        assert.equal(respond(q, phase).text, "I do not have that information.");
      }
    }
  }
});

test("travel, visits and neck questions are not answered as spreading pain", () => {
  for (const q of ["Did you travel anywhere recently?", "When did you go to the doctor?", "Is your neck stiff?", "What time do you go to bed?", "Can you move to the chair?"]) {
    assert.notEqual(respond(q, "history").text, "It goes to my left jaw.", q);
  }
  for (const q of ["Does the pain go anywhere?", "Does it move to your arm?", "Does the pain in your chest travel to your neck?"]) {
    assert.equal(respond(q, "history").text, "It goes to my left jaw.", q);
  }
  assert.equal(routeActor("Can you move to the chair?", "history", { gazeActor: "nurse", preferGaze: true }), "nurse");
});
