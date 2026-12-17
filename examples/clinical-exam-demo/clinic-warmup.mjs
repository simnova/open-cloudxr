// Prime the two local role prefixes without adding turns to the room.
import { buildChatMessages, normalizeBaseUrl, isQwenModel } from "./llm-actor.mjs";

// Harmless synthetic neutral question: short, carries no clinical content
// and matches no topic scope beyond the broad-opener chief-complaint line.
export const WARMUP_QUESTION = "Hello.";
export const WARMUP_TIMEOUT_MS = 8000;
export const WARMUP_ACTORS = ["patient", "nurse"];

export function shouldWarmup(env = process.env) {
  return String(env?.CLINIC_WARMUP ?? "") !== "0";
}

// Exact live request shape, minimal decode: stream:false (one shot),
// max_tokens:1 (prefill only), cache_prompt:true (keep the prefix hot),
// thinking off via chat_template_kwargs + /no_think for Qwen models.
export function buildWarmupBody(actor, model) {
  let question = WARMUP_QUESTION;
  if (isQwenModel(model) && !/\/no_think\b/.test(question)) {
    question = `${question} /no_think`;
  }
  return {
    model,
    messages: buildChatMessages(actor, question, []),
    stream: false,
    temperature: 0.2,
    max_tokens: 1,
    cache_prompt: true,
    chat_template_kwargs: { enable_thinking: false },
  };
}

function isLoopbackBaseUrl(baseUrl) {
  try {
    const url = new URL(baseUrl);
    return url.protocol === "http:" && url.hostname === "127.0.0.1" &&
      !!url.port && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

async function primeOnce({ url, actor, model, fetchImpl, timeoutMs }) {
  const resp = await fetchImpl(url, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(buildWarmupBody(actor, model)),
    signal: AbortSignal.timeout(timeoutMs),
  });
  // Consume and discard: the server-side KV cache is primed by the prefill
  // whether or not we keep the one-token completion. Never logged/stored.
  try {
    await resp.text();
  } catch {
    // Bodies that cannot be consumed (already-closed stubs) are fine.
  }
  if (!resp || resp.ok === false) {
    throw Error(`warmup ${actor} got status ${resp?.status ?? "unknown"}`);
  }
  return actor;
}

// Prime both actor prefixes sequentially (llama-server runs --parallel 1,
// so concurrent posts would only queue). Never throws.
export async function warmupActors({
  baseUrl,
  model,
  fetchImpl = fetch,
  timeoutMs = WARMUP_TIMEOUT_MS,
} = {}) {
  const total = WARMUP_ACTORS.length;
  try {
    if (!isLoopbackBaseUrl(baseUrl)) {
      return { ok: false, warmed: 0, total, reason: "non-loopback" };
    }
    if (!model) return { ok: false, warmed: 0, total, reason: "unconfigured" };
    const url = normalizeBaseUrl(baseUrl);
    if (!url) return { ok: false, warmed: 0, total, reason: "unconfigured" };
    let warmed = 0;
    let reason = "ok";
    for (const actor of WARMUP_ACTORS) {
      try {
        await primeOnce({ url, actor, model, fetchImpl, timeoutMs });
        warmed += 1;
      } catch (error) {
        reason = error?.message || String(error);
      }
    }
    const ok = warmed === total;
    if (!ok) console.warn(`[clinic] prompt-cache warmup skipped or partial (${warmed}/${total}): ${reason}`);
    return ok ? { ok, warmed, total } : { ok, warmed, total, reason };
  } catch (error) {
    const reason = error?.message || String(error);
    console.warn(`[clinic] prompt-cache warmup skipped: ${reason}`);
    return { ok: false, warmed: 0, total, reason };
  }
}

export default warmupActors;
