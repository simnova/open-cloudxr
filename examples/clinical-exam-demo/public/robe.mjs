// OpenCloudXR robe job: high-end hospital gown replacement for F12 Robert.
//
// dress({ role, group, bones, gltf }) — called ONCE per actor at load, in
// place of tailor(), AFTER poseArms(). Only acts on role === 'patient'.
// Returns a small report object (no per-frame update needed).
//
// What it does:
//   1. Hides the shipped gown shell (flat straight torso, jagged cuffs,
//      loose neckline, floating underarm seams) + the zero-area declared
//      shell. The body/arms/hands stay exactly as shipped.
//   2. Builds a clean procedural gown in BIND space, styled on a cool duck
//      egg cotton gown with a subtle tone-on-tone medical print, soft
//      wrinkles, bound neckline and clean short sleeves that meet the arms:
//        - torso: analytic rounded shell resampled from the shipped gown's
//          own silhouette (so seated lap coverage is preserved), eased
//          +10mm, Fourier-smooth, with deterministic wrinkle displacement.
//        - short sleeves: clean tubes along the bind upper-arm axis ending
//          mid-upper-arm (forearm + hands stay free for gestures).
//        - bindings: folded neckline binding (dipped front scoop, raised
//          over the shoulders), sleeve cuffs, hem facing.
//   3. Skinning is copied from the real meshes, never invented:
//        - torso/hem verts copy the nearest shipped-gown vert weights
//          (inherits the seated fitWardrobe hem behaviour exactly),
//        - sleeve verts copy the nearest arm-weighted body vert
//          (clavicle/shoulder/upperarm), so cuffs ride the upper arm,
//        - neckline rise rows copy the nearest neck-surface body weights.
//      Weight sums stay 1 (copied verbatim). The new meshes bind with the
//      garment's own skeleton + bind matrix, so posed bones drive them
//      exactly like the original.
//
// Browser + node safe (texture canvas is created only when `document`
// exists; node gets flat duck-egg colour).

import * as THREE from "three";

const DUCK_EGG = 0x9fc2bd; // cool duck egg cotton
const DUCK_EGG_DEEP = 0x8fb3ae; // binding / cuff tone
const PRINT_DARK = "rgba(38,78,74,0.16)";
const PRINT_LIGHT = "rgba(255,255,255,0.20)";

// Measured shipped-gown silhouette (bind, metres): [y, halfWidth, frontZ, backZ]
const PROFILE = [
  [0.545, 0.250, 0.128, -0.045],
  [0.600, 0.243, 0.129, -0.047],
  [0.700, 0.241, 0.147, -0.061],
  [0.800, 0.239, 0.149, -0.071],
  [0.900, 0.216, 0.154, -0.113],
  [1.000, 0.197, 0.171, -0.112],
  [1.100, 0.195, 0.160, -0.085],
  [1.200, 0.188, 0.160, -0.088],
  [1.300, 0.182, 0.155, -0.095],
  [1.350, 0.178, 0.150, -0.100],
  [1.400, 0.172, 0.138, -0.100],
  [1.450, 0.19, 0.118, -0.095],
  [1.500, 0.177, 0.098, -0.080],
];
const EASE = 0.010; // radial ease over the shipped shell
const K = 64; // verts around
const ROW_YS = [
  0.545, 0.575, 0.62, 0.67, 0.72, 0.77, 0.82, 0.87, 0.92, 0.97,
  1.02, 1.07, 1.12, 1.17, 1.22, 1.27, 1.31, 1.35, 1.39, 1.43,
  1.465, 1.49, 1.505,
];

// Neckline: how far the top edge dips below 1.505 by angle
// (t = atan2(z-cz, x-cx): front t~+PI/2, back t~-PI/2, sides t~0/PI).
function neckDip(t) {
  const front = Math.max(0, Math.sin(t)); // 1 at front centre
  const back = Math.max(0, -Math.sin(t));
  const side = Math.abs(Math.cos(t)); // 1 at shoulders
  return 0.052 * front * front + 0.028 * back - 0.006 * side;
}

function profileAt(y) {
  if (y <= PROFILE[0][0]) return PROFILE[0].slice(1);
  for (let i = 0; i + 1 < PROFILE.length; i++) {
    const a = PROFILE[i], b = PROFILE[i + 1];
    if (y >= a[0] && y <= b[0]) {
      const f = (y - a[0]) / (b[0] - a[0]);
      return [
        a[1] + (b[1] - a[1]) * f,
        a[2] + (b[2] - a[2]) * f,
        a[3] + (b[3] - a[3]) * f,
      ];
    }
  }
  return PROFILE[PROFILE.length - 1].slice(1);
}

// Deterministic wrinkle field (no RNG): soft vertical drape + faint
// horizontal softness below the chest + fine cloth grain.
function wrinkle(t, y, front) {
  const taut = y > 1.38 ? 0.35 : 1; // shoulders sit smooth/tailored
  let w = 0.0032 * Math.sin(6 * t + 1.3) + 0.0022 * Math.sin(11 * t + y * 21.0);
  w += 0.0014 * Math.sin(23 * t - y * 47.0 + 0.7);
  if (y < 1.34 && front > 0) {
    w += 0.0028 * Math.sin((y - 1.20) * 55.0) * front; // soft folds under chest
  }
  if (y < 1.0) w += 0.002 * Math.sin(9 * t + y * 30.0); // lap drape grain
  return w * taut;
}

function findMeshes(scene, test) {
  const out = [];
  scene.traverse((o) => {
    if ((o.isMesh || o.isSkinnedMesh) && test(o.name || "")) out.push(o);
  });
  return out;
}

// Nearest-vert skin lookup with an optional bone-name filter.
function makeSkinSampler(geo, skel, allowBone) {
  const p = geo.getAttribute("position");
  const si = geo.getAttribute("skinIndex");
  const sw = geo.getAttribute("skinWeight");
  const allow = allowBone
    ? new Set(
        skel.bones
          .map((b, i) => ({ b, i }))
          .filter(({ b }) =>
            allowBone.test((b.userData?.name || b.name || "").replace(/_/g, ".")),
          )
          .map(({ i }) => i),
      )
    : null;
  const idx = [];
  for (let v = 0; v < p.count; v++) {
    if (!allow) {
      idx.push(v);
      continue;
    }
    let bi = -1, bw = -1;
    const s = [si.getX(v), si.getY(v), si.getZ(v), si.getW(v)];
    const w = [sw.getX(v), sw.getY(v), sw.getZ(v), sw.getW(v)];
    for (let q = 0; q < 4; q++) {
      if (w[q] > bw && allow.has(s[q])) {
        bw = w[q];
        bi = q;
      }
    }
    if (bi >= 0 && bw > 0.25) idx.push(v);
  }
  const xs = new Float32Array(idx.length);
  const ys = new Float32Array(idx.length);
  const zs = new Float32Array(idx.length);
  idx.forEach((v, i) => {
    xs[i] = p.getX(v);
    ys[i] = p.getY(v);
    zs[i] = p.getZ(v);
  });
  return {
    count: idx.length,
    nearest(x, y, z, fallback) {
      let best = -1, bestD = Infinity;
      for (let i = 0; i < idx.length; i++) {
        const dx = xs[i] - x, dy = ys[i] - y, dz = zs[i] - z;
        const d = dx * dx + dy * dy + dz * dz;
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      }
      if (best < 0) return fallback;
      const v = idx[best];
      return {
        d2: bestD,
        si: [si.getX(v), si.getY(v), si.getZ(v), si.getW(v)],
        sw: [sw.getX(v), sw.getY(v), sw.getZ(v), sw.getW(v)],
      };
    },
  };
}

let printTex = null;
function fabricPrint() {
  if (printTex || typeof document === "undefined") return printTex;
  try {
    const S = 256;
    const cv = document.createElement("canvas");
    cv.width = cv.height = S;
    const ctx = cv.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, S, S);
    // tone-on-tone medical motif: tiny crosses + dots on an offset grid
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const x = col * 32 + (row % 2 ? 16 : 0);
        const y = row * 32 + (col % 2 ? 8 : 24);
        ctx.fillStyle = row % 2 ? PRINT_DARK : PRINT_LIGHT;
        // mini cross
        ctx.fillRect(x - 1, y - 4, 2, 8);
        ctx.fillRect(x - 4, y - 1, 8, 2);
        // dot companion
        ctx.beginPath();
        ctx.arc(x + 10, y + 9, 1.6, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    // faint diagonal weave
    ctx.strokeStyle = "rgba(60,90,86,0.05)";
    ctx.lineWidth = 1;
    for (let i = -S; i < S * 2; i += 4) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i + S, S);
      ctx.stroke();
    }
    const tex = new THREE.CanvasTexture(cv);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = 4;
    printTex = tex;
  } catch {
    printTex = null;
  }
  return printTex;
}

function gownMaterial() {
  const m = new THREE.MeshStandardMaterial({
    color: DUCK_EGG,
    roughness: 0.86,
    metalness: 0,
    side: THREE.DoubleSide,
  });
  m.polygonOffset = true;
  m.polygonOffsetFactor = 0; // units only, see clinical-wardrobe.mjs
  m.polygonOffsetUnits = -4;
  const print = fabricPrint();
  if (print) {
    m.map = print;
    m.bumpMap = print;
    m.bumpScale = 0.35;
  }
  m.needsUpdate = true;
  return m;
}

function bindingMaterial() {
  const m = new THREE.MeshStandardMaterial({
    color: DUCK_EGG_DEEP,
    roughness: 0.88,
    metalness: 0,
    side: THREE.DoubleSide,
  });
  m.polygonOffset = true;
  m.polygonOffsetFactor = 0; // units only, see clinical-wardrobe.mjs
  m.polygonOffsetUnits = -6;
  const print = fabricPrint();
  if (print) {
    m.bumpMap = print;
    m.bumpScale = 0.3;
  }
  return m;
}

function toSkinned(positions, uvs, skins, index, skel, bindMatrix, mat) {
  const n = positions.length / 3;
  const vp = new Float32Array(positions);
  const vx = new Float32Array(n * 4);
  const vw = new Float32Array(n * 4);
  const uv = new Float32Array(uvs);
  skins.forEach((s, i) => {
    for (let q = 0; q < 4; q++) {
      vx[i * 4 + q] = s.si[q];
      vw[i * 4 + q] = s.sw[q];
    }
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(vp, 3));
  g.setAttribute("skinIndex", new THREE.BufferAttribute(vx, 4));
  g.setAttribute("skinWeight", new THREE.BufferAttribute(vw, 4));
  g.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  g.setIndex(index);
  g.computeVertexNormals();
  const mesh = new THREE.SkinnedMesh(g, mat);
  mesh.frustumCulled = false;
  mesh.bind(skel, bindMatrix ? bindMatrix.clone() : new THREE.Matrix4());
  return mesh;
}

// Generic binding tube over ordered stations (closed loop).
function bindingTube(stations, closed, rows, skel, bindMatrix, mat) {
  const n = stations.length, R = rows.length;
  const pos = [], uv = [], skins = [], idx = [];
  for (let r = 0; r < R; r++) {
    for (let i = 0; i < n; i++) {
      const st = stations[i];
      const o = rows[r].off(st.p, i);
      pos.push(st.p.x + o.x, st.p.y + o.y, st.p.z + o.z);
      uv.push((i / n) * 10, r / Math.max(1, R - 1));
      skins.push(rows[r].skin && st.alt ? { si: st.alt.si, sw: st.alt.sw } : st);
    }
  }
  const last = closed ? n : n - 1;
  for (let r = 0; r < R - 1; r++) {
    for (let i = 0; i < last; i++) {
      const j = (i + 1) % n;
      const a = r * n + i, b = r * n + j, c = (r + 1) * n + i, d = (r + 1) * n + j;
      idx.push(a, c, b, b, c, d);
    }
  }
  return toSkinned(pos, uv, skins, idx, skel, bindMatrix, mat);
}

export function dress(input = {}) {
  const { role, gltf, group, bones } = input || {};
  const report = { role: role || "unknown", patches: [], notes: [] };
  try {
    const scene = gltf && gltf.scene ? gltf.scene : null;
    if (!scene) {
      report.notes.push("no gltf.scene");
      return report;
    }
    void group;
    void bones;
    if (role !== "patient") return report;

    const garment = findMeshes(
      scene,
      (n) => n.includes("openclinxr_real_garment") && n.includes("hospital_gown"),
    ).find((m) => m.isSkinnedMesh);
    if (!garment) {
      report.notes.push("gown mesh not found");
      return report;
    }
    const skel = garment.skeleton;
    if (!skel) {
      report.notes.push("gown has no skeleton");
      return report;
    }
    const bindMatrix = garment.bindMatrix ? garment.bindMatrix.clone() : new THREE.Matrix4();

    // Reference body meshes (read-only: positions + skin only).
    const bodyMeshes = findMeshes(
      scene,
      (n) => n.includes("reference_body") || (n.includes("mpfb_") && n.includes("_body")),
    ).filter((m) => m.isSkinnedMesh);
    const bodyGeo = (bodyMeshes.find((m) => m.geometry.getAttribute("position")?.count > 3000) ||
      bodyMeshes[0]);
    if (!bodyGeo) {
      report.notes.push("no body mesh for skin reference");
      return report;
    }

    const gownSampler = makeSkinSampler(garment.geometry, skel, null);
    const armSampler = makeSkinSampler(
      bodyGeo.geometry,
      skel,
      /^(clavicle|shoulder01|upperarm01|upperarm02)\./,
    );
    const neckSampler = makeSkinSampler(bodyGeo.geometry, skel, /^(neck01|neck02|clavicle)\./);

    // Hide the shipped shell (replaced, not repaired).
    garment.visible = false;
    let hidden = 1;
    for (const o of findMeshes(scene, (n) => n.includes("openclinxr_declared_upper_layers"))) {
      o.visible = false;
      hidden++;
    }
    report.notes.push(`hid ${hidden} shipped shell mesh(es)`);

    const mat = gownMaterial();
    const bindMat = bindingMaterial();
    const parent = garment.parent || scene;
    const addPatch = (mesh, name) => {
      if (!mesh) return;
      parent.add(mesh);
      report.patches.push({
        name,
        verts: mesh.geometry.getAttribute("position").count,
        tris: mesh.geometry.getIndex().count / 3,
      });
    };

    // ---- torso shell ----
    const rows = ROW_YS.length;
    const pos = [], uv = [], skins = [], idx = [];
    const topEdge = []; // stations for the neckline binding
    for (let r = 0; r < rows; r++) {
      const y = ROW_YS[r];
      const [rx0, zF0, zB0] = profileAt(y);
      const rx = rx0 + EASE;
      const cz = 0.5 * (zF0 + zB0) + 0.012;
      const rzFr = zF0 - (0.5 * (zF0 + zB0) + 0.012) + EASE;
      const rzBk = (0.5 * (zF0 + zB0) + 0.012) - zB0 + EASE;
      for (let i = 0; i < K; i++) {
        const t = (i / K) * Math.PI * 2;
        const c = Math.cos(t), s = Math.sin(t);
        // rounded (superellipse-ish) section: fullness 0.92 softens flat panels
        const sh = 0.92;
        const ex = Math.sign(c) * Math.abs(c) ** sh;
        const ez = Math.sign(s) * Math.abs(s) ** sh;
        const front = Math.max(0, s);
        let x = rx * ex;
        let z = cz + (s >= 0 ? rzFr : rzBk) * ez;
        // ease + wrinkles push outward along the section normal approx (x, z) dir
        const w = wrinkle(t, y, front);
        const nl = Math.hypot(x, z - cz) || 1;
        x += ((x / nl) * (EASE * 0.4 + w));
        z += (((z - cz) / nl) * (EASE * 0.4 + w));
        let yy = y + 0.0016 * Math.sin(5 * t + y * 9.0); // faint vertical waviness
        // neckline scoop clamps the top rows
        const dip = neckDip(Math.atan2(z - 0.03, x));
        const cap = 1.505 - dip;
        if (yy > cap) yy = cap;
        pos.push(x, yy, z);
        uv.push((i / K) * 6, (y - ROW_YS[0]) / (ROW_YS[rows - 1] - ROW_YS[0]) * 4);
        const smp = gownSampler.nearest(x, y, z, null);
        skins.push(smp || { si: [0, 0, 0, 0], sw: [1, 0, 0, 0] });
        if (r === rows - 1) {
          const alt = neckSampler.nearest(x, Math.min(yy + 0.03, 1.56), z, null);
          topEdge.push({ p: new THREE.Vector3(x, yy, z), ...(smp || {}), alt });
        }
      }
    }
    for (let r = 0; r < rows - 1; r++) {
      for (let i = 0; i < K; i++) {
        const j = (i + 1) % K;
        const a = r * K + i, b = r * K + j, c = (r + 1) * K + i, d = (r + 1) * K + j;
        idx.push(a, c, b, b, c, d);
      }
    }
    // hem cap: fan the bottom ring to a centre point (keeps lap closed).
    const hemCentre = pos.length / 3;
    {
      let cx = 0, czA = 0;
      for (let i = 0; i < K; i++) {
        cx += pos[i * 3];
        czA += pos[i * 3 + 2];
      }
      pos.push(cx / K, ROW_YS[0] - 0.012, czA / K);
      uv.push(3, -0.05);
      const smp = gownSampler.nearest(cx / K, ROW_YS[0], czA / K, null);
      skins.push(smp || { si: [0, 0, 0, 0], sw: [1, 0, 0, 0] });
      for (let i = 0; i < K; i++) {
        const j = (i + 1) % K;
        idx.push(i, j, hemCentre);
      }
    }
    addPatch(toSkinned(pos, uv, skins, idx, skel, bindMatrix, mat), "robe-torso");

    // ---- neckline binding: folded edge, taller + tucked over shoulders ----
    if (topEdge.length === K) {
      const neckAt = (p) => {
        const dx = 0 - p.x, dz = 0.03 - p.z;
        const d = Math.hypot(dx, dz) || 1;
        return new THREE.Vector3(dx / d, 0, dz / d);
      };
      addPatch(
        bindingTube(
          topEdge,
          true,
          [
            {
              // outer drop hugging the gown outside
              off: (P) => {
                const n = neckAt(P);
                return new THREE.Vector3(-n.x * 0.004, -0.030, -n.z * 0.004);
              },
            },
            { off: () => new THREE.Vector3(0, 0.0015, 0) },
            {
              // inner rise toward the neck, taller over the shoulders
              off: (P) => {
                const n = neckAt(P);
                const t = Math.atan2(P.z - 0.03, P.x);
                const side = Math.abs(Math.cos(t));
                const pull = Math.min(0.60 + 0.12 * side, 0.70) * Math.max(0, Math.hypot(P.x, P.z - 0.03) - 0.062);
                return new THREE.Vector3(n.x * pull, 0.026 + 0.020 * side * side, n.z * pull);
              },
              skin: "neck",
            },
          ],
          skel,
          bindMatrix,
          bindMat,
        ),
        "robe-neck-binding",
      );
    } else {
      report.notes.push("neckline ring incomplete");
    }

    // ---- short sleeves: clean tubes along the bind upper-arm axis ----
    for (const side of [1, -1]) {
      const S = new THREE.Vector3(0.107 * side, 1.464, 0.020);
      const E = new THREE.Vector3(0.345 * side, 1.245, 0.019);
      const dir = E.clone().sub(S);
      const len = dir.length();
      dir.normalize();
      const up = Math.abs(dir.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
      const u = new THREE.Vector3().crossVectors(dir, up).normalize();
      const v = new THREE.Vector3().crossVectors(dir, u).normalize();
      const SR = 6; // rings root..hem
      const SS = 24; // around
      const send = 0.62; // hem at 62% shoulder->elbow: mid-upper-arm
      const spos = [], suvs = [], sskins = [], sidx = [];
      const cuff = [];
      for (let r = 0; r < SR; r++) {
        const s = (r / (SR - 1)) * send;
        const C = S.clone().addScaledVector(dir, s * len);
        const rad = 0.091 - 0.017 * (s / send);
        for (let i = 0; i < SS; i++) {
          const a = (i / SS) * Math.PI * 2;
          const w = 0.0018 * Math.sin(7 * a + s * 20.0 + side);
          const rr = rad + w;
          const x = C.x + (Math.cos(a) * u.x + Math.sin(a) * v.x) * rr;
          const y = C.y + (Math.cos(a) * u.y + Math.sin(a) * v.y) * rr;
          const z = C.z + (Math.cos(a) * u.z + Math.sin(a) * v.z) * rr;
          spos.push(x, y, z);
          suvs.push((i / SS) * 2, s * 2);
          const smp = armSampler.nearest(x, y, z, null) || gownSampler.nearest(x, y, z, null);
          sskins.push(smp || { si: [0, 0, 0, 0], sw: [1, 0, 0, 0] });
          if (r === SR - 1) {
            cuff.push({
              p: new THREE.Vector3(x, y, z),
              ...(smp || { si: [0, 0, 0, 0], sw: [1, 0, 0, 0] }),
              alt: null,
            });
          }
        }
      }
      for (let r = 0; r < SR - 1; r++) {
        for (let i = 0; i < SS; i++) {
          const j = (i + 1) % SS;
          const a = r * SS + i, b = r * SS + j, c = (r + 1) * SS + i, d = (r + 1) * SS + j;
          sidx.push(a, c, b, b, c, d);
        }
      }
      addPatch(toSkinned(spos, suvs, sskins, sidx, skel, bindMatrix, mat), `robe-sleeve-${side > 0 ? "L" : "R"}`);
      // cuff binding at the hem (rolls slightly outward, no jagged edge)
      addPatch(
        bindingTube(
          cuff,
          true,
          [
            { off: () => new THREE.Vector3(0, 0, 0) },
            {
              off: () => dir.clone().multiplyScalar(0.016).add(new THREE.Vector3(0, -0.004, 0)),
            },
            {
              off: () => dir.clone().multiplyScalar(0.030).add(new THREE.Vector3(0, -0.006, 0)),
            },
          ],
          skel,
          bindMatrix,
          bindMat,
        ),
        `robe-cuff-${side > 0 ? "L" : "R"}`,
      );
    }

    // ---- hem facing: keeps the lap edge from reading as a raw cut ----
    {
      const HB = 20;
      const stations = [];
      for (let i = 0; i < HB; i++) {
        const t = (i / HB) * Math.PI * 2;
        const c = Math.cos(t), s = Math.sin(t);
        const [rx0, zF0, zB0] = profileAt(ROW_YS[0] + 0.004);
        const cz = 0.5 * (zF0 + zB0) + 0.012;
        const x = (rx0 + EASE) * c;
        const z = cz + (s >= 0 ? zF0 - (0.5 * (zF0 + zB0) + 0.012) + EASE : (0.5 * (zF0 + zB0) + 0.012) - zB0 + EASE) * s;
        const smp = gownSampler.nearest(x, ROW_YS[0], z, null);
        stations.push({
          p: new THREE.Vector3(x, ROW_YS[0] + 0.002, z),
          ...(smp || { si: [0, 0, 0, 0], sw: [1, 0, 0, 0] }),
          alt: null,
        });
      }
      addPatch(
        bindingTube(
          stations,
          true,
          [
            { off: () => new THREE.Vector3(0, 0.002, 0) },
            { off: () => new THREE.Vector3(0, -0.022, 0) },
            { off: () => new THREE.Vector3(0, -0.040, 0) },
          ],
          skel,
          bindMatrix,
          bindMat,
        ),
        "robe-hem",
      );
    }

    return report;
  } catch (err) {
    report.notes.push(`error: ${err?.message || err}`);
    return report;
  }
}

export default dress;
