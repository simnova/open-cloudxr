// OpenCloudXR clinical-exam-demo: draped hospital lap blanket (THREE r184).
//
// addBlanket(scene) builds a single continuous parametric lap blanket for the
// seated clothed patient and returns its THREE.Group (world coordinates).
//
// World contract (fixed, metres):
//   patient root x=-0.38 z=-1.65, hips y=0.54, exam-table seat top y=0.52,
//   seat near edge z=-1.28. Patient faces +Z (toward the viewer).
//
// Design:
//   One smooth indexed sheet (26 x 32 grid, ~1600 tris) runs from a tuck
//   behind the buttocks, over the lap crest and bent thighs, rounds the
//   knees and hangs free past them to a mid-shin hem (~y 0.25). A second
//   merged ribbon mesh (~180 tris) binds the hem + side edges with sewn
//   stitch trim. Total < 3500 tris, 3 draws (sheet, trim, contact blob).
//
//   Colour: muted sea-glass sage over a fine woven canvas texture, with a
//   deeper sage binding — a calm contrast against the blue hospital gown.
//   Vertex-baked contact shading darkens the seat tuck, the thigh valley
//   and the fold crevices; a soft blob grounds the hanging hem.
//   Clearance: the crown rides ~15 mm above the measured gown top and the
//   hang panel ~20-40 mm ahead of the measured knee/shin fronts, so no skin
//   or gown pokes through; the lap crown stays low and smooth so the
//   (separately posed) forearms can rest on top.
//
// API:
//   import { addBlanket } from "./clinical-blanket.mjs";
//   const blanket = addBlanket(scene); // -> THREE.Group (also scene-added)

import * as THREE from "three";

// ---------------------------------------------------------------- fixed marks
const PX = -0.38;      // patient root x
const HIPS_Z = -1.65;  // patient root z
const HIPS_Y = 0.54;   // hip joint height (seated)
const SEAT_Y = 0.52;   // exam-table seat top
const EDGE_Z = -1.28;  // seat near edge
void HIPS_Z; void HIPS_Y; void SEAT_Y; void EDGE_Z;

// Lap-blanket palette: muted sea glass against the blue gown.
const CLOTH_BASE = "#a9c6b8";
const CLOTH_DARK = "#7fa298";
const TRIM_BASE = "#5e7f74";
const STITCH = "rgba(240,246,242,0.85)";

// ---------------------------------------------------------------- profile
// Centreline control points [v, z, y] from seat tuck to hanging hem.
const PROFILE = [
  [0.0, -1.84, 0.60],
  [0.12, -1.71, 0.66],
  [0.25, -1.56, 0.712],
  [0.42, -1.41, 0.720],
  [0.58, -1.28, 0.690],
  [0.7, -1.185, 0.53],
  [0.82, -1.165, 0.41],
  [0.92, -1.16, 0.32],
  [1.0, -1.158, 0.25],
];
// Half-width control points [v, halfWidth].
const WIDTHS = [
  [0.0, 0.255],
  [0.25, 0.31],
  [0.42, 0.305],
  [0.58, 0.29],
  [0.7, 0.272],
  [1.0, 0.25],
];
// Side wrap-down (tuck around thighs, eases off at knee roll and hang).
const WRAPS = [
  [0.0, 0.06],
  [0.25, 0.115],
  [0.42, 0.115],
  [0.58, 0.045],
  [0.7, 0.035],
  [1.0, 0.018],
];
// Valley between the two thighs under the sheet.
const VALLEYS = [
  [0.0, 0.0],
  [0.18, 0.008],
  [0.42, 0.012],
  [0.6, 0.007],
  [0.75, 0.0],
  [1.0, 0.0],
];

function catmull(rows, v) {
  const n = rows.length;
  if (v <= rows[0][0]) return rows[0][1];
  for (let i = 0; i < n - 1; i++) {
    const v0 = rows[i][0], v1 = rows[i + 1][0];
    if (v <= v1 || i === n - 2) {
      const p0 = rows[Math.max(0, i - 1)][1];
      const p1 = rows[i][1];
      const p2 = rows[i + 1][1];
      const p3 = rows[Math.min(n - 1, i + 2)][1];
      const t = Math.min(1, Math.max(0, (v - v0) / (v1 - v0)));
      const t2 = t * t, t3 = t2 * t;
      return 0.5 * (2 * p1 + (-p0 + p2) * t +
        (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
        (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
    }
  }
  return rows[n - 1][1];
}

function profileAt(v) {
  // Interpolate (z, y) jointly through the centreline points.
  const n = PROFILE.length;
  if (v <= 0) return [PROFILE[0][1], PROFILE[0][2]];
  for (let i = 0; i < n - 1; i++) {
    const v0 = PROFILE[i][0], v1 = PROFILE[i + 1][0];
    if (v <= v1 || i === n - 2) {
      const gz = (k) => PROFILE[Math.min(n - 1, Math.max(0, i + k))][1];
      const gy = (k) => PROFILE[Math.min(n - 1, Math.max(0, i + k))][2];
      const t = Math.min(1, Math.max(0, (v - v0) / (v1 - v0)));
      const t2 = t * t, t3 = t2 * t;
      const cr = (g0, g1, g2, g3) => 0.5 * (2 * g1 + (-g0 + g2) * t +
        (2 * g0 - 5 * g1 + 4 * g2 - g3) * t2 +
        (-g0 + 3 * g1 - 3 * g2 + g3) * t3);
      return [cr(gz(-1), gz(0), gz(1), gz(2)), cr(gy(-1), gy(0), gy(1), gy(2))];
    }
  }
  return [PROFILE[n - 1][1], PROFILE[n - 1][2]];
}

const sstep = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

// Soft-fold field: amplitude grows from lap to free hang; the phase drifts
// diagonally so folds read as draped cloth, not corduroy.
function foldAmp(v) {
  return 0.009 + 0.007 * sstep(0.45, 1.0, v);
}
const foldPhase = (v) => 1.1 + v * 3.4;
const FOLD_K = 7.0;

// Analytic sheet point. u in [0,1] across, v in [0,1] tuck->hem.
function sheetPoint(u, v, out) {
  const s2 = (u - 0.5) * 2; // -1..1 across
  const [cz, cy] = profileAt(v);
  const hw = catmull(WIDTHS, v);
  const wrap = catmull(WRAPS, v);
  const valley = catmull(VALLEYS, v);
  const edge = sstep(0.55, 1.0, Math.abs(s2));

  const fold = Math.sin(s2 * FOLD_K + foldPhase(v)) * 0.6 +
    Math.sin(s2 * 3.1 - foldPhase(v) * 0.7) * 0.4;
  const amp = foldAmp(v);
  const hanging = sstep(0.55, 0.8, v);

  let x = PX + s2 * hw - Math.sign(s2) * wrap * 0.5 * edge;
  let y = cy - wrap * edge - valley * Math.exp(-((s2 / 0.24) ** 2)) + fold * amp;
  const z = cz + Math.cos(s2 * FOLD_K + foldPhase(v)) * amp * 0.9 * hanging;

  // Gentle hem scallop + a whisper of asymmetry so it reads handmade.
  if (v > 0.9) y += ((v - 0.9) / 0.1) * 0.007 * Math.sin(s2 * Math.PI * 1.5 + 0.4);
  x += 0.0035 * Math.sin(v * 5.1 + 1.0) * Math.abs(s2);

  out.set(x, y, z);
  return out;
}

// ---------------------------------------------------------------- textures
function makeCanvas(w, h) {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  return c;
}

// Fine woven dobby texture: warp/weft lines, a soft stripe, fibre speckle.
function weaveCanvas() {
  const c = makeCanvas(256, 256);
  const x = c.getContext("2d");
  x.fillStyle = CLOTH_BASE;
  x.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 256; i += 2) {
    x.fillStyle = `rgba(255,255,255,${0.03 + 0.03 * Math.abs(Math.sin(i * 0.7))})`;
    x.fillRect(i, 0, 1, 256);
    x.fillStyle = `rgba(30,60,52,${0.04 + 0.04 * Math.abs(Math.cos(i * 0.53))})`;
    x.fillRect(i + 1, 0, 1, 256);
  }
  x.fillStyle = "rgba(255,255,255,0.05)";
  for (let j = 0; j < 256; j += 3) x.fillRect(0, j, 256, 1);
  x.fillStyle = "rgba(30,60,52,0.10)";
  for (let j = 64; j < 256; j += 64) x.fillRect(0, j, 256, 2);
  x.fillStyle = CLOTH_DARK;
  x.globalAlpha = 0.16;
  for (let j = 32; j < 256; j += 64) x.fillRect(0, j, 256, 1);
  x.globalAlpha = 1;
  for (let i = 0; i < 700; i++) {
    const g = 200 + Math.floor(Math.random() * 55);
    x.fillStyle = `rgba(${g},${g},${g},0.05)`;
    x.fillRect(Math.random() * 256, Math.random() * 256, 1.4, 1.4);
  }
  return c;
}

// Binding trim: deep sage ground with twin stitched dashes.
function trimCanvas() {
  const c = makeCanvas(128, 32);
  const x = c.getContext("2d");
  x.fillStyle = TRIM_BASE;
  x.fillRect(0, 0, 128, 32);
  for (let i = 0; i < 128; i += 2) {
    x.fillStyle = `rgba(255,255,255,${0.02 + 0.02 * Math.abs(Math.sin(i))})`;
    x.fillRect(i, 0, 1, 32);
  }
  x.fillStyle = STITCH;
  for (let i = 4; i < 128; i += 12) {
    x.fillRect(i, 4, 6, 2);
    x.fillRect(i, 26, 6, 2);
  }
  x.fillStyle = "rgba(0,0,0,0.18)";
  x.fillRect(0, 0, 128, 2);
  x.fillRect(0, 30, 128, 2);
  return c;
}

function canvasTexture(canvas, rx, ry) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(rx, ry);
  tex.anisotropy = 4;
  return tex;
}

// ---------------------------------------------------------------- geometry
const NU = 26; // across segments (27 cols)
const NV = 32; // along segments (33 rows)

function buildSheet() {
  const cols = NU + 1, rows = NV + 1;
  const pos = new Float32Array(cols * rows * 3);
  const uv = new Float32Array(cols * rows * 2);
  const col = new Float32Array(cols * rows * 3);
  const p = new THREE.Vector3();
  let k = 0;
  for (let j = 0; j < rows; j++) {
    const v = j / NV;
    for (let i = 0; i < cols; i++) {
      const u = i / NU;
      sheetPoint(u, v, p);
      pos[k * 3] = p.x; pos[k * 3 + 1] = p.y; pos[k * 3 + 2] = p.z;
      uv[k * 2] = u * 2.2; uv[k * 2 + 1] = v * 3.0;
      // Baked contact shading: seat tuck + thigh valley + fold crevices.
      const s2 = (u - 0.5) * 2;
      const valley = catmull(VALLEYS, v);
      const edge = sstep(0.55, 1.0, Math.abs(s2));
      const tuck = (1 - sstep(0.0, 0.35, v)) * 0.16 + edge * 0.10;
      const crev = 0.5 - 0.5 * Math.sin(s2 * FOLD_K + foldPhase(v));
      let shade = 1 - tuck - valley * 3.0 - crev * foldAmp(v) * 3.2;
      shade = Math.min(1, Math.max(0.62, shade));
      col[k * 3] = shade; col[k * 3 + 1] = shade; col[k * 3 + 2] = shade;
      k++;
    }
  }
  const idx = [];
  for (let j = 0; j < NV; j++) {
    for (let i = 0; i < NU; i++) {
      const a = j * cols + i, b = a + 1, d = a + cols, e = d + 1;
      idx.push(a, d, b, b, d, e);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  g.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  g.setAttribute("color", new THREE.BufferAttribute(col, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// Binding ribbon around hem + sides, built as one merged strip mesh.
// Inner edge rides the sheet (+1.5 mm along its normal); the outer edge
// steps outward along the sheet tangent frame.
function buildTrim(sheetGeo) {
  const nrm = sheetGeo.getAttribute("normal");
  const at = (i, j) => j * (NU + 1) + i;
  const P = (i, j, out) => out.fromBufferAttribute(sheetGeo.getAttribute("position"), at(i, j));
  const N = (i, j, out) => out.fromBufferAttribute(nrm, at(i, j));
  const pa = new THREE.Vector3(), pb = new THREE.Vector3();
  const na = new THREE.Vector3();
  const pc = new THREE.Vector3();
  const dir = new THREE.Vector3();

  // Walk the perimeter: up the left side, across the hem (v=1), down right.
  const path = [];
  for (let j = 0; j <= NV; j++) path.push([0, j, j / NV * 2.6]);
  for (let i = 1; i <= NU; i++) path.push([i, NV, 2.6 + (i / NU) * 1.6]);
  for (let j = NV; j >= 0; j--) path.push([NU, j, 4.2 + ((NV - j) / NV) * 2.6]);

  const inner = [], outer = [], uvA = [];
  const wSide = 0.02, wHem = 0.034;
  for (let s = 0; s < path.length; s++) {
    const [i, j, uu] = path[s];
    P(i, j, pa); N(i, j, na);
    const v = j / NV;
    const w = (j === NV && i > 0 && i < NU ? wHem : wSide);
    if (j === NV) {
      // Hem: extend along the drape direction (profile tangent at v=1).
      P(i, NV, pa); P(i, NV - 1, pb);
      dir.subVectors(pa, pb);
    } else {
      // Sides: extend away from the row centre, inside the tangent plane.
      sheetPoint(0.5, v, pc);
      dir.subVectors(pa, pc);
    }
    dir.addScaledVector(na, -dir.dot(na));
    if (dir.lengthSq() < 1e-10) dir.set(Math.sign(i - NU / 2) || 1, 0, 0);
    dir.normalize();
    inner.push(pa.clone().addScaledVector(na, 0.0015));
    outer.push(pa.clone().addScaledVector(na, 0.0015).addScaledVector(dir, w));
    uvA.push(uu);
  }
  const m = inner.length;
  const posArr = new Float32Array(m * 2 * 3);
  const uvArr = new Float32Array(m * 2 * 2);
  for (let s = 0; s < m; s++) {
    posArr.set([inner[s].x, inner[s].y, inner[s].z], s * 3);
    posArr.set([outer[s].x, outer[s].y, outer[s].z], (m + s) * 3);
    uvArr.set([uvA[s], 0], s * 2);
    uvArr.set([uvA[s], 1], (m + s) * 2);
  }
  const idx = [];
  for (let s = 0; s < m - 1; s++) {
    const a = s, b = s + 1, c = m + s, d = m + s + 1;
    idx.push(a, c, b, b, c, d);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(posArr, 3));
  g.setAttribute("uv", new THREE.BufferAttribute(uvArr, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// Soft grounding blob where the hem hangs free (no shadow maps in scene).
function buildHemShade() {
  const c = document.createElement("canvas");
  c.width = 128; c.height = 128;
  const x = c.getContext("2d");
  const g = x.createRadialGradient(64, 64, 6, 64, 64, 62);
  g.addColorStop(0, "rgba(20,30,28,0.30)");
  g.addColorStop(1, "rgba(20,30,28,0)");
  x.fillStyle = g;
  x.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  const mat = new THREE.MeshBasicMaterial({
    map: tex, transparent: true, depthWrite: false,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.62, 0.5), mat);
  mesh.rotation.x = -Math.PI / 2;
  mesh.rotation.z = 0.0;
  mesh.position.set(PX, 0.006, -1.14);
  mesh.renderOrder = 2;
  return mesh;
}

// ---------------------------------------------------------------- api
export function addBlanket(scene) {
  const group = new THREE.Group();
  group.name = "clinical-blanket";

  const sheetGeo = buildSheet();
  const hasDoc = typeof document !== "undefined";
  const clothTex = hasDoc ? canvasTexture(weaveCanvas(), 1, 1) : null;
  const clothMat = new THREE.MeshStandardMaterial({
    map: clothTex || null,
    color: clothTex ? 0xffffff : new THREE.Color(CLOTH_BASE),
    vertexColors: true,
    roughness: 0.92,
    metalness: 0.0,
    side: THREE.DoubleSide,
  });
  // Garment wins no fights here (standalone drape), but keep a whisper of
  // bias so the sheet never z-fights the gown at grazing angles.
  clothMat.polygonOffset = true;
  clothMat.polygonOffsetFactor = -1;
  clothMat.polygonOffsetUnits = -1;
  const sheet = new THREE.Mesh(sheetGeo, clothMat);
  sheet.frustumCulled = false;
  group.add(sheet);

  const trimGeo = buildTrim(sheetGeo);
  const trimTex = hasDoc ? canvasTexture(trimCanvas(), 1, 1) : null;
  const trimMat = new THREE.MeshStandardMaterial({
    map: trimTex || null,
    color: trimTex ? 0xffffff : new THREE.Color(TRIM_BASE),
    roughness: 0.85,
    metalness: 0.0,
    side: THREE.DoubleSide,
  });
  const trim = new THREE.Mesh(trimGeo, trimMat);
  trim.frustumCulled = false;
  group.add(trim);

  if (hasDoc) group.add(buildHemShade());

  scene.add(group);
  return group;
}

export default addBlanket;
