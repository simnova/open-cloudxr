// Fast-dialog tests: optional CLINIC_FAST_DIALOG=1 compact cache-friendly
// prompts for local Qwen real generation latency. Offline only (loopback
// mock LLM), no model/TTS processes.
// Run: node --test test/fast-dialog.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import {
  FAST_MAX_TOKENS,
  FAST_SYSTEM_PROMPTS,
  buildChatMessages,
  buildSystemPrompt,
  chatWithActor,
  fastScopeForActor,
  isFastDialogEnabled,
  isLocationSeverityQuestion,
  replyWithFallback,
  scopeForActor,
  validateActorOutput,
} from "../llm-actor.mjs";
import { buildWarmupBody } from "../clinic-warmup.mjs";

const FAST_ENV = { CLINIC_FAST_DIALOG: "1" };
const SLOW_ENV = { CLINIC_FAST_DIALOG: "0" };

function startMockLlmServer(chunks, { chunkDelayMs = 5 } = {}) {
  const captured = { requests: [] };
  let calls = 0;
  const server = createHttpServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    captured.requests.push({ url: req.url, body: body ? JSON.parse(body) : null });
    const idx = Math.min(calls, chunks.length - 1);
    calls += 1;
    const pieces = Array.isArray(chunks[idx]) ? chunks[idx] : chunks;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    for (const piece of pieces) {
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

test("(FAST1) flag gates compact stable prompts, default path unchanged", () => {
  assert.equal(isFastDialogEnabled(SLOW_ENV), false);
  assert.equal(isFastDialogEnabled({}), false);
  assert.equal(isFastDialogEnabled(FAST_ENV), true);
  // Compact: fast systems are much shorter than the default guardrail stack.
  const slowP = buildSystemPrompt("patient", undefined, undefined, SLOW_ENV);
  const fastP = buildSystemPrompt("patient", undefined, undefined, FAST_ENV);
  assert.equal(fastP, FAST_SYSTEM_PROMPTS.patient);
  assert.ok(fastP.length < slowP.length, `fast=${fastP.length} slow=${slowP.length}`);
  assert.ok(fastP.length < 2000, `fast prompt too long: ${fastP.length}`);
  // Hidden facts + role restrictions preserved in compact form.
  assert.match(fastP, /Robert Hayes/);
  assert.match(fastP, /penicillin/i);
  assert.match(fastP, /lisinopril/i);
  assert.match(fastP, /first person/i);
  const fastN = buildSystemPrompt("nurse", undefined, undefined, FAST_ENV);
  assert.equal(fastN, FAST_SYSTEM_PROMPTS.nurse);
  assert.match(fastN, /Maria Alvarez/);
  assert.match(fastN, /third person/i);
  assert.match(fastN, /138 over 86/);
  // One short conversational sentence target, values never dropped.
  assert.match(fastP, /ONE short.*sentence/i);
  assert.match(fastN, /ONE short.*sentence/i);
  assert.match(fastN, /keep every requested value/i);
  // Default path still carries the full guardrail + per-question scope.
  assert.match(slowP, /NEVER reveal/);
  assert.match(slowP, /HIDDEN GROUND TRUTH/);
});

test("(FAST2) stable system prefix, dynamic constraints after it", () => {
  const a = buildChatMessages("patient", "what brings you in?", [], FAST_ENV);
  const b = buildChatMessages("patient", "does it radiate to your jaw?", [], FAST_ENV);
  // Same stable bytes across different questions.
  assert.equal(a[0].role, "system");
  assert.equal(a[0].content, FAST_SYSTEM_PROMPTS.patient);
  assert.equal(b[0].content, FAST_SYSTEM_PROMPTS.patient);
  // Stable prefix carries full role safety (no per-question repetition needed).
  assert.match(a[0].content, /ROLE:/);
  assert.match(a[0].content, /first person/i);
  const vn = buildChatMessages("nurse", "What are his latest vitals?", [], FAST_ENV);
  assert.match(vn[0].content, /ROLE:/);
  assert.match(vn[0].content, /third person/i);
  // Per-question rule is NOT repeated as a role guard in the suffix: dynamic
  // Constraint carries only the concise topic instruction.
  const tailA = a[a.length - 1].content;
  const tailB = b[b.length - 1].content;
  assert.match(tailA, /what brings you in\?/);
  assert.match(tailA, /Constraint:/);
  assert.match(tailA, /chief complaint/i);
  assert.match(tailB, /Constraint:/);
  assert.match(tailB, /jaw|radiation/i);
  for (const tail of [tailA, tailB, vn[vn.length - 1].content]) {
    assert.doesNotMatch(tail, /ROLE:/);
    assert.doesNotMatch(tail, /Speak ONLY in first person|Speak about him ONLY/i);
  }
  // Concise suffix: the old slow path repeated the whole role guard
  // (1318/1497 chars dynamic); fast stays short for cache + TTFT.
  for (const msgs of [a, b, vn]) {
    const tail = msgs[msgs.length - 1].content;
    const constraint = tail.slice(tail.indexOf("Constraint:"));
    assert.ok(constraint.length < 300, `dynamic scope too long (${constraint.length}): ${constraint}`);
  }
  // Nurse vitals constraint keeps the full spoken set after the prefix.
  const v = vn;
  assert.equal(v[0].content, FAST_SYSTEM_PROMPTS.nurse);
  assert.match(v[v.length - 1].content, /Constraint:/);
  assert.match(v[v.length - 1].content, /138 over 86/);
  assert.match(v[v.length - 1].content, /heart rate 92/);
  // Fast scope helper itself never emits the role guard.
  assert.doesNotMatch(fastScopeForActor("patient", "does it radiate?", []), /ROLE:/);
  assert.doesNotMatch(fastScopeForActor("nurse", "What are his latest vitals?", []), /ROLE:/);
  // Slow path keeps scope in system and bare question in user (unchanged).
  const slow = buildChatMessages("patient", "what brings you in?", [], SLOW_ENV);
  assert.match(slow[0].content, /chief complaint/i);
  assert.equal(slow[slow.length - 1].content, "what brings you in?");
});

test("(FAST3) live request stays small, cacheable, thinking off", async () => {
  const mock = await startMockLlmServer(["I still feel pressure in my chest. [anim:nod]"]);
  try {
    const env = {
      CLINIC_FAST_DIALOG: "1",
      OPENCLINXR_LOCAL_LLAMA_BASE_URL: mock.base,
      OPENCLINXR_LOCAL_LLAMA_MODEL: "qwen3-8b",
    };
    const r = await chatWithActor({ text: "what brings you in?", history: [], env });
    assert.ok(r);
    assert.equal(r.actor, "patient");
    const { body } = mock.captured.requests[0];
    assert.equal(body.stream, true);
    assert.equal(body.temperature, 0.2);
    assert.ok(body.max_tokens <= FAST_MAX_TOKENS, `max_tokens=${body.max_tokens}`);
    assert.equal(body.cache_prompt, true);
    assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
    assert.match(body.messages[body.messages.length - 1].content, /\/no_think/);
    assert.match(body.messages[body.messages.length - 1].content, /Constraint:/);
    assert.equal(body.messages[0].content, FAST_SYSTEM_PROMPTS.patient);
  } finally {
    await mock.close();
  }
});

test("(FAST4) validation, corrective retry, same-speaker history, honest source, no caching", async () => {
  // Role leak still rejected in fast mode.
  assert.equal(
    validateActorOutput("nurse", "I'm feeling okay, just chest pressure.", "hi", []).ok,
    false,
  );
  // Corrective retry still fires once, then honest llm source.
  const mock = await startMockLlmServer([
    ["I'm feeling okay, just mild chest pressure. [anim:nod]"],
    ["I'm Maria, here with Mr Hayes. He can describe it best. [anim:nod]"],
  ]);
  try {
    const env = {
      CLINIC_FAST_DIALOG: "1",
      OPENCLINXR_LOCAL_LLAMA_BASE_URL: mock.base,
      OPENCLINXR_LOCAL_LLAMA_MODEL: "qwen3-8b",
    };
    const r = await chatWithActor({
      text: "And you, how are you feeling this morning?",
      history: [],
      gazeActor: "nurse",
      preferGaze: true,
      env,
    });
    assert.ok(r);
    assert.equal(mock.captured.requests.length, 2);
    assert.match(JSON.stringify(mock.captured.requests[1].body.messages), /Correction/);
  } finally {
    await mock.close();
  }
  // Same-speaker history preserved, cross-actor never leaks (fast path).
  const history = [
    { actor: "patient", question: "where is the pain?", answer: "Pressure, 6 of 10, worse on exertion." },
    { actor: "nurse", question: "v1?", answer: "Blood pressure 138 over 86." },
  ];
  const msgs = buildChatMessages("patient", "how long?", history, FAST_ENV);
  assert.ok(msgs.some((m) => m.role === "assistant" && m.content.includes("Pressure, 6 of 10")));
  assert.ok(msgs.every((m) => !String(m.content).includes("138 over 86")));
  // No reply caching: identical fast questions still hit the network twice.
  const mock2 = await startMockLlmServer(["I still feel pressure in my chest. [anim:nod]"]);
  try {
    const env2 = {
      CLINIC_FAST_DIALOG: "1",
      OPENCLINXR_LOCAL_LLAMA_BASE_URL: mock2.base,
      OPENCLINXR_LOCAL_LLAMA_MODEL: "qwen3-8b",
    };
    const fb1 = await replyWithFallback({ text: "what brings you in?", history: [], env: env2 });
    const fb2 = await replyWithFallback({ text: "what brings you in?", history: [], env: env2 });
    assert.equal(fb1.source, "llm");
    assert.equal(fb2.source, "llm");
    assert.equal(mock2.captured.requests.length, 2);
  } finally {
    await mock2.close();
  }
});

test("(FAST5) full vitals + severity preserved; dropped-severity STT stays conservative", () => {
  // Latest vitals constraint demands the full spoken set, never a subset.
  const scope = scopeForActor("nurse", "What are his latest vitals?", []);
  assert.match(scope, /138 over 86/);
  assert.match(scope, /heart rate 92/);
  assert.match(scope, /oxygen 97 percent/);
  assert.match(scope, /36 point 8 degrees/);
  const fastMsgs = buildChatMessages("nurse", "What are his latest vitals?", [], FAST_ENV);
  const tail = fastMsgs[fastMsgs.length - 1].content;
  assert.match(tail, /138 over 86/);
  assert.match(tail, /heart rate 92/);
  // Location+severity still requires BOTH facts.
  assert.equal(isLocationSeverityQuestion("where is the pain, and how bad is it?"), true);
  assert.equal(
    validateActorOutput("patient", "I feel pressure in my chest.", "where is the pain, and how bad is it?").ok,
    false,
  );
  assert.equal(
    validateActorOutput("patient", "I feel heavy pressure in my chest, about six out of ten.", "where is the pain, and how bad is it?").ok,
    true,
  );
  // Observed STT drop ("how does the pressure right now?" with no severity
  // adjective) must NOT be treated as a severity ask: never invent 6/10.
  const dropped = "Where does it hurt and how does the pressure right now?";
  assert.equal(isLocationSeverityQuestion(dropped), false);
  const droppedScope = scopeForActor("patient", dropped, []);
  assert.doesNotMatch(droppedScope, /six out of ten|BOTH/i);
  // Location-only answer passes without severity on the dropped form.
  assert.equal(validateActorOutput("patient", "I feel pressure in my chest.", dropped).ok, true);
  const fastDropped = buildChatMessages("patient", dropped, [], FAST_ENV);
  assert.doesNotMatch(fastDropped[fastDropped.length - 1].content, /six out of ten|BOTH facts/i);
});

test("(FAST7) spread + allergy grounding: concise scope, honest validation", () => {
  // Bare "spread anywhere" is radiation: must route to the left jaw, never
  // the chief-complaint-only opener.
  assert.match(scopeForActor("patient", "Does it spread anywhere?", []), /left jaw/i);
  assert.match(fastScopeForActor("patient", "Does it spread anywhere?", []), /left jaw/i);
  const spreadFast = buildChatMessages("patient", "Does it spread anywhere?", [], FAST_ENV);
  assert.match(spreadFast[spreadFast.length - 1].content, /left jaw/i);
  // Validation: opener repeat without jaw fails, jaw answer passes.
  assert.equal(validateActorOutput("patient", "I still feel pressure in my chest since yesterday afternoon.", "Does it spread anywhere?").ok, false);
  assert.equal(validateActorOutput("patient", "It spreads to my left jaw.", "Does it spread anywhere?").ok, true);
  // Allergies: charted penicillin rash must be stated, denial fails.
  assert.match(scopeForActor("patient", "Do you have any allergies?", []), /penicillin/i);
  assert.match(fastScopeForActor("patient", "Do you have any allergies?", []), /penicillin/i);
  assert.equal(validateActorOutput("patient", "No, I do not have any allergies.", "Do you have any allergies?").ok, false);
  assert.equal(validateActorOutput("patient", "I do not have that information.", "Do you have any allergies?").ok, false);
  assert.equal(validateActorOutput("patient", "Penicillin gives me a rash.", "Do you have any allergies?").ok, true);
  assert.equal(validateActorOutput("patient", "Penicillin gives me a rash.", "Any allergies to medicines?").ok, true);
});

test("(FAST6) warmup primes the same stable fast prefix", () => {
  const prev = process.env.CLINIC_FAST_DIALOG;
  process.env.CLINIC_FAST_DIALOG = "1";
  try {
    for (const actor of ["patient", "nurse"]) {
      const warm = buildWarmupBody(actor, "qwen3-8b");
      const live = buildChatMessages(actor, "Hello. /no_think", []);
      assert.equal(warm.messages[0].content, FAST_SYSTEM_PROMPTS[actor]);
      assert.equal(live[0].content, FAST_SYSTEM_PROMPTS[actor]);
      assert.equal(warm.messages[0].content, live[0].content);
      assert.equal(warm.cache_prompt, true);
      assert.equal(warm.max_tokens, 1);
    }
    assert.notEqual(
      buildWarmupBody("patient", "qwen3-8b").messages[0].content,
      buildWarmupBody("nurse", "qwen3-8b").messages[0].content,
    );
  } finally {
    if (prev === undefined) delete process.env.CLINIC_FAST_DIALOG;
    else process.env.CLINIC_FAST_DIALOG = prev;
  }
  // Flag off: warmup falls back to the full slow system (unchanged).
  const slowPrev = process.env.CLINIC_FAST_DIALOG;
  delete process.env.CLINIC_FAST_DIALOG;
  try {
    const warm = buildWarmupBody("patient", "qwen3-8b");
    assert.match(warm.messages[0].content, /NEVER reveal/);
  } finally {
    if (slowPrev !== undefined) process.env.CLINIC_FAST_DIALOG = slowPrev;
  }
});

test("(FAST8) natural voice, no leakage, single vitals, strict role boundary", () => {
  // Explicit env object overrides process.env.
  const prev = process.env.CLINIC_FAST_DIALOG;
  process.env.CLINIC_FAST_DIALOG = "1";
  try {
    assert.equal(isFastDialogEnabled({}), false);
    assert.equal(isFastDialogEnabled({ CLINIC_FAST_DIALOG: "0" }), false);
    assert.equal(isFastDialogEnabled({ CLINIC_FAST_DIALOG: "1" }), true);
  } finally {
    if (prev === undefined) delete process.env.CLINIC_FAST_DIALOG;
    else process.env.CLINIC_FAST_DIALOG = prev;
  }
  // No prompt-leak phrasing in any fast scope; first-person natural voice.
  for (const q of [
    "what brings you in?",
    "does it radiate to your jaw?",
    "have you been sweating?",
    "how bad is it?",
    "is it worse on exertion?",
    "any trouble breathing?",
    "what meds do you take?",
    "any allergies?",
    "had this before?",
  ]) {
    const s = fastScopeForActor("patient", q, []);
    assert.doesNotMatch(s, /No other facts/i);
  }
  assert.match(FAST_SYSTEM_PROMPTS.patient, /I've|I feel|I don't/);
  assert.match(fastScopeForActor("patient", "what brings you in?", []), /I've|I feel|my chest/i);
  assert.doesNotMatch(FAST_SYSTEM_PROMPTS.patient, /never sternum|no better or worse/i);
  // Patient never states BP numbers: even a wrong-number correction defers.
  assert.doesNotMatch(fastScopeForActor("patient", "is it 120 over 80?", []), /138 over 86/);
  assert.match(fastScopeForActor("patient", "is it 120 over 80?", []), /nurse has those numbers/i);
  assert.equal(validateActorOutput("patient", "My pressure is 120 over 80.", "is it 120 over 80?").ok, false);
  assert.equal(validateActorOutput("patient", "His blood pressure is 138 over 86.", "what is his BP?").ok, false);
  // Nurse single-measure asks get only that reading, never the full set.
  const pulse = fastScopeForActor("nurse", "can you recheck his pulse?", []);
  assert.match(pulse, /heart rate is 92/i);
  assert.doesNotMatch(pulse, /blood pressure|oxygen|temperature/i);
  const bp = fastScopeForActor("nurse", "what is his blood pressure?", []);
  assert.match(bp, /138 over 86/);
  assert.doesNotMatch(bp, /heart rate|oxygen|temperature/i);
  // Nurse symptom detail stays with the patient (separate chart).
  assert.match(fastScopeForActor("nurse", "does it radiate to his jaw?", []), /he can describe it best/i);
  assert.match(fastScopeForActor("nurse", "is he sweating?", []), /he can describe it best/i);
  assert.match(fastScopeForActor("nurse", "what meds does he take?", []), /he can describe it best/i);
  // Positioning complies without inventing triggers; sweating timing is unknown.
  assert.match(fastScopeForActor("patient", "take a slow deep breath for me.", []), /I'll try/i);
  assert.doesNotMatch(fastScopeForActor("patient", "take a slow deep breath for me.", []), /walking|worse/i);
  assert.match(fastScopeForActor("patient", "when did you first notice the sweating?", []), /don't recall/i);
  // No order-status invention in fast ECG/lab scopes.
  assert.doesNotMatch(fastScopeForActor("nurse", "what did the ECG show?", []), /must be ordered/i);
  assert.doesNotMatch(fastScopeForActor("patient", "what are his lab results?", []), /must be ordered/i);
});

test("Nurse never inherits patient instructions or unrequested chart values", () => {
  const nurse = q => fastScopeForActor("nurse", q, []);
  assert.doesNotMatch(nurse("What brings him in?"), /first person|I've/);
  assert.doesNotMatch(nurse("His oxygen saturation?"), /temperature/);
  assert.match(nurse("His BP and pulse?"), /138 over 86.*92/);
  assert.doesNotMatch(nurse("His previous vitals?"), /138|92/);
  assert.doesNotMatch(nurse("Can you recheck his pulse?"), /start with no/i);
});

test("(FAST9) patient topic routing: advice, unknown drugs, rash, morning, activity, age, vitals", () => {
  const p = q => fastScopeForActor("patient", q, []);
  // Advice requests defer to clinician, never leak lisinopril history.
  for (const q of [
    "What medicine should I take?",
    "What drugs should I take?",
    "Should I take aspirin?",
    "What treatment do you recommend?",
  ]) {
    assert.match(p(q), /clinician/i, q);
    assert.doesNotMatch(p(q), /lisinopril/i, q);
  }
  // Unknown-drug requests defer as unknown history, never leak lisinopril.
  for (const q of ["Do you have nitro pills?", "Can I have some ibuprofen?", "Have you taken aspirin?"]) {
    assert.match(p(q), /don't have that information/i, q);
    assert.doesNotMatch(p(q), /lisinopril/i, q);
  }
  // Bare rash alone must not leak the penicillin allergy.
  assert.doesNotMatch(p("Do you have a rash?"), /penicillin/i);
  // Explicit allergy asks still state penicillin.
  assert.match(p("Do you have any allergies?"), /penicillin/i);
  assert.match(p("Any allergies to medicines?"), /penicillin/i);
  // Wrong-morning onset is corrected, never affirmed.
  for (const q of ["Did it start this morning?", "It started this morning, right?"]) {
    assert.match(p(q), /^Start with No/i, q);
    assert.match(p(q), /yesterday afternoon/i, q);
  }
  // Unknown onset activity defers without inventing walking as the onset activity.
  const doing = p("What were you doing when it started?");
  assert.match(doing, /Invent no activity/i);
  assert.doesNotMatch(doing, /walking makes it worse/i);
  // Age and onset are separate topics.
  assert.match(p("How old are you?"), /58 years old/i);
  assert.doesNotMatch(p("How old are you?"), /yesterday afternoon/i);
  assert.match(p("When did it start?"), /yesterday afternoon/i);
  assert.doesNotMatch(p("When did it start?"), /58/);
  // Patient vitals always defer to the nurse, never state numbers.
  for (const q of ["What are my vitals?", "What is my blood pressure?", "is my blood pressure 120 over 80?"]) {
    assert.match(p(q), /nurse has those numbers/i, q);
    assert.doesNotMatch(p(q), /138|heart rate 92|oxygen 97|36 point 8|\d{2,3} over \d{2,3}/i, q);
  }
});

test("low latency preserves the current chart and keeps earlier and social scopes separate", () => {
  const env = {...FAST_ENV, CLINIC_LOW_LATENCY:"1"};
  const question = "What are his latest vitals?";
  const lastMessage = (text, config) => buildChatMessages("nurse", text, [], config).at(-1).content;
  const chart = fastScopeForActor("nurse", question, []).split(": ")[1];
  assert.ok(chart.includes("138 over 86"));
  assert.ok(lastMessage(question, env).endsWith(chart));
  for (const text of ["How are you?", "What were his earlier vitals?", "Do we have an ECG?"]) {
    assert.equal(lastMessage(text, env), lastMessage(text, FAST_ENV));
  }
});
