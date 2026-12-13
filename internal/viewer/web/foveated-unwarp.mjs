// foveated-unwarp.mjs — Exact analytical forward/inverse Möbius foveation warp
// matching metal/foveated_bgra_nv12.metal + Quest WebGL2 unwarp fragment shader.
// Zero dependencies.

export function fovFwd1D(u, c, k) {
  if (k <= 1e-6) return u;
  const uc = Math.min(1, Math.max(0, u));
  if (uc >= c) {
    const span = Math.max(1 - c, 1e-5);
    const s = Math.min(1, Math.max(0, (uc - c) / span));
    const e = ((1 + k) * s) / (1 + k * s);
    return Math.min(1, Math.max(0, c + span * e));
  }
  const span = Math.max(c, 1e-5);
  const s = Math.min(1, Math.max(0, (c - uc) / span));
  const e = ((1 + k) * s) / (1 + k * s);
  return Math.min(1, Math.max(0, c - span * e));
}

export function fovInv1D(e, c, k) {
  if (k <= 1e-6) return e;
  const ec = Math.min(1, Math.max(0, e));
  if (ec >= c) {
    const span = Math.max(1 - c, 1e-5);
    const y = Math.min(1, Math.max(0, (ec - c) / span));
    const u = y / (1 + k - k * y);
    return Math.min(1, Math.max(0, c + span * u));
  }
  const span = Math.max(c, 1e-5);
  const y = Math.min(1, Math.max(0, (c - ec) / span));
  const u = y / (1 + k - k * y);
  return Math.min(1, Math.max(0, c - span * u));
}

export function fovFwdUV(u, v, cx, cy, kx, ky) {
  return [fovFwd1D(u, cx, kx), fovFwd1D(v, cy, ky)];
}

export function fovInvUV(ex, ey, cx, cy, kx, ky) {
  return [fovInv1D(ex, cx, kx), fovInv1D(ey, cy, ky)];
}

// Local pixel magnification factor (derivative de/du) at linear coordinate u.
export function fovDensity1D(u, c, k) {
  if (k <= 1e-6) return 1.0;
  const span = u >= c ? Math.max(1 - c, 1e-5) : Math.max(c, 1e-5);
  const s = Math.min(1, Math.max(0, Math.abs(u - c) / span));
  const denom = 1 + k * s;
  return (1 + k) / (denom * denom);
}

// Drop-in Quest WebGL2 / WebGL1 fragment shader for q72-viewer.mjs buildReprojectGL().
// Combines rotational homography H with exact analytical foveation unwarp (zero extra passes).
// Note: when uFovK == vec2(0.0), fovFwd1D returns uv untouched (exact identity).
export const QUEST_FOVEATED_REPROJECT_FS = `precision mediump float;
varying vec2 v;
uniform sampler2D t;
uniform mat3 H;
uniform vec2 uFovCenter;
uniform vec2 uFovK;
uniform float uFlipY;

float fovFwd1D(float u, float c, float k) {
  if (k <= 0.00001) return u;
  float uc = clamp(u, 0.0, 1.0);
  if (uc >= c) {
    float span = max(1.0 - c, 0.00001);
    float s = clamp((uc - c) / span, 0.0, 1.0);
    float e = ((1.0 + k) * s) / (1.0 + k * s);
    return clamp(c + span * e, 0.0, 1.0);
  }
  float span = max(c, 0.00001);
  float s = clamp((c - uc) / span, 0.0, 1.0);
  float e = ((1.0 + k) * s) / (1.0 + k * s);
  return clamp(c - span * e, 0.0, 1.0);
}

void main() {
  vec3 c = H * vec3(v * 2.0 - 1.0, 1.0);
  if (!(c.z > 0.0)) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
  vec2 uv = c.xy / c.z * 0.5 + 0.5;
  if (uv.x < -0.0015 || uv.x > 1.0015 || uv.y < -0.0015 || uv.y > 1.0015) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  vec2 cuv = clamp(uv, 0.0, 1.0);
  vec2 encUV = vec2(
    fovFwd1D(cuv.x, uFovCenter.x, uFovK.x),
    fovFwd1D(cuv.y, uFovCenter.y, uFovK.y)
  );
  if (uFlipY > 0.5) encUV.y = 1.0 - encUV.y;
  gl_FragColor = texture2D(t, encUV);
}
`;
