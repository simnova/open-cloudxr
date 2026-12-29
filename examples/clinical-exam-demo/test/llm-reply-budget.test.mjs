// LLM reply-budget tests: chatWithActor has ONE total timeoutMs budget
// (default below the voice bridge's /hook/utterance window) shared by the
// first and corrective generations, including stream reading. When it
// runs out the turn returns null so replyWithFallback speaks the scripted
// line (source "scripted") instead of leaving the learner in silence.
// Offline only, via fake fetchImpls that ignore the abort signal.
// Run: node --test test/llm-reply-budget.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chatWithActor,
  replyWithFallback,
  DEFAULT_LLM_TOTAL_TIMEOUT_MS,
  EXAM_POST_TIMEOUT_MS,
} from "../llm-actor.mjs";
import { EXAM_POST_TIMEOUT_MS as BRIDGE_EXAM_POST_TIMEOUT_MS } from "../voice-bridge.mjs";

const BASE = {
  actor: "patient",
  text: "what brings you in?",
  phase: "history",
  history: [],
  baseUrl: "http://127.0.0.1:9",
  model: "qwen3-8b",
  env: {},
};
const VALID_REPLY = "I still feel pressure in my chest since yesterday afternoon.";
// Affirming the pressure is gone fails validateActorOutput
// (patient-resolved-affirm), so it triggers the corrective generation.
const INVALID_REPLY = "Yes, the pressure is gone now.";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function jsonResponse(text) {
  return {
    ok: true,
    headers: { get: () => "application/json" },
    body: null,
    json: async () => ({
      choices: [{ message: { content: text } }],
      usage: { completion_tokens: 5 },
    }),
  };
}

// A stream that yields one partial chunk and then stalls forever
// (never enqueues again, never closes).
function stalledStreamResponse() {
  const encoder = new TextEncoder();
  const chunk =
    `data: ${JSON.stringify({ choices: [{ delta: { content: "I still feel pressure" } }] })}\n\n`;
  const body = new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode(chunk));
      await new Promise(() => {}); // stall: no more chunks, no close
    },
  });
  return {
    ok: true,
    headers: { get: () => "text/event-stream" },
    body,
    json: async () => null,
  };
}

async function timedReply(opts) {
  const startedAt = performance.now();
  const reply = await replyWithFallback(opts);
  return { reply, elapsedMs: performance.now() - startedAt };
}

test("slow first generation (never responds) returns the scripted reply within the budget", async () => {
  let calls = 0;
  let seenSignal = null;
  const fetchImpl = (_url, init) => {
    calls += 1;
    seenSignal = init?.signal ?? null;
    return new Promise(() => {}); // ignores the signal, never responds
  };
  const { reply, elapsedMs } = await timedReply({ ...BASE, fetchImpl, timeoutMs: 80 });
  assert.equal(reply.source, "scripted");
  assert.equal(reply.actor, "patient");
  assert.ok(reply.text.length > 0, "scripted line must be speakable");
  assert.equal(calls, 1);
  assert.ok(seenSignal, "fetch must receive an abort signal");
  assert.equal(seenSignal.aborted, true, "the shared deadline must abort the fetch");
  assert.ok(elapsedMs < 500, `elapsed ${elapsedMs.toFixed(1)}ms must stay near the 80ms budget`);
});

test("a stream that starts then stalls returns the scripted reply within the budget", async () => {
  let calls = 0;
  let seenSignal = null;
  const fetchImpl = async (_url, init) => {
    calls += 1;
    seenSignal = init?.signal ?? null;
    return stalledStreamResponse();
  };
  const { reply, elapsedMs } = await timedReply({ ...BASE, fetchImpl, timeoutMs: 80 });
  assert.equal(reply.source, "scripted");
  assert.equal(reply.actor, "patient");
  assert.ok(reply.text.length > 0, "scripted line must be speakable");
  assert.equal(calls, 1);
  assert.equal(seenSignal.aborted, true, "the shared deadline must abort the stalled stream");
  assert.ok(elapsedMs < 500, `elapsed ${elapsedMs.toFixed(1)}ms must stay near the 80ms budget`);
});

test("invalid first reply + slow corrective stays within the one total budget, not twice it", async () => {
  const budgetMs = 600;
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) {
      // Invalid reply that itself consumes most of the budget.
      await sleep(400);
      return jsonResponse(INVALID_REPLY);
    }
    return new Promise(() => {}); // corrective generation never responds
  };
  const { reply, elapsedMs } = await timedReply({
    ...BASE,
    text: "Is the pressure gone?",
    fetchImpl,
    timeoutMs: budgetMs,
  });
  assert.equal(reply.source, "scripted");
  assert.equal(calls, 2, "corrective generation must be attempted while time remains");
  // Correct: ~600ms total. A fresh per-generation budget would be ~400+600=1000ms.
  assert.ok(
    elapsedMs < 800,
    `elapsed ${elapsedMs.toFixed(1)}ms must stay within the one ${budgetMs}ms total budget (not ~1000ms)`,
  );
});

test("a first reply that overruns the budget never reaches the corrective generation", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    await sleep(350); // slower than the whole 200ms budget
    return jsonResponse(INVALID_REPLY);
  };
  const { reply, elapsedMs } = await timedReply({
    ...BASE,
    text: "Is the pressure gone?",
    fetchImpl,
    timeoutMs: 200,
  });
  assert.equal(reply.source, "scripted");
  assert.equal(calls, 1, "no corrective generation may start past the deadline");
  assert.ok(elapsedMs < 500, `elapsed ${elapsedMs.toFixed(1)}ms must stay near the 200ms budget`);
});

test("a fast valid reply is still source llm and its signal is not aborted", async () => {
  let calls = 0;
  let seenSignal = null;
  const fetchImpl = async (_url, init) => {
    calls += 1;
    seenSignal = init?.signal ?? null;
    return jsonResponse(VALID_REPLY);
  };
  const opts = { ...BASE, fetchImpl, timeoutMs: 1000 };
  const { reply, elapsedMs } = await timedReply(opts);
  assert.equal(reply.source, "llm");
  assert.equal(reply.text, VALID_REPLY);
  assert.equal(calls, 1);
  assert.equal(seenSignal.aborted, false, "a reply inside the budget must not be aborted");
  assert.ok(elapsedMs < 500, `elapsed ${elapsedMs.toFixed(1)}ms must be prompt`);
  // chatWithActor agrees on the happy path.
  const direct = await chatWithActor(opts);
  assert.equal(direct.text, VALID_REPLY);
});

test("the default LLM budget is below the bridge /hook/utterance timeout (shared constant)", () => {
  assert.equal(
    BRIDGE_EXAM_POST_TIMEOUT_MS,
    EXAM_POST_TIMEOUT_MS,
    "voice-bridge must use the same exam-post timeout constant, not a copied number",
  );
  assert.ok(
    DEFAULT_LLM_TOTAL_TIMEOUT_MS < EXAM_POST_TIMEOUT_MS,
    `default budget ${DEFAULT_LLM_TOTAL_TIMEOUT_MS}ms must be below the bridge timeout ${EXAM_POST_TIMEOUT_MS}ms`,
  );
  // Clearly below: room for the scripted reply to be spoken inside the window.
  assert.ok(
    EXAM_POST_TIMEOUT_MS - DEFAULT_LLM_TOTAL_TIMEOUT_MS >= 4000,
    `default budget must leave room before the bridge times out (gap ${EXAM_POST_TIMEOUT_MS - DEFAULT_LLM_TOTAL_TIMEOUT_MS}ms)`,
  );
});
