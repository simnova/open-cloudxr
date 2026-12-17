// look-patch.mjs — isolated realism experiment for the clinical exam bay.
//
// What: static, directional contact shading + restrained light rebalance.
// Budget: +2 transparent draws, +0 lights, +0 shadow passes, +0 post fx.
//   Stereo-safe: every decal is a static world-space plane (no view,
//   no per-eye work). Mono path untouched.
// Layout: unchanged. No room geometry is moved; only light intensities /
//   colors and extra baked AO decals are layered above the existing blobs.
//
// Baseline (live/public/clinical-room.mjs): hemi 1.08 + warm window key
// 2.0 (from -X) + cool camera fill 0.72, NO shadow maps, isotropic radial
// blob decals. The blobs are circular and centred, so tall furniture reads
// as floating and the window direction is weak (the only directional cue
// is one +X cast under the bed plus a warm floor pool).
//
// Patch:
//   1. Light rebalance (same 3 lights): key 2.0 -> 2.45 (clearer single
//      sun direction), fill 0.72 -> 0.55, hemi 1.08 -> 0.90 with a darker
//      ground bounce. Total exposure kept close; key/fill ratio rises so
//      faces and rails model instead of washing out.
//   2. Directional cast decals: elongated soft blobs offset +X/+Z of each
//      furniture footprint (away from the -X window, matching the
//      existing daylight pool at (-1.55, -1.35)) plus a small tight dark
//      core for true contact.
//   3. Wall/floor crease strips: thin linear-gradient AO where walls meet
//      the floor so baseboards sit instead of hover.
//
// Deliberately NOT done: real shadow maps (a full per-eye PCF pass blows
// the 90 Hz mobile-host stereo budget), postprocessing AO (same reason),
// scene.environment IBL (per-fragment cost on every Standard material and
// it would wash the baked grounding this scene relies on).

export const LOOK_LIGHTS = {
  hemi: { sky: 0xd8e8f5, ground: 0x7a746e, intensity: 0.9 },
  key: { color: 0xffeeda, intensity: 2.45 },
  fill: { color: 0xd8e6f5, intensity: 0.55 },
};

// Elongated daylight casts, offset away from the -X window.
// { x, z } is the decal centre; sx/sz the plane size in metres.
export const LOOK_CASTS = [
  { x: -0.2, z: -2.08, sx: 1.35, sz: 2.3, op: 0.42 }, // exam-table throw
  { x: -0.92, z: -1.24, sx: 0.95, sz: 0.95, op: 0.4 }, // monitor stand
  { x: -1.24, z: -0.47, sx: 0.72, sz: 0.72, op: 0.38 }, // stool
  { x: 0.32, z: -0.87, sx: 0.66, sz: 0.5, op: 0.3 }, // mayo tray
  { x: 2.38, z: -2.25, sx: 0.55, sz: 0.55, op: 0.35 }, // waste bin
  { x: -0.31, z: -1.01, sx: 0.62, sz: 0.6, op: 0.35 }, // patient feet zone
  { x: 0.75, z: -1.81, sx: 0.62, sz: 0.6, op: 0.35 }, // nurse feet zone
  { x: 1.85, z: -2.52, sx: 1.7, sz: 0.5, op: 0.4 }, // counter kick throw
];

// Tight dark cores directly under contact points (no offset).
export const LOOK_CORES = [
  { x: -0.38, z: -2.18, sx: 0.85, sz: 1.7, op: 0.55 }, // table base
  { x: -1.02, z: -1.3, sx: 0.5, sz: 0.5, op: 0.6 }, // monitor disc
  { x: -1.32, z: -0.52, sx: 0.34, sz: 0.34, op: 0.6 }, // stool hub
  { x: 1.8, z: -2.62, sx: 1.6, sz: 0.7, op: 0.5 }, // under counter
];

// Wall/floor junction creases: centre + size + rotation (0 = along X).
export const LOOK_CREASES = [
  { x: 0, z: -3.1, sx: 5.2, sz: 0.18, ry: 0 }, // front wall (behind bed)
  { x: 0, z: 2.11, sx: 5.2, sz: 0.18, ry: 0 }, // back wall (behind viewer)
  { x: -2.5, z: -0.5, sx: 5.4, sz: 0.18, ry: Math.PI / 2 }, // window wall
  { x: 2.5, z: -0.5, sx: 5.4, sz: 0.18, ry: Math.PI / 2 }, // door wall
];

function radialCanvas() {
  const c = document.createElement("canvas");
  c.width = 128;
  c.height = 128;
  const g = c.getContext("2d");
  const grad = g.createRadialGradient(64, 64, 4, 64, 64, 62);
  grad.addColorStop(0, "rgba(8,10,14,0.85)");
  grad.addColorStop(0.45, "rgba(8,10,14,0.38)");
  grad.addColorStop(1, "rgba(8,10,14,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, 128, 128);
  return c;
}

function creaseCanvas() {
  // Dark at the wall edge (v=1) fading into the room (v=0).
  const c = document.createElement("canvas");
  c.width = 4;
  c.height = 64;
  const g = c.getContext("2d");
  const grad = g.createLinearGradient(0, 64, 0, 0);
  grad.addColorStop(0, "rgba(8,10,14,0.55)");
  grad.addColorStop(1, "rgba(8,10,14,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, 4, 64);
  return c;
}

function tinted(geo, op) {
  const n = geo.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    arr[i * 3] = op;
    arr[i * 3 + 1] = op;
    arr[i * 3 + 2] = op;
  }
  geo.setAttribute("color", new THREE.BufferAttribute(arr, 3));
  return geo;
}

// THREE is taken from the caller (imported by preview.html) so this
// module never pins its own copy and never touches the vendor tree.
import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

export function applyLookPatch(scene) {
  const saved = [];
  let hemi = null;
  const dirs = [];
  scene.traverse((o) => {
    if (o.isHemisphereLight && !hemi) hemi = o;
    else if (o.isDirectionalLight) dirs.push(o);
  });
  // Window key = the directional light sitting on the -X side.
  dirs.sort((a, b) => a.position.x - b.position.x);
  const key = dirs[0];
  const fill = dirs[1];
  if (hemi) {
    saved.push(["hemi", hemi.color.getHex(), hemi.groundColor.getHex(), hemi.intensity]);
    hemi.color.setHex(LOOK_LIGHTS.hemi.sky);
    hemi.groundColor.setHex(LOOK_LIGHTS.hemi.ground);
    hemi.intensity = LOOK_LIGHTS.hemi.intensity;
  }
  if (key) {
    saved.push(["key", key.color.getHex(), key.intensity]);
    key.color.setHex(LOOK_LIGHTS.key.color);
    key.intensity = LOOK_LIGHTS.key.intensity;
  }
  if (fill) {
    saved.push(["fill", fill.color.getHex(), fill.intensity]);
    fill.intensity = LOOK_LIGHTS.fill.intensity;
  }

  const disposables = [];
  const track = (o) => (disposables.push(o), o);

  // One merged mesh for all casts + cores (single extra draw).
  const blobTex = track(new THREE.CanvasTexture(radialCanvas()));
  blobTex.colorSpace = THREE.NoColorSpace;
  const geos = [];
  const flat = (x, z, sx, sz, y, op, ry = 0) => {
    const g = new THREE.PlaneGeometry(1, 1);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(-Math.PI / 2, 0, ry));
    m.compose(new THREE.Vector3(x, y, z), q, new THREE.Vector3(sx, sz, 1));
    g.applyMatrix4(m);
    geos.push(tinted(g, op));
  };
  for (const b of LOOK_CASTS) flat(b.x, b.z, b.sx, b.sz, 0.006, b.op);
  for (const b of LOOK_CORES) flat(b.x, b.z, b.sx, b.sz, 0.007, b.op);
  const blobMat = track(
    new THREE.MeshBasicMaterial({
      map: blobTex,
      vertexColors: true,
      transparent: true,
      depthWrite: false,
    }),
  );
  const blobMesh = new THREE.Mesh(mergeGeometries(geos, false), blobMat);
  blobMesh.renderOrder = 4; // above the baseline blobs (renderOrder 2)
  scene.add(blobMesh);

  // One merged mesh for the four wall/floor creases (second extra draw).
  const creaseTex = track(new THREE.CanvasTexture(creaseCanvas()));
  creaseTex.colorSpace = THREE.NoColorSpace;
  const cgeos = [];
  for (const s of LOOK_CREASES) {
    const g = new THREE.PlaneGeometry(1, 1);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(-Math.PI / 2, 0, s.ry));
    m.compose(new THREE.Vector3(s.x, 0.0055, s.z), q, new THREE.Vector3(s.sx, s.sz, 1));
    g.applyMatrix4(m);
    // Fade along local V only; vertex tint scales peak strength.
    cgeos.push(tinted(g, 0.8));
  }
  const creaseMat = track(
    new THREE.MeshBasicMaterial({
      map: creaseTex,
      vertexColors: true,
      transparent: true,
      depthWrite: false,
    }),
  );
  const creaseMesh = new THREE.Mesh(mergeGeometries(cgeos, false), creaseMat);
  creaseMesh.renderOrder = 3;
  scene.add(creaseMesh);

  function dispose() {
    if (hemi) {
      const s = saved.find((e) => e[0] === "hemi");
      if (s) {
        hemi.color.setHex(s[1]);
        hemi.groundColor.setHex(s[2]);
        hemi.intensity = s[3];
      }
    }
    if (key) {
      const s = saved.find((e) => e[0] === "key");
      if (s) {
        key.color.setHex(s[1]);
        key.intensity = s[2];
      }
    }
    if (fill) {
      const s = saved.find((e) => e[0] === "fill");
      if (s) {
        fill.color.setHex(s[1]);
        fill.intensity = s[2];
      }
    }
    scene.remove(blobMesh, creaseMesh);
    for (const d of disposables) d?.dispose?.();
    for (const g of [...geos, ...cgeos]) g.dispose();
  }

  return {
    dispose,
    stats: { addedDraws: 2, addedLights: 0, shadowMaps: false, postFx: false },
  };
}
