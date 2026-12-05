// Rotational reprojection helper (pure math, column-major Float32 4x4, WebXR order).
// Scope: viewer rotates the recorded capture raster toward the CURRENT display
// pose per eye. Translation/6DoF prediction belongs in the Mac host: the host
// bakes its actual (possibly predicted) capture pose into the frame header, and
// the viewer warps FROM that recorded pose. This module only computes a bounded
// rotational UV correction + overscan guard; the GL shader in q72-viewer.mjs
// applies it exactly once (no duplicate zoom). Approximation documented in README.
export function forwardOf(c2w) {
  // camera looks down -Z: forward = -col2. c2w column-major: col2 = idx 8,9,10.
  const x = -c2w[8], y = -c2w[9], z = -c2w[10];
  const l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
}
export function rightOf(c2w) { const l = Math.hypot(c2w[0], c2w[1], c2w[2]) || 1; return [c2w[0] / l, c2w[1] / l, c2w[2] / l]; }
export function upOf(c2w) { const l = Math.hypot(c2w[4], c2w[5], c2w[6]) || 1; return [c2w[4] / l, c2w[5] / l, c2w[6] / l]; }
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;
const norm3 = (x, y, z) => { const l = Math.hypot(x, y, z) || 1; return [x / l, y / l, z / l]; };

// Display-ray path: inverse-current-rotation is implicit (we start from the
// current forward ray), then inverse-capture-rotation * current-rotation is
// applied via transpose(capR) * curFwd, then the result is projected through
// the CAPTURED projection matrix. du/dv are texture-space offsets of the
// display-center ray in the capture raster. Legacy center-ray helper kept for
// existing unit tests; per-pixel homography below is the XR submit path
// (no additional scale: header projection already carries overscan).
export function reprojectUVOffset(capC2W, capProj, curC2W, overscan = 0.07) {
  const os = clamp(overscan, 0, 0.12); // bounded overscan, hard clamp 12%
  // Normalized capture rotation columns (camera-to-world, column-major).
  const cc0 = norm3(capC2W[0], capC2W[1], capC2W[2]);
  const cc1 = norm3(capC2W[4], capC2W[5], capC2W[6]);
  const cc2 = norm3(capC2W[8], capC2W[9], capC2W[10]);
  const curF = forwardOf(curC2W);
  // v = inv(capR) * curFwd  (orthonormal => inverse == transpose).
  const vx = dot(cc0, curF), vy = dot(cc1, curF), vz = dot(cc2, curF);
  // clip = capProj * vec4(v, 0): only x/y/w rows matter for NDC.
  const P = capProj;
  const cx = P[0] * vx + P[4] * vy + P[8] * vz;
  const cy = P[1] * vx + P[5] * vy + P[9] * vz;
  const cw = P[3] * vx + P[7] * vy + P[11] * vz;
  let du, dv;
  if (Math.abs(cw) > 1e-6 && Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(cw)) {
    du = cx / cw / 2;
    dv = cy / cw / 2;
  } else {
    // Degenerate projection fallback (identity fixture matrices).
    const cr = rightOf(capC2W), cu = upOf(capC2W);
    const cf = forwardOf(capC2W), uf = forwardOf(curC2W);
    const yaw = Math.asin(clamp(dot(uf, cr), -1, 1));
    const pitch = Math.asin(clamp(dot(uf, cu), -1, 1));
    const fx = Math.abs(capProj[0]) || 1, fy = Math.abs(capProj[5]) || 1;
    du = (yaw * fx) / 2; dv = (pitch * fy) / 2;
    void cf;
  }
  if (!Number.isFinite(du) || !Number.isFinite(dv)) { du = 0; dv = 0; }
  const ang = Math.acos(clamp(dot(forwardOf(capC2W), curF), -1, 1));
  const blackRisk = Math.abs(du) > os || Math.abs(dv) > os;
  du = clamp(du, -os, os); dv = clamp(dv, -os, os);
  // scale is applied ONCE in the GL shader ((v-0.5)/scale+0.5+off); never
  // pre-zoom du/dv here (no duplicate overscan zoom).
  return { du, dv, scale: 1 + os, angDeg: (ang * 180) / Math.PI, blackRisk };
}

// ---- Actual per-pixel homography (XR submit path) ----
// Pipeline per display pixel: current NDC (nx,ny) -> inverse current
// projection ray at z=-1 (clip (nx,ny,-1,1) through inv(Pcur)) ->
// rotate into capture space via Rrel = transpose(Rcap) * Rcur ->
// capture projection -> capture UV with valid positive W.
// Collapsed on CPU to a 3x3 homography H (GLSL mat3, column-major):
//   M = Pcap * Rrel4 * inv(Pcur)   (4x4, column-major)
//   clipX = M0*nx + M4*ny + (M12-M8)
//   clipY = M1*nx + M5*ny + (M13-M9)
//   clipW = M3*nx + M7*ny + (M15-M11)
//   H = [[M0,M1,M3],[M4,M5,M7],[M12-M8,M13-M9,M15-M11]] (columns)
// In shader: vec3 c = H * vec3(ndc,1.); vec2 capUV = c.xy/c.z*0.5+0.5;
// valid iff c.z > 0. No additional scale: header projection already
// overscanned (actual capture frustum), so H carries the full mapping.
export function mat4Multiply(a, b) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      o[c * 4 + r] = a[0 * 4 + r] * b[c * 4 + 0] + a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] + a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return o;
}

function mat4InverseGJ(m) {
  const a = new Float64Array(16), inv = new Float64Array(16);
  for (let i = 0; i < 16; i++) a[i] = m[i];
  inv[0] = inv[5] = inv[10] = inv[15] = 1;
  for (let col = 0; col < 4; col++) {
    let piv = col;
    let max = Math.abs(a[col * 4 + col]);
    for (let r = col + 1; r < 4; r++) {
      const v = Math.abs(a[col * 4 + r]);
      if (v > max) { max = v; piv = r; }
    }
    if (!(max > 1e-18)) return null;
    if (piv !== col) {
      for (let c = 0; c < 4; c++) {
        let t = a[c * 4 + col]; a[c * 4 + col] = a[c * 4 + piv]; a[c * 4 + piv] = t;
        t = inv[c * 4 + col]; inv[c * 4 + col] = inv[c * 4 + piv]; inv[c * 4 + piv] = t;
      }
    }
    const d = a[col * 4 + col];
    for (let c = 0; c < 4; c++) { a[c * 4 + col] /= d; inv[c * 4 + col] /= d; }
    for (let r = 0; r < 4; r++) {
      if (r === col) continue;
      const f = a[col * 4 + r];
      if (f !== 0) for (let c = 0; c < 4; c++) { a[c * 4 + r] -= f * a[c * 4 + col]; inv[c * 4 + r] -= f * inv[c * 4 + col]; }
    }
  }
  return new Float32Array(inv);
}

export function mat4Inverse(m) {
  return mat4InverseGJ(m);
}

function rotOf(c2w) {
  const c0 = norm3(c2w[0], c2w[1], c2w[2]);
  const c1 = norm3(c2w[4], c2w[5], c2w[6]);
  const c2 = norm3(c2w[8], c2w[9], c2w[10]);
  return [c0, c1, c2];
}

function relativeRotation4(capC2W, curC2W) {
  const [a0, a1, a2] = rotOf(capC2W);
  const [b0, b1, b2] = rotOf(curC2W);
  const Rt = [[a0[0], a1[0], a2[0]], [a0[1], a1[1], a2[1]], [a0[2], a1[2], a2[2]]];
  const B = [[b0[0], b1[0], b2[0]], [b0[1], b1[1], b2[1]], [b0[2], b1[2], b2[2]]];
  const R = new Float32Array(16);
  R[15] = 1;
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    R[c * 4 + r] = Rt[r][0] * B[0][c] + Rt[r][1] * B[1][c] + Rt[r][2] * B[2][c];
  }
  return R;
}

export function computeReprojectHomography(capC2W, capProj, curC2W, curProj) {
  const invCur = mat4InverseGJ(curProj);
  if (!invCur) return null;
  const R = relativeRotation4(capC2W, curC2W);
  const tmp = mat4Multiply(R, invCur);
  const M = mat4Multiply(capProj, tmp);
  const H = new Float32Array(9);
  H[0] = M[0]; H[1] = M[1]; H[2] = M[3];
  H[3] = M[4]; H[4] = M[5]; H[5] = M[7];
  H[6] = M[12] - M[8]; H[7] = M[13] - M[9]; H[8] = M[15] - M[11];
  return H;
}

export function applyHomography(H, nx, ny) {
  const X = H[0] * nx + H[3] * ny + H[6];
  const Y = H[1] * nx + H[4] * ny + H[7];
  const W = H[2] * nx + H[5] * ny + H[8];
  if (!(W > 1e-9)) return { u: 0.5, v: 0.5, w: W, valid: false };
  return { u: (X / W) * 0.5 + 0.5, v: (Y / W) * 0.5 + 0.5, w: W, valid: true };
}

const VIEWPORT_CORNERS = [[-1, -1], [1, -1], [-1, 1], [1, 1]];

export function homographyCoversViewport(H) {
  return !!H && VIEWPORT_CORNERS.every(([x, y]) => {
    const uv = applyHomography(H, x, y);
    return uv.valid && uv.u >= 0 && uv.u <= 1 && uv.v >= 0 && uv.v <= 1;
  });
}
