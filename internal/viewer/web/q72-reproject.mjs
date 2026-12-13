// 6-DoF rotational + planar-parallax translational reprojection helper
// (pure math, column-major Float32 4x4, WebXR order).
// Scope: viewer warps the recorded capture raster toward the CURRENT display
// pose per eye at 90 Hz inside the single 3x3 homography H. Rotational error is
// exact at infinity; 3D translational residual (curPos - capPos) is compensated
// on a reference parallax plane at z_cur = -refDepthM (default 2.2 m) so lateral
// and fore-aft head swaying stays tightly locked to the vestibular system with
// zero extra GPU passes. Reduces bit-for-bit to pure rotational warp when
// translation delta is 0 or across teleport/recenter jumps (>0.75 m).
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

function rotOf(c2w, out) {
  // Writes the 3 normalized rotation columns into out[0..8] (col-major, 3 per
  // column) and returns out. Callers pass module-level _rotA/_rotB scratch so
  // the hot 90 Hz homography path allocates nothing.
  const l0 = Math.hypot(c2w[0], c2w[1], c2w[2]) || 1;
  out[0] = c2w[0] / l0; out[1] = c2w[1] / l0; out[2] = c2w[2] / l0;
  const l1 = Math.hypot(c2w[4], c2w[5], c2w[6]) || 1;
  out[3] = c2w[4] / l1; out[4] = c2w[5] / l1; out[5] = c2w[6] / l1;
  const l2 = Math.hypot(c2w[8], c2w[9], c2w[10]) || 1;
  out[6] = c2w[8] / l2; out[7] = c2w[9] / l2; out[8] = c2w[10] / l2;
  return out;
}

export const DEFAULT_PARALLAX_DEPTH_M = 2.2;
const MAX_PARALLAX_SHIFT_M = 0.18;
const MAX_PARALLAX_JUMP_M = 0.75;

// Zero-GC hot-path caches for 90 Hz XR RAF (avoids ~720 Float32Array allocs/s).
const _invCache = [
  { key: new Float32Array(16), inv: null, valid: false },
  { key: new Float32Array(16), inv: null, valid: false },
];
let _invCacheNext = 0;
const _scratchR = new Float32Array(16);
const _scratchTmp = new Float32Array(16);
const _scratchM = new Float32Array(16);
const _rotA = new Float32Array(9);
const _rotB = new Float32Array(9);
// Rotating 8-slot homography pool: stereo L/R calls within one RAF (and tests
// holding a few Hs at once) get distinct buffers; a slot is only reused after
// 8 intervening calls. The viewer consumes H immediately in drawEye().
const _hPool = Array.from({ length: 8 }, () => new Float32Array(9));
let _hPoolNext = 0;
function nextHomography() {
  const H = _hPool[_hPoolNext];
  _hPoolNext = (_hPoolNext + 1) % _hPool.length;
  return H;
}

function mat4Eq16(a, b) {
  for (let i = 0; i < 16; i++) if (a[i] !== b[i]) return false;
  return true;
}

function cachedInverse(proj) {
  for (let i = 0; i < _invCache.length; i++) {
    const e = _invCache[i];
    if (e.valid && mat4Eq16(e.key, proj)) return e.inv;
  }
  const inv = mat4InverseGJ(proj);
  if (!inv) return null;
  const slot = _invCache[_invCacheNext];
  _invCacheNext = (_invCacheNext + 1) % _invCache.length;
  slot.key.set(proj);
  slot.inv = inv;
  slot.valid = true;
  return inv;
}

function mat4MultiplyInto(a, b, o) {
  for (let c = 0; c < 4; c++) {
    const c4 = c * 4;
    const b0 = b[c4], b1 = b[c4 + 1], b2 = b[c4 + 2], b3 = b[c4 + 3];
    for (let r = 0; r < 4; r++) {
      o[c4 + r] = a[r] * b0 + a[4 + r] * b1 + a[8 + r] * b2 + a[12 + r] * b3;
    }
  }
  return o;
}

function relativeTransform4Into(capC2W, curC2W, refDepthM, R) {
  const A = rotOf(capC2W, _rotA); // columns [a0, a1, a2] of Rcap, 3 floats each
  const B = rotOf(curC2W, _rotB); // columns [b0, b1, b2] of Rcur
  R.fill(0);
  R[15] = 1;
  // (transpose(Rcap) * Rcur)[r, c] = dot(col_r(Rcap), col_c(Rcur))
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    R[c * 4 + r] = A[r * 3] * B[c * 3] + A[r * 3 + 1] * B[c * 3 + 1] + A[r * 3 + 2] * B[c * 3 + 2];
  }
  // Planar-parallax translational compensation at z_cur = -refDepthM:
  // For every pixel ray d_cur = [x, y, -1]^T, X_cap / d = Rrel*d_cur + t_rel/d
  // = (Rrel - (1/d) * t_rel * [0, 0, 1]) * d_cur, where t_rel = Rcap^T * (p_cur - p_cap).
  // Skip on zero delta, disabled depth, or large teleport/recenter jumps (>0.75 m).
  if (Number.isFinite(refDepthM) && refDepthM > 0.2) {
    const dx = (curC2W[12] || 0) - (capC2W[12] || 0);
    const dy = (curC2W[13] || 0) - (capC2W[13] || 0);
    const dz = (curC2W[14] || 0) - (capC2W[14] || 0);
    if (Number.isFinite(dx) && Number.isFinite(dy) && Number.isFinite(dz)) {
      const dist = Math.hypot(dx, dy, dz);
      if (dist > 1e-6 && dist < MAX_PARALLAX_JUMP_M) {
        let tx = A[0] * dx + A[1] * dy + A[2] * dz;
        let ty = A[3] * dx + A[4] * dy + A[5] * dz;
        let tz = A[6] * dx + A[7] * dy + A[8] * dz;
        const tLen = Math.hypot(tx, ty, tz);
        if (tLen > MAX_PARALLAX_SHIFT_M) {
          const s = MAX_PARALLAX_SHIFT_M / tLen;
          tx *= s; ty *= s; tz *= s;
        }
        const invD = 1.0 / refDepthM;
        R[8] -= tx * invD;
        R[9] -= ty * invD;
        R[10] -= tz * invD;
      }
    }
  }
  return R;
}

export function computeReprojectHomography(capC2W, capProj, curC2W, curProj, refDepthM = DEFAULT_PARALLAX_DEPTH_M) {
  const invCur = cachedInverse(curProj);
  if (!invCur) return null;
  const R = relativeTransform4Into(capC2W, curC2W, refDepthM, _scratchR);
  const tmp = mat4MultiplyInto(R, invCur, _scratchTmp);
  const M = mat4MultiplyInto(capProj, tmp, _scratchM);
  const H = nextHomography();
  H[0] = M[0]; H[1] = M[1]; H[2] = M[3];
  H[3] = M[4]; H[4] = M[5]; H[5] = M[7];
  H[6] = M[12] - M[8]; H[7] = M[13] - M[9]; H[8] = M[15] - M[11];
  return H;
}

const MAX_TANGENTIAL_SHIFT_M = 0.14;
const MAX_SWAY_JUMP_M = 0.50;

// Pitch-adaptive inverse reference depth (m^-1) for tangential physical-sway ATW:
//  - Looking up toward sky (pitch >= +12 deg, sinDown <= -0.21): 0 (exact pure rotation, 0 px sky warp).
//  - Looking level (0 deg): gentle 3.2 m comfort depth for lateral physical sway.
//  - Looking down (-15..-90 deg): geometric tabletop/floor depth d = clamp((eyeY - 0.65) / sinDown, 0.85, 2.60)
//    so nearby tables/chessboards (~0.9 m) and floor (~1.8 m) stay VOR-locked when swaying back & forth.
export function adaptivePhysicalSwayInvDepth(curC2W) {
  if (!curC2W || curC2W.length < 15) return 0;
  // Forward = -col2, so sinDown = -fwd.y = curC2W[9] (+1 straight down, -1 straight up).
  const sinDown = clamp(curC2W[9] || 0, -1, 1);
  if (sinDown <= -0.21) return 0;
  const eyeY = Number.isFinite(curC2W[13]) ? curC2W[13] : 1.5;
  const uLevel = clamp((sinDown + 0.21) / 0.33, 0, 1);
  const wLevel = uLevel * uLevel * (3 - 2 * uLevel);
  const invDLevel = wLevel * (1.0 / 3.0);
  if (sinDown <= 0.12) return invDLevel;
  const uDown = clamp((sinDown - 0.12) / 0.40, 0, 1);
  const wDown = uDown * uDown * (3 - 2 * uDown);
  const hEff = Math.max(0.65, eyeY - 0.65);
  const dDown = clamp(hEff / sinDown, 0.80, 2.50);
  const invDDown = 1.0 / dDown;
  return invDLevel + wDown * (invDDown - invDLevel);
}

// Pitch-adaptive, tangential-only (tz=0) physical-sway ATW homography:
// - Never applies axial tz zoom -> 0.0 px Hitchcock FOV breathing and 0.0 px
//   Quest 3 asymmetric-lens (P[8]=+-0.2425) binocular cross-eye vergence shift.
// - Scaled by swayGain in [0, 1] (0 during thumbstick slide/teleport so walking
//   never triggers planar warp; 1 during physical head sway).
export function computeAdaptiveReprojectHomography(capC2W, capProj, curC2W, curProj, swayGain = 1.0) {
  const invCur = cachedInverse(curProj);
  if (!invCur) return null;
  const A = rotOf(capC2W, _rotA);
  const B = rotOf(curC2W, _rotB);
  const R = _scratchR;
  R.fill(0);
  R[15] = 1;
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    R[c * 4 + r] = A[r * 3] * B[c * 3] + A[r * 3 + 1] * B[c * 3 + 1] + A[r * 3 + 2] * B[c * 3 + 2];
  }
  const gain = clamp(Number.isFinite(swayGain) ? swayGain : 0, 0, 1);
  const invD = gain > 1e-4 ? gain * adaptivePhysicalSwayInvDepth(curC2W) : 0;
  if (invD > 1e-6) {
    const dx = (curC2W[12] || 0) - (capC2W[12] || 0);
    const dy = (curC2W[13] || 0) - (capC2W[13] || 0);
    const dz = (curC2W[14] || 0) - (capC2W[14] || 0);
    if (Number.isFinite(dx) && Number.isFinite(dy) && Number.isFinite(dz)) {
      const dist = Math.hypot(dx, dy, dz);
      if (dist > 1e-6 && dist < MAX_SWAY_JUMP_M) {
        let tx = A[0] * dx + A[1] * dy + A[2] * dz;
        let ty = A[3] * dx + A[4] * dy + A[5] * dz;
        const tTang = Math.hypot(tx, ty);
        if (tTang > MAX_TANGENTIAL_SHIFT_M) {
          const s = MAX_TANGENTIAL_SHIFT_M / tTang;
          tx *= s; ty *= s;
        }
        // Tangential-only (tx, ty): deliberately omit R[10] (tz) so axial depth
        // zoom never induces asymmetric-lens binocular vergence divergence.
        R[8] -= tx * invD;
        R[9] -= ty * invD;
      }
    }
  }
  const tmp = mat4MultiplyInto(R, invCur, _scratchTmp);
  const M = mat4MultiplyInto(capProj, tmp, _scratchM);
  const H = nextHomography();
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
