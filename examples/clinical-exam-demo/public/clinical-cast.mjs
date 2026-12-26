import {styleHair} from "./hair.mjs";
import {attachClinicalHair} from "./strand-hair.mjs";
import {dress} from "./robe.mjs";
import {poseArms} from "./clinical-arms.mjs";
import {fitWardrobe} from "./clinical-wardrobe.mjs";
// OpenClinXR MPFB cast. All animation deltas are relative to the posed rest
// skeleton. Reapplying them to the previous frame would accumulate rotation.
import {poseBody, RECOMMENDED_WRAPPER_Y} from "./clinical-pose.mjs";
import {buildAnimatedRest} from "./cast-perf.mjs";
import {IDLE_CLIPS} from "./idle-clips.mjs";
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

// OVR lip-sync code -> morph target name (mirrors viseme-map.json).
const OVR_TO_MORPH = {
  sil: "viseme_sil",
  PP: "viseme_PP",
  FF: "viseme_FF",
  TH: "viseme_TH",
  DD: "viseme_DD",
  kk: "viseme_kk",
  CH: "viseme_CH",
  SS: "viseme_SS",
  nn: "viseme_nn",
  RR: "viseme_RR",
  aa: "viseme_aa",
  E: "viseme_E",
  ih: "viseme_I",
  oh: "viseme_O",
  ou: "viseme_U",
};
// The MPFB vowels already move the lips. A full jaw and mouth-open
// morph on top of that exposes the teeth even during closed consonants.
const GAIN = {sil:0,PP:.30,FF:.35,TH:.35,DD:.40,SS:.45,nn:.40,RR:.45,kk:.50,CH:.50,aa:.62,E:.60,ih:.55,oh:.60,ou:.55};
const VOWELS = new Set(["aa","E","ih","oh","ou"]);
const OVR_CODES = Object.keys(OVR_TO_MORPH);

const PATIENT_URL = new URL("./actors/patient.glb", import.meta.url);
const NURSE_URL = new URL("./actors/nurse.glb", import.meta.url);

// Actor placement in local-floor coordinates, metres.
const PATIENT_POS = [-0.38, RECOMMENDED_WRAPPER_Y.patient, -1.65];
const NURSE_POS = [0.68, 0, -1.85];

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const damp = (cur, target, k, dt) => cur + (target - cur) * (1 - Math.exp(-k * dt));
const SMILE_NAMES = ["smile-left","smile-right","mouth-smile-left","mouth-smile-right","mouth-corner-up-left","mouth-corner-up-right","cheeks-up-left","cheeks-up-right"];
const PAIN_NAMES = ["mouth-frown-left","mouth-frown-right","mouth-corner-down-left","mouth-corner-down-right","frown-left","frown-right","chin-tight","lips-tight"];
function hash1(n) {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}

// Lightweight turn-taking: single-pulse envelopes through existing bones.
// onceEnvelope(elapsed, dur) is 0 outside [0, dur] and a smooth 0..1..0
// sine pulse inside. Pure timing function (no THREE dependency),
// NaN-safe, unit-testable.
export function onceEnvelope(elapsed, dur = 0.6) {
  const e = Number(elapsed), d = Number(dur);
  if (!Number.isFinite(e) || !Number.isFinite(d) || d <= 0 || e < 0 || e >= d) return 0;
  return Math.sin((e / d) * Math.PI);
}
// Verified against server.mjs VOICE_STAGES + ExamState: user holds the floor
// during capturing/transcribing; LLM preparation is
// thinking/synthesizing (or actorState/patientState/nurseState thinking).
const USER_STAGES = { capturing: 1, transcribing: 1 };
const THINK_STAGES = { thinking: 1, synthesizing: 1 };
const normRole = (v) => (v === "patient" || v === "nurse" ? v : "");
function isThinkingFlag(st) {
  return !!st && (st.actorState === "thinking"
    || st.patientState === "thinking" || st.nurseState === "thinking");
}

// Scratch (module scope, reused every frame — no per-frame allocation).
const _v1 = new THREE.Vector3();

const _eyeL = new THREE.Vector3();
const _eyeR = new THREE.Vector3();
const _examiner = new THREE.Vector3(0, 1.6, 0);
const _target = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _idleAxis = new THREE.Vector3();
const _idleQ = new THREE.Quaternion();
const _idleRv = [0, 0, 0];

const IDLE_CLIP_HOLD_S = 9.334;   // ~2 loops per idle clip before crossfading
const IDLE_CLIP_FADE_S = 1.2;     // smooth cosine crossfade between clips
const IDLE_AXES_NAMES = [
  "spine01", "spine02", "spine03", "spine04",
  "neck02", "neck03", "head", "eye.L", "eye.R",
  "shoulder01.L", "shoulder01.R",
  "upperarm01.L", "upperarm01.R",
  "lowerarm01.L", "lowerarm01.R",
  "wrist.L", "wrist.R",
];

// Deterministic multi-clip idle schedule: cycles through all Kimodo idle loops
// for a role with raised-cosine crossfades. Pure function (unit-testable).
export function idleClipSchedule(time, count, seed = 0) {
  const n = Math.floor(Number(count) || 0);
  if (n <= 0) return { idxA: -1, idxB: -1, blend: 0, localT: 0 };
  if (n === 1) return { idxA: 0, idxB: 0, blend: 0, localT: Math.max(0, Number(time) || 0) };
  const t = Math.max(0, (Number(time) || 0) + (Number(seed) || 0) * 3.7);
  const slot = Math.floor(t / IDLE_CLIP_HOLD_S);
  const inSlot = t - slot * IDLE_CLIP_HOLD_S;
  const idxA = slot % n;
  const idxB = (slot + 1) % n;
  const fadeStart = IDLE_CLIP_HOLD_S - IDLE_CLIP_FADE_S;
  let blend = 0;
  if (inSlot > fadeStart) {
    const u = clamp((inSlot - fadeStart) / IDLE_CLIP_FADE_S, 0, 1);
    blend = 0.5 * (1 - Math.cos(Math.PI * u));
  }
  return { idxA, idxB, blend, localT: t };
}

function sampleTrack(arr, frames, duration, t, scale, out) {
  if (!arr || frames < 2 || duration <= 0) { out[0] = 0; out[1] = 0; out[2] = 0; return; }
  const phase = (((t % duration) + duration) % duration) / duration;
  const f = phase * frames;
  const i0 = Math.floor(f) % frames;
  const i1 = (i0 + 1) % frames;
  const a = f - Math.floor(f);
  const b0 = i0 * 3;
  const b1 = i1 * 3;
  out[0] = (arr[b0] + (arr[b1] - arr[b0]) * a) * scale;
  out[1] = (arr[b0 + 1] + (arr[b1 + 1] - arr[b0 + 1]) * a) * scale;
  out[2] = (arr[b0 + 2] + (arr[b1 + 2] - arr[b0 + 2]) * a) * scale;
}

function applyClipSet(clips, boneList, w, time, seed, headGain, pointBlend) {
  const sched = idleClipSchedule(time, clips.length, seed);
  const clipA = clips[sched.idxA];
  const clipB = sched.blend > 0.001 ? clips[sched.idxB] : null;
  const wA = w * (1 - sched.blend);
  const wB = w * sched.blend;

  for (let bi = 0; bi < boneList.length; bi++) {
    const entry = boneList[bi];
    const name = entry.name;
    let gain = 1;
    if (headGain < 1 && (name === "head" || name === "neck02" || name === "neck03")) {
      gain = headGain;
    } else if (pointBlend > 0.001 && (name === "upperarm01.R" || name === "lowerarm01.R" || name === "wrist.R")) {
      gain = 1 - pointBlend;
    }
    if (gain < 0.01) continue;

    let rx = 0, ry = 0, rz = 0;
    const tA = clipA.tracks[name];
    if (tA && wA > 0.001) {
      sampleTrack(tA, clipA.frames, clipA.duration, sched.localT, wA * gain, _idleRv);
      rx += _idleRv[0]; ry += _idleRv[1]; rz += _idleRv[2];
    }
    if (clipB && wB > 0.001) {
      const tB = clipB.tracks[name];
      if (tB) {
        sampleTrack(tB, clipB.frames, clipB.duration, sched.localT, wB * gain, _idleRv);
        rx += _idleRv[0]; ry += _idleRv[1]; rz += _idleRv[2];
      }
    }
    const theta = Math.hypot(rx, ry, rz);
    if (theta < 1e-5) continue;
    _idleAxis.set(rx / theta, ry / theta, rz / theta);
    _idleQ.setFromAxisAngle(_idleAxis, theta);
    entry.bone.quaternion.multiply(_idleQ.premultiply(entry.inv).multiply(entry.world));
  }
}

function applyIdleLoops(actor, dt, time, idleTarget, gazeActive) {
  const clips = actor.idleClips;
  if (!clips || clips.length === 0) return;
  actor.idleClipWeight = damp(actor.idleClipWeight, idleTarget, 3.0, dt);
  if (actor.idleClipWeight < 0.002) return;
  applyClipSet(clips, actor.idleBoneList, actor.idleClipWeight, time, actor.fidgetSeed, gazeActive ? 0.45 : 1, actor.pointBlend);
}

// Smooth raised-cosine fade-in / hold / fade-out envelope for one-shot
// live Kimodo-MLX action clips. Pure function, NaN-safe, unit-testable.
export function liveMotionEnvelope(elapsed, duration, fadeIn = 0.35, fadeOut = 0.55) {
  const e = Number(elapsed), d = Number(duration);
  if (!Number.isFinite(e) || !Number.isFinite(d) || d <= 0 || e <= 0 || e >= d) return 0;
  const fi = Math.min(fadeIn, d * 0.4);
  const fo = Math.min(fadeOut, d * 0.4);
  if (fi > 0 && e < fi) return 0.5 * (1 - Math.cos(Math.PI * (e / fi)));
  if (fo > 0 && e > d - fo) return 0.5 * (1 - Math.cos(Math.PI * ((d - e) / fo)));
  return 1;
}

function sampleOneShotTrack(arr, frames, duration, elapsed, scale, out) {
  if (!arr || frames < 2 || duration <= 0) { out[0] = 0; out[1] = 0; out[2] = 0; return; }
  const u = clamp(elapsed / duration, 0, 1);
  const f = u * (frames - 1);
  const i0 = Math.min(frames - 1, Math.floor(f));
  const i1 = Math.min(frames - 1, i0 + 1);
  const a = f - i0;
  const b0 = i0 * 3;
  const b1 = i1 * 3;
  out[0] = (arr[b0] + (arr[b1] - arr[b0]) * a) * scale;
  out[1] = (arr[b0 + 1] + (arr[b1 + 1] - arr[b0 + 1]) * a) * scale;
  out[2] = (arr[b0 + 2] + (arr[b1 + 2] - arr[b0 + 2]) * a) * scale;
}

function applyLiveMotion(actor, time, liveMotion) {
  if (!liveMotion || liveMotion.actor !== actor.role || !liveMotion.tracks) return 0;
  const elapsed = time - (Number(liveMotion.startedAt) || 0);
  const env = liveMotionEnvelope(elapsed, liveMotion.duration);
  if (env < 0.002) return 0;
  const frames = Number(liveMotion.frames) || 0;
  const dur = Number(liveMotion.duration) || 0;
  const tracks = liveMotion.tracks;
  const bones = actor.allAxisBones;
  for (let bi = 0; bi < bones.length; bi++) {
    const entry = bones[bi];
    const arr = tracks[entry.name];
    if (!arr) continue;
    sampleOneShotTrack(arr, frames, dur, elapsed, env, _idleRv);
    const theta = Math.hypot(_idleRv[0], _idleRv[1], _idleRv[2]);
    if (theta < 1e-5) continue;
    _idleAxis.set(_idleRv[0] / theta, _idleRv[1] / theta, _idleRv[2] / theta);
    _idleQ.setFromAxisAngle(_idleAxis, theta);
    entry.bone.quaternion.multiply(_idleQ.premultiply(entry.inv).multiply(entry.world));
  }
  return env;
}

function applySpeakGestures(actor, dt, time, isSpeaker, amp) {
  const clips = actor.speakClips;
  if (!clips || clips.length === 0) return;
  const target = isSpeaker ? (0.65 + 0.5 * amp) : 0;
  actor.speakClipWeight = damp(actor.speakClipWeight, target, isSpeaker ? 5.5 : 4.0, dt);
  // Asymmetric raised right-arm "presenting vitals" speaking pose for nurse.
  // Clip deltas on that arm are heavily attenuated below so the raised
  // hand stays put instead of being dragged back toward the belly.
  actor.speakPoseBlend = damp(actor.speakPoseBlend || 0, isSpeaker ? 1 : 0, isSpeaker ? 4.2 : 3.2, dt);
  if (actor.speakPoseBlend > 0.001 && actor.gesture.length > 0) {
    const sp = actor.speakPoseBlend;
    for (let gi = 0; gi < actor.gesture.length; gi++) {
      const [joint, tgt] = actor.gesture[gi];
      joint.quaternion.slerp(tgt, sp);
    }
    // Small 5-10 deg beat motion on right wrist/forearm synced to speech cadence.
    const beat = sp * (0.06 + 0.07 * amp) * Math.sin(time * 4.2 + actor.fidgetSeed);
    const rFore = actor.bones["lowerarm01.R"];
    if (rFore) rFore.quaternion.multiply(deltaQuat(beat * 0.25, 0, beat * 0.12));
    const rWrist = actor.bones["wrist.R"];
    if (rWrist) rWrist.quaternion.multiply(deltaQuat(beat * 1.1, beat * 0.3, 0));
  }
  if (actor.speakClipWeight < 0.002) return;
  // Attenuate right-arm Kimodo delta while raised in speakPose so it layers cleanly.
  applyClipSet(clips, actor.speakBoneList, actor.speakClipWeight, time, actor.fidgetSeed + 1.3, 0.7, actor.speakPoseBlend * 0.96);
}

function deltaQuat(ex, ey = 0, ez = 0) {
  _e.set(ex, ey, ez, "YXZ");
  return _q.setFromEuler(_e);
}

function sanitizeHead(head, out) {
  if (!head) return false;
  let x, y, z;
  if (Array.isArray(head) || ArrayBuffer.isView(head)) {
    x = +head[0]; y = +head[1]; z = +head[2];
  } else if (typeof head === "object") {
    x = +(head.x ?? head[0] ?? 0);
    y = +(head.y ?? head[1] ?? 1.6);
    z = +(head.z ?? head[2] ?? 0);
  } else return false;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
  out.set(x, y, z);
  return true;
}

async function loadActor(role, url, pos) {
  const loader = new GLTFLoader();
  let gltf;
  try {
    gltf = await loader.loadAsync(url.href);
  } catch (error) {
    throw new Error(`clinical-cast: cannot load ${role} GLB (${url}): ${error?.message || error}`);
  }
  const group = new THREE.Group();
  group.name = role;
  group.position.set(pos[0], pos[1], pos[2]);
  group.add(gltf.scene);

  // GLTFLoader sanitizes dots out of Three.js property binding names.
  const bones = {};
  gltf.scene.traverse(o => {
    if (o.isBone) bones[o.userData.name || o.name] = o;
  });
  const bone = name => bones[name];
  const need = ["root", "head", "jaw", "eye.L", "eye.R"];
  for (const n of need) {
    if (!bone(n)) throw new Error(`clinical-cast: ${role} GLB missing joint ${n}`);
  }
  // Clothing is attached by skinning: every garment/face mesh must either be
  // a skinned mesh (follows the rig) or parented inside the rig hierarchy.
  // (Verified: body/garments/hair/eyes/brows/lashes/shoes/teeth/tongue are
  // skinned; the declared-upper-layers gown shell rides the torso group.)
  let skinned = 0;
  gltf.scene.traverse((o) => {
    if (o.isSkinnedMesh) skinned++;
    if (o.isMesh) {
      if (o.material?.name?.startsWith("openclinxr_hidden_") && o.material.opacity === 0) {
        o.visible = false;
        return;
      }
      if (/teeth/.test(o.material?.name)) {
        o.material.color.setRGB(.49,.425,.38);
        o.material.roughness = .85;
        o.material.metalness = 0;
      }
      if (/garment|scrub/.test(o.material?.name)) {
        o.material.roughness = .89;
        o.material.metalness = 0;
      }
      o.frustumCulled = false; // posed joints move verts far from bind bounds
      o.matrixAutoUpdate = true;
    }
  });
  if (skinned < 8) {
    throw new Error(`clinical-cast: ${role} GLB has only ${skinned} skinned meshes`);
  }

  // Morph targets live on the body mesh extras.targetNames (47 entries).
  // Collect every mesh that carries the viseme/blink morphs.
  const morphSets = [];
  gltf.scene.traverse((o) => {
    if (o.visible && o.isMesh && o.morphTargetDictionary && o.morphTargetInfluences) {
      morphSets.push({ mesh: o, dict: o.morphTargetDictionary });
    }
  });
  const hasVisemes = morphSets.some((m) =>
    OVR_CODES.every((c) => OVR_TO_MORPH[c] in m.dict));
  if (!hasVisemes) {
    throw new Error(`clinical-cast: ${role} GLB missing viseme morph targets`);
  }

  const bind = {};
  for (const [name, b] of Object.entries(bones)) {
    bind[name] = b.quaternion.clone().normalize();
  }

  const isPatient = role === "patient";
  fitWardrobe({gltf,role,bones,group});
  poseBody({bones,role,bind});
  poseArms({role,bones,group});
  styleHair({role,gltf,bones,group});
  dress({role,gltf,bones,group});
  const rest = Object.values(bones).map(b => [b,b.quaternion.clone().normalize()]);
  for (const [b,q] of rest) b.quaternion.copy(q); // unit rest even for never-reset bones
  // Bake the end pose once. Blend only the right arm, with shoulder,
  // elbow and hand rotating together instead of twisting a forearm helper.
  let gesture = [];
  if (isPatient) {
    poseArms({role,bones,group}, "chest");
    gesture = ["upperarm01.R","lowerarm01.R","wrist.R"].map(n => [bones[n],bones[n].quaternion.clone().normalize()]);
    for (const [joint,q] of rest) joint.quaternion.copy(q);
  } else {
    poseArms({role,bones,group}, "speak");
    gesture = ["upperarm01.R","lowerarm01.R","wrist.R"].map(n => [bones[n],bones[n].quaternion.clone().normalize()]);
    for (const [joint,q] of rest) joint.quaternion.copy(q);
  }
  group.updateMatrixWorld(true);
  const axes = new Map();
  for (const name of IDLE_AXES_NAMES) {
    const joint = bones[name];
    if (!joint) continue;
    const world = joint.getWorldQuaternion(new THREE.Quaternion());
    axes.set(joint,[world.clone().invert(),world]);
  }
  const buildBoneList = (clipList) => {
    const set = new Set();
    for (const clip of clipList) {
      for (const bName of Object.keys(clip.tracks || {})) set.add(bName);
    }
    const list = [];
    for (const bName of set) {
      const joint = bones[bName];
      const ax = joint && axes.get(joint);
      if (joint && ax) list.push({ name: bName, bone: joint, inv: ax[0], world: ax[1] });
    }
    return list;
  };
  const idleClips = Array.isArray(IDLE_CLIPS?.[role]) ? IDLE_CLIPS[role] : [];
  const idleBoneList = buildBoneList(idleClips);
  const speakClips = role === "nurse" && Array.isArray(IDLE_CLIPS?.nurseSpeak) ? IDLE_CLIPS.nurseSpeak : [];
  const speakBoneList = buildBoneList(speakClips);
  // Pre-indexed world-axis table for all dynamic bones so live Kimodo-MLX
  // one-shot clips apply with zero per-frame allocation.
  const allAxisBones = [];
  for (const bName of IDLE_AXES_NAMES) {
    const joint = bones[bName];
    const ax = joint && axes.get(joint);
    if (joint && ax) allAxisBones.push({ name: bName, bone: joint, inv: ax[0], world: ax[1] });
  }
  const fingers = rest.filter(([b]) => b.name.startsWith("finger"));
  // Pre-parse finger index (1=thumb..5=pinky), segment (1..3), and side once
  // at load time for zero-alloc coordinated finger animation per frame.
  const fingerMeta = fingers.map(([b]) => {
    const raw = b.userData?.name || b.name || "";
    const m = /^finger([1-5])-([1-3])\.([LR])$/.exec(raw);
    return {
      bone: b,
      fi: m ? Number(m[1]) : 3,
      seg: m ? Number(m[2]) : 2,
      sideSign: m && m[3] === "R" ? -1 : 1,
    };
  });
  // Reset only bones a per-frame path can mutate (see cast-perf.mjs).
  const animatedRest = buildAnimatedRest({bones, rest, fingers, gesture});
  return {
    role, group, bones, bone, rest, animatedRest, gesture, axes, fingers, fingerMeta, morphSets, isPatient,
    idleClips, idleBoneList, idleClipWeight: 1,
    speakClips, speakBoneList, speakClipWeight: 0, speakPoseBlend: 0, allAxisBones,
    gazeYaw: 0, gazePitch: 0, bodyYaw: 0, eyeYaw: 0, eyePitch: 0,
    jaw: 0, blinkT: 1.2 + (isPatient ? 0 : 1.1), blinkDur: 0.13,
    nodBlend: 0, pointBlend: 0, painBlend: 0.3, breathPhase: isPatient ? 0 : 2.1,
    fidgetSeed: isPatient ? 1.7 : 4.2,  listeningNod: 0,
    attendBlend: 0,
    eyeMid: new THREE.Vector3(), coughPulse: 0, headBias: 0,
  };
}

function morphIndex(set, name) {
  const i = set.dict[name];
  return Number.isInteger(i) ? i : -1;
}

function driveMorphs(actor, dt, isSpeaker, viseme, amplitude, time) {
  const amp = clamp(Number(amplitude) || 0, 0, 1);
  const k = 1 - Math.exp(-(isSpeaker ? 20 : 9) * dt);
  // Blink via real lid morphs (deterministic schedule per actor).
  actor.blinkT -= dt * (isSpeaker ? 1.3 : 1);
  if (actor.blinkT <= -actor.blinkDur) {
    const idx = Math.floor(time * 10) + (actor.isPatient ? 0 : 1000);
    actor.blinkT = 2.1 + 2.3 * hash1(idx);
  }
  const bt = actor.blinkT;
  const closed = bt < 0 ? Math.sin((-bt / actor.blinkDur) * Math.PI) : 0;
  const lid = clamp(closed, 0, 1);
  const browK = 1 - Math.exp(-6 * dt);
  for (const set of actor.morphSets) {
    const inf = set.mesh.morphTargetInfluences;
    if (!inf) continue;
    for (const code of OVR_CODES) {
      const i = morphIndex(set, OVR_TO_MORPH[code]);
      if (i < 0) continue;
      const target = isSpeaker && code === viseme ? amp * GAIN[code] : 0;
      inf[i] += (target - inf[i]) * k;
      if (Math.abs(inf[i]) < 0.001) inf[i] = 0;
    }
    // mouth-open as gain so loud vowels read at distance.
    const mo = morphIndex(set, "mouth-open");
    if (mo >= 0) {
      const t = isSpeaker && VOWELS.has(viseme) ? amp * .12 : 0;
      inf[mo] += (t - inf[mo]) * k;
    }
    // Blink lids + restrained affect (same lid value on every body prim).
    // Patient holds a faint pain squint under the blink so the lids never
    // look fully slack; capped so the blink min/max tests still pass.
    const squint = actor.isPatient ? 0.05 + 0.07 * actor.painBlend : 0;
    const lidEff = clamp(lid + squint * (1 - lid), 0, 1);
    const eL = morphIndex(set, "eye-left-closure");
    if (eL >= 0) inf[eL] = lidEff;
    const eR = morphIndex(set, "eye-right-closure");
    if (eR >= 0) inf[eR] = lidEff;
    // Restrained affect: patient holds a faint brow-down guard that swells
    // slowly with painBlend; the speaker lifts the brows with amplitude
    // (nurse asymmetric for a natural read; patient suppressed by pain).
    const pain = actor.isPatient ? actor.painBlend : 0;
    const downBase = actor.isPatient ? 0.22 + 0.08 * pain : 0;
    const upScale = actor.isPatient ? 1 - 0.3 * pain : 1;
    const upL = isSpeaker ? 0.18 * amp * upScale : 0;
    const upR = isSpeaker ? (actor.isPatient ? 0.18 * amp * upScale : 0.15 * amp + 0.02 * amp * Math.sin(time * 1.7 + actor.fidgetSeed)) : 0;
    const bL = morphIndex(set, "eyebrows-left-down");
    if (bL >= 0) inf[bL] += (downBase - inf[bL]) * browK;
    const bR = morphIndex(set, "eyebrows-right-down");
    if (bR >= 0) inf[bR] += (downBase - inf[bR]) * browK;
    const uL = morphIndex(set, "eyebrows-left-up");
    if (uL >= 0) inf[uL] += (upL - inf[uL]) * browK;
    const uR = morphIndex(set, "eyebrows-right-up");
    if (uR >= 0) inf[uR] += (upR - inf[uR]) * browK;
    // Nurse warmth when speaking (only where the mesh carries it).
    if (!actor.isPatient && isSpeaker) {
      for (let si = 0; si < SMILE_NAMES.length; si++) {
        const i = morphIndex(set, SMILE_NAMES[si]);
        if (i >= 0) inf[i] += (0.06 * amp - inf[i]) * browK;
      }
    } else if (!actor.isPatient) {
      for (let si = 0; si < SMILE_NAMES.length; si++) {
        const i = morphIndex(set, SMILE_NAMES[si]);
        if (i >= 0) inf[i] += (0 - inf[i]) * browK;
      }
    }
    // Patient restrained pain around the mouth (only where carried).
    if (actor.isPatient) {
      const frownT = 0.04 + 0.08 * pain;
      for (let pi = 0; pi < PAIN_NAMES.length; pi++) {
        const i = morphIndex(set, PAIN_NAMES[pi]);
        if (i >= 0) inf[i] += (frownT - inf[i]) * browK;
      }
    }
  }
}

function gazeStep(actor, dt, hasTarget, tx, ty, tz, gain) {
  const B = actor.bones;
  B.head.getWorldPosition(_v1);
  const dx = tx - _v1.x, dy = ty - _v1.y, dz = tz - _v1.z;
  let yawT = 0, pitchT = 0;
  if (hasTarget && Number.isFinite(dx + dy + dz) && dx * dx + dz * dz > 1e-8) {
    yawT = Math.atan2(dx, dz); // model faces +Z
    pitchT = Math.atan2(-dy, Math.hypot(dx, dz));
  }
  yawT = clamp(yawT, -0.9, 0.9) * gain;
  pitchT = clamp(pitchT, -0.35, 0.4) * gain;
  const bodyMax = actor.isPatient ? 0.30 : 0.45;
  const bodyT = clamp(yawT * 0.25, -bodyMax, bodyMax);
  const neckT = clamp((yawT - bodyT) * .78, -.57, .57);
  const pitchN = clamp(pitchT * .78, -.29, .29);
  const eyeT = clamp(yawT - bodyT - neckT, -0.31, 0.31);
  const eyePT = clamp(pitchT - pitchN, -0.21, 0.21);
  const kB = 1 - Math.exp(-5 * dt), kN = 1 - Math.exp(-8 * dt), kE = 1 - Math.exp(-12 * dt);
  actor.bodyYaw += (bodyT - actor.bodyYaw) * kB;
  actor.gazeYaw += (neckT - actor.gazeYaw) * kN;
  actor.gazePitch += (pitchN - actor.gazePitch) * kN;
  actor.eyeYaw += (eyeT - actor.eyeYaw) * kE;
  actor.eyePitch += (eyePT - actor.eyePitch) * kE;

  // Convert anatomical pitch and yaw to each joint's rest axes.
  const post = (name, pitch, yaw) => {
    const bone = B[name];
    if (!bone) return;
    const [inverse, world] = actor.axes.get(bone);
    bone.quaternion.multiply(deltaQuat(pitch, yaw).premultiply(inverse).multiply(world));
  };
  post("spine03", 0, actor.bodyYaw * .6);
  post("spine02", 0, actor.bodyYaw * .4);
  post("neck03", actor.gazePitch * .35, actor.gazeYaw * .35);
  post("neck02", actor.gazePitch * .2, actor.gazeYaw * .2);
  const nod = actor.nodBlend * .052 * Math.sin(actor._time * 6.6);
  const cough = actor.coughPulse * .12;
  post("head", actor.gazePitch * .45 + nod + cough + actor.headBias, actor.gazeYaw * .45);
  post("eye.L", actor.eyePitch, actor.eyeYaw);
  post("eye.R", actor.eyePitch, actor.eyeYaw);

}

function gestureStep(actor, dt, time, anim, isSpeaker) {
  const B = actor.bones;
  const wantNod = anim === "nod" || anim === "wave" ? .55 : 0;

  const wantPoint = actor.isPatient && anim === "point_chest" ? 1 : 0;
  const kb = 1 - Math.exp(-6 * dt);
  actor.nodBlend += (wantNod - actor.nodBlend) * kb;

  actor.pointBlend += (wantPoint - actor.pointBlend) * kb;
  actor._time = time;

  // Breathing: chest rise/fall. Patient slightly faster/shallower.
  const rate = actor.isPatient ? 1.5 : 1.15;
  const depth = (anim === "breathe" ? 1.8 : 1) * (actor.isPatient ? .014 : .009);
  const br = Math.sin(time * rate * 1.3 + actor.breathPhase * 7);
  const post = (name, ex, ey = 0, ez = 0) => {
    const bone = B[name];
    if (bone) bone.quaternion.multiply(deltaQuat(ex, ey, ez));
  };
  actor.coughPulse = 0;
  if (actor.pointBlend < 0.3 && wantPoint === 0) {
    if (B.spine04) B.spine04.quaternion.multiply(deltaQuat(br * depth));
    if (B.spine03) B.spine03.quaternion.multiply(deltaQuat(br * depth * 0.4));
  }
  if (anim === "cough" && isSpeaker) {
    const ph = (time * 1.6) % 1;
    actor.coughPulse = Math.pow(Math.max(0, Math.sin(ph * Math.PI * 2)), 3);
    post("spine04", actor.coughPulse * 0.26);
    post("spine03", actor.coughPulse * 0.14);
  }

  if (actor.isPatient) {
    // Restrained discomfort: slow weight shift + faint knee bounce + lap
    // finger fidget; hands stay on the thighs. painBlend tracks a slow
    // ~27 s ache cycle (damped, deterministic) driving brow/lid/mouth.
    const painT = 0.5 + 0.5 * Math.sin(time * 0.23 + actor.fidgetSeed * 2);
    actor.painBlend = damp(actor.painBlend, painT, 1.5, dt);
    const pain = actor.painBlend;
    const fid = 0.03 * Math.sin(time * 1.7 + actor.fidgetSeed * 9);
    actor.group.rotation.y = 0.02 * Math.sin(time * 0.45 + actor.fidgetSeed * 3);
    post("upperleg01.L", fid * 0.3);
    post("upperleg01.R", -fid * 0.3);
    const bounce = Math.pow(Math.max(0, Math.sin(time * 2.2 + actor.fidgetSeed * 5)), 3) * 0.05;
    post("lowerleg01.L", bounce * 0.4);
    // Guarded shoulder guard: slight asymmetric lift with pain, hands stay.
    const gR = B["shoulder01.R"] || B["clavicle.R"];
    if (gR) gR.quaternion.multiply(deltaQuat(pain * 0.015, 0, pain * 0.008));
    const gL = B["shoulder01.L"] || B["clavicle.L"];
    if (gL) gL.quaternion.multiply(deltaQuat(pain * 0.008, 0, -pain * 0.005));
    actor.headBias = -.105 + .015 * Math.sin(time * 0.5 + actor.fidgetSeed * 2) - pain * 0.02;
    // Coordinated resting-hand micro-curl: gentle breath + pain guard wave
    // across index -> pinky (positive local X curls cleanly into the palm).
    for (let i = 0; i < actor.fingerMeta.length; i++) {
      const f = actor.fingerMeta[i];
      const wave = Math.sin(time * 1.45 - f.fi * 0.45 + (f.sideSign > 0 ? 0 : 1.1));
      const segGain = f.seg === 2 ? 1.0 : 0.75;
      const curl = (0.045 * pain + 0.032 * wave) * segGain;
      if (f.fi === 1) f.bone.quaternion.multiply(deltaQuat(0, 0, f.sideSign * curl * 0.6));
      else f.bone.quaternion.multiply(deltaQuat(curl));
    }
  } else {
    // Bedside ease: two-sine weight shift (asymmetric, non-mechanical) on
    // the group origin so the feet stay planted; differential shoulder lift
    // + breath-synced elbows + finger micro-motion keep the arms alive
    // without breaking hand contacts (wrist travel stays ~1-2 cm).
    const speakW = isSpeaker ? 1.4 : 1.0;
    const t1 = time * 0.7 + actor.fidgetSeed * 2;
    const t2 = time * 0.43 + actor.fidgetSeed * 3.1;
    const shift = Math.sin(t1) * 0.6 + Math.sin(t2) * 0.4;
    actor.group.rotation.z = shift * 0.008 * speakW;
    actor.group.rotation.y = 0.012 * Math.sin(time * 0.31 + actor.fidgetSeed * 1.7);
    post("spine01", 0, 0, shift * 0.012 * speakW);
    post("spine02", 0, 0, shift * 0.008 * speakW);
    const shL = 0.018 * Math.sin(t1) + 0.007 * Math.sin(time * 1.3 + actor.fidgetSeed);
    const shR = 0.018 * Math.sin(t1 + 1.3) + 0.007 * Math.sin(time * 1.1 + actor.fidgetSeed * 1.3);
    const cL = B["shoulder01.L"] || B["clavicle.L"];
    if (cL) cL.quaternion.multiply(deltaQuat(shL, 0, -shL * 0.4));
    else post("upperarm01.L", shL * 0.6, 0, -shL * 0.3);
    const cR = B["shoulder01.R"] || B["clavicle.R"];
    if (cR) cR.quaternion.multiply(deltaQuat(shR, 0, -shR * 0.4));
    else post("upperarm01.R", shR * 0.6, 0, -shR * 0.3);
    const eb = 0.02 * Math.sin(time * 0.9 + actor.fidgetSeed) * speakW;
    post("lowerarm01.L", eb, 0, 0);
    post("lowerarm01.R", 0.02 * Math.sin(time * 0.9 + actor.fidgetSeed + 0.9) * speakW, 0, 0);
    post("wrist.L", 0.012 * Math.sin(time * 1.1 + actor.fidgetSeed * 2), 0, 0);
    post("wrist.R", 0.012 * Math.sin(time * 1.1 + actor.fidgetSeed * 2 + 1.1), 0, 0);
    // Coordinated bedside hand animation: gentle idle breathing curl when
    // quiet; natural open-hand emphasis (slight finger extension) in cadence
    // with speech when speaking. Only the raised right hand opens, and only
    // enough to leave a relaxed residual curl — the left hand stays relaxed
    // at her side and neither hand goes stiff-straight.
    for (let i = 0; i < actor.fingerMeta.length; i++) {
      const f = actor.fingerMeta[i];
      const wave = Math.sin(time * (isSpeaker ? 2.4 : 1.1) - f.fi * 0.5 + (f.sideSign > 0 ? 0 : 0.9));
      const segGain = f.seg === 2 ? 1.0 : 0.75;
      const speakOpen = f.sideSign < 0 ? (actor.speakPoseBlend || actor.speakClipWeight || 0) : 0;
      // Negative local X opens the raised-hand fingers only slightly
      // past the resting curl into a relaxed grouped hand (never
      // stiff-straight or tray-flat: the bind semi-curl remains
      // underneath, so the tips keep a soft natural droop).
      const openBias = speakOpen * (f.fi <= 3 ? -0.04 : -0.03);
      const curl = (openBias + (isSpeaker ? 0.048 : 0.028) * wave) * segGain;
      if (f.fi === 1) f.bone.quaternion.multiply(deltaQuat(0, 0, f.sideSign * curl * 0.55));
      else f.bone.quaternion.multiply(deltaQuat(curl));
    }
    actor.headBias = 0.01 * Math.sin(time * 0.5 + actor.fidgetSeed) + (isSpeaker ? 0.008 * Math.sin(time * 1.7) : 0);
    if (!isSpeaker && actor.listeningNod > 0.01) {
      actor.nodBlend = Math.max(actor.nodBlend, actor.listeningNod * 0.6);
    }
  }

  if (actor.pointBlend > .001) {
    for (const [joint, target] of actor.gesture) joint.quaternion.slerp(target,actor.pointBlend);
  }
}

export async function createActors(scene) {
  const [patient,nurse] = await Promise.all([loadActor("patient", PATIENT_URL, PATIENT_POS),loadActor("nurse", NURSE_URL, NURSE_POS)]);
  scene.add(patient.group, nurse.group);
  // Strand hair after scene-add (poses settled by loadActor); card hair
  // remains on any failure. Fire-and-forget so the bake never blocks frame 1.
  void attachClinicalHair({scene, actors:[patient,nurse]}).catch(() => {});

  const heads = {
    patient: new THREE.Vector3(-0.38, 1.29, -1.55),
    nurse: new THREE.Vector3(0.68, 1.66, -1.75),
  };

  // Gaze-onset lock: latch the addressed actor once when the user turn
  // starts, hold through gaze flicker and LLM prep, release on idle/speak.
  let userLock = "";
  let ackT0 = -Infinity;
  let thinkKey = "";
  let thinkT0 = -Infinity;
  // Cached pairs: avoids per-frame array literals in the hot update loop.
  const castPair = [
    { actor: patient, name: "patient", other: nurse },
    { actor: nurse, name: "nurse", other: patient },
  ];
  const eyePair = [
    { actor: patient, key: "patient" },
    { actor: nurse, key: "nurse" },
  ];

  function update(params = {}) {
    const time = Number.isFinite(+params.time) ? +params.time : 0;
    let dt = Number.isFinite(+params.dt) ? +params.dt : 0.016;
    dt = clamp(dt, 0.0005, 0.1);
    const hasHead = sanitizeHead(params.head, _examiner);
    const active = params.activeActor === "patient" || params.activeActor === "nurse"
      ? params.activeActor : "";
    const gazeAt = params.gazeActor === "patient" || params.gazeActor === "nurse"
      ? params.gazeActor : "";
    const speaking = params.speaking === true;
    const anim = typeof params.anim === "string" ? params.anim : "idle";
    const viseme = typeof params.viseme === "string" ? params.viseme : "sil";
    const amp = clamp(Number(params.amplitude) || 0, 0, 1);
    // Turn-taking reads the verified Colyseus ExamState mirror (server.mjs
    // ExamState: voiceStage/voiceActor plus actorState/patientState/
    // nurseState) carried on params.state by bedside.mjs.
    const st = params.state || null;
    const voiceStage = String(st?.voiceStage ?? "").toLowerCase();
    const voiceActor = normRole(st?.voiceActor);
    const active2 = active || normRole(st?.activeActor);
    const gazeAt2 = gazeAt || normRole(st?.gazeActor);
    const userTurn = !!USER_STAGES[voiceStage] && !speaking;
    if (userTurn) {
      if (!userLock) {
        const onset = voiceActor || gazeAt2;
        if (onset) { userLock = onset; ackT0 = time; }
      }
    } else if (!THINK_STAGES[voiceStage] && !isThinkingFlag(st)) {
      userLock = "";
    }
    const preparing = !!THINK_STAGES[voiceStage] || isThinkingFlag(st);
    const nextSpeaker = normRole(voiceActor || userLock || active2);
    if (preparing && nextSpeaker && !speaking) {
      if (thinkKey !== nextSpeaker) { thinkKey = nextSpeaker; thinkT0 = time; }
    } else if (!preparing) {
      thinkKey = "";
    }

    for (let ci = 0; ci < 2; ci++) {
      const { actor, name, other } = castPair[ci];
      const isSpeaker = speaking && active2 === name;
      const isListener = speaking && active2 !== "" && active2 !== name;
      // No endless nod loops while the user holds the floor: the single
      // acknowledgement pulse below replaces continuous listener sway.
      actor.listeningNod = damp(actor.listeningNod || 0,
        (isListener && !userTurn) ? 0.4 + 0.6 * (0.5 + 0.5 * Math.sin(time * 1.1)) : 0, 3, dt);
      const myAnim = isSpeaker ? anim : (anim === "nod" && isListener ? "nod" : "idle");

      for (const [joint,q] of actor.animatedRest) joint.quaternion.copy(q);
      gestureStep(actor, dt, time, myAnim, isSpeaker);

      const attending = userTurn && userLock !== "" && name === userLock;
      const peerFocus = userTurn && userLock !== "" && name !== userLock;
      // Active listening posture: ease toward the examiner while directly
      // addressed (holds through thinking), release when speech begins.
      // Damped 0..1 (~0.5 s, k=6) driving small bounded local pitches;
      // rest is restored each frame so there is no cumulative drift.
      const wantAttend = !speaking && userLock !== "" && name === userLock && (userTurn || preparing);
      actor.attendBlend = damp(actor.attendBlend || 0, wantAttend ? 1 : 0, 6, dt);
      // Kimodo pre-baked idle loops run at full weight when nothing is going
      // on, and attenuate smoothly during active speech/listening/gestures or
      // when a live Kimodo-MLX one-shot exam action is playing.
      const liveMotion = params.liveMotion || null;
      const liveEnv = liveMotion && liveMotion.actor === name
        ? liveMotionEnvelope(time - (Number(liveMotion.startedAt) || 0), liveMotion.duration)
        : 0;
      const isQuietIdle = !isSpeaker && !wantAttend && myAnim === "idle" && liveEnv < 0.05;
      const idleTarget = isQuietIdle ? 1.0 : (liveEnv > 0.05 ? 0.12 : (isSpeaker && !actor.isPatient ? 0.15 : 0.25));
      applyIdleLoops(actor, dt, time, idleTarget, isSpeaker || isListener || attending || peerFocus);
      applySpeakGestures(actor, dt, time, isSpeaker && liveEnv < 0.35, amp);
      if (liveEnv > 0.002) applyLiveMotion(actor, time, liveMotion);
      let hasT = false;
      if (isListener) {
        _target.copy(other.eyeMid);
        if (!Number.isFinite(_target.x + _target.y + _target.z)) {
          other.bone("head").getWorldPosition(_target);
        }
        hasT = true;
      } else if (peerFocus) {
        // The other actor shifts attention to the addressed actor.
        _target.copy(other.eyeMid);
        if (!Number.isFinite(_target.x + _target.y + _target.z)) {
          other.bone("head").getWorldPosition(_target);
        }
        hasT = true;
      } else if (hasHead || attending) {
        _target.copy(_examiner);
        hasT = true;
      }
      if (preparing && !speaking && name === nextSpeaker && hasT) {
        // One natural thought glance away, then return before speaking.
        const gEnv = onceEnvelope(time - thinkT0 - 0.15, 0.8);
        if (gEnv > 0) { _target.x += 0.22 * gEnv; _target.y += 0.07 * gEnv; }
      }
      // Examiner gaze holds eye contact; idle awareness stays gentle.
      const gain = isSpeaker ? 1 : (isListener || peerFocus) ? 0.9 : (attending || gazeAt2 === name ? 1 : 0.35);
      gazeStep(actor, dt, hasT, _target.x, _target.y, _target.z, gain);
      if (actor.attendBlend > 0.001) {
        const lean = actor.attendBlend;
        const s4 = actor.bone("spine04");
        if (s4) s4.quaternion.multiply(deltaQuat(0.04 * lean));
        const s3 = actor.bone("spine03");
        if (s3) s3.quaternion.multiply(deltaQuat(0.02 * lean));
        const hbLean = actor.bone("head");
        if (hbLean) hbLean.quaternion.multiply(deltaQuat(0.02 * lean));
      }
      if (attending) {
        // Subtle single initial acknowledgement (one dip, never a loop).
        const aEnv = onceEnvelope(time - ackT0, 0.6);
        const hb = actor.bone("head");
        if (aEnv > 0 && hb) hb.quaternion.multiply(deltaQuat(-0.035 * aEnv));
      }
      driveMorphs(actor, dt, isSpeaker, isSpeaker ? viseme : "sil", isSpeaker ? amp : 0, time);

      // Jaw bone follows the lip envelope so the mouth reads at distance.
      const shapeOpen = isSpeaker && (VOWELS.has(viseme) || viseme === "kk" || viseme === "CH") ? amp * .28 : 0;
      actor.jaw = damp(actor.jaw, shapeOpen, isSpeaker ? 22 : 10, dt);
      if (actor.bone("jaw")) {
        actor.bone("jaw").quaternion.multiply(deltaQuat(actor.jaw * 0.18));
      }

    }

    // No forced full-graph update: the renderer refreshes before drawing,
    // and heads below recompose only the eye chains via getWorldPosition.
    for (let ei = 0; ei < 2; ei++) {
      const { actor, key } = eyePair[ei];
      actor.bone("eye.L").getWorldPosition(_eyeL);
      actor.bone("eye.R").getWorldPosition(_eyeR);
      actor.eyeMid.set(
        (_eyeL.x + _eyeR.x) / 2,
        (_eyeL.y + _eyeR.y) / 2,
        (_eyeL.z + _eyeR.z) / 2,
      );
      heads[key].copy(actor.eyeMid);
    }
  }

  update({ time: 0, dt: 0.016, head: _examiner });
  return { update, heads };
}

export default createActors;
