// Tests for near-realtime Kimodo-MLX live motion sidecar integration:
// prompt extraction, server.mjs endpoints (/hook/motion, /motion/current.json),
// and clinical-cast.mjs liveMotionEnvelope playback.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createExamHolder, createExamServer, extractMotionPrompt, applyMotion, triggerLiveMotion } from "../server.mjs";
import { liveMotionEnvelope } from "../public/clinical-cast.mjs";

test("(live-motion1) extractMotionPrompt maps exam action cues and ignores normal dialogue", () => {
  assert.match(extractMotionPrompt("patient", "Can you raise your right arm for me?"), /seated person raises their right arm/i);
  assert.match(extractMotionPrompt("patient", "Please take a deep breath."), /deep breath/i);
  assert.match(extractMotionPrompt("patient", "Can you lean forward a little?"), /leans forward/i);
  assert.match(extractMotionPrompt("nurse", "Can you point to the monitor?"), /monitor/i);
  assert.equal(extractMotionPrompt("patient", "Where does it hurt and how bad is it?"), "");
  assert.equal(extractMotionPrompt("nurse", "What are his latest vital signs?"), "");
});

test("(live-motion1b) extractMotionPrompt ignores movements merely mentioned in history questions or negations", () => {
  assert.equal(extractMotionPrompt("patient", "Does it hurt when you take a deep breath?"), "");
  assert.equal(extractMotionPrompt("patient", "Does the pain get better when you lean forward?"), "");
  assert.equal(extractMotionPrompt("patient", "Did you feel a wave of nausea?"), "");
  assert.equal(extractMotionPrompt("patient", "Have you been able to lift your left arm since the pain started?"), "");
  assert.equal(extractMotionPrompt("patient", "Do not raise your right arm."), "");
  assert.equal(extractMotionPrompt("patient", "Can you tell me when it hurts to take a deep breath?"), "");
  assert.equal(extractMotionPrompt("patient", "Please do not raise your right arm."), "");
});

test("(live-motion1c) extractMotionPrompt still triggers on real exam requests", () => {
  assert.match(extractMotionPrompt("patient", "Please take a deep breath."), /deep breath/i);
  assert.match(extractMotionPrompt("patient", "Can you raise your right arm for me?"), /raises their right arm/i);
  assert.match(extractMotionPrompt("patient", "Can you lean forward so I can listen to your lungs?"), /leans forward/i);
  assert.match(extractMotionPrompt("nurse", "Can you point to the monitor?"), /monitor/i);
  assert.match(extractMotionPrompt("patient", "Raise both arms"), /raises both arms/i);
  assert.match(extractMotionPrompt("patient", "Wave to me"), /small polite wave/i);
  assert.match(extractMotionPrompt("patient", "Take a deep breath. Does that hurt?"), /deep breath/i);
  assert.match(extractMotionPrompt("patient", "Could you please take a deep breath?"), /deep breath/i);
});

test("(live-motion1d) extractMotionPrompt accepts spoken requests without punctuation", () => {
  for (const said of [
    "Try to lift your left arm for me",
    "Can you try to lift your left arm",
    "And lift your left arm",
    "Okay Mr Jones can you lift your left arm",
    "I'm going to ask you to lift your left arm",
  ]) assert.match(extractMotionPrompt("patient", said), /raises their left arm/i, said);
  for (const said of [
    "How high can you lift your left arm without pain",
    "When can you lift your left arm",
    "My doctor said you can lift your left arm",
    "Can you not lift your left arm",
    "Never lift your left arm",
  ]) assert.equal(extractMotionPrompt("patient", said), "", said);
});

test("(live-motion2) liveMotionEnvelope has smooth fade-in, hold, fade-out, and NaN safety", () => {
  assert.equal(liveMotionEnvelope(-0.5, 3.0), 0);
  assert.equal(liveMotionEnvelope(0, 3.0), 0);
  assert.equal(liveMotionEnvelope(3.0, 3.0), 0);
  assert.equal(liveMotionEnvelope(3.5, 3.0), 0);
  assert.equal(liveMotionEnvelope(NaN, 3.0), 0);
  const midFadeIn = liveMotionEnvelope(0.175, 3.0, 0.35, 0.55);
  assert.ok(midFadeIn > 0.45 && midFadeIn < 0.55, `mid fade-in ${midFadeIn}`);
  assert.equal(liveMotionEnvelope(1.5, 3.0, 0.35, 0.55), 1);
  const midFadeOut = liveMotionEnvelope(3.0 - 0.275, 3.0, 0.35, 0.55);
  assert.ok(midFadeOut > 0.45 && midFadeOut < 0.55, `mid fade-out ${midFadeOut}`);
});

test("(live-motion3) /hook/motion and /motion/current.json store clip and bump motionVersion", async () => {
  const holder = createExamHolder();
  const { httpServer } = createExamServer({ holder });
  await new Promise((res) => httpServer.listen(0, "127.0.0.1", res));
  const { port } = httpServer.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const r404 = await fetch(`${base}/motion/current.json`);
    assert.equal(r404.status, 404);

    const clip = {
      actor: "patient",
      prompt: "A seated person raises their right arm slowly.",
      duration: 3.0,
      frames: 4,
      elapsedMs: 1012,
      tracks: {
        "upperarm01.R": [0, 0, 0, -0.5, 0, 0, -0.8, 0, 0, 0, 0, 0],
        "lowerarm01.R": [0, 0, 0, -0.3, 0, 0, -0.4, 0, 0, 0, 0, 0],
      },
    };
    const rPost = await fetch(`${base}/hook/motion`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(clip),
    });
    assert.equal(rPost.status, 200);
    const postJson = await rPost.json();
    assert.equal(postJson.ok, true);
    assert.equal(postJson.motionVersion, 1);
    assert.equal(postJson.actor, "patient");
    assert.equal(postJson.bones, 2);
    assert.equal(holder.state.motionVersion, 1);
    assert.equal(holder.state.motionActor, "patient");

    const rGet = await fetch(`${base}/motion/current.json`);
    assert.equal(rGet.status, 200);
    const got = await rGet.json();
    assert.equal(got.motionVersion, 1);
    assert.equal(got.frames, 4);
    assert.deepEqual(got.tracks["upperarm01.R"], clip.tracks["upperarm01.R"]);

    // Direct applyMotion validation rejects invalid payloads
    assert.throws(() => applyMotion(holder, { actor: "patient", frames: 1, duration: 3, tracks: {} }));
  } finally {
    await new Promise((res) => httpServer.close(res));
  }
});

test("(live-motion4) triggerLiveMotion defaults to 8 fast steps", async () => {
  const holder = createExamHolder();
  let seen = null;
  const mockMotion = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      seen = JSON.parse(raw);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, frames: 2, duration: 1.0, tracks: { "upperarm01.L": [0, 0, 0, 0, 0, 0] } }));
    });
  });
  await new Promise((res) => mockMotion.listen(0, "127.0.0.1", res));
  try {
    const { port } = mockMotion.address();
    const saved = await triggerLiveMotion(holder, "patient", "Raise left arm.", { motionUrl: `http://127.0.0.1:${port}` });
    assert.ok(saved);
    assert.equal(seen.steps, 8);
  } finally {
    await new Promise((res) => mockMotion.close(res));
  }
});
