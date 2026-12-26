import {createClinic} from "./clinical-scene.mjs";
import * as THREE from "three";
import {ActorVoice} from "./bedside-audio.mjs";
import {computeGazeActor} from "./vendor/gaze.mjs";

const el = id => document.getElementById(id);
const canvas = el("gl"), button = el("VRButton");
const ctx = canvas.getContext("webgl2", {alpha:false, antialias:true, xrCompatible:true});
if (!ctx) throw Error("WebGL 2 is unavailable.");
const renderer = new THREE.WebGLRenderer({canvas, context:ctx, alpha:false, antialias:true});
renderer.autoClear = false;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.04;
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(58, 1, .035, 50);
const head = new THREE.Vector3(0,1.55,.65), forward = new THREE.Vector3();
const view = new THREE.Matrix4();
const clinic = await createClinic(scene, renderer, {
  shadows: new URLSearchParams(location.search).get("quality") !== "light",
});
const voice = new ActorVoice();
let session, space, target, link, state, lastVersion, lastMotionVersion, activeLiveMotion = null, lastSent, lastReport = 0;
let yaw = 0, pitch = -.11;
const frame = {time:0, dt:0, head, gazeActor:"", speaking:false, state:null, liveMotion:null};
const host = !!window.__opencloudxrShimInstalled;
const status = el('status'), caption = el('caption');

function sync() {
  state = link.state;
  const version = state.ttsVersion;
  // Joining a room must not replay a completed conversation.
  if (version > 0 && lastVersion !== undefined && version !== lastVersion) {
    voice.play(version, state.activeActor, state.activeActor === "nurse" ? .32 : -.24).catch(() => {});
  }
  lastVersion = version ?? 0;
  const mVer = state.motionVersion ?? 0;
  if (mVer > 0 && lastMotionVersion !== undefined && mVer !== lastMotionVersion) {
    fetch(`/motion/current.json?v=${mVer}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((clip) => {
        if (clip && clip.tracks && clip.motionVersion === mVer) {
          activeLiveMotion = { ...clip, startedAt: frame.time };
        }
      })
      .catch(() => {});
  }
  lastMotionVersion = mVer;
  caption.textContent = state.activeLine || "";
}
async function connect() {
  try {
    const client = new Colyseus.Client((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host);
    link = await client.joinOrCreate("exam");
    lastVersion = lastMotionVersion = lastSent = undefined;
    activeLiveMotion = null;
    link.onStateChange(sync);
    link.onLeave(() => {
      state = link = null;
      voice.stop();
      setTimeout(connect, 1200);
    });
    link.onMessage("examinee_utterance", () => {});
  } catch (error) {
    console.warn("Waiting for exam server", error.message);
    setTimeout(connect, 2000);
  }
}
connect().catch(() => {});

function resize() {
  if (session) return;
  renderer.setSize(innerWidth, innerHeight, false);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
}
resize();
window.addEventListener("resize", resize);
canvas.onpointerdown = e => canvas.setPointerCapture(e.pointerId);
canvas.onpointermove = e => {
  if (!canvas.hasPointerCapture(e.pointerId)) return;
  yaw -= e.movementX * .003;
  pitch = THREE.MathUtils.clamp(pitch - e.movementY * .003, -1.4, 1.4);
};
document.addEventListener("pointerdown", () => voice.unlock().catch(console.warn), {once:true});
document.querySelector('form').onsubmit = e => {
  e.preventDefault();
  const input = el('question'), text = input.value.trim();
  if (!text || !link) return;
  voice.unlock().catch(console.warn);
  link.send("examinee_utterance", {text, gazeActor:el("target").value || frame.gazeActor});
  input.value = "";
};

let candidate = "", since = 0;
function update(now) {
  const time = now * .001;
  frame.dt = THREE.MathUtils.clamp(time - frame.time, .001, .06);
  frame.time = time;
  frame.state = state;
  const next = computeGazeActor(head, forward, clinic.heads, {minDot:.95}) || "";
  if (candidate !== next) {
    candidate = next;
    since = now;
  }
  // Avoid switching speakers on a glance across the room or a single bad pose.
  if (now - since >= (next ? 95 : 300)) frame.gazeActor = next;
  if (link && state && (lastSent !== frame.gazeActor || now - lastReport > 1000)) {
    lastSent = frame.gazeActor;
    lastReport = now;
    link.send("gaze", {gazeActor:lastSent, immersive:!!session});
  }
  voice.sample(state, frame, clinic.heads, forward);
  frame.anim = state?.[frame.activeActor + 'Anim'] || "idle";
  if (activeLiveMotion && frame.time > activeLiveMotion.startedAt + activeLiveMotion.duration + 0.5) {
    activeLiveMotion = null;
  }
  frame.liveMotion = activeLiveMotion;
  clinic.update(frame);
  const label = voice.error || (!state ? "Connecting…" :
    [frame.gazeActor || "Look at a speaker", state.voiceStage || "offline"].join(" · "));
  if (status.textContent !== label) status.textContent = label;
}

// The headless bridge disables Chrome's frame limiter. Avoid saturating
// Metal with an invisible desktop preview while waiting for a headset.
// The XR loop is pose-driven and never waits for this timer.
let previewTimer, previewFrame;
function scheduleDesktop() {
  previewFrame = requestAnimationFrame(desktop);
}
function desktop(now) {
  if (session) return;
  camera.position.set(0,1.55,.65);
  camera.rotation.set(pitch,yaw,0,'YXZ');
  head.copy(camera.position);
  camera.getWorldDirection(forward);
  update(now);
  renderer.clear();
  renderer.render(scene,camera);
  if (host) previewTimer = setTimeout(scheduleDesktop, 200);
  else scheduleDesktop();
}
function stereo(now, xr) {
  if (!session) return;
  session.requestAnimationFrame(stereo);
  const pose = xr.getViewerPose(space);
  if (!pose) return;
  const m = pose.transform.matrix;
  if (!m.every(Number.isFinite) || Math.hypot(m[8],m[9],m[10]) < .001) return;
  head.set(m[12],m[13],m[14]);
  forward.set(-m[8],-m[9],-m[10]).normalize();
  update(now);
  const stage = state?.voiceStage;
  const inference = stage === "transcribing" || stage === "thinking" || stage === "synthesizing";
  session.setHostComputeBusy?.(stage === "capturing" || inference, inference);
  const layer = session.renderState.baseLayer;
  if (target) {
    renderer.setRenderTargetFramebuffer(target, layer.framebuffer);
    renderer.setRenderTarget(target);
  }
  renderer.setScissorTest(false);
  renderer.clear();
  scene.updateMatrixWorld();
  scene.matrixWorldAutoUpdate = false;
  try {
    for (const eye of pose.views) {
      const vp = layer.getViewport(eye);
      if (!vp || !eye.projectionMatrix.every(Number.isFinite) || !eye.transform.matrix.every(Number.isFinite)) continue;
      renderer.setViewport(vp.x, vp.y, vp.width, vp.height);
      renderer.setScissor(vp.x, vp.y, vp.width, vp.height);
      renderer.setScissorTest(true);
      camera.projectionMatrix.fromArray(eye.projectionMatrix);
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
      view.fromArray(eye.transform.matrix).decompose(camera.position,camera.quaternion,camera.scale);
      renderer.render(scene, camera);
    }
  } finally {
    scene.matrixWorldAutoUpdate = true;
    renderer.setScissorTest(false);
  }
}
button.onclick = async () => {
  if (session) return;
  button.disabled = true;
  voice.unlock().catch(console.warn);
  try {
    session = await navigator.xr.requestSession('immersive-vr', {optionalFeatures:['local-floor']});
    clearTimeout(previewTimer);
    cancelAnimationFrame(previewFrame);
    session.addEventListener('end', () => {
      session = space = null;
      renderer.setRenderTarget(null);
      target?.dispose();
      target = null;
      renderer.setScissorTest(false);
      lastSent = undefined;
      button.disabled = false;
      resize();
      scheduleDesktop();
    });
    const layer = new XRWebGLLayer(session,ctx);
    session.updateRenderState({baseLayer:layer});
    try {
      space = await session.requestReferenceSpace('local-floor');
    } catch {
      // A local reference space starts at the viewer's head, not at the floor.
      const local = await session.requestReferenceSpace('local');
      space = local.getOffsetReferenceSpace(new XRRigidTransform({y:-1.55}));
    }
    if (host) {
      renderer.setSize(layer.framebufferWidth,layer.framebufferHeight,false);
    } else {
      target = new THREE.WebGLRenderTarget(layer.framebufferWidth,layer.framebufferHeight,{colorSpace:renderer.outputColorSpace});
      target.isXRRenderTarget = true;
    }
    session.addEventListener("squeezestart", () => link?.send("advance"));
    lastSent = undefined;
    session.requestAnimationFrame(stereo);
  } catch (error) {
    await session?.end();
    button.disabled = false;
    caption.textContent = error.message;
  }
};
button.disabled = !navigator.xr;
scheduleDesktop();
