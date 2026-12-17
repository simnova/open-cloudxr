// OpenCloudXR clinical-exam-demo: tiny restrained 3D gaze confirmation cue.
//
// createCue(scene) -> { update(frame, heads), dispose() }
//
// A single small peripheral dot + thin halo that floats just off the outer
// shoulder of the active conversation partner (never on the face, neck,
// chest, or hands; never headlocked). No text, no panel, no badge on the
// body — target + listening state are carried by position, colour, and a
// calm pulse only:
//
//   listening  teal dot + gently pulsing halo (mic live, gazing at target)
//   speaking   brighter teal dot + halo, dot breathes with amplitude
//   thinking   warm amber dot + slow halo blink (locked turn in flight)
//   idle       faint grey dot, no halo
//   offline    faint grey dot, no halo (voice pipeline offline)
//   hidden     fully faded out
//
// Target rules (exactly one active target — see resolveCue):
//   - While audio is playing (frame.speaking) the cue pins to the speaking
//     actor (frame.activeActor).
//   - While a turn is locked in (voiceStage capturing/transcribing/thinking/
//     synthesizing/speaking) the cue pins to the locked server voiceActor,
//     even if the gaze moved away mid-turn.
//   - Otherwise the cue follows the debounced gaze actor.
//   - The cue hides on gaze-away unless someone is responding (speaking or a
//     locked turn is in flight).
//
// Placement: eye midpoint (heads.patient / heads.nurse, same Vector3s the
// bedside frame uses) pushed laterally toward the actor's OUTER shoulder
// (patient: -X, nurse: +X — away from the pair's midpoint so the marker
// stays out of the face-to-face sightline), dropped to shoulder height,
// then nudged toward the examiner so it floats off the body with natural
// depth. Yaw-only billboard keeps the halo facing the examiner. World size
// is fixed and small (dot ~3 cm) so it reads as a peripheral confirmation,
// not an obstruction.
//
// Perf: two tiny meshes (sphere dot + ring halo), no canvas, no texture,
// no per-frame allocation. Per-frame cost is a lerp + lookAt + opacity.

import * as THREE from "three";

const NAMES = { patient: "Robert", nurse: "Maria" };
// Voice pipeline stages that mean "a turn is in flight for a locked actor".
// Mirrors server.mjs VOICE_STAGES minus listening (mic live, no lock yet)
// and offline (no pipeline).
const LOCKED_STAGES = new Set([
  "capturing",
  "transcribing",
  "thinking",
  "synthesizing",
  "speaking",
]);

// Outer-shoulder side per actor: away from the pair midpoint so the marker
// stays peripheral to the face-to-face sightline.
const OUTER_SIGN = { patient: -1, nurse: 1 };
// Eye midpoint -> outer shoulder.
const SHOULDER_OUT = 0.24;
const SHOULDER_DROP = 0.22;
// Nudge toward the examiner so the marker floats off the body (natural
// occlusion, no clipping into the shoulder). 0.10 m keeps the dot in front
// of the shoulder from the examiner's view instead of sinking into it.
const SHOULDER_PUSH = 0.1;
// Marker size: deliberately small (~3 cm dot) to avoid obstruction.
const DOT_R = 0.016;
const HALO_R = 0.03;
// Opacity fade speed (1/s) so show/hide never pops.
const FADE_K = 9;
// Position follow speed (1/s) once a target is acquired.
const FOLLOW_K = 11;

// Per-mode dot colours (position picks the target; colour picks the state).
const DOT_COLOR = {
  listening: 0x5eead4,
  speaking: 0x7df0dd,
  thinking: 0xf5cf7a,
  idle: 0x9fb8b5,
  offline: 0x9fb8b5,
};
// Restrained peak opacities: clearly visible when lit, never a black badge.
const MAX_OPACITY = {
  listening: 0.8,
  speaking: 0.85,
  thinking: 0.75,
  idle: 0.38,
  offline: 0.32,
};

const _desired = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _head = new THREE.Vector3();

function normActor(v) {
  return v === "patient" || v === "nurse" ? v : "";
}

function sanitizeVec(v, out) {
  if (!v) return false;
  const x = +v.x, y = +v.y, z = +v.z;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
  out.set(x, y, z);
  return true;
}

function stageOf(state) {
  return String(state?.voiceStage ?? "").toLowerCase();
}

// Resolve the single active target + display mode from a bedside frame.
// Returns { target: ''|'patient'|'nurse', mode, label }.
export function resolveCue(frame = {}) {
  const state = frame.state ?? null;
  const stage = stageOf(state);
  const locked = normActor(state?.voiceActor);
  const active = normActor(frame.activeActor ?? state?.activeActor);
  const gaze = normActor(frame.gazeActor);
  const speaking = frame.speaking === true;
  const flight = LOCKED_STAGES.has(stage);

  let target = "";
  if (speaking) {
    // Real audio wins: pin to whoever is actually talking.
    target = active || locked || gaze;
  } else if (flight) {
    // Locked server turn: hold the locked actor through gaze-away.
    target = locked || active || gaze;
  } else {
    target = gaze;
  }

  const responding = speaking || flight;
  const visible = !!target && (responding || gaze === target);
  if (!visible) return { target: "", mode: "hidden", label: "" };

  const name = NAMES[target];
  if (speaking || stage === "speaking") {
    return { target, mode: "speaking", label: name };
  }
  if (stage === "capturing" || stage === "listening") {
    return { target, mode: "listening", label: `${name} · Listening` };
  }
  if (stage === "transcribing" || stage === "thinking" || stage === "synthesizing") {
    return { target, mode: "thinking", label: `${name} · Thinking…` };
  }
  if (stage === "offline" || !state) {
    return { target, mode: "offline", label: `${name} · Mic off` };
  }
  return { target, mode: "idle", label: name };
}

export function createCue(scene) {
  const dotGeo = new THREE.SphereGeometry(DOT_R, 16, 12);
  const dotMat = new THREE.MeshBasicMaterial({
    color: DOT_COLOR.idle,
    transparent: true,
    opacity: 0,
    depthTest: true, // natural occlusion — never punches through the world
    depthWrite: false, // …but never blocks or z-fights the body either
    toneMapped: false,
  });
  const dot = new THREE.Mesh(dotGeo, dotMat);

  const haloGeo = new THREE.RingGeometry(HALO_R * 0.82, HALO_R, 40);
  const haloMat = new THREE.MeshBasicMaterial({
    color: DOT_COLOR.listening,
    transparent: true,
    opacity: 0,
    depthTest: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
  const halo = new THREE.Mesh(haloGeo, haloMat);

  const group = new THREE.Group();
  group.add(dot, halo);
  group.visible = false;
  scene.add(group);

  let currentTarget = "";
  let currentMode = "";
  let opacity = 0;
  let disposed = false;

  function update(frame = {}, heads = {}) {
    if (disposed) return;
    const time = Number.isFinite(+frame.time) ? +frame.time : 0;
    let dt = Number.isFinite(+frame.dt) ? +frame.dt : 0.016;
    dt = Math.min(Math.max(dt, 0.0005), 0.1);

    const { target, mode } = resolveCue(frame);
    // Invalid anchors must hide: unknown target, bad eye vector, or bad
    // examiner head all collapse to hidden so we fade out instead of
    // freezing a stale dot in mid-air.
    const eyeOk = target ? sanitizeVec(heads[target], _desired) : false;
    const headOk = sanitizeVec(frame.head, _head);
    const shown = !!(target && eyeOk && headOk);
    const effTarget = shown ? target : "";
    const effMode = shown ? mode : "hidden";

    // Snap only on target change; mode changes just recolour and keep
    // lerping so the dot never jumps on state flips. Invalid anchors
    // clear the target (fade out) but keep the last mode so the fade
    // uses the last peak instead of popping to zero.
    const targetChanged = effTarget !== currentTarget;
    if (targetChanged) currentTarget = effTarget;
    if (shown && effMode !== currentMode) {
      currentMode = effMode;
      if (DOT_COLOR[effMode] !== undefined) {
        dotMat.color.setHex(DOT_COLOR[effMode]);
        haloMat.color.setHex(DOT_COLOR[effMode]);
      }
    } else if (!currentMode) {
      currentMode = effMode;
    }

    if (shown) {
      // Out to the peripheral outer shoulder, down to shoulder height.
      _desired.x += (OUTER_SIGN[effTarget] ?? 0) * SHOULDER_OUT;
      _desired.y -= SHOULDER_DROP;
      // Float off the body toward the examiner.
      _dir.set(_head.x - _desired.x, 0, _head.z - _desired.z);
      if (_dir.lengthSq() > 1e-6) _dir.normalize();
      else _dir.set(0, 0, 1);
      _desired.addScaledVector(_dir, SHOULDER_PUSH);
      if (targetChanged) {
        // Fresh target: snap so the cue never slides across the room.
        group.position.copy(_desired);
      } else {
        group.position.lerp(_desired, 1 - Math.exp(-FOLLOW_K * dt));
      }
      // Yaw-only billboard: halo faces the examiner, stays level.
      group.lookAt(_head.x, group.position.y, _head.z);
    }

    // Fade toward visible/hidden; losing the target fades out, never pops.
    const goal = shown ? 1 : 0;
    opacity += (goal - opacity) * (1 - Math.exp(-FADE_K * dt));
    if (!shown && opacity < 0.02) opacity = 0;

    const ampRaw = Number.isFinite(+frame.amplitude) ? +frame.amplitude : 0;
    const amp = Math.min(Math.max(ampRaw, 0), 1);
    const peak = MAX_OPACITY[currentMode] ?? 0;
    const base = opacity * peak;

    if (currentMode === "listening") {
      // Calm breathing halo: the "mic live" confirmation.
      const p = (time % 1.6) / 1.6;
      const pulse = 0.5 + 0.5 * Math.sin(p * Math.PI * 2);
      halo.visible = true;
      halo.scale.setScalar(1 + 0.18 * pulse);
      haloMat.opacity = base * (0.45 + 0.35 * pulse);
      dot.scale.setScalar(1);
      dotMat.opacity = base;
    } else if (currentMode === "speaking") {
      // Brighter dot that breathes with the spoken amplitude; steady halo.
      halo.visible = true;
      halo.scale.setScalar(1 + 0.12 * amp);
      haloMat.opacity = base * 0.7;
      dot.scale.setScalar(1 + 0.35 * amp);
      dotMat.opacity = Math.min(1, base * (0.9 + 0.3 * amp));
    } else if (currentMode === "thinking") {
      // Slow amber blink while the locked turn is in flight.
      const blink = 0.5 + 0.5 * Math.sin(time * 3.4);
      halo.visible = true;
      halo.scale.setScalar(1);
      haloMat.opacity = base * (0.25 + 0.55 * blink);
      dot.scale.setScalar(1);
      dotMat.opacity = base * (0.55 + 0.45 * blink);
    } else {
      // Idle / offline / hidden: faint static dot, no halo — minimal
      // obstruction. Hidden fades via the last peak (base -> 0).
      halo.visible = false;
      dot.scale.setScalar(1);
      dotMat.opacity = base;
      haloMat.opacity = 0;
    }

    group.visible = opacity > 0.02;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    scene.remove(group);
    dotGeo.dispose();
    haloGeo.dispose();
    dotMat.dispose();
    haloMat.dispose();
  }

  return { update, dispose };
}

export default createCue;
