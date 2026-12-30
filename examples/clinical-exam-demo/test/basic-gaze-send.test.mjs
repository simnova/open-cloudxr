// Steady-gaze heartbeat for /basic.html: the page must re-send its gaze
// target about once a second even when it has not changed, or the server's
// GAZE_TTL_MS (15 s) expiry silently drops a learner who keeps looking at
// one actor — and the voice bridge then skips their speech as "no-gaze".
// Drives the page's real send logic (public/gaze-send.mjs, imported by
// basic.html) with a fake room and clock, then feeds the emitted messages
// into the server-side gaze bookkeeping.
// Run: node --test test/basic-gaze-send.test.mjs

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  createGazeSender,
  GAZE_SEND_MIN_INTERVAL_MS,
  GAZE_SEND_RESEND_INTERVAL_MS,
} from "../public/gaze-send.mjs";
import { createExamHolder, GAZE_TTL_MS, recomputeGaze, setClientGaze } from "../server.mjs";

// Fake room + clock: `step` advances the clock and polls the sender exactly
// like updateGazeTarget does per frame; every delivered message is recorded
// with the time it was sent.
function makeRig() {
  const sent = [];
  let now = 0;
  const sender = createGazeSender((payload) => {
    sent.push({ at: now, payload: { ...payload } });
    return true;
  });
  const step = (t, gazeActor, immersive = false) => {
    now = t;
    return sender.update(gazeActor, immersive, t);
  };
  return { sent, sender, step };
}

test("a target held for 20 s is re-sent at least every 2 s", () => {
  const { sent, step } = makeRig();
  for (let t = 0; t <= 20000; t += 100) step(t, "patient");
  assert.equal(sent[0].at, 0, "first report goes out immediately");
  assert.ok(sent.length >= 10, `expected >=10 sends in 20 s, got ${sent.length}`);
  for (const msg of sent) {
    assert.deepEqual(msg.payload, { gazeActor: "patient", immersive: false });
  }
  for (let i = 1; i < sent.length; i++) {
    const gap = sent[i].at - sent[i - 1].at;
    assert.ok(gap >= GAZE_SEND_MIN_INTERVAL_MS, `gap ${gap} ms below the 200 ms floor`);
    assert.ok(gap <= 2000, `gap ${gap} ms: steady gaze lapsed for over 2 s`);
    assert.ok(gap <= GAZE_SEND_RESEND_INTERVAL_MS + 100, `gap ${gap} ms off the ~1 s cadence`);
  }
});

test("a change is sent promptly, but never within 200 ms of the last send", () => {
  const { sent, step } = makeRig();
  assert.equal(step(0, "patient"), true);
  assert.equal(step(100, "nurse"), false, "change inside the throttle window waits");
  assert.equal(step(199, "nurse"), false);
  assert.equal(step(200, "nurse"), true, "change goes out at the first poll past 200 ms");
  assert.equal(step(250, "nurse"), false, "unchanged target is not re-sent immediately");
  assert.equal(step(1200, "nurse"), true, "unchanged target re-sends ~1 s after the last send");
  assert.deepEqual(
    sent.map((m) => [m.at, m.payload.gazeActor]),
    [
      [0, "patient"],
      [200, "nurse"],
      [1200, "nurse"],
    ],
  );
});

test("rapid target toggling never sends closer than 200 ms", () => {
  const { sent, step } = makeRig();
  for (let t = 0, i = 0; t <= 5000; t += 10, i++) {
    step(t, i % 2 === 0 ? "patient" : "nurse");
  }
  assert.ok(sent.length > 1, "expected repeated sends while toggling");
  for (let i = 1; i < sent.length; i++) {
    assert.ok(
      sent[i].at - sent[i - 1].at >= GAZE_SEND_MIN_INTERVAL_MS,
      `sends at ${sent[i - 1].at} and ${sent[i].at} are closer than 200 ms`,
    );
  }
});

test("immersive rides along and an immersive flip re-sends promptly", () => {
  const { sent, step } = makeRig();
  assert.equal(step(0, "patient", false), true);
  assert.deepEqual(sent[0].payload, { gazeActor: "patient", immersive: false });
  assert.equal(step(300, "patient", true), true, "entering VR re-reports the same target as immersive");
  assert.deepEqual(sent[1].payload, { gazeActor: "patient", immersive: true });
  assert.equal(step(400, "patient", false), false, "flip back still respects the 200 ms floor");
  assert.equal(step(500, "patient", false), true);
  assert.deepEqual(sent[2].payload, { gazeActor: "patient", immersive: false });
});

test("reset re-reports immediately (page rejoin)", () => {
  const { sender, step } = makeRig();
  assert.equal(step(0, "patient"), true);
  sender.reset();
  assert.equal(step(50, "patient"), true, "after reset the next poll sends right away");
});

test("feeding the messages to setClientGaze keeps the actor live past 20 s; silence still expires", () => {
  const holder = createExamHolder();
  const { sent, step } = makeRig();
  for (let t = 0; t <= 20000; t += 100) {
    if (step(t, "patient", true)) {
      const msg = sent[sent.length - 1];
      assert.equal(setClientGaze(holder, "basic-page", msg.payload, msg.at), "patient");
    }
    if (t === 16000) {
      // Past the old 15 s cut-off: steady gaze must still be live here.
      assert.equal(recomputeGaze(holder, t), "patient");
    }
  }
  assert.equal(recomputeGaze(holder, 20000), "patient");
  // Page stopped sending: the server TTL still applies, unchanged.
  assert.equal(recomputeGaze(holder, 20000 + GAZE_TTL_MS), "patient");
  assert.equal(recomputeGaze(holder, 20000 + GAZE_TTL_MS + 1), "");
});

test("basic.html imports and uses the shared gaze sender", async () => {
  const html = await readFile(new URL("../public/basic.html", import.meta.url), "utf8");
  assert.match(
    html,
    /from\s+["']\.\/gaze-send\.mjs["']/,
    "basic.html must import the send logic it is tested through",
  );
  assert.match(html, /createGazeSender\(/, "basic.html must construct the sender");
  assert.match(html, /Boolean\(xrSession\)/, "basic.html must report immersive from the XR session");
});
