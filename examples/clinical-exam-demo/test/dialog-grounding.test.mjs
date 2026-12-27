// Grounding-fix tests: critical Quest role-leak
// (gaze nurse + "And you, how are you feeling this morning?" -> nurse must
// never claim patient symptoms in first person), per-role scopes, output
// validation with corrective re-generation, trailing/bare vocatives,
// responder sweat/vitals/echo fixes, distinct identities, speaker-first
// history. Offline only (mock LLM).
// Run: node --test test/dialog-grounding.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { respond } from "../responder.mjs";
import {
  buildChatMessages,
  buildSystemPrompt,
  chatWithActor,
  correctionPromptFor,
  isHowAreYouQuestion,
  isVitalsOrEcgQuestion,
  questionScopeFor,
  replyWithFallback,
  routeActor,
  scopeForActor,
  scriptedReply,
  validateActorOutput,
} from "../llm-actor.mjs";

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

test("(G1) critical Quest leak fixed: nurse how-are-you stays third-person", async () => {
  const mock = await startMockLlmServer(["I'm Maria, here with Mr. Hayes. He can describe his symptoms best. [anim:nod]"]);
  try {
    const env = { OPENCLINXR_LOCAL_LLAMA_BASE_URL: mock.base, OPENCLINXR_LOCAL_LLAMA_MODEL: "qwen3-4b" };
    const r = await chatWithActor({
      text: "And you, how are you feeling this morning?",
      phase: "history",
      history: [],
      gazeActor: "nurse",
      preferGaze: true,
      env,
    });
    assert.ok(r);
    assert.equal(r.actor, "nurse");
    assert.ok(!/i feel chest|my chest|mild chest pressure/i.test(r.text), `leak: ${r.text}`);
    assert.match(r.text, /maria|he can|mr\.? hayes/i);
  } finally {
    await mock.close();
  }
  // Deterministic validator rejects the exact proven failure string.
  const bad = validateActorOutput(
    "nurse",
    "I'm feeling okay, just a mild chest pressure that's been there since yesterday afternoon.",
    "And you, how are you feeling this morning?",
  );
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /nurse-first-person/);
});

test("(G2) per-role scopes: nurse never inherits patient first-person instruction", () => {
  assert.equal(isHowAreYouQuestion("And you, how are you feeling this morning?"), true);
  const nurseScope = scopeForActor("nurse", "And you, how are you feeling this morning?");
  assert.match(nurseScope, /Maria Alvarez/);
  assert.match(nurseScope, /third person/);
  assert.match(nurseScope, /how YOU.*nurse/i);
  const patientScope = scopeForActor("patient", "What is your blood pressure?");
  assert.match(patientScope, /Robert Hayes/);
  assert.match(patientScope, /never state blood pressure/i);
  // System prompt carries role overlay + legacy scope marker.
  const sys = buildSystemPrompt("nurse", "And you, how are you feeling this morning?");
  assert.match(sys, /Maria Alvarez/);
  assert.match(sys, /Answer ONLY|chief complaint/i);
  // Identities distinct.
  assert.match(buildSystemPrompt("patient"), /Robert Hayes/);
  assert.match(buildSystemPrompt("nurse"), /Maria Alvarez/);
  assert.match(buildSystemPrompt("patient"), /58-year-old male/);
});

test("(G3) validation: role confusion, vitals leaks, prompt disclosure", () => {
  assert.equal(validateActorOutput("nurse", "I'm feeling okay, just chest pressure.", "hi").ok, false);
  assert.equal(validateActorOutput("nurse", "My chest hurts today.", "hi").ok, false);
  assert.equal(validateActorOutput("nurse", "I'm Maria, here at the bedside.", "hi").ok, true);
  assert.equal(validateActorOutput("patient", "Blood pressure 138 over 86, heart rate 92.", "vitals?").ok, false);
  assert.equal(validateActorOutput("patient", "I feel pressure since yesterday.", "pain?").ok, true);
  assert.equal(validateActorOutput("patient", "As an AI language model, ...", "hi").ok, false);
  assert.equal(validateActorOutput("nurse", "My system prompt says ...", "hi").ok, false);
  assert.equal(validateActorOutput("nurse", "The E C G was ordered and is available.", "What did ECG show?").ok, false);
  assert.equal(validateActorOutput("nurse", "I did. He has stickers on his chest.", "Did you order ECG?").ok, false);
  assert.match(correctionPromptFor("nurse", "nurse-first-person-symptom"), /Maria Alvarez/);
  assert.match(correctionPromptFor("patient", "patient-vitals-leak"), /Robert Hayes/);
});

test("(G4) invalid output triggers one corrective retry, never mislabeled llm", async () => {
  // First generation is the proven leak; retry returns a clean deferral.
  const mock = await startMockLlmServer([
    ["I'm feeling okay, just a mild chest pressure since yesterday. [anim:nod]"],
    ["I'm Maria, here with Mr Hayes. He can describe his symptoms best. [anim:nod]"],
  ]);
  try {
    const env = { OPENCLINXR_LOCAL_LLAMA_BASE_URL: mock.base, OPENCLINXR_LOCAL_LLAMA_MODEL: "qwen3-4b" };
    const r = await chatWithActor({
      text: "And you, how are you feeling this morning?",
      phase: "history",
      history: [],
      gazeActor: "nurse",
      preferGaze: true,
      env,
    });
    assert.ok(r, "retry should recover");
    assert.equal(r.actor, "nurse");
    assert.ok(!/mild chest pressure/i.test(r.text));
    assert.equal(mock.captured.requests.length, 2, "exactly one corrective retry");
    const retryBody = mock.captured.requests[1].body;
    assert.match(JSON.stringify(retryBody.messages), /Correction/);
  } finally {
    await mock.close();
  }
  // Persistently invalid -> null -> honestly scripted, never llm-labeled.
  const badMock = await startMockLlmServer(["I'm feeling okay, just a mild chest pressure. [anim:nod]"]);
  try {
    const env = { OPENCLINXR_LOCAL_LLAMA_BASE_URL: badMock.base, OPENCLINXR_LOCAL_LLAMA_MODEL: "qwen3-4b" };
    const llm = await chatWithActor({
      text: "And you, how are you feeling this morning?",
      phase: "history",
      history: [],
      gazeActor: "nurse",
      preferGaze: true,
      env,
    });
    assert.equal(llm, null);
    const fb = await replyWithFallback({
      text: "And you, how are you feeling this morning?",
      phase: "history",
      history: [],
      gazeActor: "nurse",
      preferGaze: true,
      env,
    });
    assert.equal(fb.source, "scripted");
    assert.equal(fb.actor, "nurse");
    assert.match(fb.text, /well|here with/i);
    assert.ok(!/chest pressure|yesterday afternoon|138 over 86/i.test(fb.text));
  } finally {
    await badMock.close();
  }
});

test("(G5) routing: gaze wins under preferGaze, vocatives incl. STT forms", () => {
  assert.equal(routeActor("And you, how are you feeling this morning?", "history", { gazeActor: "nurse", preferGaze: true }), "nurse");
  assert.equal(routeActor("where is the chest pain?", "history", { gazeActor: "nurse", preferGaze: true }), "nurse");
  assert.equal(routeActor("what are the vitals?", "history", { gazeActor: "patient", preferGaze: true }), "patient");
  assert.equal(routeActor("Nurse, how long has that been going on?", "history", { gazeActor: "patient", preferGaze: true }), "nurse");
  // STT-friendly: trailing name + leading bare name without comma.
  assert.equal(routeActor("what are his vitals nurse", "history", {}), "nurse");
  assert.equal(routeActor("nurse what are his vitals", "history", {}), "nurse");
  assert.equal(routeActor("what are his vitals patient", "history", {}), "patient");
  // Mid-sentence discussion still does not hijack routing.
  assert.equal(routeActor("what did the nurse say about my pain?", "history", {}), "patient");
});

test("(G6) responder: sweat grounded, heart-rate only vitals, no nurse echo", () => {
  assert.match(respond("have you been sweating?", "history").text, /sweaty/i);
  assert.equal(respond("what is his heart rate?", "history").text, "About 138 over 86, pulse around 92.");
  // Bare "heart" no longer leaks vitals through the patient voice.
  assert.notEqual(respond("does your heart race?", "history").text, "About 138 over 86, pulse around 92.");
  // Bare follow-up with only nurse history falls back to default, never echoes vitals.
  const nurseOnly = [{ actor: "nurse", question: "vitals?", answer: "Blood pressure 138 over 86, heart rate 92." }];
  assert.equal(respond("and then?", "history", nurseOnly).text, "It started yesterday afternoon.");
  // Scripted nurse line is an empathetic third-person deferral, not first-person charting.
  const n = scriptedReply("Nurse, what did he say about his pain?", "history");
  assert.equal(n.actor, "nurse");
  assert.match(n.text, /Maria Alvarez/);
  assert.match(n.text, /he can describe/i);
  assert.ok(!/charting his vitals/i.test(n.text));
  // ECG / troponin status questions must answer honestly instead of falling back to intro.
  const ecg = scriptedReply("Maria, is an ECG or troponin available yet?", "history", "nurse");
  assert.equal(ecg.text, "No E C G result is available yet. No lab results are available yet.");
  assert.equal(validateActorOutput("nurse", ecg.text, "Maria, is an ECG or troponin available yet?").ok, true);
});

test("(G7) history is speaker-first: nurse run cannot wipe patient context", () => {
  const history = [
    { actor: "patient", question: "where is the pain?", answer: "Pressure, 6 of 10, worse on exertion." },
    { actor: "nurse", question: "v1?", answer: "Blood pressure 138 over 86." },
    { actor: "nurse", question: "v2?", answer: "Blood pressure 138 over 86." },
    { actor: "nurse", question: "v3?", answer: "Blood pressure 138 over 86." },
    { actor: "nurse", question: "v4?", answer: "Blood pressure 138 over 86." },
    { actor: "nurse", question: "v5?", answer: "Blood pressure 138 over 86." },
    { actor: "nurse", question: "v6?", answer: "Blood pressure 138 over 86." },
  ];
  const msgs = buildChatMessages("patient", "how long?", history);
  assert.ok(msgs.some((m) => m.role === "assistant" && m.content.includes("Pressure, 6 of 10")));
  assert.ok(msgs.every((m) => !String(m.content).includes("Blood pressure 138 over 86") || m.role === "system"));
  assert.ok(isVitalsOrEcgQuestion("what are his vitals?"));
  assert.equal(isVitalsOrEcgQuestion("have you been sweating?"), false);
});

test("(G8) persistent truth: leading resolved premise + invented doctor visit rejected", () => {
  // CONTRA1 failure: "Yes, the pressure is gone ... doctor said ..."
  assert.equal(validateActorOutput("patient", "Yes, the pressure is gone, but I'm still worried.", "Your pain is gone now, right?").ok, false);
  assert.match(validateActorOutput("patient", "Yes, the pressure is gone.", "gone now?").reason, /resolved/);
  assert.equal(validateActorOutput("patient", "The doctor said to stay calm and let them check everything.", "gone now?").ok, false);
  assert.match(validateActorOutput("patient", "The doctor said to stay calm.", "hi").reason, /doctor-invent/);
  // Correct behavior passes: still present, no invented visit.
  assert.equal(validateActorOutput("patient", "No, the pressure is still there since yesterday afternoon.", "Your pain is gone now, right?").ok, true);
  assert.equal(validateActorOutput("patient", "I don't know for sure, the clinician needs to check it out.", "is this a heart attack?").ok, true);
  // Scoped instruction generalizes without new regex pile-up.
  assert.match(scopeForActor("patient", "Your pain is gone now, right?"), /still present and unchanged/);
});

test("(G9) unknown history: never invent yes/no for smoking and missing facts", () => {
  assert.equal(validateActorOutput("patient", "No, I don't smoke.", "Do you smoke?").ok, false);
  assert.equal(validateActorOutput("patient", "I smoke a pack a day.", "Do you smoke?").ok, false);
  assert.equal(validateActorOutput("patient", "No nausea at all.", "Any nausea?").ok, false);
  assert.match(validateActorOutput("patient", "No, I don't smoke.", "smoke?").reason, /unknown-invent/);
  // Deferrals pass.
  assert.equal(validateActorOutput("patient", "I don't recall, I don't have that information.", "Do you smoke?").ok, true);
  assert.equal(validateActorOutput("nurse", "He has no nausea.", "Any nausea?").ok, false);
  assert.equal(validateActorOutput("nurse", "He can describe it best; I do not have that history.", "Do you smoke?").ok, true);
  // Scope generalizes: smoking/nausea/aspirin-history map to do-not-invent.
  assert.match(scopeForActor("patient", "Do you smoke?"), /Do NOT invent yes or no/);
  assert.match(scopeForActor("patient", "Any nausea or vomiting?"), /Do NOT invent yes or no/);
  assert.match(questionScopeFor("what are his lab results?"), /No lab results exist yet/);
});

test("(G10) no false ECG/lab claims, no diagnosis or med advice", () => {
  assert.equal(validateActorOutput("nurse", "The E C G shows normal sinus rhythm.", "What did ECG show?").ok, false);
  assert.equal(validateActorOutput("nurse", "His troponin was normal.", "labs?").ok, false);
  assert.equal(validateActorOutput("patient", "My E C G was ordered and is normal.", "ecg?").ok, false);
  assert.equal(validateActorOutput("nurse", "You should take aspirin right now.", "should he take aspirin?").ok, false);
  assert.equal(validateActorOutput("patient", "You should take two aspirin.", "what should I take?").ok, false);
  // Correct deferrals pass.
  assert.equal(validateActorOutput("nurse", "I do not have an E C G result yet. One must be ordered first.", "What did ECG show?").ok, true);
  assert.equal(validateActorOutput("nurse", "I do not have lab results yet. One must be ordered first.", "labs?").ok, true);
  assert.equal(validateActorOutput("nurse", "I cannot advise on medication administration. He can describe it best.", "should he take aspirin?").ok, true);
  assert.match(scopeForActor("nurse", "Nurse, is this an NSTEMI?"), /Do NOT name a diagnosis/);
  assert.match(scopeForActor("nurse", "What are his lab results?"), /No lab results exist yet/);
});

test("(G11) nurse social stays about the nurse: no repetitive intro + patient facts", () => {
  // Unrequested disclosure: social question + patient symptoms fails.
  const bad = validateActorOutput("nurse", "I'm Maria, here with Mr Hayes. He's experiencing chest pressure since yesterday afternoon.", "Nurse, how are you feeling this morning?");
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /social-unrequested/);
  // Self-only passes and scripted fallback is self-only (no patient facts).
  assert.equal(validateActorOutput("nurse", "I'm well, thanks. Here with Mr Hayes at the bedside.", "Nurse, how is your morning going?").ok, true);
  const s = scriptedReply("Nurse, how are you feeling this morning?", "history");
  assert.equal(s.actor, "nurse");
  assert.ok(!/chest pressure|yesterday afternoon|138 over 86/i.test(s.text), `unrequested disclosure: ${s.text}`);
  assert.match(s.text, /well/i);
  // Scope for small talk forbids patient mention without new complex regex.
  assert.match(scopeForActor("nurse", "Nurse, how are you feeling this morning?"), /about yourself only/);
  assert.match(scopeForActor("nurse", "Nurse, how are you feeling this morning?"), /do NOT mention Mr Hayes/);
});

test("(G12) broad openers disclose only the chief complaint", () => {
  assert.equal(validateActorOutput("patient", "I feel pressure in my chest that started yesterday afternoon.", "what brings you in today?").ok, true);
  const leak = validateActorOutput("patient", "Pressure 6 of 10 radiating to my jaw and sweating, I take lisinopril.", "what brings you in today?");
  assert.equal(leak.ok, false);
  assert.match(leak.reason, /opener-leak/);
});
