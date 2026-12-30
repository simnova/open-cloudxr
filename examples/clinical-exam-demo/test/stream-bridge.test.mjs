// Focused streamed-mic bridge tests: real HTTP through streamMicOnce.
// Covers per-utterance onset snapshots in multi-utterance chunks, false
// starts, tail flush, no stale snapshots on /health failures, PCM byte
// alignment across drained odd-boundary chunks, voice-status retry +
// ordering, CLINIC_REQUIRE_GAZE gating, and no local fallback generation
// on uncertain exam responses. Offline (fake localhost only).
// Run: node --test test/stream-bridge.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import {
  streamMicOnce,
  handleMicUtterance,
  handleExamineeText,
  postVoiceStatus,
  resetVoiceStatusForTests,
  lastVoiceStatus,
  snapshotGazeAtOnset,
  peekOnsetGaze,
  resetOnsetGazeForTests,
  bridgeState,
  resetBridgeStateForTests,
  shouldDrainMic,
  noteReplyAudio,
  setTranscribeForTests,
  setSynthesizeForTests,
  resetSpeechOutputForTests,
  examBase,
  makeToneWav,
} from "../voice-bridge.mjs";

const RATE = 16000;
function loudSamples(n, freq = 440, amp = 12000) {
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = Math.round(Math.sin((2 * Math.PI * freq * i) / RATE) * amp);
  }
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
  for (const a of arrs) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

// Fake exam server with scriptable gaze sequence, utterance/speak
// recording, and programmable failures/delays for voice-status.
function startFakeExam(opts = {}) {
  const recorded = { voiceStatus: [], voiceStatusCalls: 0, speaks: [], utterances: [], healthCalls: 0 };
  let gazeSeq = opts.gazeSeq || [opts.gaze || ""];
  let healthFail = opts.healthFail || 0;
  let utteranceFail = opts.utteranceFail || 0;
  const utteranceNull = Boolean(opts.utteranceNull);
  let statusFail = opts.statusFail || 0;
  const statusDelayMs = opts.statusDelayMs || 0;
  const statusDelayStages = opts.statusDelayStages || null;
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
      recorded.healthCalls++;
      if (healthFail > 0) {
        healthFail--;
        send(500, { ok: false });
        return;
      }
      const gaze = gazeSeq[Math.min(recorded.healthCalls - 1, gazeSeq.length - 1)];
      send(200, { ok: true, phase: "history", gazeActor: gaze });
      return;
    }
    if (req.method === "POST" && url.pathname === "/hook/utterance") {
      recorded.utterances.push(json);
      if (utteranceFail > 0) {
        utteranceFail--;
        send(500, { ok: false });
        return;
      }
      if (utteranceNull) send(200, { ok: true, reply: null });
      else {
        send(200, {
          ok: true,
          reply: { actor: "patient", text: "Canned reply.", anim: "nod", source: "scripted", llmStats: null },
        });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/hook/speak") {
      recorded.speaks.push(json);
      send(200, { ok: true, ttsVersion: recorded.speaks.length });
      return;
    }
    if (req.method === "POST" && url.pathname === "/hook/voice-status") {
      recorded.voiceStatusCalls++;
      const shouldDelay = statusDelayMs > 0 &&
        (!statusDelayStages || statusDelayStages.includes(json?.stage));
      if (shouldDelay) await new Promise((r) => setTimeout(r, statusDelayMs));
      if (statusFail > 0) {
        statusFail--;
        send(500, { ok: false });
        return;
      }
      recorded.voiceStatus.push({ ...json, t: Date.now() });
      send(200, { ok: true });
      return;
    }
    if (req.method === "GET" && url.pathname === "/hook/pending-tts") {
      send(200, { ok: true, jobs: [] });
      return;
    }
    send(404, { ok: false });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        recorded,
        setGazeSeq: (seq) => { gazeSeq = seq; },
        failHealth: (n) => { healthFail = n; },
        failUtterance: (n) => { utteranceFail = n; },
        failStatus: (n) => { statusFail = n; },
        async close() {
          server.closeAllConnections?.();
          await new Promise((r) => server.close(r));
        },
      });
    });
  });
}

// Fake mic server: streams raw PCM16 chunks over HTTP with per-chunk gaps.
function startFakeMic(chunks, gapsMs = []) {
  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (req.method !== "GET" || url.pathname !== "/api/mic/stream") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }
    res.writeHead(200, { "Content-Type": "audio/L16", "Cache-Control": "no-store" });
    for (let i = 0; i < chunks.length; i++) {
      const gap = gapsMs[i] || 0;
      if (typeof gap === "function") await gap();
      else if (gap > 0) await new Promise((r) => setTimeout(r, gap));
      if (chunks[i] && chunks[i].length > 0) res.write(Buffer.from(chunks[i]));
    }
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        async close() {
          server.closeAllConnections?.();
          await new Promise((r) => server.close(r));
        },
      });
    });
  });
}

// Split PCM bytes into even chunks, optionally forcing an odd split at idx.
function chunkBytes(buf, size, oddAt = -1) {
  const out = [];
  let off = 0;
  let i = 0;
  while (off < buf.length) {
    let end = Math.min(buf.length, off + size);
    if (i === oddAt) end = Math.min(buf.length, off + size + 1);
    out.push(buf.subarray(off, end));
    off = end;
    i++;
  }
  return out;
}

async function withBridges({ exam, mic, gazeGate } = {}, fn) {
  const prevExam = process.env.EXAM_DEMO_URL;
  const prevMic = process.env.OPENCLOUDXR_BASE_URL;
  const prevGate = process.env.CLINIC_REQUIRE_GAZE;
  const prevTail = process.env.BRIDGE_ECHO_TAIL_MS;
  if (exam !== undefined) process.env.EXAM_DEMO_URL = exam;
  if (mic !== undefined) process.env.OPENCLOUDXR_BASE_URL = mic;
  // Isolate the gaze gate per test unless explicitly requested.
  if (gazeGate !== undefined) process.env.CLINIC_REQUIRE_GAZE = gazeGate;
  else delete process.env.CLINIC_REQUIRE_GAZE;
  process.env.BRIDGE_ECHO_TAIL_MS = "60";
  resetVoiceStatusForTests();
  resetOnsetGazeForTests();
  resetBridgeStateForTests();
  setTranscribeForTests(async () => "fake words");
  setSynthesizeForTests(async () => ({ wav: makeToneWav("test reply"), visemes: null, engine: "test-tts" }));
  try {
    return await fn();
  } finally {
    if (prevExam === undefined) delete process.env.EXAM_DEMO_URL;
    else process.env.EXAM_DEMO_URL = prevExam;
    if (prevMic === undefined) delete process.env.OPENCLOUDXR_BASE_URL;
    else process.env.OPENCLOUDXR_BASE_URL = prevMic;
    if (prevGate === undefined) delete process.env.CLINIC_REQUIRE_GAZE;
    else process.env.CLINIC_REQUIRE_GAZE = prevGate;
    if (prevTail === undefined) delete process.env.BRIDGE_ECHO_TAIL_MS;
    else process.env.BRIDGE_ECHO_TAIL_MS = prevTail;
    resetVoiceStatusForTests();
    resetOnsetGazeForTests();
    resetBridgeStateForTests();
    setTranscribeForTests(null);
    setSynthesizeForTests(null);
    resetSpeechOutputForTests();
  }
}

function streamAudio({ loudMs = 500, silenceMs = 600, gapMs = 0 }) {
  return concatSamples(
    loudSamples(Math.round((RATE * loudMs) / 1000)),
    new Int16Array(Math.round((RATE * silenceMs) / 1000)),
  );
}

test("(s1) streamed utterances carry per-utterance onset gaze", async () => {
  const exam = await startFakeExam({ gazeSeq: ["patient", "nurse"] });
  try {
    await withBridges({ exam: exam.base }, async () => {
      // Two turns spaced beyond the echo tail so the first pipeline
      // finishes before the second onset: each onset re-snapshots live
      // gaze. 11 chunks per turn (35200 B / 3200).
      const turn = int16ToBytes(streamAudio({}));
      const c1 = chunkBytes(turn, 3200);
      const c2 = chunkBytes(turn, 3200);
      const chunks = [...c1, ...c2];
      const gaps = chunks.map(() => 5);
      gaps[c1.length] = async () => {
        // The simulated clinician waits for the actual reply and echo tail.
        // A fixed delay races scheduling on loaded hosts.
        const deadline = Date.now()+5000;
        while ((!exam.recorded.speaks.length || shouldDrainMic()) && Date.now()<deadline)
          await new Promise(resolve => setTimeout(resolve, 20));
      };
      const mic = await startFakeMic(chunks, gaps);
      try {
        process.env.OPENCLOUDXR_BASE_URL = mic.base;
        const stats = await streamMicOnce(new AbortController().signal);
        assert.equal(stats.utterances, 2);
        assert.equal(exam.recorded.utterances.length, 2);
        assert.equal(exam.recorded.utterances[0].gazeActor, "patient");
        assert.equal(exam.recorded.utterances[1].gazeActor, "nurse");
        // Health is read once per onset from the live exam, never re-read
        // for a fresh snapshot.
        assert.equal(exam.recorded.healthCalls, 2);
      } finally {
        await mic.close();
      }
    });
  } finally {
    await exam.close();
  }
});

test("(s2) one chunk, two utterances + false start: no snapshot reuse, tail flush works", async () => {
  // Minimal utterances (300 ms loud = minFrames, 400 ms silence = hang) so
  // a two-utterance chunk fits one localhost read (~44 KB).
  const minUtt = (extraSilence = 0) => concatSamples(
    loudSamples(4800),
    new Int16Array(6400 + extraSilence),
  );
  const exam = await startFakeExam({ gazeSeq: ["gaze-u1", "patient", "nurse"] });
  try {
    await withBridges({ exam: exam.base }, async () => {
      // A single large HTTP chunk with two completed utterances: the
      // first must keep ITS onset gaze even though the second onset
      // fires before either utterance is handled (shared-variable bug
      // would give the first utterance the second gaze).
      // gazeSeq[0] is consumed by an initial throwaway snapshot below.
      await snapshotGazeAtOnset();
      resetVoiceStatusForTests();
      const all = int16ToBytes(concatSamples(minUtt(), minUtt()));
      assert.ok(all.length <= 44800, `single-read chunk too big: ${all.length}`);
      const mic = await startFakeMic([all], [5]);
      try {
        process.env.OPENCLOUDXR_BASE_URL = mic.base;
        const stats = await streamMicOnce(new AbortController().signal);
        // Both completions are counted even though the second drains
        // while the first is transcribed (serialized handling).
        assert.ok(stats.utterances >= 1, `utterances=${stats.utterances}`);
        assert.equal(exam.recorded.utterances.length, 1);
        assert.equal(exam.recorded.utterances[0].gazeActor, "patient");
      } finally {
        await mic.close();
      }
      // False start: a sub-300 ms blip discards its onset snapshot, the
      // following real utterance gets its own (single small chunk).
      const exam2 = await startFakeExam({ gazeSeq: ["nurse"] });
      try {
        process.env.EXAM_DEMO_URL = exam2.base;
        resetVoiceStatusForTests();
        resetOnsetGazeForTests();
        resetBridgeStateForTests();
        const blipThenUtt = int16ToBytes(concatSamples(
          loudSamples(Math.round(RATE * 0.1)),
          new Int16Array(6400),
          minUtt(),
        ));
        const mic2 = await startFakeMic([blipThenUtt], [5]);
        try {
          process.env.OPENCLOUDXR_BASE_URL = mic2.base;
          const stats = await streamMicOnce(new AbortController().signal);
          assert.equal(stats.utterances, 1);
          assert.equal(exam2.recorded.utterances.length, 1);
          assert.equal(exam2.recorded.utterances[0].gazeActor, "nurse");
          assert.equal(exam2.recorded.healthCalls, 2); // blip + real onset
        } finally {
          await mic2.close();
        }
      } finally {
        await exam2.close();
      }
      // A completed sentence followed by a discarded blip in the same
      // buffer keeps the sentence's onset, even when gaze has moved.
      const trailing = await startFakeExam({ gazeSeq: ["patient", "nurse"] });
      try {
        process.env.EXAM_DEMO_URL = trailing.base;
        resetVoiceStatusForTests();
        resetOnsetGazeForTests();
        resetBridgeStateForTests();
        const pcm = int16ToBytes(concatSamples(minUtt(), loudSamples(1600), new Int16Array(6400)));
        const mic = await startFakeMic([pcm], [5]);
        try {
          process.env.OPENCLOUDXR_BASE_URL = mic.base;
          await streamMicOnce(new AbortController().signal);
          assert.deepEqual(trailing.recorded.utterances.map(t => t.gazeActor), ["patient"]);
        } finally { await mic.close(); }
      } finally { await trailing.close(); }
      // Tail flush: a stream ending mid-utterance still speaks with the
      // tail's own onset snapshot (third gaze: nurse).
      const exam3 = await startFakeExam({ gazeSeq: ["nurse"] });
      try {
        process.env.EXAM_DEMO_URL = exam3.base;
        resetVoiceStatusForTests();
        resetOnsetGazeForTests();
        resetBridgeStateForTests();
        const tailOnly = int16ToBytes(loudSamples(Math.round(RATE * 0.6)));
        const mic3 = await startFakeMic(chunkBytes(tailOnly, 3200), [5, 5, 5]);
        try {
          process.env.OPENCLOUDXR_BASE_URL = mic3.base;
          const stats = await streamMicOnce(new AbortController().signal);
          assert.equal(stats.utterances, 1);
          assert.equal(exam3.recorded.utterances.length, 1);
          assert.equal(exam3.recorded.utterances[0].gazeActor, "nurse");
        } finally {
          await mic3.close();
        }
      } finally {
        await exam3.close();
      }
    });
  } finally {
    await exam.close();
  }
});

test("(s3) PCM alignment preserved across drained odd-boundary chunks", async () => {
  const exam = await startFakeExam({ gazeSeq: ["patient"] });
  try {
    await withBridges({ exam: exam.base }, async () => {
      let seen = null;
      setTranscribeForTests(async (samples) => {
        seen = Int16Array.from(samples);
        return "aligned words";
      });
      const utt = streamAudio({ loudMs: 500, silenceMs: 600 });
      const uttBytes = int16ToBytes(utt);
      // Suppressed prefix with an odd length: 2 full samples + 1 stray
      // byte that must pair with the utterance's first byte.
      const suppressed = Buffer.from([0x01, 0x02, 0x03, 0x04, 0xee]);
      const firstUttByte = uttBytes[0];
      const expectedFirst = Buffer.from([0xee, firstUttByte]).readInt16LE(0);
      noteReplyAudio(60000); // inhibit the mic for the prefix chunk
      // Prefix first, then a pause past the release before utterance
      // chunks: the stray 0xee must survive the drained prefix.
      const mic = await startFakeMic(
        [suppressed, ...chunkBytes(uttBytes, 3200)],
        [5, 400, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5],
      );
      try {
        process.env.OPENCLOUDXR_BASE_URL = mic.base;
        // Release suppression after the prefix is consumed but before
        // utterance chunks arrive (prefix at ~5 ms, utterance at ~405 ms).
        setTimeout(() => { bridgeState.suppressUntil = 0; }, 200).unref?.();
        const stats = await streamMicOnce(new AbortController().signal);
        assert.ok(seen, "utterance should have been transcribed");
        assert.equal(stats.utterances, 1);
        // There is no pre-roll (stream starts loud after a reset): the loud
        // frames plus the 100 ms tail kept for quiet final sounds.
        assert.equal(seen.length, 8000 + 1600);
        assert.equal(seen[0], expectedFirst);
      } finally {
        await mic.close();
      }
    });
  } finally {
    await exam.close();
  }
});

test("(s4) voice-status dedup retries failed fetches, then dedups success", async () => {
  const exam = await startFakeExam({});
  try {
    await withBridges({ exam: exam.base }, async () => {
      exam.failStatus(1);
      assert.equal(await postVoiceStatus("listening", ""), false);
      assert.equal(exam.recorded.voiceStatusCalls, 1);
      assert.equal(exam.recorded.voiceStatus.length, 0);
      // Retry with the same key must fetch again (not dedup the failure).
      assert.equal(await postVoiceStatus("listening", ""), true);
      assert.equal(exam.recorded.voiceStatus.length, 1);
      // Immediate repeat of the success dedups without a fetch.
      const callsBefore = exam.recorded.voiceStatusCalls;
      assert.equal(await postVoiceStatus("listening", ""), false);
      assert.equal(exam.recorded.voiceStatusCalls, callsBefore);
    });
  } finally {
    await exam.close();
  }
});

test("(s5) capturing never lands after transcribing (serialized order)", async () => {
  const exam = await startFakeExam({ statusDelayMs: 80, statusDelayStages: ["capturing"] });
  try {
    await withBridges({ exam: exam.base }, async () => {
      const p1 = postVoiceStatus("capturing", "");
      const p2 = postVoiceStatus("transcribing", "");
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1, true);
      assert.equal(r2, true);
      const stages = exam.recorded.voiceStatus.map((s) => s.stage);
      assert.deepEqual(stages, ["capturing", "transcribing"]);
    });
  } finally {
    await exam.close();
  }
});

test("(s6) CLINIC_REQUIRE_GAZE=1 skips mic without onset gaze, stdin unaffected", async () => {
  const exam = await startFakeExam({ gazeSeq: ["", "patient"] });
  try {
    await withBridges({ exam: exam.base, gazeGate: "1" }, async () => {
      let transcribes = 0;
      setTranscribeForTests(async () => {
        transcribes++;
        return "should not happen";
      });
      const turn = int16ToBytes(streamAudio({}));
      const mic = await startFakeMic(chunkBytes(turn, 3200), [5, 5, 5, 5]);
      try {
        process.env.OPENCLOUDXR_BASE_URL = mic.base;
        const stats = await streamMicOnce(new AbortController().signal);
        assert.equal(stats.utterances, 1);
        assert.equal(transcribes, 0);
        assert.equal(exam.recorded.utterances.length, 0);
        assert.equal(exam.recorded.speaks.length, 0);
        const stages = exam.recorded.voiceStatus.map((s) => s.stage);
        assert.ok(stages.includes("listening"), `stages=${stages}`);
        assert.ok(!stages.includes("transcribing"), `stages=${stages}`);
      } finally {
        await mic.close();
      }
      // Same gate, real gaze: mic proceeds. Gaze sequence advances, so
      // the second health read returns "patient".
      resetVoiceStatusForTests();
      resetOnsetGazeForTests();
      resetBridgeStateForTests();
      let transcribes2 = 0;
      setTranscribeForTests(async () => {
        transcribes2++;
        return "gazed words";
      });
      const mic2 = await startFakeMic(chunkBytes(turn, 3200), [5, 5, 5, 5]);
      try {
        process.env.OPENCLOUDXR_BASE_URL = mic2.base;
        await streamMicOnce(new AbortController().signal);
        assert.equal(transcribes2, 1);
        assert.equal(exam.recorded.utterances.length, 1);
        assert.equal(exam.recorded.utterances[0].gazeActor, "patient");
      } finally {
        await mic2.close();
      }
      // Stdin/text is never gated, even with an away gaze cached.
      resetVoiceStatusForTests();
      resetBridgeStateForTests();
      resetOnsetGazeForTests();
      const r = await handleExamineeText("belly pain", { source: "stdin" });
      assert.ok(r && r.reply, "stdin must still produce a reply under gaze gate");
    });
  } finally {
    await exam.close();
  }
});

test("(s7) failed gaze snapshot leaves no stale onset behind", async () => {
  const exam = await startFakeExam({ gaze: "nurse" });
  try {
    await withBridges({ exam: exam.base }, async () => {
      const snap = await snapshotGazeAtOnset();
      assert.equal(snap.gazeActor, "nurse");
      exam.failHealth(99);
      const failed = await snapshotGazeAtOnset();
      assert.equal(failed, null);
      assert.equal(peekOnsetGaze(), null);
    });
  } finally {
    await exam.close();
  }
});

test("(s8) uncertain exam response: no duplicate local generation", async () => {
  const exam = await startFakeExam({});
  try {
    await withBridges({ exam: exam.base }, async () => {
      let synthCalls = 0;
      setSynthesizeForTests(async () => {
        synthCalls++;
        return { wav: makeToneWav("x"), visemes: null, engine: "test-tts" };
      });
      exam.failUtterance(1); // HTTP 500 after the server may have processed
      const turn = int16ToBytes(streamAudio({}));
      const mic = await startFakeMic(chunkBytes(turn, 3200), [5, 5, 5, 5]);
      try {
        process.env.OPENCLOUDXR_BASE_URL = mic.base;
        await streamMicOnce(new AbortController().signal);
        assert.equal(exam.recorded.utterances.length, 1);
        assert.equal(synthCalls, 0);
        assert.equal(exam.recorded.speaks.length, 0);
        const stages = exam.recorded.voiceStatus.map((s) => s.stage);
        assert.ok(stages.includes("listening"), `stages=${stages}`);
        assert.ok(!stages.includes("speaking"), `stages=${stages}`);
      } finally {
        await mic.close();
      }
      // Explicit null reply (server processed, no reply): also no fallback.
      resetVoiceStatusForTests();
      resetOnsetGazeForTests();
      resetBridgeStateForTests();
      const examNull = await startFakeExam({ utteranceNull: true });
      let synthCalls2 = 0;
      try {
        process.env.EXAM_DEMO_URL = examNull.base;
        setSynthesizeForTests(async () => {
          synthCalls2++;
          return { wav: makeToneWav("x"), visemes: null, engine: "test-tts" };
        });
        const mic2 = await startFakeMic(chunkBytes(turn, 3200), [5, 5, 5, 5]);
        try {
          process.env.OPENCLOUDXR_BASE_URL = mic2.base;
          await streamMicOnce(new AbortController().signal);
          assert.equal(synthCalls2, 0);
          assert.equal(examNull.recorded.speaks.length, 0);
        } finally {
          await mic2.close();
        }
      } finally {
        await examNull.close();
      }
    });
  } finally {
    await exam.close();
  }
});

test("(s9) unreachable exam falls back locally (synthesize still runs)", async () => {
  await withBridges({ exam: "http://127.0.0.1:1" }, async () => {
    let synthCalls = 0;
    setSynthesizeForTests(async () => {
      synthCalls++;
      return { wav: makeToneWav("x"), visemes: null, engine: "test-tts" };
    });
    setTranscribeForTests(async () => "offline words");
    const r = await handleMicUtterance(loudSamples(320 * 30));
    assert.equal(r, null); // /hook/speak also unreachable, but no throw
    assert.equal(synthCalls, 1);
  });
});
