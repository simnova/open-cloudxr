// Early-STT speculation tests (opt-in CLINIC_EARLY_STT=1).
// Local loopback HTTP Whisper overlaps recognition with the 400 ms VAD
// hang silence; the cached text is reused only on exact Int16Array
// identity and never triggers a reply before closure.
// Run: node --test test/early-stt.test.mjs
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
  handleMicUtterance,
  sttBaseIsLoopback,
  invalidateEarlySttForTests,
  beginOnsetGazeForTests,
  EARLY_STT_SILENCE_MS,
  EARLY_STT_CLOSE_WAIT_MS,
} from "../voice-bridge.mjs";

const RATE = 16000;
const FRAME = 320;

function loudFrame(freq = 440, amp = 12000) {
  const out = new Int16Array(FRAME);
  for (let i = 0; i < FRAME; i++) {
    out[i] = Math.round((Math.sin((2 * Math.PI * freq * i) / RATE) * amp));
  }
  return out;
}
const silenceFrame = () => new Int16Array(FRAME);

// Drive whole frames; collect closed utterances.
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

function startFakeExam() {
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
      send(200, { ok: true, phase: "history", gazeActor: "patient" });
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
  const prev = {};
  for (const k of Object.keys(env)) {
    prev[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  resetVoiceStatusForTests();
  resetOnsetGazeForTests();
  resetBridgeStateForTests();
  resetPendingPollForTests();
  resetEarlySttForTests();
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(env)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    resetVoiceStatusForTests();
    resetOnsetGazeForTests();
    resetBridgeStateForTests();
    resetPendingPollForTests();
    resetEarlySttForTests();
    setEarlySttTranscribeForTests(null);
    setTranscribeForTests(null);
    setSynthesizeForTests(null);
    resetSpeechOutputForTests();
  }
}

test("(e1) exact match: speculation reused, normal STT skipped", async () => {
  await withEnv(
    { CLINIC_EARLY_STT: "1", STT_BASE_URL: "http://127.0.0.1:9/v1", CLINIC_REQUIRE_GAZE: undefined },
    async () => {
      let earlyCalls = 0;
      let normalCalls = 0;
      setEarlySttTranscribeForTests(async () => {
        earlyCalls++;
        return "early words";
      });
      setTranscribeForTests(async () => {
        normalCalls++;
        return "normal words";
      });
      setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
      const vad = new VadSegmenter();
      feedFrames(vad, silenceRun(2));
      feedFrames(vad, loudRun(15));
      feedFrames(vad, silenceRun(11)); // >200 ms trailing silence
      const p = maybeStartEarlyStt(vad);
      assert.ok(p, "must speculate after >200 ms silence");
      await p;
      // One speculation per utterance: a second tick reuses the slot.
      const p2 = maybeStartEarlyStt(vad);
      assert.equal(p2, p);
      assert.equal(earlyCalls, 1);
      // Close with the hang remainder (11 + 9 = 400 ms).
      const done = feedFrames(vad, silenceRun(9));
      assert.equal(done.length, 1);
      const cached = await takeEarlyStt(done[0]);
      assert.equal(cached, "early words");
      assert.equal(earlyCalls, 1);
    },
  );
});

test("(e2) resumed speech discards the speculation", async () => {
  await withEnv(
    { CLINIC_EARLY_STT: "1", STT_BASE_URL: "http://127.0.0.1:9/v1", CLINIC_REQUIRE_GAZE: undefined },
    async () => {
      let earlyCalls = 0;
      setEarlySttTranscribeForTests(async () => {
        earlyCalls++;
        return "stale words";
      });
      setOnsetGazeForTests({ gazeActor: "nurse", phase: "history", at: Date.now() });
      const vad = new VadSegmenter();
      feedFrames(vad, loudRun(15));
      feedFrames(vad, silenceRun(11));
      const p = maybeStartEarlyStt(vad);
      assert.ok(p);
      await p;
      assert.equal(earlyCalls, 1);
      // Speech resumes: the voiced prefix grows past the snapshot.
      feedFrames(vad, loudRun(5));
      // No second speculation for the same utterance.
      feedFrames(vad, silenceRun(11));
      assert.equal(maybeStartEarlyStt(vad), null);
      assert.equal(earlyCalls, 1);
      const done = feedFrames(vad, silenceRun(9));
      assert.equal(done.length, 1);
      assert.equal(await takeEarlyStt(done[0]), null);
    },
  );
});

test("(e3) gating: silence, speech, gaze, busy, suppressed, remote", async () => {
  await withEnv(
    { CLINIC_EARLY_STT: "1", STT_BASE_URL: "http://127.0.0.1:9/v1", CLINIC_REQUIRE_GAZE: undefined },
    async () => {
      let earlyCalls = 0;
      setEarlySttTranscribeForTests(async () => {
        earlyCalls++;
        return "x";
      });
      // No gaze yet: no speculation even past the silence threshold.
      const vad = new VadSegmenter();
      feedFrames(vad, loudRun(15));
      feedFrames(vad, silenceRun(11));
      assert.equal(maybeStartEarlyStt(vad), null);
      assert.equal(earlyCalls, 0);
      // Gaze away: still gated.
      setOnsetGazeForTests({ gazeActor: undefined, phase: "history", at: Date.now() });
      assert.equal(maybeStartEarlyStt(vad), null);
      // Valid gaze: speculates.
      setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
      assert.ok(maybeStartEarlyStt(vad));
      assert.equal(earlyCalls, 1);
      // Under-threshold silence: no speculation.
      resetEarlySttForTests();
      const vad2 = new VadSegmenter();
      feedFrames(vad2, loudRun(15));
      feedFrames(vad2, silenceRun(9)); // 180 ms
      assert.equal(maybeStartEarlyStt(vad2), null);
      // Min speech not satisfied: no speculation.
      resetEarlySttForTests();
      const vad3 = new VadSegmenter({ minFrames: 50 });
      feedFrames(vad3, loudRun(15));
      feedFrames(vad3, silenceRun(11));
      assert.equal(maybeStartEarlyStt(vad3), null);
      // Busy: no speculation (qualifying silence + speech + gaze).
      resetEarlySttForTests();
      const vadBusy = new VadSegmenter();
      feedFrames(vadBusy, loudRun(15));
      feedFrames(vadBusy, silenceRun(11));
      bridgeState.busy = true;
      try {
        assert.equal(maybeStartEarlyStt(vadBusy), null);
      } finally {
        bridgeState.busy = false;
      }
      // Suppressed (echo guard): no speculation.
      bridgeState.suppressUntil = Date.now() + 5000;
      try {
        assert.equal(maybeStartEarlyStt(vadBusy), null);
      } finally {
        bridgeState.suppressUntil = 0;
      }
      assert.equal(earlyCalls, 1);
    },
  );
  // Non-loopback STT base: no speculative calls at all.
  await withEnv(
    { CLINIC_EARLY_STT: "1", STT_BASE_URL: "https://example.com/v1", CLINIC_REQUIRE_GAZE: undefined },
    async () => {
      let earlyCalls = 0;
      setEarlySttTranscribeForTests(async () => {
        earlyCalls++;
        return "x";
      });
      setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
      const vad = new VadSegmenter();
      feedFrames(vad, loudRun(15));
      feedFrames(vad, silenceRun(15));
      assert.equal(maybeStartEarlyStt(vad), null);
      assert.equal(earlyCalls, 0);
    },
  );
});

test("(e4) disabled path: no speculation, normal STT used", async () => {
  const exam = await startFakeExam();
  try {
    await withEnv(
      { CLINIC_EARLY_STT: undefined, STT_BASE_URL: "http://127.0.0.1:9/v1", EXAM_DEMO_URL: exam.base, CLINIC_REQUIRE_GAZE: undefined },
      async () => {
        let earlyCalls = 0;
        let normalCalls = 0;
        setEarlySttTranscribeForTests(async () => {
          earlyCalls++;
          return "early words";
        });
        setTranscribeForTests(async () => {
          normalCalls++;
          return "normal words";
        });
        setSynthesizeForTests(async () => ({ wav: makeToneWav("hi"), visemes: null, engine: "test-tts" }));
        setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
        const vad = new VadSegmenter();
        feedFrames(vad, loudRun(15));
        feedFrames(vad, silenceRun(11));
        assert.equal(maybeStartEarlyStt(vad), null);
        const done = feedFrames(vad, silenceRun(9));
        assert.equal(done.length, 1);
        assert.equal(await takeEarlyStt(done[0]), null);
        const r = await handleMicUtterance(done[0]);
        assert.ok(r && r.reply, `reply expected, got ${JSON.stringify(r)}`);
        assert.equal(normalCalls, 1);
        assert.equal(earlyCalls, 0);
        assert.equal(r.reply.text, "Canned.");
      },
    );
  } finally {
    await exam.close();
  }
});

test("(e5) reuse path: no duplicate STT, reply only at closure", async () => {
  const exam = await startFakeExam();
  try {
    await withEnv(
      { CLINIC_EARLY_STT: "1", STT_BASE_URL: "http://127.0.0.1:9/v1", EXAM_DEMO_URL: exam.base, CLINIC_REQUIRE_GAZE: undefined },
      async () => {
        let earlyCalls = 0;
        let normalCalls = 0;
        setEarlySttTranscribeForTests(async () => {
          earlyCalls++;
          return "early hello";
        });
        setTranscribeForTests(async () => {
          normalCalls++;
          return "normal hello";
        });
        setSynthesizeForTests(async () => ({ wav: makeToneWav("hi"), visemes: null, engine: "test-tts" }));
        setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
        const vad = new VadSegmenter();
        feedFrames(vad, loudRun(15));
        feedFrames(vad, silenceRun(11));
        const p = maybeStartEarlyStt(vad);
        assert.ok(p);
        await p;
        // Speculation alone triggers no reply/LLM and no exam POST.
        assert.equal(exam.recorded.utterances.length, 0);
        assert.equal(exam.recorded.speaks.length, 0);
        const done = feedFrames(vad, silenceRun(9));
        assert.equal(done.length, 1);
        const r = await handleMicUtterance(done[0]);
        assert.ok(r && r.reply, `reply expected, got ${JSON.stringify(r)}`);
        assert.equal(earlyCalls, 1);
        assert.equal(normalCalls, 0);
        assert.equal(exam.recorded.utterances.length, 1);
        assert.equal(exam.recorded.speaks.length, 1);
      },
    );
  } finally {
    await exam.close();
  }
});

test("(e6) silence threshold is strictly over ~200 ms", async () => {
  // 10 frames = 200 ms exactly: must not speculate yet.
  assert.equal(10 * FRAME_MS, 200);
  await withEnv(
    { CLINIC_EARLY_STT: "1", STT_BASE_URL: "http://127.0.0.1:9/v1", CLINIC_REQUIRE_GAZE: undefined },
    async () => {
      let calls = 0;
      setEarlySttTranscribeForTests(async () => {
        calls++;
        return "x";
      });
      setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
      assert.equal(EARLY_STT_SILENCE_MS, 200);
      const vad = new VadSegmenter();
      feedFrames(vad, loudRun(15));
      feedFrames(vad, silenceRun(10)); // exactly 200 ms
      assert.equal(maybeStartEarlyStt(vad), null);
      assert.equal(calls, 0);
      feedFrames(vad, silenceRun(1)); // 220 ms: fires
      assert.ok(maybeStartEarlyStt(vad));
      assert.equal(calls, 1);
    },
  );
});

test("(e7) coalesced close safely misses (no invalid reuse)", async () => {
  await withEnv(
    { CLINIC_EARLY_STT: "1", STT_BASE_URL: "http://127.0.0.1:9/v1", CLINIC_REQUIRE_GAZE: undefined },
    async () => {
      let calls = 0;
      setEarlySttTranscribeForTests(async () => {
        calls++;
        return "coalesced";
      });
      setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
      const vad = new VadSegmenter();
      // One pushSamples holding speech + full 400 ms hang closes inline.
      const samples = new Int16Array((15 + 20) * FRAME);
      const loud = loudFrame();
      for (let i = 0; i < 15 * FRAME; i++) samples[i] = loud[i % FRAME];
      const done = vad.pushSamples(samples);
      assert.equal(done.length, 1);
      // VAD already closed, so no speculation started for this utterance.
      assert.equal(maybeStartEarlyStt(vad), null);
      assert.equal(await takeEarlyStt(done[0]), null);
      assert.equal(calls, 0);
    },
  );
});

test("(e8) resume aborts the stale fetch, mismatch aborts", async () => {
  await withEnv(
    { CLINIC_EARLY_STT: "1", STT_BASE_URL: "http://127.0.0.1:9/v1", CLINIC_REQUIRE_GAZE: undefined },
    async () => {
      setEarlySttTranscribeForTests(
        (_samples, { signal } = {}) =>
          new Promise((resolve, reject) => {
            if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
            signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
          }),
      );
      setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
      const vad = new VadSegmenter();
      feedFrames(vad, loudRun(15));
      feedFrames(vad, silenceRun(11));
      const p = maybeStartEarlyStt(vad);
      assert.ok(p);
      p.catch(() => {});
      // Resume: voiced prefix grows, stale fetch must abort, no retry.
      feedFrames(vad, loudRun(5));
      assert.equal(maybeStartEarlyStt(vad), null);
      await p.catch(() => null);
      // Aborted speculation settles (null) without latching text.
      const done = feedFrames(vad, silenceRun(20));
      assert.ok(done.length >= 1);
      assert.equal(await takeEarlyStt(done[0]), null);
    },
  );
  await withEnv(
    { CLINIC_EARLY_STT: "1", STT_BASE_URL: "http://127.0.0.1:9/v1", CLINIC_REQUIRE_GAZE: undefined },
    async () => {
      let abortSeen = false;
      setEarlySttTranscribeForTests(
        (_samples, { signal } = {}) =>
          new Promise((resolve) => {
            signal?.addEventListener("abort", () => { abortSeen = true; }, { once: true });
          }),
      );
      setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
      const vad = new VadSegmenter();
      feedFrames(vad, loudRun(15));
      feedFrames(vad, silenceRun(11));
      const p = maybeStartEarlyStt(vad);
      assert.ok(p);
      p.catch(() => {});
      // Mismatched close aborts the in-flight speculation.
      assert.equal(await takeEarlyStt(new Int16Array([1, 2, 3])), null);
      assert.equal(abortSeen, true);
      // Invalidate (next onset) also aborts.
      abortSeen = false;
      resetEarlySttForTests();
      const vad2 = new VadSegmenter();
      feedFrames(vad2, loudRun(15));
      feedFrames(vad2, silenceRun(11));
      const p2 = maybeStartEarlyStt(vad2);
      assert.ok(p2);
      p2.catch(() => {});
      invalidateEarlySttForTests();
      assert.equal(abortSeen, true);
      assert.equal(await takeEarlyStt(vad2.snapshotVoiced() ?? new Int16Array(0)), null);
    },
  );
});

test("(e9) pending speculation times out fast, authoritative still runs", async () => {
  const exam = await startFakeExam();
  try {
    await withEnv(
      { CLINIC_EARLY_STT: "1", STT_BASE_URL: "http://127.0.0.1:9/v1", EXAM_DEMO_URL: exam.base, CLINIC_REQUIRE_GAZE: undefined },
      async () => {
        assert.ok(EARLY_STT_CLOSE_WAIT_MS <= 200);
        let speculativeSignal;
        setEarlySttTranscribeForTests((_, { signal }) => {
          speculativeSignal = signal;
          return new Promise(() => {});
        });
        let normalCalls = 0;
        setTranscribeForTests(async () => {
          normalCalls++;
          return "authoritative";
        });
        setSynthesizeForTests(async () => ({ wav: makeToneWav("hi"), visemes: null, engine: "test-tts" }));
        setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
        const vad = new VadSegmenter();
        feedFrames(vad, loudRun(15));
        feedFrames(vad, silenceRun(11));
        const p = maybeStartEarlyStt(vad);
        assert.ok(p);
        p.catch(() => {});
        const done = feedFrames(vad, silenceRun(9));
        assert.equal(done.length, 1);
        const t0 = Date.now();
        const r = await handleMicUtterance(done[0]);
        const dt = Date.now() - t0;
        assert.equal(speculativeSignal?.aborted, true);
        assert.ok(r && r.reply, `reply expected, got ${JSON.stringify(r)}`);
        assert.equal(normalCalls, 1);
        assert.ok(dt < 5000, `bounded wait, took ${dt}ms`);
      },
    );
  } finally {
    await exam.close();
  }
});

test("(e10) new onset clears stale gaze; http-only loopback", async () => {
  await withEnv(
    { CLINIC_EARLY_STT: "1", STT_BASE_URL: "http://127.0.0.1:9/v1", CLINIC_REQUIRE_GAZE: undefined },
    async () => {
      let calls = 0;
      setEarlySttTranscribeForTests(async () => {
        calls++;
        return "x";
      });
      setOnsetGazeForTests({ gazeActor: "patient", phase: "history", at: Date.now() });
      const vad = new VadSegmenter();
      feedFrames(vad, loudRun(15));
      feedFrames(vad, silenceRun(11));
      assert.ok(maybeStartEarlyStt(vad));
      assert.equal(calls, 1);
      // Next onset clears the slot: stale patient gaze must not authorize.
      resetEarlySttForTests();
      beginOnsetGazeForTests();
      const vad2 = new VadSegmenter();
      feedFrames(vad2, loudRun(15));
      feedFrames(vad2, silenceRun(11));
      assert.equal(maybeStartEarlyStt(vad2), null);
      assert.equal(calls, 1);
      setOnsetGazeForTests({ gazeActor: "nurse", phase: "history", at: Date.now() });
      assert.ok(maybeStartEarlyStt(vad2));
    },
  );
  await withEnv({ STT_BASE_URL: "http://127.0.0.1:9/v1" }, async () => {
    assert.equal(sttBaseIsLoopback(), true);
  });
  await withEnv({ STT_BASE_URL: "https://127.0.0.1:9/v1" }, async () => {
    assert.equal(sttBaseIsLoopback(), false);
  });
  await withEnv({ STT_BASE_URL: "http://example.com/v1" }, async () => {
    assert.equal(sttBaseIsLoopback(), false);
  });
});
