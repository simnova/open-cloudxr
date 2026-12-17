// mac-highend.mjs — high-end renderer option for the integrated clinical bay.
//
// Lives ONLY in .agent-to-agent/quest/maclight (never in live/ or demo).
// Builds on top of ../live/public room + clinical-light.mjs look patch:
//   - real PCF-soft directional shadow map (2048, tuned, throttled)
//   - real PMREM local-environment reflections (procedural studio capture)
//   - calibrated lights/materials for sun-from-window realism
//
// Budget (M1 Max 32-core, streamed stereo 1792x1792 per eye, host render):
//   +1 shadow pass at <=20 Hz (static mostly, NOT per eye), +0 post fx,
//   +1 precomputed PMREM (once). All decals stay static world-space planes.
//
// Walls never block the key: wall/ceiling/floor buckets cast no shadows.
// Only furniture + actors cast. Floor + furniture receive.

import * as THREE from "three";

export const MAC_HIGHEND_DEFAULTS = Object.freeze({
  shadowMapSize: 2048,
  shadowHz: 20, // max shadow refresh; static mostly
  exposure: 1.12,
  envIntensity: 0.55, // scene.environmentIntensity
  key: { color: 0xffdfb4, intensity: 3.1 },
  fill: { color: 0xd2e2f5, intensity: 0.38 },
  hemi: { sky: 0xd8e8f5, ground: 0x6b6259, intensity: 0.55 },
  // Sun sits just inside the window wall so the merged wall bucket
  // (castShadow=false) can never block it, while the direction still
  // reads as "sun through the window" (-X, high, slightly -Z).
  sunPosition: [-2.35, 2.65, -1.15],
  sunTarget: [0.45, 0.75, -1.8],
});

function findLights(scene) {
  let hemi = null;
  const dirs = [];
  scene.traverse((o) => {
    if (o.isHemisphereLight && !hemi) hemi = o;
    else if (o.isDirectionalLight) dirs.push(o);
  });
  dirs.sort((a, b) => a.position.x - b.position.x);
  return { hemi, key: dirs[0] || null, fill: dirs[1] || null };
}

function buildStudioEnvScene() {
  // Tiny procedural "clinical bay" for PMREM: bright warm window on -X,
  // cool ceiling panels above, dim floor bounce below, neutral walls.
  // All MeshBasicMaterial (unlit) with HDR-ish color multipliers so the
  // PMREM capture carries directionality, not just flat grey.
  const s = new THREE.Scene();
  const room = new THREE.Mesh(
    new THREE.BoxGeometry(10, 5, 10),
    new THREE.MeshBasicMaterial({ side: THREE.BackSide }),
  );
  room.material.color.setRGB(0.42, 0.45, 0.48);
  room.position.y = 1.5;
  s.add(room);

  const quad = (w, h, rgb, pos, ry = 0, rx = 0) => {
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(w, h),
      new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
    );
    m.material.color.setRGB(rgb[0], rgb[1], rgb[2]);
    m.position.set(pos[0], pos[1], pos[2]);
    m.rotation.set(rx, ry, 0);
    s.add(m);
  };
  // Window sun: large warm HDR quad on -X (dominant reflection source).
  quad(3.4, 2.4, [5.2, 4.4, 3.5], [-4.85, 1.9, -1.0], Math.PI / 2);
  // Cool skylight spill opposite (door side) — faint.
  quad(3.0, 2.0, [0.9, 1.1, 1.35], [4.85, 2.0, -0.5], -Math.PI / 2);
  // Two ceiling troffers overhead.
  quad(2.4, 1.2, [3.0, 3.15, 3.3], [-0.5, 3.9, -1.0], 0, Math.PI / 2);
  quad(2.4, 1.2, [2.6, 2.75, 2.9], [1.2, 3.9, 0.6], 0, Math.PI / 2);
  // Warm floor bounce.
  quad(6, 6, [0.42, 0.38, 0.33], [0, -0.95, -0.5], 0, -Math.PI / 2);
  // Front accent-wall wash (behind bed).
  quad(4, 2, [0.75, 0.72, 0.66], [0, 1.5, -4.9], 0);
  return s;
}

export function applyMacHighEnd(scene, renderer, opts = {}) {
  const cfg = { ...MAC_HIGHEND_DEFAULTS, ...opts };
  if (!scene || !renderer) throw new Error("mac-highend: scene+renderer required");
  if (!renderer.shadowMap) throw new Error("mac-highend: renderer has no shadowMap");

  const saved = {
    shadowEnabled: renderer.shadowMap.enabled,
    shadowType: renderer.shadowMap.type,
    shadowAuto: renderer.shadowMap.autoUpdate,
    exposure: renderer.toneMappingExposure,
    env: scene.environment || null,
    envIntensity: scene.environmentIntensity ?? 1,
  };
  const savedLights = [];
  const savedMeshes = [];
  const disposables = [];

  // ---- renderer ----
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap; // soft via radius (PCFSoft deprecated in r184+)
  renderer.shadowMap.autoUpdate = false; // throttled below, never per-eye
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = cfg.exposure;

  // ---- lights: keep the same 3, recalibrate for sun+env ----
  const { hemi, key, fill } = findLights(scene);
  if (hemi) {
    savedLights.push(["hemi", hemi.color.getHex(), hemi.groundColor.getHex(), hemi.intensity]);
    hemi.color.setHex(cfg.hemi.sky);
    hemi.groundColor.setHex(cfg.hemi.ground);
    hemi.intensity = cfg.hemi.intensity;
  }
  if (key) {
    savedLights.push(["key", key.color.getHex(), key.intensity,
      key.position.clone(), key.target.position.clone(),
      key.castShadow, key.shadow.mapSize.clone(),
      key.shadow.bias, key.shadow.normalBias, key.shadow.radius]);
    key.color.setHex(cfg.key.color);
    key.intensity = cfg.key.intensity;
    key.position.set(cfg.sunPosition[0], cfg.sunPosition[1], cfg.sunPosition[2]);
    key.target.position.set(cfg.sunTarget[0], cfg.sunTarget[1], cfg.sunTarget[2]);
    key.target.updateMatrixWorld(true);
    key.castShadow = true;
    const S = cfg.shadowMapSize;
    key.shadow.mapSize.set(S, S);
    // Room frustum: covers 5.2x5.4m bay + furniture, tight for texel density.
    const c = key.shadow.camera;
    c.left = -3.6; c.right = 3.6; c.top = 3.4; c.bottom = -2.4;
    c.near = 0.4; c.far = 9;
    c.updateProjectionMatrix();
    key.shadow.bias = -0.00035;
    key.shadow.normalBias = 0.028;
    key.shadow.radius = 5; // soft edge (PCF); harmless under PCFSoft
  }
  if (fill) {
    savedLights.push(["fill", fill.color.getHex(), fill.intensity]);
    fill.color.setHex(cfg.fill.color);
    fill.intensity = cfg.fill.intensity;
    fill.castShadow = false;
  }

  // ---- mesh flags: walls/floor/ceiling receive but never cast ----
  scene.traverse((o) => {
    if (!o.isMesh) return;
    const m = o.material;
    savedMeshes.push([o, o.castShadow, o.receiveShadow]);
    if (!m) { o.castShadow = false; o.receiveShadow = false; return; }
    if (m.isMeshBasicMaterial) {
      // Blobs, glows, shafts, monitor, LED: never in the shadow pass.
      o.castShadow = false;
      o.receiveShadow = false;
      return;
    }
    if (m.transparent && m.opacity < 0.6) {
      o.castShadow = false; o.receiveShadow = false; return;
    }
    // Every Standard surface receives (kills the black-edge/float look).
    o.receiveShadow = true;
    // Heuristic bucket id from the known clinical-room materials:
    //   arch walls: roughness .9 metal 0 | floor: roughness .38 w/ map
    //   ceiling: emissive lift | glass: transparent
    const rough = m.roughness;
    const emissiveLift = m.emissive?.getHex() && m.emissiveIntensity > 0.1;
    if (emissiveLift) { o.castShadow = false; return; } // ceiling troffer plane
    if (m.transparent) { o.castShadow = false; return; } // glass
    if (Math.abs(rough - 0.9) < 0.02 && m.metalness === 0 && m.vertexColors) {
      o.castShadow = false; return; // merged wall bucket — must not block sun
    }
    if (Math.abs(rough - 0.38) < 0.03 && m.map) {
      o.castShadow = false; return; // vinyl floor slab
    }
    // Furniture / props / blanket / counter: cast + receive.
    o.castShadow = true;
  });
  // Actors (skinned GLB): cast, receive off to avoid skin acne at 2048.
  scene.traverse((o) => {
    if (o.isSkinnedMesh || (o.isMesh && /patient|nurse/i.test(o.parent?.name || o.name || ""))) {
      o.castShadow = true;
      o.receiveShadow = false;
    }
  });
  // Named actor groups (clinical-cast adds groups "patient"/"nurse").
  for (const name of ["patient", "nurse"]) {
    const g = scene.getObjectByName(name);
    if (g) g.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = false; } });
  }

  // ---- PMREM local environment (precomputed once) ----
  let pmrem = null;
  let envRT = null;
  try {
    pmrem = new THREE.PMREMGenerator(renderer);
    pmrem.compileCubemapShader();
    const envScene = buildStudioEnvScene();
    envRT = pmrem.fromScene(envScene, 0.035, 0.1, 20);
    scene.environment = envRT.texture;
    if ("environmentIntensity" in scene) scene.environmentIntensity = cfg.envIntensity;
    disposables.push(envRT);
    envScene.traverse((o) => { if (o.isMesh) { o.geometry.dispose(); o.material.dispose(); } });
  } catch (e) {
    console.warn("mac-highend: PMREM failed, continuing without env", e?.message || e);
  }
  // Per-material reflection calibration (keeps vinyl/cloth calm, metal alive).
  const savedMats = [];
  scene.traverse((o) => {
    const m = o.material;
    if (!m || !m.isMeshStandardMaterial) return;
    if (m.userData.__macSaved) return;
    m.userData.__macSaved = true;
    savedMats.push([m, m.envMapIntensity, m.roughness]);
    const r = m.roughness, met = m.metalness;
    if (met > 0.5) m.envMapIntensity = 1.0; // chrome rails, faucet
    else if (m.map && Math.abs(r - 0.38) < 0.06) { m.envMapIntensity = 0.55; m.roughness = 0.34; }
    else if (Math.abs(r - 0.9) < 0.02) m.envMapIntensity = 0.32; // walls
    else if (m.side === THREE.DoubleSide && r > 0.8) m.envMapIntensity = 0.25; // curtain/blanket
    else if (met > 0.0) m.envMapIntensity = 0.6;
    else m.envMapIntensity = 0.45;
  });

  // ---- throttled shadow updates: once per stereo pair, <= shadowHz ----
  let lastShadowMs = -Infinity;
  let frames = 0;
  const minInterval = 1000 / Math.max(1, cfg.shadowHz);
  function prime() {
    // First frames: force two captures so both shadow caches settle.
    renderer.shadowMap.needsUpdate = true;
  }
  prime();

  function update({ nowMs = -1, force = false } = {}) {
    const t = nowMs >= 0 ? nowMs : performance.now();
    frames++;
    if (force || frames <= 2 || t - lastShadowMs >= minInterval) {
      lastShadowMs = t;
      renderer.shadowMap.needsUpdate = true;
      return true;
    }
    return false;
  }

  function dispose() {
    renderer.shadowMap.enabled = saved.shadowEnabled;
    renderer.shadowMap.type = saved.shadowType;
    renderer.shadowMap.autoUpdate = saved.shadowAuto;
    renderer.shadowMap.needsUpdate = true;
    renderer.toneMappingExposure = saved.exposure;
    if (hemi) {
      const s = savedLights.find((e) => e[0] === "hemi");
      if (s) { hemi.color.setHex(s[1]); hemi.groundColor.setHex(s[2]); hemi.intensity = s[3]; }
    }
    if (key) {
      const s = savedLights.find((e) => e[0] === "key");
      if (s) {
        key.color.setHex(s[1]); key.intensity = s[2];
        key.position.copy(s[3]); key.target.position.copy(s[4]);
        key.castShadow = s[5]; key.shadow.mapSize.copy(s[6]);
        key.shadow.bias = s[7]; key.shadow.normalBias = s[8]; key.shadow.radius = s[9];
        key.shadow.camera.updateProjectionMatrix();
        if (key.shadow.map) { key.shadow.map.dispose(); key.shadow.map = null; }
      }
    }
    if (fill) {
      const s = savedLights.find((e) => e[0] === "fill");
      if (s) { fill.color.setHex(s[1]); fill.intensity = s[2]; }
    }
    for (const [o, c, r] of savedMeshes) { o.castShadow = c; o.receiveShadow = r; }
    for (const [m, e, r] of savedMats) {
      m.envMapIntensity = e; m.roughness = r; delete m.userData.__macSaved;
    }
    if (scene.environment && envRT && scene.environment === envRT.texture) {
      scene.environment = saved.env;
    }
    if ("environmentIntensity" in scene) scene.environmentIntensity = saved.envIntensity;
    for (const d of disposables) d?.dispose?.();
    pmrem?.dispose?.();
  }

  return {
    dispose,
    update,
    prime,
    stats: {
      shadowMapSize: cfg.shadowMapSize,
      shadowHz: cfg.shadowHz,
      shadowMaps: true,
      softShadows: "PCF+radius",
      env: envRT ? "PMREM-studio" : "none",
      postFx: false,
    },
  };
}

export default applyMacHighEnd;
