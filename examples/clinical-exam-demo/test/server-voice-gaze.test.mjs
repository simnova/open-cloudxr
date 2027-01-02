// Server-owned integration tests: bounded role-safe history, serialized
// turns, immersive-preferring gaze, voice-status lifecycle, speak
// actor/duration, static MIME, and loopback listen + websocket join.
// Run: node --test test/server-voice-gaze.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createExamServer,
  createExamHolder,
  applyUtterance,
  applyActorReply,
  getHistory,
  pushHistory,
  normalizeHistoryTurn,
  setClientGaze,
  removeClientGaze,
  recomputeGaze,
  parseGazePayload,
  setVoiceStatus,
  refreshVoiceStatus,
  mimeForExt,
  MAX_HISTORY_TURNS,
  VOICE_TTL_MS,
  GAZE_TTL_MS,
  VOICE_STAGES,
} from "../server.mjs";
import { Client } from "@colyseus/sdk";

function makeTestWavBase64(seconds = 0.5, sampleRate = 22050, freq = 330) {
  const n = Math.round(seconds * sampleRate);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * 10000), 44 + i * 2);
  }
  return buf.toString("base64");
}

function withoutLlmEnv() {
  const savedBase = process.env.OPENCLINXR_LOCAL_LLAMA_BASE_URL;
  const savedModel = process.env.OPENCLINXR_LOCAL_LLAMA_MODEL;
  delete process.env.OPENCLINXR_LOCAL_LLAMA_BASE_URL;
  delete process.env.OPENCLINXR_LOCAL_LLAMA_MODEL;
  return () => {
    if (savedBase !== undefined) process.env.OPENCLINXR_LOCAL_LLAMA_BASE_URL = savedBase;
    if (savedModel !== undefined) process.env.OPENCLINXR_LOCAL_LLAMA_MODEL = savedModel;
  };
}

test("(s1) history is bounded, role-safe, and recorded per turn", async () => {
  const restore = withoutLlmEnv();
  const holder = createExamHolder();
  try {
    // 12 turns with alternating routing; thinking delay skipped for speed.
    for (let i = 0; i < 12; i++) {
      const text = i % 3 === 2 ? "nurse, what is the blood pressure?" : `where is the pain (${i})?`;
      const { reply } = await applyUtterance(holder, "examinee", text, { thinkingDelayMs: 0 });
      assert.ok(reply, "expected a routed reply");
    }
    const hist = getHistory(holder);
    assert.equal(hist.length, MAX_HISTORY_TURNS, `history must be capped at ${MAX_HISTORY_TURNS}`);
    for (const h of hist) {
      assert.ok(h.actor === "patient" || h.actor === "nurse", `role-safe actor, got ${h.actor}`);
      assert.ok(typeof h.question === "string" && typeof h.answer === "string");
      assert.ok(h.question.length <= 200 && h.answer.length <= 200);
    }
    // Role-safe normalization: unknown actors collapse to patient, long
    // fields truncate, empty turns drop.
    assert.deepEqual(normalizeHistoryTurn({ actor: "examinee", question: "q", answer: "a" }), {
      actor: "patient", question: "q", answer: "a",
    });
    assert.equal(normalizeHistoryTurn({ actor: "nurse", question: "x".repeat(500), answer: "y" }).question.length, 200);
    assert.equal(normalizeHistoryTurn({}), null);
    assert.equal(normalizeHistoryTurn(null), null);
    // getHistory returns copies: mutating them must not corrupt the holder.
    hist[0].actor = "hacker";
    assert.notEqual(getHistory(holder)[0].actor, "hacker");
  } finally {
    restore();
  }
});

test("(s2) concurrent utterances serialize without losing turns", async () => {
  const restore = withoutLlmEnv();
  const holder = createExamHolder();
  try {
    const before = holder.state.transcript.length;
    const results = await Promise.all([
      applyUtterance(holder, "examinee", "where is the pain?", { thinkingDelayMs: 0 }),
      applyUtterance(holder, "examinee", "nurse, what is the blood pressure?", { thinkingDelayMs: 0 }),
      applyUtterance(holder, "examinee", "does it radiate to the jaw?", { thinkingDelayMs: 0 }),
    ]);
    assert.ok(results.every((r) => r.reply), "every turn must resolve a reply");
    const hist = getHistory(holder);
    assert.equal(hist.length, 3, `no turn may be lost, got ${hist.length}`);
    // Each turn appends examinee + reply lines; order follows completion.
    assert.equal(holder.state.transcript.length, before + 6);
    const actors = hist.map((h) => h.actor).sort();
    assert.deepEqual(actors, ["nurse", "patient", "patient"]);
  } finally {
    restore();
  }
});

test("(s3) stale desktop gaze never overrides an active XR client", () => {
  const holder = createExamHolder();
  // Desktop reports patient...
  assert.equal(setClientGaze(holder, "desktop-1", { gazeActor: "patient" }), "patient");
  // ...then XR joins looking at the nurse: XR wins.
  assert.equal(setClientGaze(holder, "xr-1", { gazeActor: "nurse", immersive: true }), "nurse");
  // Stale desktop updates (even a flip) are ignored while XR is active.
  assert.equal(setClientGaze(holder, "desktop-1", { gazeActor: "patient" }), "nurse");
  assert.equal(setClientGaze(holder, "desktop-2", { gazeActor: "patient" }), "nurse");
  // XR looking away clears the live target (most-recent immersive wins).
  assert.equal(setClientGaze(holder, "xr-1", { gazeActor: "", immersive: true }), "");
  // XR disconnects: desktop reports take effect again.
  assert.equal(removeClientGaze(holder, "xr-1"), "patient");
  // All clients gone: target clears.
  removeClientGaze(holder, "desktop-1");
  assert.equal(removeClientGaze(holder, "desktop-2"), "");
});

test("(s4) gaze payload shapes + TTL pruning", () => {
  const holder = createExamHolder();
  assert.deepEqual(parseGazePayload("patient"), { gaze: "patient", immersive: false });
  assert.deepEqual(parseGazePayload({ gazeActor: "nurse", immersive: true }), { gaze: "nurse", immersive: true });
  assert.deepEqual(parseGazePayload({ gaze: "patient" }), { gaze: "patient", immersive: false });
  assert.deepEqual(parseGazePayload({}), { gaze: "", immersive: false });
  // Entries older than GAZE_TTL_MS are pruned on recompute.
  setClientGaze(holder, "old", { gazeActor: "nurse" }, 1000);
  assert.equal(recomputeGaze(holder, 1000 + GAZE_TTL_MS + 1), "");
  assert.equal(holder.gazeClients.size, 0);
});

test("(s5) voice-status lifecycle: validate, mirror, expire, persist offline", async () => {
  const app = createExamServer();
  const port = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    // Unknown stage / actor rejected.
    let resp = await fetch(`${base}/hook/voice-status`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stage: "napping", actor: "patient" }),
    });
    assert.equal(resp.status, 400);
    resp = await fetch(`${base}/hook/voice-status`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stage: "listening", actor: "doctor" }),
    });
    assert.equal(resp.status, 400);

    for (const stage of VOICE_STAGES) {
      resp = await fetch(`${base}/hook/voice-status`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stage, actor: "nurse", engine: "test-engine" }),
      });
      assert.equal(resp.status, 200);
      const body = await resp.json();
      assert.equal(body.voiceStage, stage);
    }
    let health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.voiceStage, "offline"); // last posted stage
    assert.equal(health.voiceActor, "nurse");
    assert.equal(health.voiceEngine, "test-engine");
    assert.equal(app.state.voiceStage, "offline");

    // Non-offline stages expire after VOICE_TTL_MS.
    resp = await fetch(`${base}/hook/voice-status`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stage: "listening", actor: "patient" }),
    });
    assert.equal(resp.status, 200);
    app.holder.voice.updatedAt = Date.now() - VOICE_TTL_MS - 1000;
    health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.voiceStage, "");
    assert.equal(health.voiceActor, "");
    assert.equal(app.state.voiceStage, "");

    // 'offline' persists (no expiry).
    app.holder.voice.updatedAt = Date.now() - VOICE_TTL_MS - 1000;
    await fetch(`${base}/hook/voice-status`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stage: "offline", actor: "" }),
    });
    app.holder.voice.updatedAt = Date.now() - VOICE_TTL_MS - 1000;
    health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.voiceStage, "offline");
  } finally {
    await app.close();
  }
});

test("(s6) replySource mirrors the reply origin", async () => {
  const restore = withoutLlmEnv();
  const app = createExamServer();
  const port = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    let health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.replySource, "");
    const resp = await fetch(`${base}/hook/utterance`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "examinee", text: "where is the pain" }),
    });
    assert.equal(resp.status, 200);
    const utter = await resp.json();
    assert.equal(utter.reply.source, "scripted");
    health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.replySource, "scripted");
    assert.equal(app.state.replySource, "scripted");
    // setVoiceStatus never clobbers the reply origin.
    setVoiceStatus(app.holder, { stage: "speaking", actor: "patient" });
    assert.equal(app.state.replySource, "scripted");
    refreshVoiceStatus(app.holder);
    assert.equal(app.state.replySource, "scripted");
  } finally {
    await app.close();
    restore();
  }
});

test("(s7) speak carries the correct actor, version, and duration", async () => {
  const app = createExamServer();
  const port = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    const v0 = (await (await fetch(`${base}/health`)).json()).ttsVersion;
    const resp = await fetch(`${base}/hook/speak`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        actor: "nurse",
        text: "His blood pressure is about 138 over 86.",
        anim: "point_chest",
        wavBase64: makeTestWavBase64(1),
      }),
    });
    assert.equal(resp.status, 200);
    const spoken = await resp.json();
    assert.equal(spoken.actor, "nurse");
    assert.equal(spoken.activeActor, "nurse");
    assert.equal(spoken.ttsVersion, v0 + 1);
    assert.ok(spoken.durationMs >= 900 && spoken.durationMs <= 1100, `durationMs=${spoken.durationMs}`);
    assert.ok(Math.abs(spoken.durationSec - spoken.durationMs / 1000) < 0.01);
    assert.ok(spoken.lipAmps > 0 && spoken.visemeCount > 0);

    // The stored mouth track matches the speaking actor/version/duration.
    const track = await (await fetch(`${base}/tts/visemes.json`)).json();
    assert.equal(track.actor, "nurse");
    assert.equal(track.ttsVersion, spoken.ttsVersion);
    assert.ok(Math.abs(track.durationSec - spoken.durationSec) < 1e-9);
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.ttsVersion, spoken.ttsVersion);
    assert.equal(health.nurseState, "speaking");
    assert.equal(health.activeActor, "nurse");
  } finally {
    await app.close();
  }
});

test("(s8) static MIME covers glb + Three.js modules", async () => {
  assert.equal(mimeForExt(".glb"), "model/gltf-binary");
  assert.equal(mimeForExt(".gltf"), "model/gltf+json");
  assert.equal(mimeForExt(".js"), "text/javascript; charset=utf-8");
  assert.equal(mimeForExt(".mjs"), "text/javascript; charset=utf-8");
  assert.equal(mimeForExt(".wasm"), "application/wasm");
  assert.equal(mimeForExt(".nope"), "application/octet-stream");
  const app = createExamServer();
  const port = await app.listen(0);
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/vendor/colyseus.js`);
    assert.equal(resp.status, 200);
    assert.match(resp.headers.get("content-type") || "", /text\/javascript/);
  } finally {
    await app.close();
  }
});

test("(s9) loopback listen + websocket round-trip (gaze + utterance)", async () => {
  const restore = withoutLlmEnv();
  const app = createExamServer();
  const port = await app.listen(0);
  try {
    const addr = app.httpServer.address();
    assert.equal(addr.address, "127.0.0.1", "demo must bind loopback by default");
    const client = new Client(`ws://127.0.0.1:${port}`);
    const room = await client.joinOrCreate("exam");
    try {
      // Desktop gaze applies while no XR client is present.
      room.send("gaze", { gazeActor: "patient" });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(app.state.gazeActor, "patient");

      // XR gaze wins; a stale ws utterance target must not move live gaze.
      room.send("gaze", { gazeActor: "nurse", immersive: true });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(app.state.gazeActor, "nurse");
      room.send("utterance", { role: "examinee", text: "where is the pain?", gazeActor: "patient" });
      const seen = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no examinee_utterance broadcast")), 5000);
        room.onMessage("examinee_utterance", (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
      assert.equal(seen.reply.actor, "patient");
      // Utterance carried its own target; live gaze still follows XR.
      assert.equal(seen.gazeActor, "patient");
      assert.equal(app.state.gazeActor, "nurse");

      // HTTP hook keeps its long-standing explicit-gaze contract.
      const resp = await fetch(`http://127.0.0.1:${port}/hook/utterance`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "examinee", text: "how long?", gazeActor: "nurse" }),
      });
      assert.equal(resp.status, 200);
      assert.equal(app.state.gazeActor, "nurse");
    } finally {
      await room.leave();
      client.close?.();
    }
    // Disconnect cleans the XR entry: a desktop report applies again.
    const desktop = new Client(`ws://127.0.0.1:${port}`);
    const room2 = await desktop.joinOrCreate("exam");
    try {
      room2.send("gaze", { gazeActor: "patient" });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(app.state.gazeActor, "patient");
    } finally {
      await room2.leave();
      desktop.close?.();
    }
  } finally {
    await app.close();
    restore();
  }
});

test("(s10) pushHistory bounds and applyActorReply records turns", async () => {
  const restore = withoutLlmEnv();
  const holder = createExamHolder();
  try {
    for (let i = 0; i < MAX_HISTORY_TURNS + 4; i++) {
      pushHistory(holder, i % 2 ? "bogus" : "nurse", `q${i}`, `a${i}`);
    }
    assert.equal(holder.history.length, MAX_HISTORY_TURNS);
    assert.ok(holder.history.every((h) => h.actor === "patient" || h.actor === "nurse"));
    const reply = await applyActorReply(holder, "where is the pain?", { thinkingDelayMs: 0 });
    assert.equal(reply.actor, "patient");
    assert.equal(holder.history.length, MAX_HISTORY_TURNS);
    assert.equal(holder.history[holder.history.length - 1].question, "where is the pain?");
  } finally {
    restore();
  }
});

test("static files come only from the public folder", async () => {
  const app = createExamServer();
  const port = await app.listen(0);
  const get = async (target) => {
    const res = await fetch(`http://127.0.0.1:${port}${target}`);
    await res.arrayBuffer();
    return res;
  };
  try {
    const page = await get("/");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /^text\/html/);
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    assert.equal((await get("/gaze-send.mjs")).status, 200);
    assert.equal((await get("/anims/idle.json")).status, 200, "files in subfolders");
    assert.equal((await get("/%2e%2e%2fserver.mjs")).status, 403);
    assert.equal((await get("/anims/..%2f..%2fserver.mjs")).status, 403);
    assert.equal((await get("/server.mjs")).status, 404);
    assert.equal((await get("/index.html/extra")).status, 404);
    assert.equal((await get("/anims")).status, 404, "folders are not listed");
  } finally {
    await app.close();
  }
});
