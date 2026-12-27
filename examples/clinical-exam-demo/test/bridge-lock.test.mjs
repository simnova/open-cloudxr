// Bridge lock tests: synchronous turn claim under CLINIC_REQUIRE_GAZE,
// chained in-flight turns (no dropped await), and pending-TTS waiting for
// open VAD capture instead of overlapping it. Plus poll-race regressions:
// a stalled pending-tts GET holds no turn lock (mic stays live), blocked
// ticks issue no fetch, overlapping ticks coalesce to one synth/speak,
// and uncertain/unreachable /hook/speak outcomes arm the echo guard /
// requeue conservatively. Offline (fake localhost).
// Run: node --test test/bridge-lock.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import {
  streamMicOnce,
  handleMicUtterance,
  drainPendingTts,
  resetVoiceStatusForTests,
  resetOnsetGazeForTests,
  bridgeState,
  resetBridgeStateForTests,
  resetPendingPollForTests,
  shouldDrainMic,
  isSuppressed,
  setTranscribeForTests,
  setSynthesizeForTests,
  resetSpeechOutputForTests,
  makeToneWav,
} from "../voice-bridge.mjs";

const RATE = 16000;
function loudSamples(n, freq = 440, amp = 12000) {
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.round(Math.sin((2 * Math.PI * freq * i) / RATE) * amp);
  return out;
}
function int16ToBytes(samples) {
  const buf = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(samples[i], i * 2);
  return buf;
}
function concatSamples(...arrs) {
  const total = arrs.reduce((s, a) => s + a.length, 0);
  const out = new Int16Array(total);
  let off = 0;
  for (const a of arrs) { out.set(a, off); off += a.length; }
  return out;
}

// Minimal utterance: 300 ms loud (minFrames) + 400 ms silence (hang).
const minUtt = (extraSilence = 0) => concatSamples(loudSamples(4800), new Int16Array(6400 + extraSilence));

function startFakeExam(opts = {}) {
  const recorded = { voiceStatus: [], speaks: [], utterances: [], healthCalls: 0, pendingCalls: 0 };
  const gaze = opts.gaze || "";
  const pendingDelayMs = opts.pendingDelayMs || 0;
  let spoken = false;
  const job = opts.pendingJob || null;
  const server = createHttpServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = body ? JSON.parse(body) : {};
    const url = new URL(req.url, "http://localhost");
    const send = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.method === "GET" && url.pathname === "/health") {
      recorded.healthCalls++;
      send(200, { ok: true, phase: "history", gazeActor: gaze });
      return;
    }
    if (req.method === "POST" && url.pathname === "/hook/utterance") {
      recorded.utterances.push(json);
      send(200, { ok: true, reply: { actor: "patient", text: "Canned.", anim: "nod", source: "scripted", llmStats: null } });
      return;
    }
    if (req.method === "POST" && url.pathname === "/hook/speak") {
      recorded.speaks.push(json);
      spoken = true;
      const code = opts.speakStatus || 200;
      send(code, { ok: code < 400, ttsVersion: recorded.speaks.length });
      return;
    }
    if (req.method === "POST" && url.pathname === "/hook/voice-status") {
      recorded.voiceStatus.push(json);
      send(200, { ok: true });
      return;
    }
    if (req.method === "GET" && url.pathname === "/hook/pending-tts") {
      recorded.pendingCalls++;
      if (pendingDelayMs > 0) await new Promise((r) => setTimeout(r, pendingDelayMs));
      // Peek semantics: the job stays queued until /hook/speak lands.
      send(200, { ok: true, jobs: job && !spoken ? [job] : [] });
      return;
    }
    send(404, { ok: false });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ base: `http://127.0.0.1:${server.address().port}`, recorded,
        async close() { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); } });
    });
  });
}

function startFakeMic(chunks, gapsMs = []) {
  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (req.method !== "GET" || url.pathname !== "/api/mic/stream") { res.writeHead(404); res.end("{}"); return; }
    res.writeHead(200, { "Content-Type": "audio/L16", "Cache-Control": "no-store" });
    for (let i = 0; i < chunks.length; i++) {
      const gap = gapsMs[i] || 0;
      if (gap > 0) await new Promise((r) => setTimeout(r, gap));
      if (chunks[i]?.length) res.write(Buffer.from(chunks[i]));
    }
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ base: `http://127.0.0.1:${server.address().port}`,
        async close() { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); } });
    });
  });
}

async function withBridges({ exam, mic, gazeGate } = {}, fn) {
  const prev = { exam: process.env.EXAM_DEMO_URL, mic: process.env.OPENCLOUDXR_BASE_URL, gate: process.env.CLINIC_REQUIRE_GAZE, tail: process.env.BRIDGE_ECHO_TAIL_MS };
  if (exam !== undefined) process.env.EXAM_DEMO_URL = exam;
  if (mic !== undefined) process.env.OPENCLOUDXR_BASE_URL = mic;
  if (gazeGate !== undefined) process.env.CLINIC_REQUIRE_GAZE = gazeGate;
  else delete process.env.CLINIC_REQUIRE_GAZE;
  process.env.BRIDGE_ECHO_TAIL_MS = "60";
  resetVoiceStatusForTests(); resetOnsetGazeForTests(); resetBridgeStateForTests();
  resetPendingPollForTests();
  setTranscribeForTests(async () => "fake words");
  setSynthesizeForTests(async () => ({ wav: makeToneWav("test reply"), visemes: null, engine: "test-tts" }));
  try { return await fn(); }
  finally {
    if (prev.exam === undefined) delete process.env.EXAM_DEMO_URL; else process.env.EXAM_DEMO_URL = prev.exam;
    if (prev.mic === undefined) delete process.env.OPENCLOUDXR_BASE_URL; else process.env.OPENCLOUDXR_BASE_URL = prev.mic;
    if (prev.gate === undefined) delete process.env.CLINIC_REQUIRE_GAZE; else process.env.CLINIC_REQUIRE_GAZE = prev.gate;
    if (prev.tail === undefined) delete process.env.BRIDGE_ECHO_TAIL_MS; else process.env.BRIDGE_ECHO_TAIL_MS = prev.tail;
    resetVoiceStatusForTests(); resetOnsetGazeForTests(); resetBridgeStateForTests();
    resetPendingPollForTests();
    setTranscribeForTests(null); setSynthesizeForTests(null); resetSpeechOutputForTests();
  }
}

test("(l1) gaze gate: lock claimed before onset await, first onset wins", async () => {
  // Live gaze reports nurse, but the first speech onset saw the patient:
  // the reply must carry the first onset, and a same-tick second turn
  // must drain instead of starting a duplicate pipeline.
  const exam = await startFakeExam({ gaze: "nurse" });
  try {
    await withBridges({ exam: exam.base, gazeGate: "1" }, async () => {
      let release;
      const gate = new Promise((r) => { release = r; });
      let transcribes = 0;
      setTranscribeForTests(async () => { transcribes++; await gate; return "first words"; });
      const samples = loudSamples(4800);
      // Promise onset (as the live stream passes): the old code awaited
      // this before claiming busy, so a same-tick second turn slipped
      // through and started a duplicate STT/reply pipeline.
      let resolveOnset;
      const onsetPromise = new Promise((r) => { resolveOnset = r; });
      const p1 = handleMicUtterance(samples, { onset: onsetPromise });
      // Claimed synchronously: no await has run yet for p1.
      assert.equal(bridgeState.busy, true);
      const p2 = handleMicUtterance(samples, { onset: { gazeActor: "nurse", phase: "history", at: Date.now() } });
      assert.equal((await p2).drained, "busy");
      setTimeout(() => {
        resolveOnset({ gazeActor: "patient", phase: "history", at: Date.now() });
        release();
      }, 30).unref?.();
      const r1 = await p1;
      assert.ok(r1 && !r1.drained, `first must complete, got ${JSON.stringify(r1)}`);
      assert.equal(transcribes, 1);
      assert.equal(exam.recorded.utterances.length, 1);
      assert.equal(exam.recorded.utterances[0].gazeActor, "patient");
      // No live gaze re-read: the fresh onset snapshot locks the route.
      assert.equal(exam.recorded.healthCalls, 0);
      assert.equal(bridgeState.busy, false);
    });
  } finally { await exam.close(); }
});

test("(l2) chained in-flight: slow first turn is awaited, never dropped", async () => {
  const exam = await startFakeExam({ gaze: "patient" });
  try {
    await withBridges({ exam: exam.base }, async () => {
      let release;
      const gate = new Promise((r) => { release = r; });
      let transcribes = 0;
      setTranscribeForTests(async () => { transcribes++; if (transcribes === 1) await gate; return "slow words"; });
      // One HTTP chunk, two completed utterances: the second drains on
      // the synchronously-claimed lock while the first transcribes.
      const all = int16ToBytes(concatSamples(minUtt(), minUtt()));
      const mic = await startFakeMic([all], [5]);
      try {
        process.env.OPENCLOUDXR_BASE_URL = mic.base;
        setTimeout(() => release(), 150).unref?.();
        const stats = await streamMicOnce(new AbortController().signal);
        assert.equal(stats.utterances, 2);
        assert.equal(transcribes, 1);
        assert.equal(exam.recorded.utterances.length, 1);
        // End-of-stream waited for the chained turn: the reply spoke.
        assert.equal(exam.recorded.speaks.length, 1);
        assert.equal(exam.recorded.utterances[0].gazeActor, "patient");
      } finally { await mic.close(); }
    });
  } finally { await exam.close(); }
});

test("(l3) pending-tts waits for open capture, never overlaps it", async () => {
  const job = { actor: "nurse", text: "Take a slow breath.", anim: "nod" };
  const exam = await startFakeExam({ gaze: "patient", pendingJob: job, pendingDelayMs: 80 });
  try {
    await withBridges({ exam: exam.base }, async () => {
      // Open VAD capture: the tick skips before any fetch.
      bridgeState.capturing = true;
      assert.equal(await drainPendingTts(), 0);
      assert.equal(exam.recorded.pendingCalls, 0);
      assert.equal(exam.recorded.speaks.length, 0);
      assert.equal(bridgeState.busy, false);
      // Capture starts mid-fetch: the fetched job is kept, not spoken.
      bridgeState.capturing = false;
      const pending = drainPendingTts();
      await new Promise((r) => setTimeout(r, 10));
      bridgeState.capturing = true;
      assert.equal(await pending, 0);
      assert.equal(exam.recorded.pendingCalls, 1);
      assert.equal(exam.recorded.speaks.length, 0);
      assert.equal(bridgeState.busy, false);
      // Capture over: the cached job speaks exactly once.
      bridgeState.capturing = false;
      assert.equal(await drainPendingTts(), 1);
      assert.equal(exam.recorded.speaks.length, 1);
      assert.equal(exam.recorded.speaks[0].actor, "nurse");
      assert.equal(bridgeState.busy, false);
    });
  } finally { await exam.close(); }
});

test("(l4) stalled empty pending-tts GET holds no turn lock; mic stays live", async () => {
  // Regression: the old code set bridgeState.busy before awaiting the
  // pending-tts GET, so a stalled endpoint hard-muted the mic (streamMicOnce
  // drained PCM while busy). The GET must be a lock-free peek.
  const exam = await startFakeExam({ gaze: "patient", pendingJob: null, pendingDelayMs: 300 });
  try {
    await withBridges({ exam: exam.base }, async () => {
      const pending = drainPendingTts();
      await new Promise((r) => setTimeout(r, 50)); // GET still in flight
      assert.equal(exam.recorded.pendingCalls, 1);
      assert.equal(bridgeState.busy, false);
      assert.equal(shouldDrainMic(), null);
      // A mic utterance starting mid-poll still runs to completion.
      const r = await handleMicUtterance(loudSamples(4800));
      assert.ok(r && !r.drained && !r.skipped, `mic turn must complete, got ${JSON.stringify(r)}`);
      assert.equal(r.reply?.text, "Canned.");
      assert.equal(await pending, 0); // empty queue: nothing to speak
      assert.equal(exam.recorded.speaks.length, 1); // only the mic reply
      assert.equal(bridgeState.busy, false);
    });
  } finally { await exam.close(); }
});

test("(l5) blocked tick issues no fetch; overlapping ticks coalesce", async () => {
  const job = { actor: "nurse", text: "Breathe slowly.", anim: "nod" };
  const exam = await startFakeExam({ gaze: "patient", pendingJob: job, pendingDelayMs: 60 });
  try {
    await withBridges({ exam: exam.base }, async () => {
      // Held turn: the tick skips before any fetch, and never touches the
      // caller's lock.
      bridgeState.busy = true;
      assert.equal(await drainPendingTts(), 0);
      assert.equal(exam.recorded.pendingCalls, 0);
      assert.equal(exam.recorded.speaks.length, 0);
      assert.equal(bridgeState.busy, true);
      bridgeState.busy = false;
      // Two ticks in the same window: one fetch, one synth, one speak.
      let syntheses = 0;
      setSynthesizeForTests(async () => {
        syntheses++;
        return { wav: makeToneWav("queued"), visemes: null, engine: "test-tts" };
      });
      const a = drainPendingTts();
      const b = drainPendingTts(); // same tick: coalesced by the poll lock
      const [ra, rb] = await Promise.all([a, b]);
      assert.equal(ra + rb, 1);
      assert.equal(syntheses, 1);
      assert.equal(exam.recorded.pendingCalls, 1);
      assert.equal(exam.recorded.speaks.length, 1);
      assert.equal(exam.recorded.speaks[0].text, "Breathe slowly.");
      assert.equal(bridgeState.busy, false);
    });
  } finally { await exam.close(); }
});

test("(l6) uncertain speak failure (HTTP 500) arms the echo guard, drops once", async () => {
  // The server received the WAV but answered 500: it may already be
  // playing, so the mic must stay inhibited; the job must not be retried
  // (replaying could speak twice).
  const job = { actor: "patient", text: "Queued line.", anim: "nod" };
  const exam = await startFakeExam({ gaze: "patient", pendingJob: job, speakStatus: 500 });
  try {
    await withBridges({ exam: exam.base }, async () => {
      assert.equal(isSuppressed(), false);
      assert.equal(await drainPendingTts(), 0);
      assert.equal(exam.recorded.speaks.length, 1); // attempted exactly once
      assert.equal(isSuppressed(), true); // guard armed despite the failure
      assert.equal(bridgeState.busy, false);
      // No retry storm: the failed job was dropped, not requeued.
      assert.equal(await drainPendingTts(), 0);
      assert.equal(exam.recorded.speaks.length, 1);
    });
  } finally { await exam.close(); }
});

test("(l7) unreachable speak failure keeps the job; it speaks on recovery", async () => {
  // Connection refused before any response: the server never got the WAV,
  // so no guard is armed and the job is kept for the next tick.
  const job = { actor: "patient", text: "Queued line.", anim: "nod" };
  const srv = await startFakeExam({ gaze: "patient", pendingJob: job, pendingDelayMs: 80 });
  try {
    await withBridges({ exam: srv.base }, async () => {
      // Cache a job via a mid-fetch capture (l3 pattern), then lose the server.
      const first = drainPendingTts();
      await new Promise((r) => setTimeout(r, 10));
      bridgeState.capturing = true;
      assert.equal(await first, 0);
      assert.equal(srv.recorded.pendingCalls, 1);
      assert.equal(srv.recorded.speaks.length, 0);
      bridgeState.capturing = false;
      process.env.EXAM_DEMO_URL = "http://127.0.0.1:1"; // nothing listens: refused
      assert.equal(await drainPendingTts(), 0); // speak refused: requeued
      assert.equal(isSuppressed(), false); // nothing can be playing: no guard
      assert.equal(bridgeState.busy, false);
      // Server back: the requeued job speaks exactly once, with no refetch.
      const back = await startFakeExam({ gaze: "patient", pendingJob: null });
      try {
        process.env.EXAM_DEMO_URL = back.base;
        assert.equal(await drainPendingTts(), 1);
        assert.equal(back.recorded.speaks.length, 1);
        assert.equal(back.recorded.speaks[0].text, "Queued line.");
        assert.equal(back.recorded.pendingCalls, 0); // served from cache
      } finally { await back.close(); }
      assert.equal(bridgeState.busy, false);
    });
  } finally { await srv.close(); }
});
