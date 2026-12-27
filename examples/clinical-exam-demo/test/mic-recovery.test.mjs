// Mic-recovery tests: stalled-stream watchdog, dormant handling, abort,
// and onset-actor voice statuses. Real fake localhost HTTP only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import {
  streamMicOnce,
  postVoiceStatus,
  resetVoiceStatusForTests,
  resetOnsetGazeForTests,
  resetBridgeStateForTests,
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
function streamAudio({ loudMs = 500, silenceMs = 600 } = {}) {
  return concatSamples(loudSamples(Math.round((RATE * loudMs) / 1000)), new Int16Array(Math.round((RATE * silenceMs) / 1000)));
}
function chunkBytes(buf, size) {
  const out = [];
  let off = 0;
  while (off < buf.length) { out.push(buf.subarray(off, Math.min(buf.length, off + size))); off += size; }
  return out;
}

function startFakeExam(opts = {}) {
  const recorded = { voiceStatus: [], voiceStatusCalls: 0, speaks: [], utterances: [], healthCalls: 0 };
  const gazeSeq = opts.gazeSeq || [opts.gaze || ""];
  let statusFail = opts.statusFail || 0;
  const server = createHttpServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = body ? JSON.parse(body) : {};
    const url = new URL(req.url, "http://localhost");
    const send = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.method === "GET" && url.pathname === "/health") {
      recorded.healthCalls++;
      const gaze = gazeSeq[Math.min(recorded.healthCalls - 1, gazeSeq.length - 1)];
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
      send(200, { ok: true, ttsVersion: recorded.speaks.length });
      return;
    }
    if (req.method === "POST" && url.pathname === "/hook/voice-status") {
      recorded.voiceStatusCalls++;
      if (statusFail > 0) { statusFail--; send(500, { ok: false }); return; }
      recorded.voiceStatus.push({ ...json, t: Date.now() });
      send(200, { ok: true });
      return;
    }
    if (req.method === "GET" && url.pathname === "/hook/pending-tts") { send(200, { ok: true, jobs: [] }); return; }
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
    try { res.flushHeaders?.(); } catch {}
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

// Stalled mic: sends one prefix then holds the connection open without
// ending until the client cancels or holdMs elapses.
function startStalledMic(prefix, holdMs = 3000) {
  let closed = false;
  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (req.method !== "GET" || url.pathname !== "/api/mic/stream") { res.writeHead(404); res.end("{}"); return; }
    res.writeHead(200, { "Content-Type": "audio/L16", "Cache-Control": "no-store" });
    try { res.flushHeaders?.(); } catch {}
    req.on("close", () => { closed = true; try { res.end(); } catch {} });
    if (prefix?.length) res.write(Buffer.from(prefix));
    const t0 = Date.now();
    while (!closed && Date.now() - t0 < holdMs) await new Promise((r) => setTimeout(r, 50));
    try { res.end(); } catch {}
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ base: `http://127.0.0.1:${server.address().port}`, wasClosed: () => closed,
        async close() { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); } });
    });
  });
}

async function withBridges({ exam, mic, offlineMs, stallMs } = {}, fn) {
  const prev = {
    exam: process.env.EXAM_DEMO_URL, mic: process.env.OPENCLOUDXR_BASE_URL,
    off: process.env.BRIDGE_OFFLINE_MS, stall: process.env.BRIDGE_STALL_MS,
    tail: process.env.BRIDGE_ECHO_TAIL_MS, gate: process.env.CLINIC_REQUIRE_GAZE,
  };
  if (exam !== undefined) process.env.EXAM_DEMO_URL = exam;
  if (mic !== undefined) process.env.OPENCLOUDXR_BASE_URL = mic;
  if (offlineMs !== undefined) process.env.BRIDGE_OFFLINE_MS = String(offlineMs);
  if (stallMs !== undefined) process.env.BRIDGE_STALL_MS = String(stallMs);
  delete process.env.CLINIC_REQUIRE_GAZE;
  process.env.BRIDGE_ECHO_TAIL_MS = "60";
  resetVoiceStatusForTests(); resetOnsetGazeForTests(); resetBridgeStateForTests();
  setTranscribeForTests(async () => "fake words");
  setSynthesizeForTests(async () => ({ wav: makeToneWav("test reply"), visemes: null, engine: "test-tts" }));
  try { return await fn(); }
  finally {
    for (const [k, v] of [["EXAM_DEMO_URL", prev.exam], ["OPENCLOUDXR_BASE_URL", prev.mic], ["BRIDGE_OFFLINE_MS", prev.off], ["BRIDGE_STALL_MS", prev.stall], ["BRIDGE_ECHO_TAIL_MS", prev.tail]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    if (prev.gate === undefined) delete process.env.CLINIC_REQUIRE_GAZE; else process.env.CLINIC_REQUIRE_GAZE = prev.gate;
    resetVoiceStatusForTests(); resetOnsetGazeForTests(); resetBridgeStateForTests();
    setTranscribeForTests(null); setSynthesizeForTests(null); resetSpeechOutputForTests();
  }
}

test("(m1) stall recovers: offline once, listening on next frame, utterance kept", async () => {
  const exam = await startFakeExam({ gaze: "patient" });
  try {
    await withBridges({ exam: exam.base, offlineMs: 200, stallMs: 5000 }, async () => {
      const utt = int16ToBytes(streamAudio({}));
      // First gap stalls before any byte (offline fires), then utterance streams.
      const mic = await startFakeMic([utt], [450]);
      try {
        process.env.OPENCLOUDXR_BASE_URL = mic.base;
        const stats = await streamMicOnce(new AbortController().signal);
        assert.equal(stats.utterances, 1);
        assert.ok(stats.bytes > 0);
        const stages = exam.recorded.voiceStatus.map((s) => s.stage);
        const offlineCount = stages.filter((s) => s === "offline").length;
        assert.equal(offlineCount, 1, `offline once, got ${JSON.stringify(stages)}`);
        assert.ok(stages.includes("listening"), `listening restores: ${stages}`);
        const offIdx = stages.indexOf("offline");
        const listenAfter = stages.indexOf("listening", offIdx + 1);
        assert.ok(listenAfter > offIdx, "listening follows offline");
        assert.equal(exam.recorded.utterances.length, 1);
      } finally { await mic.close(); }
    });
  } finally { await exam.close(); }
});

test("(m2) dormant zero-byte stall never triggers reconnect", async () => {
  const exam = await startFakeExam({ gaze: "patient" });
  try {
    await withBridges({ exam: exam.base, offlineMs: 150, stallMs: 300 }, async () => {
      const utt = int16ToBytes(streamAudio({}));
      // 600 ms with zero bytes (exceeds stallMs) then the utterance.
      // A dormant-aborting bridge would cancel before the utterance.
      const mic = await startFakeMic([utt], [600]);
      try {
        process.env.OPENCLOUDXR_BASE_URL = mic.base;
        const stats = await streamMicOnce(new AbortController().signal);
        assert.equal(stats.utterances, 1, `dormant stream must still deliver, got ${JSON.stringify(stats)}`);
        assert.equal(stats.stalled, false);
        assert.equal(exam.recorded.utterances.length, 1);
      } finally { await mic.close(); }
    });
  } finally { await exam.close(); }
});

test("(m3) live stream stalled past watchdog reconnects", async () => {
  const exam = await startFakeExam({ gaze: "patient" });
  try {
    await withBridges({ exam: exam.base, offlineMs: 150, stallMs: 300 }, async () => {
      const prefix = int16ToBytes(concatSamples(new Int16Array(1600)));
      const mic = await startStalledMic(prefix, 4000);
      try {
        process.env.OPENCLOUDXR_BASE_URL = mic.base;
        const t0 = Date.now();
        const stats = await streamMicOnce(new AbortController().signal);
        const dt = Date.now() - t0;
        assert.equal(stats.stalled, true);
        assert.ok(stats.bytes > 0);
        assert.ok(dt < 3000, `watchdog must fire promptly, took ${dt}ms`);
        const stages = exam.recorded.voiceStatus.map((s) => s.stage);
        assert.ok(stages.includes("offline"), `offline marked, got ${stages}`);
      } finally { await mic.close(); }
    });
  } finally { await exam.close(); }
});

test("(m4) external abort cancels pending read, tail never processed", async () => {
  const exam = await startFakeExam({ gaze: "patient" });
  try {
    await withBridges({ exam: exam.base, offlineMs: 5000, stallMs: 5000 }, async () => {
      let transcribes = 0;
      setTranscribeForTests(async () => { transcribes++; return "should not happen"; });
      const mic = await startStalledMic(null, 4000);
      try {
        process.env.OPENCLOUDXR_BASE_URL = mic.base;
        const ctl = new AbortController();
        setTimeout(() => ctl.abort(), 120);
        const t0 = Date.now();
        const stats = await streamMicOnce(ctl.signal);
        const dt = Date.now() - t0;
        assert.equal(stats.aborted, true);
        assert.ok(dt < 2000, `abort must return promptly, took ${dt}ms`);
        assert.equal(transcribes, 0, "tail must never be transcribed after abort");
        assert.equal(stats.utterances, 0);
      } finally { await mic.close(); }
    });
  } finally { await exam.close(); }
});

test("(m5) capturing/transcribing/thinking carry onset actor, no extra gaze fetch", async () => {
  const exam = await startFakeExam({ gazeSeq: ["patient"] });
  try {
    await withBridges({ exam: exam.base, offlineMs: 5000, stallMs: 5000 }, async () => {
      const turn = int16ToBytes(streamAudio({}));
      const mic = await startFakeMic(chunkBytes(turn, 3200), [5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5]);
      try {
        process.env.OPENCLOUDXR_BASE_URL = mic.base;
        await streamMicOnce(new AbortController().signal);
        const byStage = {};
        for (const s of exam.recorded.voiceStatus) (byStage[s.stage] ||= []).push(s.actor);
        // Capturing posts "" immediately for latency, then corrects to the
        // onset actor once known (no extra gaze network).
        assert.ok((byStage.capturing || []).length >= 1, "capturing posted");
        assert.ok((byStage.capturing || []).includes("patient"), `capturing reflects onset actor, got ${JSON.stringify(byStage.capturing)}`);
        for (const st of ["transcribing", "thinking"]) {
          assert.ok((byStage[st] || []).length > 0, `${st} posted`);
          assert.ok((byStage[st] || []).every((a) => a === "patient"), `${st} reflects onset actor, got ${JSON.stringify(byStage[st])}`);
        }
        // No additional gaze network: one onset snapshot per utterance.
        assert.equal(exam.recorded.healthCalls, 1, `health once per onset, got ${exam.recorded.healthCalls}`);
      } finally { await mic.close(); }
    });
    // Away gaze: statuses stay empty but still post (failed-actor accounted).
    const exam2 = await startFakeExam({ gazeSeq: [""] });
    try {
      await withBridges({ exam: exam2.base, offlineMs: 5000, stallMs: 5000 }, async () => {
        const turn = int16ToBytes(streamAudio({}));
        const mic = await startFakeMic(chunkBytes(turn, 3200), [5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5]);
        try {
          process.env.OPENCLOUDXR_BASE_URL = mic.base;
          process.env.EXAM_DEMO_URL = exam2.base;
          await streamMicOnce(new AbortController().signal);
          const trans = exam2.recorded.voiceStatus.filter((s) => s.stage === "transcribing");
          assert.ok(trans.length > 0 && trans.every((s) => s.actor === ""), `away transcribing stays empty, got ${JSON.stringify(trans)}`);
          assert.equal(exam2.recorded.utterances.length, 1);
        } finally { await mic.close(); }
      });
    } finally { await exam2.close(); }
    // Failed status with no actor still posts (rollback accounted).
    const exam3 = await startFakeExam({});
    try {
      await withBridges({ exam: exam3.base }, async () => {
        assert.equal(await postVoiceStatus("transcribing", ""), true);
      });
    } finally { await exam3.close(); }
  } finally { await exam.close(); }
});
