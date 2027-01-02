// Multi-scene stress harness server (content-agnostic transport proof).
// Serves 3 scene-agnostic WebGL2 stereo stress scenes alongside the existing
// 4-actor Ward (which stays served by ward-server.mjs):
//   text_ui    - dense vital-signs wall + 1px hairline grids + multi-size type
//   particles  - 8,000 animated 3D points + rotating occluders + fake shadows
//   dark_still - low-contrast dark skin-tone spheres/planes + thin filaments
//
// Pipeline contract (ZERO-CHANGE reuse of the Mac->Quest path):
// - Each scene page renders TRUE STEREO 3584x1792 side-by-side on canvas
//   #view (left eye x in [0,1792), right eye x in [1792,3584)), exactly like
//   ward.html. The native producer (q72p_ward_live.cjs drawAndStampGuardAsync)
//   composites 1:1 at y=16 onto 3584x1824 and stamps the identical 32-bit
//   guard rows (top y=4..11, bottom y=1812..1819 parity) in the SAME task.
//   Encoder crop rows 16..1807 only. Eye rows are never painted by markers.
// - Each scene page exposes the EXACT ward page contract:
//     window.lane72bWard.ready  : Promise<receipt> (resolves after startup)
//     window.lane72bWard.render({ views, frame }) : sync draw after ready,
//       views = [{ eye:'left'|'right', viewMatrix, projectionMatrix }]
//       (camera-to-world + projection, WebXR column-major Float32Array(16)),
//       frame = caller uint32 >= 1, echoed in the return.
//   Supplied projection matrices drive the frustum verbatim (tan-half
//   extracted from the actual matrix, no hidden crop/scale); camera basis
//   comes from the actual camera-to-world columns (pose-responsive).
// - No product optical claim. No media transport here (loopback page only).
import http from 'node:http';
import { fileURLToPath } from 'node:url';

export const WARD_W = 3584, WARD_H = 1792, EYE_W = 1792, EYE_H = 1792;
export const SCENES = Object.freeze(['text_ui', 'particles', 'dark_still']);

const FRAG_COMMON = `#version 300 es
precision mediump float;
in vec2 vNdc;
out vec4 oColor;
uniform vec3 uCamPos;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform vec3 uCamFwd;
uniform vec2 uTanHalf;
uniform float uTimeMs;
uniform float uFrame;
vec3 rayDir(vec2 ndc) {
  vec3 d = uCamFwd
    + ndc.x * uTanHalf.x * uCamRight
    + ndc.y * uTanHalf.y * uCamUp;
  return normalize(d);
}
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
`;

const FRAG_TEXT_UI = FRAG_COMMON + `
void main() {
  vec3 ro = uCamPos;
  vec3 rd = rayDir(vNdc);
  // Wall plane at z = -2.5 (world). t = (-2.5 - ro.z) / rd.z
  float t = (-2.5 - ro.z) / rd.z;
  vec3 base = vec3(0.012, 0.014, 0.020);
  if (t > 0.0) {
    vec3 hit = ro + rd * t;
    vec2 wuv = vec2(hit.x * 0.55 + 0.5, hit.y * 0.32 + 0.5);
    if (wuv.x > 0.0 && wuv.x < 1.0 && wuv.y > 0.0 && wuv.y < 1.0) {
      vec3 col = vec3(0.030, 0.036, 0.052);
      // 1px hairline grids at 3 pitches (fragment-frequency stress).
      vec2 g1 = abs(fract(wuv * vec2(160.0, 90.0)) - 0.5);
      vec2 g2 = abs(fract(wuv * vec2(40.0, 24.0)) - 0.5);
      float fw = fwidth(wuv.x * 160.0) + 1e-4;
      float line1 = 1.0 - smoothstep(0.0, fw * 1.4, min(g1.x, g1.y) * 2.0 - 0.94);
      float line2 = 1.0 - smoothstep(0.42, 0.5, max(g2.x, g2.y));
      col += vec3(0.10, 0.13, 0.17) * line1 + vec3(0.05, 0.06, 0.08) * (1.0 - line2);
      // Vital-sign traces: 4 scrolling waveforms (ECG / pleth / resp / eeg).
      float row = floor(wuv.y * 4.0);
      float ly = fract(wuv.y * 4.0) - 0.5;
      float ph = wuv.x * 6.2831 * (2.0 + row) + uTimeMs * 0.001 * (0.6 + 0.23 * row);
      float ecg = (row < 0.5)
        ? (exp(-pow((fract(ph / 6.2831) - 0.12) * 9.0, 2.0)) * 0.9
           - exp(-pow((fract(ph / 6.2831) - 0.30) * 14.0, 2.0)) * 0.35
           + exp(-pow((fract(ph / 6.2831) - 0.62) * 22.0, 2.0)) * 0.18)
        : 0.32 * sin(ph) + 0.12 * sin(ph * 2.7 + 1.3);
      float dw = fwidth(ly) * 1.2 + 0.0012;
      float sig = 1.0 - smoothstep(0.0, dw * 2.0, abs(ly - ecg * 0.32));
      vec3 tcol = row < 0.5 ? vec3(0.2, 1.0, 0.45) : row < 1.5 ? vec3(0.3, 0.7, 1.0)
        : row < 2.5 ? vec3(1.0, 0.85, 0.3) : vec3(0.9, 0.45, 1.0);
      col = mix(col, tcol, sig * 0.95);
      // Crisp multi-size typography bars: 3 type sizes, deterministic glyphs.
      for (int band = 0; band < 3; band++) {
        float fb = float(band);
        float y0 = 0.06 + fb * 0.045;
        if (wuv.y > y0 && wuv.y < y0 + 0.028 - fb * 0.006) {
          float gx = (wuv.x - 0.05) / 0.9;
          float cell = floor(gx * (26.0 - fb * 6.0));
          float fx = fract(gx * (26.0 - fb * 6.0));
          float glyph = hash12(vec2(cell * 1.7, fb * 9.1 + row));
          float bar = step(fx, 0.15 + 0.7 * glyph) * step(0.12, glyph);
          float edge = smoothstep(0.0, fwidth(fx) * 1.5 + 1e-4, fx)
            * (1.0 - smoothstep(0.0, fwidth(fx) * 1.5 + 1e-4, fx - (0.15 + 0.7 * glyph)));
          col = mix(col, vec3(0.92, 0.95, 1.0), clamp(bar + edge, 0.0, 1.0) * 0.9);
        }
      }
      // Numeric readout blocks (HR/SpO2/NIBP values advance with frame).
      float nsel = floor(mod(uFrame / 30.0, 4.0));
      float nval = hash12(vec2(nsel * 3.3, floor(uFrame / 30.0)));
      vec2 nuv = vec2(wuv.x * 4.0 - nsel, (wuv.y - 0.78) * 12.0);
      if (nuv.x > 0.05 && nuv.x < 0.95 && nuv.y > -0.4 && nuv.y < 0.4) {
        float seg = step(abs(nuv.y), 0.06 + 0.3 * step(0.5, hash12(vec2(floor(nuv.x * 7.0), nsel))));
        col = mix(col, vec3(1.0, 0.25, 0.2), seg * 0.85);
      }
      base = col;
    }
  }
  oColor = vec4(base, 1.0);
}
`;

const FRAG_PARTICLES_BG = FRAG_COMMON + `
float rayBox(vec3 ro, vec3 rd, vec3 c, vec3 hs, mat3 rot) {
  vec3 o = (ro - c) * rot;
  vec3 d = rd * rot;
  vec3 t1 = (-hs - o) / d, t2 = (hs - o) / d;
  vec3 tmin = min(t1, t2), tmax = max(t1, t2);
  float a = max(max(tmin.x, tmin.y), tmin.z);
  float b = min(min(tmax.x, tmax.y), tmax.z);
  return (b > max(a, 0.0)) ? a : -1.0;
}
void main() {
  vec3 ro = uCamPos;
  vec3 rd = rayDir(vNdc);
  vec3 col = mix(vec3(0.010, 0.012, 0.028), vec3(0.030, 0.020, 0.060), vNdc.y * 0.5 + 0.5);
  float ang = uTimeMs * 0.00045;
  float ca = cos(ang), sa = sin(ang);
  mat3 rot = mat3(ca, 0.0, -sa, 0.0, 1.0, 0.0, sa, 0.0, ca);
  // Two rotating high-contrast occluders (bitrate/DRL pressure).
  float t1 = rayBox(ro, rd, vec3(-0.9, 0.1, -3.0), vec3(0.55, 0.55, 0.55), rot);
  float t2 = rayBox(ro, rd, vec3(1.1, -0.2, -3.6), vec3(0.35, 0.9, 0.35), rot);
  float tHit = (t1 > 0.0) ? t1 : 1e9;
  if (t2 > 0.0) tHit = min(tHit, t2);
  if (tHit < 1e8) {
    vec3 hit = ro + rd * tHit;
    vec3 lp = (hit - ((t1 < t2 || t2 < 0.0) ? vec3(-0.9, 0.1, -3.0) : vec3(1.1, -0.2, -3.6))) * rot;
    float chk = mod(floor(lp.x * 6.0) + floor(lp.y * 6.0) + floor(lp.z * 6.0), 2.0);
    vec3 alb = mix(vec3(0.92, 0.92, 0.95), vec3(0.05, 0.05, 0.07), chk);
    float shade = 0.55 + 0.45 * clamp(hit.y + 0.8, 0.0, 1.0);
    float depthFog = exp(-tHit * 0.12);
    col = mix(col, alb * shade, depthFog);
  }
  // Starfield floor grid for motion reference.
  float gf = abs(fract((ro.x + rd.x * (-1.4 - ro.y) / rd.y) * 3.0) - 0.5);
  if (rd.y < -0.05) col += vec3(0.08, 0.10, 0.14) * (1.0 - smoothstep(0.46, 0.5, gf));
  oColor = vec4(col, 1.0);
}
`;

const FRAG_DARK_STILL = FRAG_COMMON + `
float raySphere(vec3 ro, vec3 rd, vec3 c, float r) {
  vec3 o = ro - c;
  float b = dot(o, rd), cc = dot(o, o) - r * r;
  float h = b * b - cc;
  return (h > 0.0) ? (-b - sqrt(h)) : -1.0;
}
float segDist(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
  return length(pa - ba * h);
}
void main() {
  vec3 ro = uCamPos;
  vec3 rd = rayDir(vNdc);
  // Soft studio gradient (dark, low contrast).
  vec3 col = mix(vec3(0.055, 0.045, 0.042), vec3(0.028, 0.024, 0.026), vNdc.y * 0.5 + 0.5);
  col += vec3(0.020, 0.016, 0.014) * exp(-dot(vNdc - vec2(0.25, 0.45), vNdc - vec2(0.25, 0.45)) * 3.0);
  // Skin-tone spheres (dark complexions, low contrast against bg).
  vec3 skin[3];
  skin[0] = vec3(0.235, 0.165, 0.135);
  skin[1] = vec3(0.165, 0.115, 0.095);
  skin[2] = vec3(0.300, 0.220, 0.180);
  vec3 ctr[3];
  ctr[0] = vec3(-0.75, 0.05, -2.6); ctr[1] = vec3(0.15, -0.10, -2.9); ctr[2] = vec3(0.95, 0.12, -2.5);
  float best = 1e9; int bi = -1;
  for (int i = 0; i < 3; i++) {
    float t = raySphere(ro, rd, ctr[i], 0.42 - float(i) * 0.05);
    if (t > 0.0 && t < best) { best = t; bi = i; }
  }
  // Ground plane.
  float tp = (-1.05 - ro.y) / rd.y;
  if (rd.y < -0.02 && tp > 0.0 && tp < best) {
    vec3 hit = ro + rd * tp;
    float sh = 0.75 + 0.25 * exp(-length(hit.xz - vec2(0.1, -2.7)) * 0.8);
    col = vec3(0.075, 0.060, 0.055) * sh;
    best = tp; bi = -2;
  }
  if (bi >= 0) {
    vec3 hit = ro + rd * best;
    vec3 n = normalize(hit - ctr[bi]);
    vec3 keyDir = normalize(vec3(0.4, 0.7, 0.35));
    float dif = max(dot(n, keyDir), 0.0);
    float rim = pow(1.0 - max(dot(n, -rd), 0.0), 3.0);
    vec3 alb = skin[bi];
    col = alb * (0.28 + 0.72 * dif) + vec3(0.10, 0.09, 0.09) * rim * 0.6;
    // Pore-level micro variation (fine detail, static).
    col *= 0.97 + 0.06 * hash12(floor(hit.xy * 220.0));
  }
  // Thin brow/lash-like alpha filaments on the mid sphere silhouette.
  if (bi == 1) {
    vec3 hit = ro + rd * best;
    vec2 fuv = hit.xy * vec2(9.0, 26.0);
    float fil = 1e9;
    for (int k = 0; k < 5; k++) {
      float fk = float(k);
      vec2 a = vec2(-0.9 + fk * 0.42, 0.55 + 0.10 * sin(fk * 2.1));
      vec2 b = vec2(-0.75 + fk * 0.42, 0.95 + 0.06 * cos(fk * 1.7));
      fil = min(fil, segDist(fuv, a, b));
    }
    float w = fwidth(fuv.x) * 1.1 + 0.02;
    float line = 1.0 - smoothstep(0.0, w * 2.0, fil - 0.035);
    col = mix(col, vec3(0.020, 0.015, 0.013), line * 0.85);
  }
  oColor = vec4(col, 1.0);
}
`;

const VERT_FULL = `#version 300 es
in vec2 p;
out vec2 vNdc;
void main() { vNdc = p; gl_Position = vec4(p, 0.0, 1.0); }
`;

const VERT_POINTS = `#version 300 es
in vec3 seed;
uniform vec3 uCamPos;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform vec3 uCamFwd;
uniform vec2 uTanHalf;
uniform float uTimeMs;
uniform vec2 uViewport;
out float vShade;
void main() {
  float t = uTimeMs * 0.001;
  float s0 = seed.x * 6.2831, s1 = seed.y * 6.2831, s2 = seed.z;
  float r = 1.2 + 2.6 * fract(s2 * 7.31);
  float a = s0 + t * (0.15 + 0.55 * fract(s2 * 3.77));
  float bob = sin(t * (0.8 + fract(s2 * 5.13) * 1.6) + s1 * 4.0) * 0.35;
  vec3 wp = vec3(cos(a) * r, -0.6 + fract(s1 + t * 0.03) * 2.4 + bob * 0.3, -3.2 + sin(a) * r * 0.6);
  vec3 rel = wp - uCamPos;
  float cx = dot(rel, uCamRight), cy = dot(rel, uCamUp), cz = dot(rel, uCamFwd);
  float lamp = 0.5 + 0.5 * sin(t * 2.0 + s0);
  vShade = (0.35 + 0.65 * lamp) * exp(-max(cz, 0.1) * 0.15);
  vec2 clip = vec2(cx / (max(cz, 0.1) * uTanHalf.x), cy / (max(cz, 0.1) * uTanHalf.y));
  gl_Position = vec4(clip, 0.999, 1.0);
  float px = (2.2 + 3.0 * fract(s2 * 9.17)) * uViewport.y / max(cz * 240.0, 1.0);
  gl_PointSize = clamp(px, 1.0, 9.0);
}
`;

const FRAG_POINTS = `#version 300 es
precision mediump float;
in float vShade;
out vec4 oColor;
void main() {
  vec2 d = gl_PointCoord - 0.5;
  float m = 1.0 - smoothstep(0.18, 0.5, length(d));
  if (m <= 0.0) discard;
  vec3 warm = vec3(1.0, 0.75, 0.45);
  vec3 cool = vec3(0.45, 0.70, 1.0);
  vec3 col = mix(cool, warm, vShade) * (0.25 + 0.95 * vShade);
  oColor = vec4(col * m, 1.0);
}
`;

function sceneFragment(name) {
  if (name === 'text_ui') return FRAG_TEXT_UI;
  if (name === 'particles') return FRAG_PARTICLES_BG;
  if (name === 'dark_still') return FRAG_DARK_STILL;
  throw new Error(`unknown scene ${name}`);
}

function pageHtml(scene) {
  const title = `multi-scene ${scene} · 3584x1792 SBS`;
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${title}</title>
<style>html,body{margin:0;padding:0;background:#000;overflow:hidden}
#view{width:3584px;height:1792px;display:block}
#status{position:fixed;top:8px;left:12px;color:#0f0;font:12px monospace;z-index:10}
#receipt{position:fixed;bottom:8px;left:12px;color:#888;font:10px monospace;white-space:pre;z-index:10}</style>
</head><body>
<canvas id="view" width="3584" height="1792"></canvas>
<div id="status">init</div><div id="receipt"></div>
<script>
'use strict';
const SCENE = ${JSON.stringify(scene)};
const WIDTH = 3584, HEIGHT = 1792, EYE_W = 1792, EYE_H = 1792;
const canvas = document.getElementById('view');
const statusEl = document.getElementById('status');
const receiptEl = document.getElementById('receipt');
function fail(m) { statusEl.textContent = 'SCENE FAULT ' + m; throw new Error(String(m)); }
const VERT_FULL = ${JSON.stringify(VERT_FULL)};
const VERT_POINTS = ${JSON.stringify(VERT_POINTS)};
const FRAG_POINTS = ${JSON.stringify(FRAG_POINTS)};
const FRAG_SCENE = ${JSON.stringify(sceneFragment(scene))};
function asF32x16(v, label) {
  const a = Array.from(v || []);
  if (a.length !== 16 || !a.every(Number.isFinite)) fail(label + ' must be 16 finite numbers');
  return new Float32Array(a);
}
let gl = null, prog = null, ptsProg = null, loc = null, ptsLoc = null, ptsBuf = null, triVao = null, ptsVao = null;
const PTS_N = 8000;
let drawErrors = 0, frames = 0;
let readyResolve, readyReject;
const ready = new Promise((res, rej) => { readyResolve = res; readyReject = rej; });
function compile(type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(s); gl.deleteShader(s);
    fail('shader compile: ' + info);
  }
  return s;
}
function link(vs, fs) {
  const p = gl.createProgram();
  gl.attachShader(p, vs); gl.attachShader(p, fs); gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) fail('program link: ' + gl.getProgramInfoLog(p));
  return p;
}
// Camera basis straight from camera-to-world columns (WebXR column-major):
// right = col0, up = col1, fwd = -col2, pos = col3. Frustum tan-halves from
// the ACTUAL supplied projection (no hidden crop/scale): tanH = 1/proj[0],
// tanV = 1/proj[5] (perspective form used by both Quest + wide overscan).
function eyeUniforms(c2w, proj) {
  const rx = c2w[0], ry = c2w[1], rz = c2w[2];
  const ux = c2w[4], uy = c2w[5], uz = c2w[6];
  const fx = -c2w[8], fy = -c2w[9], fz = -c2w[10];
  const px = c2w[12], py = c2w[13], pz = c2w[14];
  const tH = 1 / proj[0], tV = 1 / proj[5];
  if (![tH, tV].every(Number.isFinite) || tH <= 0 || tV <= 0 || tH > 4 || tV > 4)
    fail('projection tan-half out of range (need perspective proj)');
  for (const v of [rx, ry, rz, ux, uy, uz, fx, fy, fz])
    if (!Number.isFinite(v)) fail('c2w basis non-finite');
  return { pos: [px, py, pz], right: [rx, ry, rz], up: [ux, uy, uz], fwd: [fx, fy, fz], tan: [tH, tV] };
}
function setEye(p, L, u, timeMs, frame) {
  gl.useProgram(p);
  gl.uniform3fv(L.pos, u.pos); gl.uniform3fv(L.right, u.right);
  gl.uniform3fv(L.up, u.up); gl.uniform3fv(L.fwd, u.fwd);
  gl.uniform2fv(L.tan, u.tan);
  gl.uniform1f(L.time, timeMs); gl.uniform1f(L.frame, frame);
}
function render({ views, frame }) {
  if (!gl) fail('render() before ready');
  if (!Number.isInteger(frame) || frame < 1 || frame > 4294967295)
    fail('frame must be uint32 >= 1');
  if (!Array.isArray(views) || views.length !== 2) fail('views must be exactly [left, right]');
  const byEye = new Map(views.map((v) => [v && v.eye, v]));
  if (!byEye.has('left') || !byEye.has('right')) fail('views must hold one left and one right eye');
  const t0 = performance.now();
  try {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.BLEND);
    for (const eye of ['left', 'right']) {
      const v = byEye.get(eye);
      const c2w = asF32x16(v.viewMatrix, eye + '.viewMatrix');
      const proj = asF32x16(v.projectionMatrix, eye + '.projectionMatrix');
      const u = eyeUniforms(c2w, proj);
      const x = eye === 'left' ? 0 : EYE_W;
      gl.viewport(x, 0, EYE_W, EYE_H);
      gl.scissor(x, 0, EYE_W, EYE_H);
      gl.enable(gl.SCISSOR_TEST);
      if (SCENE === 'particles') {
        gl.enable(gl.DEPTH_TEST);
        gl.clearDepth(1.0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.bindVertexArray(triVao);
        setEye(prog, loc, u, t0, frame);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindVertexArray(ptsVao);
        setEye(ptsProg, ptsLoc, u, t0, frame);
        gl.uniform2f(ptsLoc.viewport, EYE_W, EYE_H);
        gl.drawArrays(gl.POINTS, 0, PTS_N);
        gl.bindVertexArray(triVao);
        gl.disable(gl.DEPTH_TEST);
      } else {
        gl.disable(gl.DEPTH_TEST);
        gl.bindVertexArray(triVao);
        setEye(prog, loc, u, t0, frame);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      const err = gl.getError();
      if (err !== gl.NO_ERROR) { drawErrors++; fail('GL error eye=' + eye + ' code=' + err); }
    }
    gl.disable(gl.SCISSOR_TEST);
  } catch (e) { drawErrors++; throw e; }
  frames++;
  return { frame, eyes: 2, raster: '1792x1792', eye: [EYE_W, EYE_H], width: WIDTH, height: HEIGHT, scene: SCENE, drawErrors };
}
window.lane72bWard = {
  ready, render,
  get raster() { return '1792x1792'; },
  get eyes() { return { width: EYE_W, height: EYE_H }; },
  get canvas() { return { width: WIDTH, height: HEIGHT }; },
  get scene() { return SCENE; },
};
async function setup() {
  if (canvas.width !== WIDTH || canvas.height !== HEIGHT)
    fail('canvas backing store must be exactly 3584x1792');
  gl = canvas.getContext('webgl2', { antialias: true, alpha: false, depth: true });
  if (!gl) fail('webgl2 unavailable');
  prog = link(compile(gl.VERTEX_SHADER, VERT_FULL), compile(gl.FRAGMENT_SHADER, FRAG_SCENE));
  triVao = gl.createVertexArray();
  gl.bindVertexArray(triVao);
  const tri = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, tri);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.useProgram(prog);
  const ap = gl.getAttribLocation(prog, 'p');
  gl.enableVertexAttribArray(ap);
  gl.vertexAttribPointer(ap, 2, gl.FLOAT, false, 0, 0);
  loc = {
    pos: gl.getUniformLocation(prog, 'uCamPos'),
    right: gl.getUniformLocation(prog, 'uCamRight'),
    up: gl.getUniformLocation(prog, 'uCamUp'),
    fwd: gl.getUniformLocation(prog, 'uCamFwd'),
    tan: gl.getUniformLocation(prog, 'uTanHalf'),
    time: gl.getUniformLocation(prog, 'uTimeMs'),
    frame: gl.getUniformLocation(prog, 'uFrame'),
  };
  if (SCENE === 'particles') {
    ptsProg = link(compile(gl.VERTEX_SHADER, VERT_POINTS), compile(gl.FRAGMENT_SHADER, FRAG_POINTS));
    ptsVao = gl.createVertexArray();
    gl.bindVertexArray(ptsVao);
    ptsBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, ptsBuf);
    const seeds = new Float32Array(PTS_N * 3);
    let s = 123456789;
    for (let i = 0; i < seeds.length; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; seeds[i] = s / 0x7fffffff; }
    gl.bufferData(gl.ARRAY_BUFFER, seeds, gl.STATIC_DRAW);
    gl.useProgram(ptsProg);
    const sa = gl.getAttribLocation(ptsProg, 'seed');
    gl.enableVertexAttribArray(sa);
    gl.vertexAttribPointer(sa, 3, gl.FLOAT, false, 0, 0);
    ptsLoc = {
      pos: gl.getUniformLocation(ptsProg, 'uCamPos'),
      right: gl.getUniformLocation(ptsProg, 'uCamRight'),
      up: gl.getUniformLocation(ptsProg, 'uCamUp'),
      fwd: gl.getUniformLocation(ptsProg, 'uCamFwd'),
      tan: gl.getUniformLocation(ptsProg, 'uTanHalf'),
      time: gl.getUniformLocation(ptsProg, 'uTimeMs'),
      frame: gl.getUniformLocation(ptsProg, 'uFrame'),
      viewport: gl.getUniformLocation(ptsProg, 'uViewport'),
    };
    gl.bindVertexArray(triVao);
  }
  // Warmup draw through the REAL path (identity pose, frame echoed back).
  const ident = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const wide = [0.813, 0, 0, 0, 0, 1.428, 0, 0, 0, 0, -1.0001, -1, 0, 0, -0.2001, 0];
  const ret = render({ views: [
    { eye: 'left', viewMatrix: ident, projectionMatrix: wide },
    { eye: 'right', viewMatrix: ident, projectionMatrix: wide },
  ], frame: 1 });
  if (ret.frame !== 1 || ret.eyes !== 2) fail('warmup render disagreed');
  const receipt = Object.freeze({
    route: 'multi-scene-flat-sbs-v1', scene: SCENE,
    canvas: [WIDTH, HEIGHT], observedCanvas: [canvas.width | 0, canvas.height | 0],
    eye: [EYE_W, EYE_H],
    layout: 'normal SBS: left eye x in [0,1792), right eye x in [1792,3584)',
    viewInput: 'camera-to-world viewMatrix + projectionMatrix (WebXR column-major, WIRE Q72P/Q72F order)',
    projection: 'caller projection drives frustum verbatim (tan-half from actual matrix, no hidden crop/scale)',
    frameNumbering: 'caller frame (uint32 >= 1) echoed in render() return',
    guardContract: 'page renders eye rows only (3584x1792); native producer composites 1:1 at y=16 onto 3584x1824 and stamps 32-bit guard rows 4..11 / 1812..1819 (parity bottom); encoder crops rows 16..1807 — pipeline ZERO-CHANGE vs Ward',
    gl: [gl.getParameter(gl.VERSION), gl.getParameter(gl.SHADING_LANGUAGE_VERSION)].join(' / '),
    optical: 'no product optical claim; stress pattern only',
  });
  statusEl.textContent = 'scene ready · ' + SCENE + ' · flat SBS 3584x1792';
  receiptEl.textContent = JSON.stringify(receipt, null, 1);
  readyResolve(receipt);
  return receipt;
}
setup().catch((e) => { try { readyReject(e); } catch {} fail((e && e.stack) || e); });
<\/script>
</body></html>`;
}

function indexHtml(portHint) {
  const cards = SCENES.map((s) => `      <li><a href="/scene/${s}">${s}</a> — <a href="/${s}.html">/${s}.html</a></li>`).join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><title>multi-scene harness</title></head>
<body style="background:#111;color:#eee;font-family:monospace">
<h1>multi-scene stress harness (3584x1792 SBS, lane72bWard contract)</h1>
<ul>
${cards}
</ul>
<p>Ward (4-actor) stays on ward-server.mjs. Each scene page exposes
window.lane72bWard.{ready,render} + canvas #view 3584x1792 so the native
producer (drawAndStampGuardAsync, guard rows 4..11 / 1812..1819) runs unchanged.</p>
<p>health: <a href="/health">/health</a> · scenes: <a href="/scenes.json">/scenes.json</a></p>
</body></html>`;
}

export async function startScenesServer(opts = {}) {
  const port = opts.port ?? 0;
  const server = http.createServer((req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      const p = u.pathname;
      if (p === '/health') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ ok: true, route: 'multi-scene-harness', scenes: SCENES, canvas: [WARD_W, WARD_H], eye: [EYE_W, EYE_H] }));
      }
      if (p === '/scenes.json') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ scenes: SCENES, canvas: [WARD_W, WARD_H], eye: [EYE_W, EYE_H], contract: 'window.lane72bWard {ready, render}', guardRows: { top: [4, 11], bottom: [1812, 1819] } }));
      }
      if (p === '/' || p === '/index.html') {
        res.setHeader('Content-Type', 'text/html');
        return res.end(indexHtml());
      }
      const m = p.match(/^\/(?:scene\/)?([a-z_]+)(?:\.html)?$/);
      const index = m ? SCENES.indexOf(m[1]) : -1;
      if (index >= 0) {
        res.setHeader('Content-Type', 'text/html');
        res.setHeader('Cache-Control', 'no-store');
        return res.end(pageHtml(SCENES[index]));
      }
      res.statusCode = 404;
      return res.end('not found');
    } catch (e) {
      console.error(e);
      res.statusCode = 500;
      return res.end('internal error');
    }
  });
  server.keepAliveTimeout = 250;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;
  return { url: base, close: () => new Promise((r) => server.close(() => r())) };
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const arg = (k) => {
    const p = `--${k}=`;
    for (const a of process.argv.slice(2)) if (a.startsWith(p)) return a.slice(p.length);
    return null;
  };
  const port = parseInt(arg('port') || '0', 10);
  startScenesServer({ port }).then(({ url }) => {
    for (const s of SCENES) console.log(`${s}: ${url}/scene/${s}`);
    console.log(`health: ${url}/health`);
  }).catch((e) => { console.error(String((e && e.stack) || e)); process.exit(1); });
}
