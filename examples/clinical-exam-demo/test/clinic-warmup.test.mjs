// Clinic prompt-cache warmup tests. Offline + loopback only (127.0.0.1):
// stub fetch or an ephemeral 127.0.0.1 HTTP server, no external network,
// no model/TTS/Whisper processes.
// Run: node --test test/clinic-warmup.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { buildChatMessages } from "../llm-actor.mjs";
import {
  WARMUP_ACTORS,
  WARMUP_QUESTION,
  buildWarmupBody,
  shouldWarmup,
  warmupActors,
} from "../clinic-warmup.mjs";

const LOOPBACK = "http://127.0.0.1:18791";
const MODEL = "qwen3-30b-a3b";

test("(W1) warmup bodies reuse the live chat format with a minimal one-token decode", () => {
  assert.deepEqual([...WARMUP_ACTORS].sort(), ["nurse", "patient"]);
  for (const actor of WARMUP_ACTORS) {
    const body = buildWarmupBody(actor, MODEL);
    assert.equal(body.model, MODEL);
    assert.equal(body.stream, false);
    assert.equal(body.max_tokens, 1);
    assert.equal(body.cache_prompt, true);
    assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
    assert.deepEqual(
      body.messages,
      buildChatMessages(actor, `${WARMUP_QUESTION} /no_think`, []),
    );
    assert.equal(body.messages[0].role, "system");
    assert.equal(body.messages[body.messages.length - 1].role, "user");
  }
  // Distinct prefixes: patient vs nurse system prompts differ.
  const p = buildWarmupBody("patient", MODEL);
  const n = buildWarmupBody("nurse", MODEL);
  assert.notEqual(p.messages[0].content, n.messages[0].content);
  // Harmless synthetic question: short, neutral, no clinical content.
  assert.ok(WARMUP_QUESTION.length <= 16);
  assert.ok(!/pain|pressure|vitals|ecg|blood/i.test(WARMUP_QUESTION));
});

test("(W2) primes BOTH actor prefixes via the supervisor loopback endpoint", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => '{"choices":[]}' };
  };
  const result = await warmupActors({ baseUrl: LOOPBACK, model: MODEL, fetchImpl, timeoutMs: 2000 });
  assert.equal(result.ok, true);
  assert.equal(result.warmed, 2);
  assert.equal(result.total, 2);
  assert.equal(seen.length, 2);
  for (const { url, body } of seen) {
    assert.equal(url, `${LOOPBACK}/v1/chat/completions`);
    assert.equal(body.max_tokens, 1);
    assert.equal(body.stream, false);
    assert.equal(body.cache_prompt, true);
    assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
  }
  // No response text is surfaced or stored on the result.
  assert.ok(!("text" in result));
  assert.ok(!JSON.stringify(result).includes("choices"));
});

test("(W3) reaches a real loopback server twice (patient + nurse)", async () => {
  const bodies = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      bodies.push(JSON.parse(raw));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"choices":[{"message":{"content":"Hi"}}]}');
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const result = await warmupActors({
      baseUrl: `http://127.0.0.1:${port}`,
      model: MODEL,
      timeoutMs: 5000,
    });
    assert.equal(result.ok, true);
    assert.equal(bodies.length, 2);
    assert.notEqual(bodies[0].messages[0].content, bodies[1].messages[0].content);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("(W4) never fails startup: unreachable, unsupported, unconfigured, non-loopback", async () => {
  const refusing = async () => {
    throw Error("connect refused");
  };
  assert.equal((await warmupActors({ baseUrl: LOOPBACK, model: MODEL, fetchImpl: refusing })).ok, false);
  const unsupported = async () => ({ ok: false, status: 400, text: async () => "unsupported" });
  assert.equal((await warmupActors({ baseUrl: LOOPBACK, model: MODEL, fetchImpl: unsupported })).ok, false);
  assert.equal((await warmupActors({ baseUrl: "", model: MODEL })).ok, false);
  assert.equal((await warmupActors({ baseUrl: LOOPBACK })).ok, false);
  assert.equal((await warmupActors({ baseUrl: "http://example.com:8080", model: MODEL })).ok, false);
});

test("(W5) CLINIC_WARMUP=0 opts out", () => {
  assert.equal(shouldWarmup({}), true);
  assert.equal(shouldWarmup({ CLINIC_WARMUP: "0" }), false);
  assert.equal(shouldWarmup({ CLINIC_WARMUP: "1" }), true);
});
