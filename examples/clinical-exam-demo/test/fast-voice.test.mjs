// CLINIC_LOW_LATENCY=1 fast-path tests: earlier speculation, settled+
// complete-gated early close (stock 400 ms hang otherwise), settled-only
// renewal after resumed speech, no double decode on HTTP-empty, parallel
// STT start, and per-turn timing telemetry (never transcript text).
// Offline (fake localhost servers / injected transcribers only).
// Run: node --test test/fast-voice.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { VadSegmenter, FRAME_MS } from "../vad.mjs";
import {
  bridgeState,
  resetBridgeStateForTests,
  resetOnsetGazeForTests,
  setOnsetGazeForTests,
  resetVoiceStatusForTests,
  resetPendingPollForTests,
  resetSpeechOutputForTests,
  resetEarlySttForTests,
  setEarlySttTranscribeForTests,
  setTranscribeForTests,
  setSynthesizeForTests,
  makeToneWav,
  maybeStartEarlyStt,
  takeEarlyStt,
  maybeEarlyCloseLowLatency,
  lowLatencyEarlyCloseSafe,
  lowLatencyEnabled,
  earlySttEnabled,
  handleMicUtterance,
  streamMicOnce,
  transcribeUtterance,
  peekLastTurnTiming,
  LOW_LATENCY_STT_BUDGET_MS,
  LOW_LATENCY_EARLY_SILENCE_MS,
  LOW_LATENCY_EARLY_CLOSE_SILENCE_MS,
  LOW_LATENCY_CLOSE_WAIT_MS,
  EARLY_STT_SILENCE_MS,
} from "../voice-bridge.mjs";

const RATE = 16000;
const FRAME = 320;

function loudFrame(freq = 440, amp = 12000) {
  const out = new Int16Array(FRAME);
  for (let i = 0; i < FRAME; i++) {
    out[i] = Math.round(Math.sin((2 * Math.PI * freq * i) / RATE) * amp);
  }
  return out;
}
const silenceFrame = () => new Int16Array(FRAME);

function feedFrames(vad, frames) {
  const done = [];
  for (const f of frames) {
    const utt = vad.pushFrame(f);
    if (utt) done.push(utt);
  }
  return done;
}
const loudRun = (n) => Array.from({ length: n }, () => loudFrame());
const silenceRun = (n) => Array.from({ length: n }, () => silenceFrame());

function startFakeExam(opts = {}) {
  const recorded = { voiceStatus: [], speaks: [], utterances: [] };
  const server = createHttpServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = body ? JSON.parse(body) : {};
    const url = new URL(req.url, "http://localhost");
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (req.method === "GET" && url.pathname === "/health") {
      send(200, { ok: true, phase: "history", gazeActor: opts.gaze || "patient" });
      return;
    }
    if (req.method === "POST" && url.pathname === "/hook/utterance") {
      recorded.utterances.push(json);
      send(200, { ok: true, reply: { actor: "patient", text: "Canned.", anim: "nod", source: "scripted", llmStats: null } });
      return;
    }
    if (req.method === "POST" && url.pathname === "/hook/speak") {
      recorded.speaks.push(json);
      send(200, { ok: true });
      return;
    }
    if (req.method === "POST" && url.pathname === "/hook/voice-status") {
      if (opts.statusDelayMs && (!opts.statusDelayStages || opts.statusDelayStages.includes(json?.stage))) {
        await new Promise((r) => setTimeout(r, opts.statusDelayMs));
      }
      recorded.voiceStatus.push(json);
      send(200, { ok: true });
      return;
    }
    send(404, { ok: false });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}`,
        recorded,
        async close() {
          server.closeAllConnections?.();
          await new Promise((r) => server.close(r));
        },
      });
    });
  });
}

async function withEnv(env, fn) {
  const keys = [...new Set(["CLINIC_LOW_LATENCY", "CLINIC_EARLY_STT", ...Object.keys(env)])];
  const prev = {};
  for (const k of keys) prev[k] = process.env[k];
  // Fast flags default OFF in every test unless explicitly set above.
  delete process.env.CLINIC_LOW_LATENCY;
  delete process.env.CLINIC_EARLY_STT;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const resetAll = () => {
    resetVoiceStatusForTests();
    resetOnsetGazeForTests();
    resetBridgeStateForTests();
    resetPendingPollForTests();
    resetEarlySttForTests();
  };
  resetAll();
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    resetAll();
    setEarlySttTranscribeForTests(null);
    setTranscribeForTests(null);
    setSynthesizeForTests(null);
    resetSpeechOutputForTests();
  }
}

const FAST = { CLINIC_LOW_LATENCY: "1", STT_BASE_URL: "http://127.0.0.1:9/v1", CLINIC_REQUIRE_GAZE: undefined };
const instantTts = async () => ({ wav: makeToneWav("hi"), visemes: null, engine: "test-tts" });

test("(f1) opt-in gates and early-close completeness guard", async () => {
  await withEnv({}, async () => {
    assert.equal(lowLatencyEnabled(), false);
    assert.equal(earlySttEnabled(), false);
  });
  await withEnv({ CLINIC_LOW_LATENCY: "1" }, async () => {
    assert.equal(lowLatencyEnabled(), true);
    // Fast mode includes tuned early speculation even without the old flag.
    assert.equal(earlySttEnabled(), true);
  });
  assert.equal(LOW_LATENCY_STT_BUDGET_MS, 300);
  assert.equal(LOW_LATENCY_EARLY_CLOSE_SILENCE_MS, 260);
  assert.ok(LOW_LATENCY_EARLY_SILENCE_MS < LOW_LATENCY_EARLY_CLOSE_SILENCE_MS);
  assert.ok(LOW_LATENCY_EARLY_CLOSE_SILENCE_MS < 400, "early close must beat the stock hang");
  assert.ok(LOW_LATENCY_CLOSE_WAIT_MS <= LOW_LATENCY_STT_BUDGET_MS);
  assert.ok(EARLY_STT_SILENCE_MS > LOW_LATENCY_EARLY_SILENCE_MS);
  // Only well-formed complete questions may close early: '?' terminated,
  // or unpunctuated interrogatives with a complete (non-fragment) tail.
  for (const t of [
    "What is his pulse?",
    "Where does it hurt?",
    "What is his pulse",
    "Where does it hurt",
    "Is his temperature normal?",
    "How bad is the pain?",
    "Are you in pain?",
  ]) {
    assert.equal(lowLatencyEarlyCloseSafe(t), true, `expected safe: ${t}`);
  }
  // Statements, imperatives, fragments, dangling punctuation, unreliable
  // transcripts, and '.'/'!'-terminated text (Whisper emits '.' at pauses;
  // '.' alone is never proof of completion) must wait for the stock hang
  // (the same settled speculation is then reused at closure).
  for (const t of [
    "",
    ".",
    "Yes",
    "How bad",
    "How bad?",
    "What is his",
    "Where does it hurt and",
    "How does it feel,",
    "Wait...",
    "Where is the",
    "Thank you",
    "Clinical interview.",
    "What are the latest titles in PAL?",
    "Where does it hurt and how does the pressure right now?",
    "No pain today.",
    "Chest pain.",
    "His temperature is 38 degrees",
    "What is his pulse.",
    "What is his pulse!",
    "I am",
    "Give me",
    "Help him",
    "Show them",
    "Can you help him?",
    "hurts -",
    "Where does it hurt -",
    "What is his pulse —",
  ]) {
    assert.equal(lowLatencyEarlyCloseSafe(t), false, `expected unsafe: ${t}`);
  }
});

test("(f2) speculation starts earlier in fast mode, stock threshold otherwise", async () => {
  await withEnv(FAST, async () => {
    let calls = 0;
    setEarlySttTranscribeForTests(async () => { calls++; return "What is his pulse?"; });
    setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
    const vad = new VadSegmenter();
    feedFrames(vad, loudRun(15));
    feedFrames(vad, silenceRun(6)); // 120 ms exactly: not strictly over
    assert.equal(maybeStartEarlyStt(vad), null);
    assert.equal(calls, 0);
    feedFrames(vad, silenceRun(1)); // 140 ms: fires in fast mode
    assert.ok(maybeStartEarlyStt(vad));
    assert.equal(calls, 1);
  });
  await withEnv(
    { CLINIC_EARLY_STT: "1", STT_BASE_URL: "http://127.0.0.1:9/v1", CLINIC_REQUIRE_GAZE: undefined },
    async () => {
      let calls = 0;
      setEarlySttTranscribeForTests(async () => { calls++; return "x y"; });
      setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
      const vad = new VadSegmenter();
      feedFrames(vad, loudRun(15));
      feedFrames(vad, silenceRun(7)); // 140 ms: still below the stock >200 ms
      assert.equal(maybeStartEarlyStt(vad), null);
      feedFrames(vad, silenceRun(4)); // 220 ms: stock threshold fires
      assert.ok(maybeStartEarlyStt(vad));
      assert.equal(calls, 1);
    },
  );
});

test("(f3) settled complete speculation closes early; text reused exactly", async () => {
  await withEnv(FAST, async () => {
    setEarlySttTranscribeForTests(async () => "What is his pulse?");
    setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
    const vad = new VadSegmenter();
    feedFrames(vad, loudRun(15));
    feedFrames(vad, silenceRun(7));
    const p = maybeStartEarlyStt(vad);
    assert.ok(p);
    await p; // settled
    // 140 ms of silence: below the early-close floor, capture continues.
    assert.equal(maybeEarlyCloseLowLatency(vad), null);
    assert.equal(vad.inSpeech, true);
    feedFrames(vad, silenceRun(5)); // 240 ms total: still below the 260 ms floor
    assert.equal(maybeEarlyCloseLowLatency(vad), null);
    assert.equal(vad.inSpeech, true);
    feedFrames(vad, silenceRun(1)); // 260 ms total
    const early = maybeEarlyCloseLowLatency(vad);
    assert.ok(early?.samples, "must early-close at 260 ms of silence");
    assert.equal(early.trailingSilenceMs, 260);
    assert.equal(early.samples.length, 15 * FRAME);
    assert.equal(vad.inSpeech, false);
    assert.equal(await takeEarlyStt(early.samples), "What is his pulse?");
  });
});

test("(f4) incomplete prefix blocks early close; settled renewal after resume", async () => {
  await withEnv(FAST, async () => {
    let calls = 0;
    setEarlySttTranscribeForTests(async () => {
      calls++;
      return calls === 1 ? "What is his" : "What is his pulse?";
    });
    setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
    const vad = new VadSegmenter();
    feedFrames(vad, loudRun(15));
    feedFrames(vad, silenceRun(7));
    await maybeStartEarlyStt(vad);
    assert.equal(calls, 1);
    feedFrames(vad, silenceRun(6)); // 260 ms, but prefix is a fragment
    assert.equal(maybeEarlyCloseLowLatency(vad), null);
    assert.equal(vad.inSpeech, true, "fragment pauses must not clip the sentence");
    // Speech resumes: the settled speculation is stale and invalidated.
    feedFrames(vad, loudRun(5));
    assert.equal(maybeStartEarlyStt(vad), null);
    // Final pause: fast mode may renew because the first decode had
    // settled (one-slot server idle), capped per utterance.
    feedFrames(vad, silenceRun(7));
    const p2 = maybeStartEarlyStt(vad);
    assert.ok(p2, "settled-invalidated speculation must be renewable in fast mode");
    await p2;
    assert.equal(calls, 2);
    feedFrames(vad, silenceRun(6)); // 260 ms total
    const early = maybeEarlyCloseLowLatency(vad);
    assert.ok(early?.samples);
    assert.equal(await takeEarlyStt(early.samples), "What is his pulse?");
  });
});

test("(f5) in-flight speculation never renews and aborts on resume", async () => {
  await withEnv(FAST, async () => {
    let calls = 0;
    let seenSignal = null;
    setEarlySttTranscribeForTests((_samples, { signal } = {}) => {
      calls++;
      seenSignal = signal;
      return new Promise((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });
    setOnsetGazeForTests({ gazeActor: "nurse", phase: "history", at: Date.now() });
    const vad = new VadSegmenter();
    feedFrames(vad, loudRun(15));
    feedFrames(vad, silenceRun(7));
    const p = maybeStartEarlyStt(vad);
    assert.ok(p);
    p.catch(() => {});
    feedFrames(vad, loudRun(5)); // resume while decode still in flight
    assert.equal(maybeStartEarlyStt(vad), null);
    assert.equal(seenSignal?.aborted, true, "stale in-flight speculation must abort");
    await p.catch(() => null);
    feedFrames(vad, silenceRun(10)); // 200 ms final pause
    assert.equal(maybeStartEarlyStt(vad), null, "no renewal behind a still-decoding stale request");
    assert.equal(calls, 1);
    assert.equal(maybeEarlyCloseLowLatency(vad), null);
  });
});

test("(f6) early close and speculation stay off outside fast mode; gaze gates", async () => {
  // Stock early-STT mode: settled complete speculation still waits for hang.
  await withEnv(
    { CLINIC_EARLY_STT: "1", STT_BASE_URL: "http://127.0.0.1:9/v1", CLINIC_REQUIRE_GAZE: undefined },
    async () => {
      setEarlySttTranscribeForTests(async () => "What is his pulse?");
      setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
      const vad = new VadSegmenter();
      feedFrames(vad, loudRun(15));
      feedFrames(vad, silenceRun(11));
      await maybeStartEarlyStt(vad);
      assert.equal(maybeEarlyCloseLowLatency(vad), null);
      assert.equal(vad.inSpeech, true);
    },
  );
  // Fast mode without a current patient/nurse onset gaze: no speculation,
  // no early close (wrong-gaze safeguard).
  await withEnv(FAST, async () => {
    let calls = 0;
    setEarlySttTranscribeForTests(async () => { calls++; return "What is his pulse?"; });
    const vad = new VadSegmenter();
    feedFrames(vad, loudRun(15));
    feedFrames(vad, silenceRun(15));
    assert.equal(maybeStartEarlyStt(vad), null);
    assert.equal(maybeEarlyCloseLowLatency(vad), null);
    assert.equal(calls, 0);
  });
});

test("(f7) fast start: STT does not wait behind the transcribing status POST", async () => {
  const exam = await startFakeExam({ statusDelayMs: 300, statusDelayStages: ["transcribing"] });
  try {
    await withEnv(
      { CLINIC_LOW_LATENCY: "1", EXAM_DEMO_URL: exam.base, CLINIC_REQUIRE_GAZE: undefined },
      async () => {
        setTranscribeForTests(async () => {
          await new Promise((r) => setTimeout(r, 15));
          return "What is his pulse?";
        });
        setSynthesizeForTests(instantTts);
        setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
        const samples = new Int16Array(FRAME * 30);
        samples.set(loudFrame(), 0);
        const r = await handleMicUtterance(samples);
        assert.ok(r && r.reply, `reply expected, got ${JSON.stringify(r)}`);
        assert.equal(r.timing.sttPath, "full");
        assert.ok(
          r.timing.closeToTranscriptMs < 250,
          `transcript must not wait 300ms status RTT, took ${r.timing.closeToTranscriptMs}ms`,
        );
        // Status order is still preserved by the serialized poster.
        const stages = exam.recorded.voiceStatus.map((s) => s.stage);
        assert.ok(stages.indexOf("transcribing") < stages.indexOf("speaking"), `stages=${stages}`);
        assert.equal(exam.recorded.utterances.length, 1);
      },
    );
  } finally {
    await exam.close();
  }
});

test("(f8) per-turn telemetry carries timings and never transcript text", async () => {
  const exam = await startFakeExam();
  try {
    await withEnv(
      { CLINIC_LOW_LATENCY: "1", EXAM_DEMO_URL: exam.base, CLINIC_REQUIRE_GAZE: undefined },
      async () => {
        const secretWords = "zebra xray phrase";
        setTranscribeForTests(async () => secretWords);
        setSynthesizeForTests(instantTts);
        setOnsetGazeForTests({ gazeActor: "nurse", phase: "history", at: Date.now() });
        const lines = [];
        const prevError = console.error;
        console.error = (...a) => lines.push(a.join(" "));
        let r;
        try {
          r = await handleMicUtterance(new Int16Array(FRAME * 30));
        } finally {
          console.error = prevError;
        }
        assert.ok(r && r.reply);
        const transcribed = lines.find((l) => l.includes("[bridge] transcribed"));
        assert.ok(transcribed, `transcribed log line expected: ${lines.join(" | ")}`);
        for (const field of ["closeToTranscriptMs=", "sttPath=full", "lowLatency=1", "audioMs=", "budgetMs=300", "gaze=nurse"]) {
          assert.ok(transcribed.includes(field), `missing ${field} in: ${transcribed}`);
        }
        assert.ok(!transcribed.includes("zebra"), "log must never carry speech text");
        assert.ok(!lines.join("\n").includes("zebra xray phrase"), "no log line may carry speech text");
        const timing = peekLastTurnTiming();
        assert.ok(timing, "last turn timing recorded");
        assert.equal(timing.outcome, "reply");
        assert.equal(timing.lowLatency, 1);
        assert.equal(typeof timing.closeToTranscriptMs, "number");
        assert.ok(!("text" in timing) && !("transcript" in timing));
        assert.deepEqual(r.timing, timing);
      },
    );
  } finally {
    await exam.close();
  }
});

test("(f9) pending speculation at closure waits the fast bound, then authoritative", async () => {
  const exam = await startFakeExam();
  try {
    await withEnv(
      { CLINIC_LOW_LATENCY: "1", STT_BASE_URL: "http://127.0.0.1:9/v1", EXAM_DEMO_URL: exam.base, CLINIC_REQUIRE_GAZE: undefined },
      async () => {
        let speculativeSignal = null;
        setEarlySttTranscribeForTests((_s, { signal } = {}) => {
          speculativeSignal = signal;
          return new Promise((resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        });
        let normalCalls = 0;
        setTranscribeForTests(async () => { normalCalls++; return "authoritative words"; });
        setSynthesizeForTests(instantTts);
        setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
        const vad = new VadSegmenter();
        feedFrames(vad, loudRun(15));
        feedFrames(vad, silenceRun(7));
        const p = maybeStartEarlyStt(vad);
        assert.ok(p);
        p.catch(() => {});
        const done = feedFrames(vad, silenceRun(13)); // 140 + 260 = 400 ms hang closure
        assert.equal(done.length, 1);
        const r = await handleMicUtterance(done[0]);
        assert.ok(r && r.reply, `reply expected, got ${JSON.stringify(r)}`);
        assert.equal(normalCalls, 1);
        assert.equal(speculativeSignal?.aborted, true);
        assert.equal(r.timing.earlyHit, 0);
        assert.ok(r.timing.earlyWaitMs >= 280, `fast close wait expected, got ${r.timing.earlyWaitMs}`);
        assert.ok(r.timing.earlyWaitMs < 2500);
      },
    );
  } finally {
    await exam.close();
  }
});

test("(f10) HTTP-empty does not run a second decoder in fast mode; fast failure may", async () => {
  let hits = 0;
  const sttServer = createHttpServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    hits++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ text: "" }));
  });
  await new Promise((resolve) => sttServer.listen(0, "127.0.0.1", resolve));
  const sttBase = `http://127.0.0.1:${sttServer.address().port}/v1`;
  const samples = new Int16Array(FRAME * 5).fill(1000);
  try {
    // Fast mode: server decoded and returned empty -> null, no binary spawn
    // (/bin/echo would otherwise produce a bogus non-empty "transcript").
    await withEnv(
      { CLINIC_LOW_LATENCY: "1", STT_BASE_URL: sttBase, SPEECH_CPP_BIN: "/bin/echo", CLINIC_REQUIRE_GAZE: undefined },
      async () => {
        assert.equal(await transcribeUtterance(samples), null);
        assert.equal(hits, 1);
      },
    );
    // Stock mode: binary fallback after HTTP-empty is unchanged.
    await withEnv(
      { STT_BASE_URL: sttBase, SPEECH_CPP_BIN: "/bin/echo", CLINIC_REQUIRE_GAZE: undefined },
      async () => {
        const text = await transcribeUtterance(samples);
        assert.ok(text && text.includes("utt.wav"), `stock fallback expected, got ${text}`);
        assert.equal(hits, 2);
      },
    );
    // Fast mode: fast transport failure still gets the binary rescue.
    await withEnv(
      { CLINIC_LOW_LATENCY: "1", STT_BASE_URL: "http://127.0.0.1:1/v1", SPEECH_CPP_BIN: "/bin/echo", CLINIC_REQUIRE_GAZE: undefined },
      async () => {
        const text = await transcribeUtterance(samples);
        assert.ok(text && text.includes("utt.wav"), `fast-fail rescue expected, got ${text}`);
      },
    );
  } finally {
    sttServer.closeAllConnections?.();
    await new Promise((r) => sttServer.close(r));
  }
});

test("(f11) empty transcript records timing and stays listening", async () => {
  const exam = await startFakeExam();
  try {
    await withEnv(
      { CLINIC_LOW_LATENCY: "1", EXAM_DEMO_URL: exam.base, CLINIC_REQUIRE_GAZE: undefined },
      async () => {
        setTranscribeForTests(async () => "");
        setSynthesizeForTests(instantTts);
        const r = await handleMicUtterance(new Int16Array(FRAME * 30));
        assert.equal(r.skipped, "empty-transcript");
        assert.equal(r.timing.outcome, "empty-transcript");
        assert.equal(typeof r.timing.closeToTranscriptMs, "number");
        assert.equal(peekLastTurnTiming().outcome, "empty-transcript");
        assert.equal(exam.recorded.utterances.length, 0);
      },
    );
  } finally {
    await exam.close();
  }
});

test("(f12) streamed live speech closes early on settled speculation", async () => {
  const exam = await startFakeExam({ gaze: "patient" });
  // Fake mic: one 20 ms frame per chunk, 30 ms wall gap (realtime-ish).
  const frameBytes = (frame) => {
    const buf = Buffer.alloc(frame.length * 2);
    for (let i = 0; i < frame.length; i++) buf.writeInt16LE(frame[i], i * 2);
    return buf;
  };
  const chunks = [
    ...loudRun(25).map(frameBytes),
    ...silenceRun(20).map(frameBytes),
  ];
  const micServer = createHttpServer(async (req, res) => {
    res.writeHead(200, { "Content-Type": "audio/L16", "Cache-Control": "no-store" });
    for (const chunk of chunks) {
      await new Promise((r) => setTimeout(r, 30));
      res.write(chunk);
    }
    res.end();
  });
  await new Promise((resolve) => micServer.listen(0, "127.0.0.1", resolve));
  try {
    await withEnv(
      {
        CLINIC_LOW_LATENCY: "1",
        STT_BASE_URL: "http://127.0.0.1:9/v1",
        EXAM_DEMO_URL: exam.base,
        OPENCLOUDXR_BASE_URL: `http://127.0.0.1:${micServer.address().port}`,
        BRIDGE_ECHO_TAIL_MS: "60",
        CLINIC_REQUIRE_GAZE: undefined,
      },
      async () => {
        let earlyCalls = 0;
        let normalCalls = 0;
        setEarlySttTranscribeForTests(async () => { earlyCalls++; return "What is his pulse?"; });
        setTranscribeForTests(async () => { normalCalls++; return "should not happen"; });
        setSynthesizeForTests(instantTts);
        const stats = await streamMicOnce(new AbortController().signal);
        assert.equal(stats.utterances, 1);
        assert.equal(exam.recorded.utterances.length, 1);
        assert.equal(exam.recorded.utterances[0].text, "What is his pulse?");
        assert.equal(earlyCalls, 1);
        assert.equal(normalCalls, 0, "settled speculation must be reused, not re-decoded");
        const timing = peekLastTurnTiming();
        assert.ok(timing, "streamed turn timing recorded");
        assert.equal(timing.earlyHit, 1);
        assert.equal(timing.sttPath, "early");
        assert.ok(
          timing.hangMs >= LOW_LATENCY_EARLY_CLOSE_SILENCE_MS && timing.hangMs < 400,
          `early close must beat the 400ms hang, hangMs=${timing.hangMs}`,
        );
        assert.ok(
          timing.hangMs + timing.closeToTranscriptMs <= LOW_LATENCY_STT_BUDGET_MS + 120,
          `last-voiced-to-transcript ${timing.hangMs}+${timing.closeToTranscriptMs}ms over budget envelope`,
        );
        assert.equal(bridgeState.busy, false);
      },
    );
  } finally {
    micServer.closeAllConnections?.();
    await new Promise((r) => micServer.close(r));
    await exam.close();
  }
});

test("(f13) stale settled spec cannot early-close a different prefix with same frame count", async () => {
  await withEnv(FAST, async () => {
    setEarlySttTranscribeForTests(async () => "What is his pulse?");
    setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
    // Utterance A settles a complete-question speculation.
    const vadA = new VadSegmenter();
    feedFrames(vadA, loudRun(15));
    feedFrames(vadA, silenceRun(7));
    await maybeStartEarlyStt(vadA);
    // Utterance B: different samples (220 Hz, quieter) but the same
    // speech-frame count and 260 ms of trailing silence. Frame-count
    // equality alone must never let A's spec flush (truncate) B.
    const vadB = new VadSegmenter();
    feedFrames(vadB, Array.from({ length: 15 }, () => loudFrame(220, 9000)));
    feedFrames(vadB, silenceRun(13));
    assert.equal(maybeEarlyCloseLowLatency(vadB), null, "stale spec must not authorize B's close");
    assert.equal(vadB.inSpeech, true, "B capture must survive a stale-spec close attempt");
    // A's own capture still closes early on its exact samples.
    feedFrames(vadA, silenceRun(6)); // 260 ms total
    const early = maybeEarlyCloseLowLatency(vadA);
    assert.ok(early?.samples, "matching prefix must still early-close");
    assert.equal(await takeEarlyStt(early.samples), "What is his pulse?");
  });
});

test("(f14) '.'-terminated speculation waits for the 400 ms stock hang, then reuses exactly", async () => {
  await withEnv(FAST, async () => {
    // Whisper often emits '.' at a mid-sentence pause; '.' alone must not
    // trigger early closure even for interrogative wording.
    setEarlySttTranscribeForTests(async () => "What is his pulse.");
    setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
    const vad = new VadSegmenter();
    feedFrames(vad, loudRun(15));
    feedFrames(vad, silenceRun(7));
    await maybeStartEarlyStt(vad);
    feedFrames(vad, silenceRun(6)); // 260 ms: floor reached, '.' still blocks
    assert.equal(maybeEarlyCloseLowLatency(vad), null);
    assert.equal(vad.inSpeech, true, "'.'-terminated prefix must not be clipped at 260 ms");
    const done = feedFrames(vad, silenceRun(7)); // 400 ms stock hang
    assert.equal(done.length, 1);
    assert.equal(done[0].length, 15 * FRAME);
    assert.equal(await takeEarlyStt(done[0]), "What is his pulse.");
  });
});
