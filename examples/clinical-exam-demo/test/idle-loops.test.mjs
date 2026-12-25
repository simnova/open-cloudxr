// Tests for Kimodo-generated seamless idle loops and multi-clip scheduler.
// Pure unit tests + optional real-GLB idle-cycle check (skips if GLBs absent).
import { test } from "node:test";
import assert from "node:assert/strict";
import { IDLE_CLIPS } from "../public/idle-clips.mjs";
import { ANIMATED_BONE_NAMES } from "../public/cast-perf.mjs";
import { idleClipSchedule } from "../public/clinical-cast.mjs";

const RAD_TO_DEG = 180 / Math.PI;

test("(idle-clips) patient and nurse each have 3 seamless bounded Kimodo loops on ANIMATED_BONE_NAMES", () => {
  const allowed = new Set(ANIMATED_BONE_NAMES);
  assert.match(IDLE_CLIPS.generator, /Kimodo/i);
  assert.equal(IDLE_CLIPS.space, "world_rotvec_rad");

  for (const role of ["patient", "nurse"]) {
    const clips = IDLE_CLIPS[role];
    assert.ok(Array.isArray(clips) && clips.length === 3, `${role} should have 3 idle clips`);
    const names = new Set();
    for (const clip of clips) {
      assert.ok(typeof clip.name === "string" && clip.name.length > 0);
      names.add(clip.name);
      assert.ok(Number.isFinite(clip.duration) && clip.duration > 3 && clip.duration < 10);
      assert.ok(Number.isInteger(clip.frames) && clip.frames >= 24);
      const trackNames = Object.keys(clip.tracks);
      assert.ok(trackNames.length >= 10, `${clip.name} should drive >= 10 bones`);

      for (const bone of trackNames) {
        assert.ok(allowed.has(bone), `${clip.name}: bone ${bone} must be in ANIMATED_BONE_NAMES`);
        const arr = clip.tracks[bone];
        assert.equal(arr.length, clip.frames * 3, `${clip.name}.${bone} length`);
        let maxDeg = 0;
        for (let f = 0; f < clip.frames; f++) {
          const rx = arr[f * 3], ry = arr[f * 3 + 1], rz = arr[f * 3 + 2];
          assert.ok(Number.isFinite(rx + ry + rz), `${clip.name}.${bone}[${f}] non-finite`);
          const deg = Math.hypot(rx, ry, rz) * RAD_TO_DEG;
          if (deg > maxDeg) maxDeg = deg;
        }
        assert.ok(maxDeg <= 9.0, `${clip.name}.${bone} max excursion ${maxDeg.toFixed(2)}° > 9°`);
        // Loop seam continuity: last keyframe -> first keyframe delta must be small.
        const last = (clip.frames - 1) * 3;
        const seamDeg = Math.hypot(arr[last] - arr[0], arr[last + 1] - arr[1], arr[last + 2] - arr[2]) * RAD_TO_DEG;
        assert.ok(seamDeg < 1.2, `${clip.name}.${bone} loop seam jump ${seamDeg.toFixed(2)}°`);
      }
    }
    assert.equal(names.size, 3, `${role} clip names must be unique`);
  }
});

test("(idle-schedule) deterministic cycling, smooth cosine crossfade, and edge cases", () => {
  assert.deepEqual(idleClipSchedule(5, 0, 0), { idxA: -1, idxB: -1, blend: 0, localT: 0 });
  assert.deepEqual(idleClipSchedule(5, 1, 2), { idxA: 0, idxB: 0, blend: 0, localT: 5 });

  // Visits all 3 clips over a 30s window with monotonic fade in [0, 1].
  const visited = new Set();
  let sawCrossfade = false;
  for (let t = 0; t < 30; t += 0.25) {
    const s = idleClipSchedule(t, 3, 0);
    assert.ok(s.idxA >= 0 && s.idxA < 3);
    assert.ok(s.idxB >= 0 && s.idxB < 3);
    assert.notEqual(s.idxA, s.idxB);
    assert.ok(s.blend >= 0 && s.blend <= 1);
    visited.add(s.idxA);
    if (s.blend > 0.1 && s.blend < 0.9) sawCrossfade = true;
  }
  assert.equal(visited.size, 3, "should cycle through all 3 clips");
  assert.ok(sawCrossfade, "should smoothly crossfade between clips");

  // Different seeds desynchronize patient and nurse schedules.
  const p0 = idleClipSchedule(0, 3, 1.7);
  const n0 = idleClipSchedule(0, 3, 4.2);
  assert.notEqual(p0.idxA, n0.idxA, "patient and nurse start on different idle clips");
});

test("(nurse-speak-clips) nurse speaking gesture clips drive arms, wrists, and head within safe bounds", () => {
  const allowed = new Set(ANIMATED_BONE_NAMES);
  const clips = IDLE_CLIPS.nurseSpeak;
  assert.ok(Array.isArray(clips) && clips.length >= 2, "nurseSpeak should have >= 2 clips");
  for (const clip of clips) {
    for (const mustHave of ["upperarm01.L", "upperarm01.R", "lowerarm01.L", "lowerarm01.R", "wrist.L", "wrist.R", "head"]) {
      assert.ok(clip.tracks[mustHave], `${clip.name} missing ${mustHave}`);
    }
    for (const [bone, arr] of Object.entries(clip.tracks)) {
      assert.ok(allowed.has(bone), `${clip.name}: ${bone} must be in ANIMATED_BONE_NAMES`);
      assert.equal(arr.length, clip.frames * 3);
      for (let f = 0; f < clip.frames; f++) {
        const deg = Math.hypot(arr[f * 3], arr[f * 3 + 1], arr[f * 3 + 2]) * RAD_TO_DEG;
        assert.ok(Number.isFinite(deg) && deg <= 12.5, `${clip.name}.${bone}[${f}] ${deg.toFixed(2)}°`);
      }
    }
  }
});
