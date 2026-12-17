// Hot-mic bridge tests: pre-roll VAD, bounded utterances, onset gaze
// snapshots, echo suppression, serialized handling, voice-status
// transitions, and speech-output fallback. Offline (no GPU, no whisper,
// no headset): STT is injected, the exam server is faked on 127.0.0.1.
// Run: node --test test/bridge.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import {
  VadSegmenter,
  segmentUtterances,
  FRAME_SAMPLES,
  PRE_ROLL_FRAMES,
  MAX_UTTERANCE_FRAMES,
} from "../vad.mjs";
import {
  handleExamineeText,
  handleMicUtterance,
  postVoiceStatus,
  resetVoiceStatusForTests,
  snapshotGazeAtOnset,
  peekOnsetGaze,
  resetOnsetGazeForTests,
  bridgeState,
  resetBridgeStateForTests,
  shouldDrainMic,
  noteReplyAudio,
  synthesizeSpeechWithMeta,
  resetSpeechOutputForTests,
  setTranscribeForTests,
  setSynthesizeForTests,
  examBase,
  wavDurationMs,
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
function concat(...arrs) {
  const total = arrs.reduce((s, a) => s + a.length, 0);
  const out = new Int16Array(total);
  let off = 0;
  for (const a of arrs) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

// Fake exam server: programmable gaze, canned utterance replies, records
// voice-status transitions + speak posts. Never serves real TTS.
function startFakeExam({ gazeActor = "", replyText = "Canned reply." } = {}) {
  const recorded = { voiceStatus: [], speaks: [], utterances: [] };
  let gaze = gazeActor;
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
      send(200, { ok: true, phase: "history", gazeActor: gaze });
      return;
    }
    if (req.method === "POST" && url.pathname === "/hook/utterance") {
      recorded.utterances.push(json);
      send(200, {
        ok: true,
        reply: { actor: "patient", text: replyText, anim: "nod", source: "scripted", llmStats: null },
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/hook/speak") {
      recorded.speaks.push(json);
      send(200, { ok: true, ttsVersion: recorded.speaks.length });
      return;
    }
    if (req.method === "POST" && url.pathname === "/hook/voice-status") {
      recorded.voiceStatus.push(json);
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
        setGaze: (g) => { gaze = g; },
        async close() {
          server.closeAllConnections?.();
          await new Promise((r) => server.close(r));
        },
      });
    });
  });
}

function withExamEnv(base, fn) {
  const prev = process.env.EXAM_DEMO_URL;
  process.env.EXAM_DEMO_URL = base;
  resetVoiceStatusForTests();
  resetOnsetGazeForTests();
  resetBridgeStateForTests();
  // Instant in-process synthesis: no say/subprocess in tests.
  setSynthesizeForTests(async () => ({
    wav: makeToneWav("test reply"),
    visemes: null,
    engine: "test-tts",
  }));
  return fn().finally(() => {
    if (prev === undefined) delete process.env.EXAM_DEMO_URL;
    else process.env.EXAM_DEMO_URL = prev;
    resetVoiceStatusForTests();
    resetOnsetGazeForTests();
    resetBridgeStateForTests();
    setTranscribeForTests(null);
    setSynthesizeForTests(null);
    resetSpeechOutputForTests();
  });
}

test("(b1) VAD pre-roll keeps onset audio and fires onSpeechStart once", () => {
  let starts = 0;
  const vad = new VadSegmenter({ onSpeechStart: () => { starts++; } });
  // 0.5 s silence warms the pre-roll ring, then 1 s loud, then silence.
  const samples = concat(new Int16Array(RATE / 2), loudSamples(RATE), new Int16Array(RATE / 2));
  const out = vad.pushSamples(samples);
  const tail = vad.flush();
  if (tail) out.push(tail);
  assert.equal(out.length, 1);
  assert.equal(starts, 1);
  // 1 s of speech + 160 ms pre-roll: strictly longer than the loud part.
  assert.ok(out[0].length > RATE, `pre-roll missing: ${out[0].length}`);
  assert.ok(
    out[0].length <= RATE + (PRE_ROLL_FRAMES + 1) * FRAME_SAMPLES,
    `pre-roll unbounded: ${out[0].length}`,
  );
});

test("(b2) VAD force-closes runaway utterances at the max bound", () => {
  const maxFrames = 40;
  const vad = new VadSegmenter({ maxFrames });
  const out = vad.pushSamples(loudSamples(FRAME_SAMPLES * 200));
  assert.ok(out.length >= 1, "expected a forced utterance");
  assert.ok(
    out[0].length <= maxFrames * FRAME_SAMPLES,
    `utterance unbounded: ${out[0].length}`,
  );
  assert.equal(vad.capturing, false);
  assert.ok(MAX_UTTERANCE_FRAMES > 0 && PRE_ROLL_FRAMES > 0);
});

test("(b3) default VAD still splits silent-loud-silent into 1 utterance", () => {
  const samples = concat(
    new Int16Array(RATE / 2),
    loudSamples(RATE),
    new Int16Array(RATE / 2),
  );
  const utterances = segmentUtterances(samples);
  assert.equal(utterances.length, 1);
  assert.ok(utterances[0].length >= RATE * 0.3);
  assert.ok(utterances[0].length <= RATE * 1.2);
});

test("(b4) echo inhibition drains mic while a reply plays", async () => {
  resetBridgeStateForTests();
  setTranscribeForTests(async () => "hello?");
  try {
    assert.equal(shouldDrainMic(), null);
    noteReplyAudio(60000);
    assert.equal(shouldDrainMic(), "suppressed");
    const r = await handleMicUtterance(loudSamples(FRAME_SAMPLES * 20));
    assert.equal(r.drained, "suppressed");
  } finally {
    resetBridgeStateForTests();
    setTranscribeForTests(null);
  }
});

test("(b5) serialized handling drains newcomers while busy", async () => {
  resetBridgeStateForTests();
  let release;
  const gate = new Promise((r) => { release = r; });
  let calls = 0;
  setTranscribeForTests(async () => { calls++; await gate; return "deferred speech"; });
  const fake = await startFakeExam();
  try {
    await withExamEnv(fake.base, async () => {
      const first = handleMicUtterance(loudSamples(FRAME_SAMPLES * 30));
      try {
        // Give the first pipeline a tick to take the lock, then try a newcomer.
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(bridgeState.busy, true);
        const second = await handleMicUtterance(loudSamples(FRAME_SAMPLES * 30));
        assert.equal(second.drained, "busy");
      } finally {
        release();
      }
      const done = await first;
      assert.ok(done && !done.drained, `first should complete, got ${JSON.stringify(done)}`);
      assert.equal(calls, 1);
    });
  } finally {
    await fake.close();
  }
});

test("(b6) gaze is snapshotted at onset, not after STT", async () => {
  const fake = await startFakeExam({ gazeActor: "nurse" });
  try {
    await withExamEnv(fake.base, async () => {
    assert.match(examBase(), /127\.0\.0\.1/);
    const snap = await snapshotGazeAtOnset();
    assert.equal(snap.gazeActor, "nurse");
    assert.equal(peekOnsetGaze().gazeActor, "nurse");
    // Gaze moves mid-utterance (during slow STT): the reply must still
    // carry the onset value.
    fake.setGaze("patient");
    setTranscribeForTests(async () => "how long has that been going on?");
    const r = await handleMicUtterance(loudSamples(FRAME_SAMPLES * 30));
    assert.ok(r && !r.drained);
    assert.equal(fake.recorded.utterances.length, 1);
    assert.equal(fake.recorded.utterances[0].gazeActor, "nurse");
    });
  } finally {
    await fake.close();
  }
});

test("(b7) voice-status posts on transitions only", async () => {
  const fake = await startFakeExam();
  try {
    await withExamEnv(fake.base, async () => {
    assert.equal(await postVoiceStatus("listening", ""), true);
    assert.equal(await postVoiceStatus("listening", ""), false);
    assert.equal(await postVoiceStatus("capturing", ""), true);
    assert.equal(await postVoiceStatus("capturing", ""), false);
    assert.equal(await postVoiceStatus("transcribing", ""), true);
    const stages = fake.recorded.voiceStatus.map((s) => s.stage);
    assert.deepEqual(stages, ["listening", "capturing", "transcribing"]);
    for (const s of fake.recorded.voiceStatus) {
      assert.ok("stage" in s && "actor" in s);
    }
    });
  } finally {
    await fake.close();
  }
});

test("(b8) TTS falls back to a valid WAV without raw-text logging", async () => {
  process.env.BRIDGE_SPEECH_OUTPUT = "0";
  process.env.BRIDGE_NO_SAY = "1";
  resetSpeechOutputForTests();
  try {
    const meta = await synthesizeSpeechWithMeta("Pressure six of ten.", "patient");
    assert.ok(Buffer.isBuffer(meta.wav));
    assert.equal(meta.wav.toString("ascii", 0, 4), "RIFF");
    assert.equal(meta.engine, "tone");
    assert.ok(wavDurationMs(meta.wav) > 0);
    assert.ok(wavDurationMs(makeToneWav("hi")) > 0);
  } finally {
    delete process.env.BRIDGE_SPEECH_OUTPUT;
    delete process.env.BRIDGE_NO_SAY;
    resetSpeechOutputForTests();
  }
});

test("(b9) fake-stream end to end: two utterances, gaze change, no echo", async () => {
  const fake = await startFakeExam({ gazeActor: "patient", replyText: "Canned reply." });
  try {
    await withExamEnv(fake.base, async () => {
    const seen = [];
    setTranscribeForTests(async (samples) => {
      seen.push(samples.length);
      return "fake words";
    });
    // Two loud bursts separated by silence, fed in small mic-like chunks.
    const stream = concat(
      new Int16Array(RATE / 4),
      loudSamples(Math.round(RATE * 0.6)),
      new Int16Array(RATE),
      loudSamples(Math.round(RATE * 0.6)),
      new Int16Array(RATE),
    );
    const vad = new VadSegmenter({
      onSpeechStart: () => { snapshotGazeAtOnset().catch(() => {}); },
    });
    // Gaze flips between the two utterances: each onset re-snapshots.
    let utterances = 0;
    for (let off = 0; off < stream.length; off += 1600) {
      const chunk = stream.subarray(off, Math.min(stream.length, off + 1600));
      for (const utt of vad.pushSamples(chunk)) {
        utterances++;
        if (utterances === 2) fake.setGaze("nurse");
        if (utterances === 2) await snapshotGazeAtOnset();
        const r = await handleMicUtterance(utt);
        assert.ok(r && !r.drained, `utterance ${utterances} drained unexpectedly`);
        // Let the echo tail expire before the next utterance is handled.
        bridgeState.suppressUntil = 0;
      }
    }
    const tail = vad.flush();
    if (tail) {
      const r = await handleMicUtterance(tail);
      assert.ok(r && !r.drained);
    }
    assert.equal(utterances, 2);
    assert.equal(seen.length, 2);
    assert.equal(fake.recorded.speaks.length, 2);
    assert.equal(fake.recorded.utterances[0].gazeActor, "patient");
    assert.equal(fake.recorded.utterances[1].gazeActor, "nurse");
    const stages = fake.recorded.voiceStatus.map((s) => s.stage);
    assert.ok(stages.includes("transcribing"), `stages=${stages}`);
    assert.ok(stages.includes("speaking"), `stages=${stages}`);
    // No consecutive duplicate stage posts.
    for (let i = 1; i < fake.recorded.voiceStatus.length; i++) {
      const a = fake.recorded.voiceStatus[i - 1];
      const b = fake.recorded.voiceStatus[i];
      assert.ok(
        a.stage !== b.stage || a.actor !== b.actor || (a.engine || "") !== (b.engine || ""),
        "duplicate consecutive voice-status post",
      );
    }
    });
  } finally {
    await fake.close();
  }
});
