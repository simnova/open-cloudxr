// OpenCloudXR clinical exam demo — examination bay (THREE r184).
//
// Owns ONLY the room: architecture, exam table, furniture, props, window
// daylight, performant lighting, soft baked grounding/contact shadows and
// one diegetic clinical monitor (CanvasTexture, no floating HUD).
//
// Avatars are owned by other modules; this bay reserves their marks:
//   patient seated x=-0.38, z=-1.65 facing +Z (viewer), seat top y=0.52
//   nurse standing x=0.68, z=-1.85 facing +Z (viewer)
// World: floor y=0, viewer at (0,1.6,0) looking -Z.
//
// API: createRoom(scene) -> { update, dispose }
//   update({ time, dt, state, gazeActor, speaking }) — time/dt in seconds.
//     state: Colyseus ExamState plus voiceStage/voiceActor/voiceEngine/
//       replySource ('llm' | 'replay' | 'scripted', all optional, read defensively).
//     gazeActor: "patient" | "nurse" | "empty" | "".
//     speaking: boolean (someone is speaking).
// Lighting: hemisphere + window key + camera fill. NO shadow maps.
// Draw calls: static geometry is merged per material bucket (~24 draws).
// No external resources: every texture is a procedural canvas.

import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

// Each readout is gated independently by the nurse’s reported observations.
const CASE_VITALS = { hr: 92, sys: 138, dia: 86, spo2: 97, tempC: 36.8 };
const HR_BEAT_SEC = 60 / CASE_VITALS.hr; // ~0.652 s per ECG beat

// ---------------------------------------------------------------- textures

function makeCanvas(w, h) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

function canvasTexture(canvas, { srgb = true, repeat = null, aniso = 4 } = {}) {
  const tex = new THREE.CanvasTexture(canvas);
  if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = aniso;
  if (repeat) {
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(repeat[0], repeat[1]);
  }
  return tex;
}

function speckle(ctx, w, h, n, alpha, dark = true) {
  for (let i = 0; i < n; i++) {
    const g = Math.floor(Math.random() * 255);
    ctx.fillStyle = dark && Math.random() < 0.6
      ? `rgba(0,0,0,${alpha * Math.random()})`
      : `rgba(${g},${g},${g},${alpha * Math.random()})`;
    ctx.fillRect(Math.random() * w, Math.random() * h, 1.5, 1.5);
  }
}

// Warm light vinyl floor: subtle checker + seams + speckle.
function floorCanvas() {
  const c = makeCanvas(512, 512);
  const x = c.getContext("2d");
  x.fillStyle = "#d3d5cf";
  x.fillRect(0, 0, 512, 512);
  // Alternate-tile warmth so the floor reads as laid tile, not flat grey.
  // Alternate-tile warmth so the floor reads as laid tile, not flat grey.
  x.fillStyle = "rgba(190,178,158,0.13)";
  x.fillRect(0, 0, 256, 256);
  x.fillRect(256, 256, 256, 256);
  x.fillStyle = "rgba(255,255,255,0.10)";
  x.fillRect(256, 0, 256, 256);
  x.fillRect(0, 256, 256, 256);
  const grad = x.createLinearGradient(0, 0, 512, 512);
  grad.addColorStop(0, "rgba(255,252,244,0.10)");
  grad.addColorStop(1, "rgba(70,80,90,0.10)");
  x.fillStyle = grad;
  x.fillRect(0, 0, 512, 512);
  speckle(x, 512, 512, 2200, 0.08);
  x.strokeStyle = "rgba(105,112,118,0.6)";
  x.lineWidth = 3;
  x.strokeRect(1, 1, 510, 510);
  x.beginPath(); x.moveTo(256, 0); x.lineTo(256, 512); x.stroke();
  x.beginPath(); x.moveTo(0, 256); x.lineTo(512, 256); x.stroke();
  x.strokeStyle = "rgba(255,255,255,0.30)";
  x.lineWidth = 1;
  x.strokeRect(5, 5, 502, 502);
  return c;
}

// Neutral fine grain (tinted at merge time via vertex colors).
function grainCanvas() {
  const c = makeCanvas(256, 256);
  const x = c.getContext("2d");
  x.fillStyle = "#ffffff";
  x.fillRect(0, 0, 256, 256);
  speckle(x, 256, 256, 1500, 0.08);
  x.fillStyle = "rgba(0,0,0,0.03)";
  for (let i = 0; i < 256; i += 4) x.fillRect(0, i, 256, 1);
  return c;
}

// Ceiling acoustic tile grid (kept near-white; brightness comes from emissive).
function ceilingCanvas() {
  const c = makeCanvas(512, 512);
  const x = c.getContext("2d");
  x.fillStyle = "#f7f9fb";
  x.fillRect(0, 0, 512, 512);
  speckle(x, 512, 512, 1100, 0.045);
  x.strokeStyle = "rgba(130,140,150,0.55)";
  x.lineWidth = 4;
  for (let i = 0; i <= 2; i++) {
    x.beginPath(); x.moveTo((i * 512) / 2, 0); x.lineTo((i * 512) / 2, 512); x.stroke();
    x.beginPath(); x.moveTo(0, (i * 512) / 2); x.lineTo(512, (i * 512) / 2); x.stroke();
  }
  return c;
}

// Woven privacy-curtain fabric (sage) with soft vertical fold shading.
function fabricCanvas() {
  const c = makeCanvas(256, 256);
  const x = c.getContext("2d");
  x.fillStyle = "#a7c2b5";
  x.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 256; i += 2) {
    x.fillStyle = `rgba(255,255,255,${0.04 + 0.04 * Math.abs(Math.sin(i * 0.4))})`;
    x.fillRect(i, 0, 1, 256);
    x.fillStyle = `rgba(25,50,42,${0.05 + 0.05 * Math.abs(Math.cos(i * 0.23))})`;
    x.fillRect(i + 1, 0, 1, 256);
  }
  // Subtle horizontal weave.
  x.fillStyle = "rgba(255,255,255,0.03)";
  for (let j = 0; j < 256; j += 4) x.fillRect(0, j, 256, 1);
  speckle(x, 256, 256, 500, 0.05);
  return c;
}

// Solid-surface counter speckle.
function counterCanvas() {
  const c = makeCanvas(256, 256);
  const x = c.getContext("2d");
  x.fillStyle = "#e2e6e9";
  x.fillRect(0, 0, 256, 256);
  speckle(x, 256, 256, 900, 0.09);
  return c;
}

// Subway-tile backsplash: glossy off-white tiles + grout.
function backsplashCanvas() {
  const c = makeCanvas(512, 256);
  const x = c.getContext("2d");
  x.fillStyle = "#b9c2c6";
  x.fillRect(0, 0, 512, 256);
  const tw = 128, th = 64;
  for (let row = 0; row < 4; row++) {
    const off = (row % 2) * tw * 0.5;
    for (let col = -1; col < 5; col++) {
      const px = col * tw + off, py = row * th;
      const g = x.createLinearGradient(px, py, px, py + th);
      g.addColorStop(0, "#f4f7f8");
      g.addColorStop(0.85, "#dfe6e9");
      g.addColorStop(1, "#c9d3d7");
      x.fillStyle = g;
      x.fillRect(px + 3, py + 3, tw - 6, th - 6);
      x.fillStyle = "rgba(255,255,255,0.5)";
      x.fillRect(px + 3, py + 3, tw - 6, 5);
    }
  }
  return c;
}

// Soft radial blob (baked contact shadow) — black core fading out.
function blobCanvas() {
  const c = makeCanvas(128, 128);
  const x = c.getContext("2d");
  const g = x.createRadialGradient(64, 64, 6, 64, 64, 62);
  g.addColorStop(0, "rgba(10,12,16,0.62)");
  g.addColorStop(0.55, "rgba(10,12,16,0.30)");
  g.addColorStop(1, "rgba(10,12,16,0)");
  x.fillStyle = g;
  x.fillRect(0, 0, 128, 128);
  return c;
}

// Warm daylight wash pooled on the floor under the window.
function glowCanvas() {
  const c = makeCanvas(128, 128);
  const x = c.getContext("2d");
  const g = x.createRadialGradient(64, 64, 4, 64, 64, 62);
  g.addColorStop(0, "rgba(255,244,220,0.9)");
  g.addColorStop(1, "rgba(255,244,220,0)");
  x.fillStyle = g;
  x.fillRect(0, 0, 128, 128);
  return c;
}

// Soft daytime view outside the window: sky, sun glow, rooftops, trees.
function windowViewCanvas() {
  const c = makeCanvas(512, 384);
  const x = c.getContext("2d");
  const sky = x.createLinearGradient(0, 0, 0, 384);
  sky.addColorStop(0, "#6fa8d8");
  sky.addColorStop(0.5, "#bcd9ee");
  sky.addColorStop(0.78, "#e8f1f6");
  sky.addColorStop(1, "#dfe9ee");
  x.fillStyle = sky;
  x.fillRect(0, 0, 512, 384);
  const sun = x.createRadialGradient(360, 110, 4, 360, 110, 130);
  sun.addColorStop(0, "rgba(255,253,242,0.98)");
  sun.addColorStop(0.25, "rgba(255,250,230,0.55)");
  sun.addColorStop(1, "rgba(255,250,230,0)");
  x.fillStyle = sun;
  x.fillRect(0, 0, 512, 384);
  // Soft clouds.
  x.fillStyle = "rgba(255,255,255,0.75)";
  for (const [cx, cy, w] of [[120, 90, 90], [175, 105, 70], [60, 150, 60]]) {
    x.beginPath(); x.ellipse(cx, cy, w, 16, 0, 0, Math.PI * 2); x.fill();
  }
  // Rooftops with lit windows.
  const blocks = [[0, 262, 120, 122], [130, 240, 150, 144], [292, 268, 110, 116], [412, 248, 100, 136]];
  for (const [bx, by, bw, bh] of blocks) {
    x.fillStyle = "rgba(148,168,183,0.85)";
    x.fillRect(bx, by, bw, bh);
    x.fillStyle = "rgba(120,142,158,0.9)";
    x.fillRect(bx, by, bw, 10);
    x.fillStyle = "rgba(255,250,225,0.85)";
    for (let wy = by + 24; wy < by + bh - 12; wy += 26) {
      for (let wx = bx + 10; wx < bx + bw - 12; wx += 26) {
        if (Math.random() < 0.75) x.fillRect(wx, wy, 10, 12);
      }
    }
  }
  x.fillStyle = "rgba(105,148,115,0.7)";
  x.fillRect(0, 340, 512, 44);
  x.fillStyle = "rgba(80,120,90,0.6)";
  for (let i = 0; i < 14; i++) {
    const tx = 10 + i * 38;
    x.beginPath(); x.arc(tx, 336, 12, 0, Math.PI * 2); x.fill();
  }
  return c;
}

// Framed cardiac-exam wall chart: schematic torso + heart + short legend.
// Generic anatomy only — no vitals, no findings.
function posterCanvas() {
  const c = makeCanvas(440, 560);
  const x = c.getContext("2d");
  x.fillStyle = "#f4f1e8";
  x.fillRect(0, 0, 440, 560);
  x.strokeStyle = "#2b3a44";
  x.lineWidth = 6;
  x.strokeRect(8, 8, 424, 544);
  x.fillStyle = "#1f3a5f";
  x.font = "700 34px system-ui, sans-serif";
  x.textAlign = "center";
  x.fillText("CARDIAC EXAM", 220, 62);
  x.fillStyle = "#5a6b78";
  x.font = "600 20px system-ui, sans-serif";
  x.fillText("Inspection · Palpation · Auscultation", 220, 94);
  x.strokeStyle = "#33414d";
  x.lineWidth = 3;
  x.beginPath();
  x.moveTo(150, 130); x.lineTo(290, 130); x.lineTo(272, 380); x.lineTo(168, 380);
  x.closePath(); x.stroke();
  x.beginPath();
  x.moveTo(196, 130); x.lineTo(186, 380);
  x.moveTo(244, 130); x.lineTo(254, 380);
  x.stroke();
  // Stylised heart.
  x.fillStyle = "#b3402e";
  x.beginPath();
  x.moveTo(220, 300);
  x.bezierCurveTo(180, 258, 168, 224, 192, 208);
  x.bezierCurveTo(208, 198, 220, 208, 220, 222);
  x.bezierCurveTo(220, 208, 232, 198, 248, 208);
  x.bezierCurveTo(272, 224, 260, 258, 220, 300);
  x.fill();
  x.strokeStyle = "#7e2a1e";
  x.lineWidth = 2;
  x.beginPath(); x.moveTo(220, 222); x.lineTo(220, 268); x.stroke();
  // Auscultation points.
  x.fillStyle = "#1f3a5f";
  const pts = [[186, 168], [254, 168], [250, 250], [196, 300]];
  for (const [px, py] of pts) {
    x.beginPath(); x.arc(px, py, 7, 0, Math.PI * 2); x.fill();
  }
  x.font = "600 22px system-ui, sans-serif";
  x.textAlign = "left";
  x.fillStyle = "#33414d";
  const rows = ["Aortic — R 2nd ICS", "Pulmonic — L 2nd ICS", "Tricuspid — LLSB", "Mitral — Apex, 5th ICS"];
  rows.forEach((r, i) => x.fillText("•  " + r, 40, 430 + i * 30));
  return c;
}

// Bedside whiteboard: blank team/pain fields only — never charted values.
function whiteboardCanvas() {
  const c = makeCanvas(512, 384);
  const x = c.getContext("2d");
  x.fillStyle = "#fbfdfd";
  x.fillRect(0, 0, 512, 384);
  x.fillStyle = "#1e4f6e";
  x.fillRect(0, 0, 512, 64);
  x.fillStyle = "#ffffff";
  x.font = "700 32px system-ui, sans-serif";
  x.textAlign = "left";
  x.fillText("EXAM 2 — Today's visit", 20, 43);
  x.strokeStyle = "#9fb3c0";
  x.lineWidth = 3;
  const row = (y, label) => {
    x.strokeStyle = "#c3d2da";
    x.lineWidth = 2;
    x.beginPath(); x.moveTo(20, y + 34); x.lineTo(492, y + 34); x.stroke();
    x.fillStyle = "#4a5d68";
    x.font = "600 26px system-ui, sans-serif";
    x.fillText(label, 20, y + 18);
  };
  row(96, "Care team:  ____________________");
  row(156, "Pain  0 – 10:  ______");
  row(216, "Questions?  ___________________");
  x.fillStyle = "#7d94a0";
  x.font = "600 22px system-ui, sans-serif";
  x.fillText("Please tell us how we can help.", 20, 340);
  // Marker-tray underline.
  x.fillStyle = "#d7e0e5";
  x.fillRect(0, 368, 512, 16);
  return c;
}

// Hand-hygiene reminder: pictogram steps, no vitals, no findings.
function hygieneCanvas() {
  const c = makeCanvas(256, 336);
  const x = c.getContext("2d");
  x.fillStyle = "#f2f7fb";
  x.fillRect(0, 0, 256, 336);
  x.strokeStyle = "#1e4f6e";
  x.lineWidth = 6;
  x.strokeRect(6, 6, 244, 324);
  x.fillStyle = "#1e4f6e";
  x.font = "700 26px system-ui, sans-serif";
  x.textAlign = "center";
  x.fillText("CLEAN HANDS", 128, 44);
  x.font = "600 17px system-ui, sans-serif";
  x.fillStyle = "#4a6a80";
  x.fillText("5 moments", 128, 68);
  x.fillStyle = "#2b7fb3";
  const steps = ["1 Wet", "2 Soap", "3 Scrub 20s", "4 Rinse", "5 Dry"];
  steps.forEach((s, i) => {
    const y = 96 + i * 46;
    x.beginPath(); x.arc(44, y, 20, 0, Math.PI * 2); x.fill();
    x.fillStyle = "#ffffff";
    x.font = "700 22px system-ui, sans-serif";
    x.fillText(String(i + 1), 44, y + 8);
    x.fillStyle = "#2b3a44";
    x.font = "600 20px system-ui, sans-serif";
    x.textAlign = "left";
    x.fillText(s.slice(2), 76, y + 7);
    x.textAlign = "center";
    x.fillStyle = "#2b7fb3";
  });
  return c;
}

// Generic visit-steps card for the side wall: workflow only, no values,
// no vitals, no findings — nothing to conflict with the monitor.
function stepsCanvas() {
  const c = makeCanvas(384, 480);
  const x = c.getContext("2d");
  x.fillStyle = "#f3f6f4";
  x.fillRect(0, 0, 384, 480);
  x.strokeStyle = "#2b3a44";
  x.lineWidth = 6;
  x.strokeRect(8, 8, 368, 464);
  x.fillStyle = "#1e4f6e";
  x.font = "700 36px system-ui, sans-serif";
  x.textAlign = "center";
  x.fillText("YOUR VISIT", 192, 64);
  x.fillStyle = "#5a6b78";
  x.font = "600 21px system-ui, sans-serif";
  x.fillText("Four short steps", 192, 96);
  const steps = [["1", "Welcome"], ["2", "History"], ["3", "Exam"], ["4", "Next steps"]];
  x.textAlign = "left";
  steps.forEach(([n, label], i) => {
    const y = 150 + i * 80;
    x.fillStyle = "#2b7fb3";
    x.beginPath(); x.arc(70, y, 28, 0, Math.PI * 2); x.fill();
    x.fillStyle = "#ffffff";
    x.font = "700 32px system-ui, sans-serif";
    x.textAlign = "center";
    x.fillText(n, 70, y + 12);
    x.fillStyle = "#2b3a44";
    x.font = "600 30px system-ui, sans-serif";
    x.textAlign = "left";
    x.fillText(label, 115, y + 11);
  });
  return c;
}

// Door plaque.
function doorSignCanvas() {
  const c = makeCanvas(256, 128);
  const x = c.getContext("2d");
  x.fillStyle = "#1e3a5f";
  x.fillRect(0, 0, 256, 128);
  x.strokeStyle = "#c8d4e0";
  x.lineWidth = 4;
  x.strokeRect(8, 8, 240, 112);
  x.fillStyle = "#f2f6fb";
  x.font = "700 56px system-ui, sans-serif";
  x.textAlign = "center";
  x.fillText("EXAM 2", 128, 72);
  x.font = "600 22px system-ui, sans-serif";
  x.fillStyle = "#a9bed6";
  x.fillText("Please knock", 128, 104);
  return c;
}

// Wall clock (static hands, 10:09).
function clockCanvas() {
  const c = makeCanvas(256, 256);
  const x = c.getContext("2d");
  x.fillStyle = "#20262c";
  x.beginPath(); x.arc(128, 128, 124, 0, Math.PI * 2); x.fill();
  x.fillStyle = "#f7f9fa";
  x.beginPath(); x.arc(128, 128, 114, 0, Math.PI * 2); x.fill();
  x.fillStyle = "#222";
  x.textAlign = "center";
  x.textBaseline = "middle";
  x.font = "700 34px system-ui, sans-serif";
  for (let h = 1; h <= 12; h++) {
    const a = (h / 12) * Math.PI * 2 - Math.PI / 2;
    x.fillText(String(h), 128 + Math.cos(a) * 88, 128 + Math.sin(a) * 88);
  }
  const hand = (ang, len, w) => {
    x.strokeStyle = "#1c1c1c";
    x.lineWidth = w;
    x.lineCap = "round";
    x.beginPath();
    x.moveTo(128, 128);
    x.lineTo(128 + Math.cos(ang) * len, 128 + Math.sin(ang) * len);
    x.stroke();
  };
  hand(((10 + 9 / 60) / 12) * Math.PI * 2 - Math.PI / 2, 58, 10);
  hand((9 / 60) * Math.PI * 2 - Math.PI / 2, 84, 7);
  x.fillStyle = "#b3402e";
  x.beginPath(); x.arc(128, 128, 8, 0, Math.PI * 2); x.fill();
  return c;
}

// ------------------------------------------------------------ geometry merge

const _m4 = new THREE.Matrix4();
const _pos = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _eul = new THREE.Euler();
const _scl = new THREE.Vector3();

function place(geo, x, y, z, o = {}) {
  _eul.set(o.rx || 0, o.ry || 0, o.rz || 0);
  _quat.setFromEuler(_eul);
  _pos.set(x, y, z);
  const s = o.s || 1;
  if (Array.isArray(s)) _scl.set(s[0], s[1], s[2]);
  else _scl.set(s, s, s);
  _m4.compose(_pos, _quat, _scl);
  geo.applyMatrix4(_m4);
  return geo;
}

function tint(geo, hex) {
  const col = new THREE.Color(hex);
  const n = geo.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    arr[i * 3] = col.r;
    arr[i * 3 + 1] = col.g;
    arr[i * 3 + 2] = col.b;
  }
  geo.setAttribute("color", new THREE.BufferAttribute(arr, 3));
  return geo;
}

const TX = -0.38;
const METAL = 0xb4bdc6;
const METAL_DARK = 0x6b747d;
const UPH = 0x3f8a96; // muted teal vinyl
const UPH_DARK = 0x2f6b76;
const SHEET = 0xeef3f5;

export function addWindowBlind(B) {
  // Venetian blind. The long axis is Z, so tilting a slat leaves both ends level.
  const blindX = -2.548, blindZ = -1.6;
  boxAt(B.plastic, .075, .055, 1.56, blindX, 2.164, blindZ, 0xe0e5e7);
  for (let i = 0; i < 12; i++) {
    boxAt(B.plastic, .072, .006, 1.54, blindX, 2.095 - i * .064, blindZ, 0xf4f7f8, { rz: -.58 });
  }
  boxAt(B.plastic, .067, .024, 1.54, blindX, 1.352, blindZ, 0xd8dee2);
  for (const z of [-2.21, -.99]) {
    boxAt(B.plastic, .006, .78, .014, blindX + .032, 1.75, z, 0xe2e7ea);
  }
  cylAt(B.plastic, .007, .007, .58, 8, blindX + .036, 1.86, -2.34, 0xbcc5ca);
}

export function addBackrest(B) {
  // Distance along the backrest runs up toward the head wall (-Z).
  const tilt = .72, sin = Math.sin(tilt), cos = Math.cos(tilt);
  const hingeZ = -1.91, deckY = .534;
  const back = (along, lift) => [TX, deckY + along * sin + lift * cos, hingeZ - along * cos + lift * sin];
  rboxAt(B.vinyl, .70, .12, .98, .05, ...back(.49, -.07), UPH, {rx: tilt});
  boxAt(B.plastic, .60, .008, .98, ...back(.49, .004), SHEET, {rx: tilt});
  rboxAt(B.vinyl, .48, .105, .30, .05, ...back(.765, .068), 0xf3f6fa, {rx: tilt});
  cylAt(B.plastic, .052, .052, .58, 16, ...back(1.027, -.045), SHEET, {rz: Math.PI/2});
  cylAt(B.metal, .033, .033, .72, 12, ...back(.10, -.08), METAL_DARK, {rz: Math.PI/2});
  // Paired braces terminate just inside the underside of the raised cushion.
  const [, braceY, braceZ] = back(.75, -.136);
  const footZ = -2.84;
  const rise = braceY - .525, run = braceZ - footZ;
  for (const offset of [-.27, .27]) {
    cylAt(B.metal, .018, .018, Math.hypot(rise, run), 10,
      TX + offset, .525 + rise / 2, footZ + run / 2, METAL, { rx: Math.atan2(run, rise) });
  }
  const seatLength = -1.285 - hingeZ;
  boxAt(B.plastic, .60, .008, seatLength, TX, deckY, hingeZ + seatLength / 2, SHEET);
  boxAt(B.plastic, .60, .10, .012, TX, .485, -1.285, SHEET);
}

function boxAt(list, w, h, d, x, y, z, hex, o = {}) {
  list.push(tint(place(new THREE.BoxGeometry(w, h, d), x, y, z, o), hex));
}

function rboxAt(list, w, h, d, r, x, y, z, hex, o = {}) {
  // Rounded box from core ExtrudeGeometry (vendored three ships no
  // RoundedBoxGeometry): rounded-rect profile in XY, extruded along Z
  // with a small bevel so cushions catch a soft edge highlight.
  const rr = Math.min(r, Math.min(w, h) / 2.01);
  const x0 = -w / 2, y0 = -h / 2, x1 = w / 2, y1 = h / 2;
  const s = new THREE.Shape();
  s.moveTo(x0 + rr, y0);
  s.lineTo(x1 - rr, y0); s.absarc(x1 - rr, y0 + rr, rr, -Math.PI / 2, 0, false);
  s.lineTo(x1, y1 - rr); s.absarc(x1 - rr, y1 - rr, rr, 0, Math.PI / 2, false);
  s.lineTo(x0 + rr, y1); s.absarc(x0 + rr, y1 - rr, rr, Math.PI / 2, Math.PI, false);
  s.lineTo(x0, y0 + rr); s.absarc(x0 + rr, y0 + rr, rr, Math.PI, Math.PI * 1.5, false);
  const bevel = Math.min(0.012, d * 0.05);
  const geo = new THREE.ExtrudeGeometry(s, {
    depth: Math.max(0.01, d - 2 * bevel), bevelEnabled: true,
    bevelThickness: bevel, bevelSize: bevel * 0.9, bevelSegments: 2, curveSegments: 5,
  });
  geo.translate(0, 0, -(d / 2 - bevel));
  list.push(tint(place(geo, x, y, z, o), hex));
}

function cylAt(list, rt, rb, h, seg, x, y, z, hex, o = {}) {
  list.push(tint(place(new THREE.CylinderGeometry(rt, rb, h, seg), x, y, z, o), hex));
}

function planeAt(list, w, h, x, y, z, hex, o = {}) {
  list.push(tint(place(new THREE.PlaneGeometry(w, h), x, y, z, o), hex));
}

function torusAt(list, r, t, x, y, z, hex, o = {}, arc = Math.PI * 2) {
  list.push(tint(place(new THREE.TorusGeometry(r, t, 10, 24, arc), x, y, z, o), hex));
}

// Bake soft vertical grounding AO into a merged bucket: darker near y=0,
// plus a whisper of top-down shading so tall slabs are not flat.
function bakeGroundAO(geo, yFull = 0.7, dark = 0.55) {
  const p = geo.attributes.position;
  const c = geo.attributes.color;
  for (let i = 0; i < p.count; i++) {
    const y = p.getY(i);
    if (y < yFull) {
      const f = dark + (1 - dark) * Math.max(0, y / yFull);
      c.setXYZ(i, c.getX(i) * f, c.getY(i) * f, c.getZ(i) * f);
    }
  }
  return geo;
}

// --------------------------------------------------------------- ECG shapes

function ecgSample(p) {
  // P-QRS-T complex as summed gaussians.
  const g = (c, w, a) => {
    let d = Math.abs(p - c);
    if (d > 0.5) d = 1 - d;
    return a * Math.exp(-(d * d) / (2 * w * w));
  };
  return g(0.16, 0.028, 0.12) + g(0.30, 0.008, -0.10) + g(0.325, 0.010, 1.0) +
    g(0.35, 0.010, -0.22) + g(0.60, 0.045, 0.28);
}

function plethSample(p) {
  // Dicrotic pulse-oximeter waveform.
  const rise = Math.exp(-(((p - 0.14) / 0.09) ** 2));
  const notch = 0.35 * Math.exp(-(((p - 0.34) / 0.05) ** 2));
  return Math.max(0, rise + notch - 0.08);
}

// ================================================================== createRoom

export function createRoom(scene) {
  const disposables = [];
  const track = (obj) => {
    disposables.push(obj);
    return obj;
  };

  // ---------------------------------------------------------- lights (no shadows)
  // Hemisphere ambience + warm window key from the left + cool camera fill.
  // tuned for MeshStandardMaterial skin/cloth (glTF avatar faces).
  // Kept identical to the avatar-lit rig: avatars are owned elsewhere.
  const hemi = new THREE.HemisphereLight(0xdfeaf4, 0x97908b, 1.08);
  const key = new THREE.DirectionalLight(0xfff0dd, 2.0);
  key.position.set(-2.1, 2.5, -0.7);
  key.target.position.set(0.2, 1.0, -1.8);
  const fill = new THREE.DirectionalLight(0xd8e6f5, 0.72);
  fill.position.set(0.9, 1.9, 1.6);
  fill.target.position.set(-0.2, 1.1, -1.7);
  scene.add(hemi, key, key.target, fill, fill.target);

  // ---------------------------------------------------------- textures
  const floorTex = track(canvasTexture(floorCanvas(), { repeat: [3, 3] }));
  const grainTex = track(canvasTexture(grainCanvas(), { repeat: [2, 2] }));
  const ceilTex = track(canvasTexture(ceilingCanvas(), { repeat: [4, 4] }));
  const fabricTex = track(canvasTexture(fabricCanvas(), { repeat: [4, 1] }));
  const counterTex = track(canvasTexture(counterCanvas()));
  const splashTex = track(canvasTexture(backsplashCanvas()));
  const blobTex = track(canvasTexture(blobCanvas(), { srgb: false }));
  const glowTex = track(canvasTexture(glowCanvas(), { srgb: false }));

  // ---------------------------------------------------------- materials
  const matArch = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.0 });
  const matFloor = new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.38, metalness: 0.0 });
  // Ceiling stays bright under the avatar rig via a soft emissive lift.
  const matCeil = new THREE.MeshStandardMaterial({
    map: ceilTex, emissive: 0xffffff, emissiveMap: ceilTex,
    emissiveIntensity: 0.5, roughness: 0.95, metalness: 0.0,
  });
  const matMetal = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.3, metalness: 0.9 });
  const matVinyl = new THREE.MeshStandardMaterial({ vertexColors: true, map: grainTex, roughness: 0.58, metalness: 0.0 });
  const matSolid = new THREE.MeshStandardMaterial({ map: counterTex, roughness: 0.32, metalness: 0.05 });
  const matSplash = new THREE.MeshStandardMaterial({ map: splashTex, roughness: 0.25, metalness: 0.0 });
  const matPlastic = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.48, metalness: 0.05 });
  const matFabric = new THREE.MeshStandardMaterial({ map: fabricTex, roughness: 0.92, metalness: 0.0, side: THREE.DoubleSide });
  const matGlass = new THREE.MeshStandardMaterial({ color: 0xcfe4ef, roughness: 0.08, metalness: 0.1, transparent: true, opacity: 0.22 });
  // Unlit warm/cool emissive quads (troffers, under-cabinet strip): vertex tint.
  const matGlow = new THREE.MeshBasicMaterial({ vertexColors: true });
  const allMats = [matArch, matFloor, matCeil, matMetal, matVinyl, matSolid, matSplash, matPlastic, matFabric, matGlass, matGlow];

  // Buckets of static geometry merged into one mesh each.
  const B = { arch: [], metal: [], vinyl: [], plastic: [], fabric: [], glow: [] };

  // ---------------------------------------------------------- architecture
  const WALL = 0xeef2f3;      // warm bright clinical white
  const ACCENT = 0xdde6dc;    // soft sage accent behind the bed
  const LOWER = 0xdfe7e4;     // wainscot tone below the chair rail
  const RAIL = 0xf7fafb;      // chair-rail cap
  const TRIM = 0xf2f5f6;
  const BASE = 0x39414a;
  const DOOR = 0xc2ccd2;
  const CEIL_H = 2.75;

  // Floor slab + ceiling plane.
  const floorMesh = new THREE.Mesh(new THREE.PlaneGeometry(5.2, 5.4), matFloor);
  floorMesh.rotation.x = -Math.PI / 2;
  floorMesh.position.set(0, 0, -0.5);
  scene.add(floorMesh);
  const ceilMesh = new THREE.Mesh(new THREE.PlaneGeometry(5.2, 5.4), matCeil);
  ceilMesh.rotation.x = Math.PI / 2;
  ceilMesh.position.set(0, CEIL_H, -0.5);
  scene.add(ceilMesh);

  // Front wall (behind patient/nurse): sage accent upper + wainscot lower.
  boxAt(B.arch, 5.2, 1.80, 0.12, 0, 1.85, -3.26, ACCENT);
  boxAt(B.arch, 5.2, 0.95, 0.12, 0, 0.475, -3.26, LOWER);
  boxAt(B.arch, 5.2, 0.06, 0.15, 0, 0.98, -3.25, RAIL); // chair rail
  // Back wall (behind viewer): warm white + wainscot.
  boxAt(B.arch, 5.2, 1.80, 0.12, 0, 1.85, 2.26, WALL);
  boxAt(B.arch, 5.2, 0.95, 0.12, 0, 0.475, 2.26, LOWER);
  boxAt(B.arch, 5.2, 0.06, 0.15, 0, 0.98, 2.25, RAIL);
  // Right wall with door opening (door z in [-0.1, 0.9]).
  boxAt(B.arch, 0.12, 1.80, 3.1, 2.66, 1.85, -1.65, WALL);
  boxAt(B.arch, 0.12, 0.95, 3.1, 2.66, 0.475, -1.65, LOWER);
  boxAt(B.arch, 0.15, 0.06, 3.1, 2.65, 0.98, -1.65, RAIL);
  boxAt(B.arch, 0.12, CEIL_H, 1.3, 2.66, CEIL_H / 2, 1.55, WALL);
  boxAt(B.arch, 0.12, 0.65, 1.0, 2.66, CEIL_H - 0.325, 0.4, WALL);
  // Left wall with window opening (window z in [-2.4, -0.8], y in [1.0, 2.2]).
  boxAt(B.arch, 0.12, CEIL_H, 0.8, -2.66, CEIL_H / 2, -2.8, WALL);
  boxAt(B.arch, 0.12, CEIL_H, 1.4, -2.66, CEIL_H / 2, -0.1, WALL);
  boxAt(B.arch, 0.12, 1.0, 1.6, -2.66, 0.5, -1.6, LOWER);
  boxAt(B.arch, 0.12, 0.55, 1.6, -2.66, 2.475, -1.6, WALL);
  // Baseboards.
  boxAt(B.arch, 5.2, 0.08, 0.03, 0, 0.04, -3.19, BASE);
  boxAt(B.arch, 5.2, 0.08, 0.03, 0, 0.04, 2.19, BASE);
  boxAt(B.arch, 0.03, 0.08, 5.4, -2.59, 0.04, -0.5, BASE);
  boxAt(B.arch, 0.03, 0.08, 5.4, 2.59, 0.04, -0.5, BASE);
  // Window trim: deep sill with apron + casings + cross mullion.
  boxAt(B.arch, 0.10, 0.06, 1.72, -2.62, 2.23, -1.6, TRIM);
  boxAt(B.arch, 0.20, 0.05, 1.80, -2.58, 0.985, -1.6, 0xdbe2e6); // sill
  boxAt(B.arch, 0.16, 0.10, 1.80, -2.60, 0.92, -1.6, 0xcdd6db); // apron
  boxAt(B.arch, 0.10, 1.26, 0.08, -2.62, 1.6, -2.43, TRIM);
  boxAt(B.arch, 0.10, 1.26, 0.08, -2.62, 1.6, -0.77, TRIM);
  boxAt(B.arch, 0.08, 1.20, 0.05, -2.64, 1.6, -1.6, 0xe3e9ec); // mullion V
  boxAt(B.arch, 0.08, 0.05, 1.60, -2.64, 1.6, -1.6, 0xe3e9ec); // mullion H
  // Door slab (closed) + recessed panels + frame + kick plate + hinges.
  boxAt(B.arch, 0.08, 2.1, 1.0, 2.60, 1.05, 0.4, DOOR);
  boxAt(B.arch, 0.02, 0.78, 0.68, 2.55, 1.55, 0.4, 0xafbac1);
  boxAt(B.arch, 0.02, 0.55, 0.68, 2.55, 0.62, 0.4, 0xafbac1);
  boxAt(B.arch, 0.10, 2.14, 0.08, 2.60, 1.07, -0.14, TRIM);
  boxAt(B.arch, 0.10, 2.14, 0.08, 2.60, 1.07, 0.94, TRIM);
  boxAt(B.arch, 0.10, 0.08, 1.16, 2.60, 2.16, 0.4, TRIM);
  boxAt(B.arch, 0.02, 0.25, 0.9, 2.55, 0.16, 0.4, 0x8f9aa3);
  boxAt(B.metal, 0.03, 0.12, 0.03, 2.55, 1.5, -0.08, 0x8a9299);
  boxAt(B.metal, 0.03, 0.12, 0.03, 2.55, 0.6, -0.08, 0x8a9299);

  // ---------------------------------------------------------- window daylight
  // Bright unlit view quad just outside the opening + glass + blind slats.
  // Wider than the opening: from the bedside the far edge is seen at an angle,
  // and an opening-sized view leaves black gaps between the slats. The picture
  // keeps its scale and is mirrored past its own edges.
  const viewW = 2.6;
  const viewTex = track(canvasTexture(windowViewCanvas()));
  viewTex.wrapS = THREE.MirroredRepeatWrapping;
  viewTex.repeat.x = viewW / 1.6;
  viewTex.offset.x = (1 - viewTex.repeat.x) / 2;
  const viewMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(viewW, 1.2),
    track(new THREE.MeshBasicMaterial({ map: viewTex })),
  );
  viewMesh.rotation.y = Math.PI / 2;
  viewMesh.position.set(-2.78, 1.6, -1.6);
  scene.add(viewMesh);
  const glassMesh = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 1.2), matGlass);
  glassMesh.rotation.y = Math.PI / 2;
  glassMesh.position.set(-2.64, 1.6, -1.6);
  scene.add(glassMesh);
  addWindowBlind(B);

  // ---------------------------------------------------------- exam table
  // Seat deck ends at z=-1.28 under the thighs. Centre on the seated patient.
  // Rounded upholstery + piping + chrome rails replace the old slabs.

  // Base cabinet with recessed kick + casters + chrome step in front.
  rboxAt(B.plastic, 0.60, 0.39, 1.5, 0.03, TX, 0.275, -2.18, 0xd3d9de);
  boxAt(B.plastic, 0.56, 0.09, 1.46, TX, 0.045, -2.18, 0x4c555e);
  for (const [ox, oz] of [[-0.22, -2.40], [0.22, -2.40], [-0.22, -1.55], [0.22, -1.55]]) {
    cylAt(B.plastic, 0.045, 0.045, 0.05, 12, TX + ox, 0.05, oz, 0x2c343c);
  }
  boxAt(B.metal, 0.5, 0.035, 0.34, TX, 0.20, -0.96, METAL_DARK);
  boxAt(B.metal, 0.46, 0.03, 0.30, TX, 0.225, -0.96, METAL);
  // Seat deck: rounded cushion + piping along both long edges.
  rboxAt(B.vinyl, 0.70, 0.11, 1.8, 0.045, TX, 0.465, -2.18, UPH);
  cylAt(B.vinyl, 0.022, 0.022, 1.78, 10, TX - 0.345, 0.50, -2.18, UPH_DARK, { rx: Math.PI / 2 });
  cylAt(B.vinyl, 0.022, 0.022, 1.78, 10, TX + 0.345, 0.50, -2.18, UPH_DARK, { rx: Math.PI / 2 });
  cylAt(B.vinyl, 0.05, 0.05, 0.70, 12, TX, 0.50, -1.28, UPH_DARK, { rz: Math.PI / 2 }); // nose roll
  addBackrest(B);
  // Chrome side rails (rounded hoops), folded to mid height.
  for (const sx of [-0.375, 0.375]) {
    cylAt(B.metal, 0.018, 0.018, 1.15, 10, TX + sx, 0.66, -1.98, METAL, { rx: Math.PI / 2 });
    cylAt(B.metal, 0.018, 0.018, 1.15, 10, TX + sx, 0.52, -1.98, METAL, { rx: Math.PI / 2 });
    for (const pz of [-2.48, -1.98, -1.48]) {
      cylAt(B.metal, 0.014, 0.014, 0.16, 8, TX + sx, 0.59, pz, METAL);
    }
  }

  // ---------------------------------------------------------- monitor (diegetic)
  // Rolling vital-signs monitor LEFT of the patient, pulled forward and
  // enlarged so it stays legible from the viewer mark (0,1.6,0): screen
  // right edge sits ~25deg left of straight-ahead, found with a small
  // head turn, never cut off at +/-20deg yaw. MON sits ~14% closer to the
  // viewer along the same ray (was -1.02,-1.30) and yaws ~0.64 to face the
  // viewer; base clears the table nose (-1.28), patient feet and stool.
  const MON = { x: -0.88, z: -1.12, yaw: 0.64, screenY: 1.30 };
  // Stand: disc base + pole + basket + casters + cable.
  cylAt(B.metal, 0.26, 0.30, 0.05, 20, MON.x, 0.045, MON.z, METAL_DARK);
  cylAt(B.plastic, 0.035, 0.035, 0.03, 10, MON.x - 0.20, 0.03, MON.z + 0.14, 0x2c343c);
  cylAt(B.plastic, 0.035, 0.035, 0.03, 10, MON.x + 0.20, 0.03, MON.z + 0.14, 0x2c343c);
  cylAt(B.plastic, 0.035, 0.035, 0.03, 10, MON.x - 0.20, 0.03, MON.z - 0.14, 0x2c343c);
  cylAt(B.plastic, 0.035, 0.035, 0.03, 10, MON.x + 0.20, 0.03, MON.z - 0.14, 0x2c343c);
  cylAt(B.metal, 0.035, 0.035, 1.12, 12, MON.x, 0.62, MON.z, METAL);
  rboxAt(B.plastic, 0.30, 0.16, 0.22, 0.02, MON.x, 0.80, MON.z - 0.02, 0x4a545e);
  boxAt(B.metal, 0.05, 0.05, 0.05, MON.x, 1.03, MON.z, METAL_DARK);
  cylAt(B.plastic, 0.014, 0.014, 0.75, 8, MON.x + 0.06, 0.42, MON.z + 0.10, 0x1c2228, { rx: 0.25 }); // cable
  // Housing shell + contrast hood (top visor). No side cheeks: they would
  // clip the screen edges at oblique/stereo angles.
  rboxAt(B.plastic, 0.78, 0.54, 0.08, 0.02, MON.x, MON.screenY, MON.z - 0.04, 0x232b33, { ry: MON.yaw });
  // Visor (contrast hood): depth 0.08 centred 10 mm behind MON origin, so its
  // front (~0.032 along the face normal at yaw 0.64) stays behind the screen
  // face (0.043) with no coplanar faces.
  boxAt(B.plastic, 0.78, 0.05, 0.08, MON.x, MON.screenY + 0.29, MON.z - 0.01, 0x161c22, { ry: MON.yaw });
  // Lower bezel ledge.
  boxAt(B.plastic, 0.78, 0.035, 0.10, MON.x, MON.screenY - 0.285, MON.z - 0.02, 0x313b45, { ry: MON.yaw });

  const screenCanvas = makeCanvas(1024, 640);
  const screenCtx = screenCanvas.getContext("2d");
  const screenTex = track(new THREE.CanvasTexture(screenCanvas));
  screenTex.colorSpace = THREE.SRGBColorSpace;
  // Trilinear mipmaps + modest anisotropy: the screen is viewed at a
  // distance/angle (stereo ~1792px), so unmipped minification shimmers.
  // WebGL2 handles this NPOT canvas; keep the 1024x640 layout intact.
  screenTex.generateMipmaps = true;
  screenTex.minFilter = THREE.LinearMipmapLinearFilter;
  screenTex.magFilter = THREE.LinearFilter;
  screenTex.anisotropy = 8;
  const screenMat = track(new THREE.MeshBasicMaterial({ map: screenTex }));
  screenMat.toneMapped = false; // punch through HMD tone mapping
  const screenMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.70, 0.4375), screenMat);
  screenMesh.position.set(MON.x, MON.screenY, MON.z);
  screenMesh.rotation.y = MON.yaw;
  // Nudge the emissive face just off the housing front surface.
  screenMesh.translateZ(0.043);
  scene.add(screenMesh);

  // Status LED on the lower bezel (steady green; blinks red while listening).
  const ledMat = track(new THREE.MeshBasicMaterial({ color: 0x39ff6a }));
  ledMat.toneMapped = false;
  const ledMesh = new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.013, 0.008), ledMat);
  {
    const lx = -0.30;
    const lz = 0.062;
    const cy = Math.cos(MON.yaw);
    const sy = Math.sin(MON.yaw);
    ledMesh.position.set(
      MON.x + lx * cy + lz * sy,
      MON.screenY - 0.285,
      (MON.z - 0.04) + (-lx * sy + lz * cy),
    );
    ledMesh.rotation.y = MON.yaw;
  }
  scene.add(ledMesh);

  // ---------------------------------------------------------- furniture + props
  // Rolling stool left-forward of the table (clear of the monitor).
  // 5-star base built explicitly to keep the merge simple and exact.
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2 + 0.3;
    const mx = -1.32 + Math.cos(a) * 0.12;
    const mz = -0.52 + Math.sin(a) * 0.12;
    boxAt(B.metal, 0.26, 0.025, 0.05, mx, 0.055, mz, METAL, { ry: -a });
    cylAt(B.plastic, 0.032, 0.032, 0.03, 10, -1.32 + Math.cos(a) * 0.24, 0.032, -0.52 + Math.sin(a) * 0.24, 0x2c343c);
  }
  cylAt(B.metal, 0.05, 0.05, 0.07, 10, -1.32, 0.075, -0.52, METAL_DARK); // hub
  cylAt(B.metal, 0.03, 0.03, 0.42, 10, -1.32, 0.32, -0.52, METAL);
  cylAt(B.metal, 0.16, 0.16, 0.03, 18, -1.32, 0.50, -0.52, METAL_DARK); // seat pan
  cylAt(B.vinyl, 0.20, 0.22, 0.09, 20, -1.32, 0.56, -0.52, 0x2f6b76); // cushion
  torusAt(B.vinyl, 0.20, 0.022, -1.32, 0.585, -0.52, 0x3f8a96, { rx: Math.PI / 2 }); // seat welt

  // Mayo instrument tray to the RIGHT of the table foot (keeps the
  // monitor approach clear): C-frame + rimmed tray + supplies.
  const MAYO = { x: 0.22, z: -0.92, yaw: -0.18 };
  cylAt(B.metal, 0.20, 0.22, 0.03, 16, MAYO.x, 0.03, MAYO.z, METAL_DARK);
  cylAt(B.metal, 0.025, 0.025, 0.76, 10, MAYO.x, 0.41, MAYO.z, METAL_DARK);
  boxAt(B.metal, 0.52, 0.03, 0.36, MAYO.x, 0.80, MAYO.z, METAL, { ry: MAYO.yaw });
  boxAt(B.metal, 0.52, 0.035, 0.02, MAYO.x, 0.825, MAYO.z - 0.17, METAL, { ry: MAYO.yaw });
  boxAt(B.metal, 0.52, 0.035, 0.02, MAYO.x, 0.825, MAYO.z + 0.17, METAL, { ry: MAYO.yaw });
  boxAt(B.metal, 0.02, 0.035, 0.36, MAYO.x - 0.25, 0.825, MAYO.z, METAL, { ry: MAYO.yaw });
  boxAt(B.metal, 0.02, 0.035, 0.36, MAYO.x + 0.25, 0.825, MAYO.z, METAL, { ry: MAYO.yaw });
  boxAt(B.plastic, 0.24, 0.085, 0.13, MAYO.x - 0.06, 0.86, MAYO.z, 0x7fb3d5, { ry: MAYO.yaw }); // tissue box
  boxAt(B.plastic, 0.10, 0.02, 0.06, MAYO.x - 0.06, 0.907, MAYO.z, 0xffffff, { ry: MAYO.yaw }); // tissue slot
  rboxAt(B.plastic, 0.16, 0.05, 0.11, 0.02, MAYO.x + 0.14, 0.845, MAYO.z + 0.05, 0xe8edf0, { ry: MAYO.yaw }); // kidney tray
  cylAt(B.plastic, 0.028, 0.028, 0.10, 10, MAYO.x + 0.02, 0.87, MAYO.z - 0.08, 0xf0f3f5, { ry: MAYO.yaw });
  cylAt(B.plastic, 0.028, 0.028, 0.09, 10, MAYO.x + 0.08, 0.865, MAYO.z - 0.09, 0x3a6ea5);

  // Counter + sink + gooseneck faucet along the front-right wall.
  boxAt(B.plastic, 1.4, 0.84, 0.60, 1.80, 0.42, -2.85, 0xc6cdd3);
  boxAt(B.plastic, 0.62, 0.60, 0.02, 1.50, 0.45, -2.545, 0xaeb8c0);
  boxAt(B.plastic, 0.62, 0.60, 0.02, 2.14, 0.45, -2.545, 0xaeb8c0);
  boxAt(B.plastic, 0.56, 0.06, 0.50, 1.80, 0.03, -2.85, 0x4c555e);
  const counterMesh = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.045, 0.68), matSolid);
  counterMesh.position.set(1.80, 0.90, -2.85);
  scene.add(counterMesh);
  const splashMesh = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.62, 0.03), matSplash);
  // 10 mm proud of the wall face (-3.20): back face never coplanar, no z-fight.
  splashMesh.position.set(1.80, 1.30, -3.175);
  scene.add(splashMesh);
  boxAt(B.arch, 1.5, 0.05, 0.05, 1.80, 1.63, -3.17, 0xd7dde2); // backsplash cap
  boxAt(B.metal, 0.46, 0.03, 0.36, 1.80, 0.925, -2.85, 0x9aa2a9); // sink rim
  boxAt(B.metal, 0.40, 0.10, 0.30, 1.80, 0.885, -2.85, 0x59616a); // basin
  // Gooseneck faucet: riser + arch + spout.
  cylAt(B.metal, 0.022, 0.022, 0.24, 10, 1.80, 1.04, -3.06, METAL);
  torusAt(B.metal, 0.075, 0.018, 1.80, 1.16, -2.99, METAL, { ry: Math.PI / 2 }, Math.PI / 2);
  cylAt(B.metal, 0.016, 0.016, 0.10, 10, 1.80, 1.12, -2.915, METAL);
  boxAt(B.metal, 0.10, 0.025, 0.05, 1.80, 0.935, -3.06, METAL); // faucet base
  boxAt(B.metal, 0.05, 0.03, 0.10, 1.68, 0.935, -3.02, METAL); // lever
  // Counter dressing: soap, paper towels, cup dispenser.
  cylAt(B.plastic, 0.045, 0.045, 0.16, 12, 2.32, 1.005, -2.80, 0xeef3f6);
  boxAt(B.plastic, 0.03, 0.06, 0.03, 2.32, 1.11, -2.80, 0x3a6ea5); // pump
  boxAt(B.plastic, 0.34, 0.24, 0.14, 1.10, 1.045, -3.05, 0xe8eef2); // towel dispenser
  boxAt(B.plastic, 0.20, 0.03, 0.02, 1.10, 0.99, -2.975, 0x2c343c); // slot
  cylAt(B.plastic, 0.05, 0.05, 0.22, 12, 2.05, 1.035, -2.95, 0xdfe7ec); // cups
  // Upper cabinet with two door fronts + knobs.
  rboxAt(B.plastic, 1.1, 0.65, 0.30, 0.02, 1.95, 2.02, -3.00, 0xd6dce0);
  boxAt(B.plastic, 0.50, 0.57, 0.02, 1.69, 2.02, -2.845, 0xe4e9ec);
  boxAt(B.plastic, 0.50, 0.57, 0.02, 2.23, 2.02, -2.845, 0xe4e9ec);
  cylAt(B.metal, 0.012, 0.012, 0.09, 8, 1.90, 2.02, -2.83, METAL_DARK, { rx: Math.PI / 2 });
  cylAt(B.metal, 0.012, 0.012, 0.09, 8, 2.02, 2.02, -2.83, METAL_DARK, { rx: Math.PI / 2 });
  // Sharps container + glove dispenser on the backsplash wall.
  rboxAt(B.plastic, 0.26, 0.30, 0.12, 0.02, 1.18, 1.30, -3.10, 0xc03a2c);
  boxAt(B.plastic, 0.26, 0.05, 0.125, 1.18, 1.46, -3.10, 0x8e241b);
  boxAt(B.plastic, 0.28, 0.02, 0.10, 0.45, 1.62, -3.17, 0xe8d9a0); // glove box
  boxAt(B.plastic, 0.28, 0.14, 0.11, 0.45, 1.55, -3.18, 0xe8d9a0);
  boxAt(B.plastic, 0.20, 0.025, 0.02, 0.45, 1.53, -3.12, 0x2c343c);
  // Waste bin with pedal + liner rim.
  cylAt(B.plastic, 0.16, 0.13, 0.40, 16, 2.32, 0.20, -2.25, 0x767e86);
  torusAt(B.plastic, 0.155, 0.018, 2.32, 0.40, -2.25, 0x3a4148, { rx: Math.PI / 2 });
  cylAt(B.plastic, 0.165, 0.165, 0.06, 16, 2.32, 0.43, -2.25, 0xa33b2e);
  boxAt(B.plastic, 0.08, 0.03, 0.05, 2.32, 0.045, -2.06, 0x3a4148); // pedal

  // Privacy curtain: ceiling rail + end caps + hooks + gathered panel.
  // Leave space behind the reclined head section and clear the deck below.
  const curtainZ = -2.97;
  const curtainTop = 2.35, curtainBottom = 0.61;
  const curtainHeight = curtainTop - curtainBottom;
  cylAt(B.metal, 0.02, 0.02, 1.9, 10, -0.05, 2.42, curtainZ, METAL, { rz: Math.PI / 2 });
  cylAt(B.plastic, 0.035, 0.035, 0.05, 10, -1.00, 2.42, curtainZ, 0x3a4148, { rz: Math.PI / 2 });
  cylAt(B.plastic, 0.035, 0.035, 0.05, 10, 0.90, 2.42, curtainZ, 0x3a4148, { rz: Math.PI / 2 });
  for (let i = 0; i < 9; i++) {
    cylAt(B.metal, 0.008, 0.008, 0.06, 6, -0.85 + i * 0.20, 2.38, curtainZ, METAL_DARK);
  }
  const curtainGeo = tint(place(new THREE.PlaneGeometry(1.55, curtainHeight, 48, 1), -0.05, (curtainTop + curtainBottom) / 2, curtainZ), 0xffffff);
  {
    const p = curtainGeo.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const u = p.getX(i) / 1.55 + 0.5;
      // Deep gathered folds + slight bottom flare, hem weighted straight.
      const v = (p.getY(i) - curtainBottom) / curtainHeight; // 0 bottom .. 1 top
      const flare = 1.0 + (1 - v) * 0.25;
      p.setZ(i, p.getZ(i) + Math.sin(u * Math.PI * 9) * 0.10 * flare);
    }
    curtainGeo.computeVertexNormals();
  }
  B.fabric.push(curtainGeo);
  boxAt(B.fabric, 1.55, 0.05, 0.06, -0.05, curtainBottom - 0.025, curtainZ, 0x8fa89c); // weighted hem

  // Wall clock + cardiac poster + whiteboard + hygiene card + door sign.
  const clockTex = track(canvasTexture(clockCanvas()));
  const clockMesh = new THREE.Mesh(
    new THREE.CircleGeometry(0.14, 28),
    track(new THREE.MeshStandardMaterial({ map: clockTex, roughness: 0.5 })),
  );
  clockMesh.position.set(1.05, 2.14, -3.19);
  scene.add(clockMesh);
  boxAt(B.plastic, 0.30, 0.03, 0.03, 1.05, 2.29, -3.20, 0x3a4148); // clock mount
  const posterTex = track(canvasTexture(posterCanvas()));
  const posterMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(0.56, 0.713),
    track(new THREE.MeshStandardMaterial({ map: posterTex, roughness: 0.85 })),
  );
  posterMesh.position.set(-1.55, 1.66, -3.19);
  scene.add(posterMesh);
  boxAt(B.arch, 0.62, 0.773, 0.02, -1.55, 1.66, -3.205, 0x4c5860);
  const boardTex = track(canvasTexture(whiteboardCanvas()));
  const boardMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(0.62, 0.465),
    track(new THREE.MeshStandardMaterial({ map: boardTex, roughness: 0.35 })),
  );
  boardMesh.position.set(-2.21, 1.60, -3.19);
  scene.add(boardMesh);
  boxAt(B.arch, 0.68, 0.525, 0.02, -2.21, 1.60, -3.205, 0x8a97a0);
  boxAt(B.arch, 0.50, 0.03, 0.06, -2.21, 1.34, -3.16, 0xb9c4ca); // marker tray
  boxAt(B.plastic, 0.10, 0.015, 0.015, -2.31, 1.36, -3.16, 0x2b3a44);
  boxAt(B.plastic, 0.10, 0.015, 0.015, -2.17, 1.36, -3.16, 0xb3402e);
  rboxAt(B.plastic, 0.09, 0.03, 0.05, 0.01, -2.05, 1.365, -3.16, 0x3a3f45); // eraser
  const hygTex = track(canvasTexture(hygieneCanvas()));
  const hygMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(0.30, 0.394),
    track(new THREE.MeshStandardMaterial({ map: hygTex, roughness: 0.85 })),
  );
  hygMesh.position.set(1.16, 1.32, -3.165);
  scene.add(hygMesh);
  boxAt(B.arch, 0.34, 0.434, 0.015, 1.16, 1.32, -3.175, 0x4c5860);
  const signTex = track(canvasTexture(doorSignCanvas()));
  const signMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(0.30, 0.15),
    track(new THREE.MeshStandardMaterial({ map: signTex, roughness: 0.5 })),
  );
  signMesh.rotation.y = -Math.PI / 2;
  // Sits ~15 mm proud of the door-slab inner face (2.56); was buried at 2.585.
  signMesh.position.set(2.545, 1.66, 0.4);
  scene.add(signMesh);
  // Visit-steps card on the right wall (fills the blank side expanse;
  // faces into the room, clearest on a right head-turn).
  const stepsTex = track(canvasTexture(stepsCanvas()));
  const stepsMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(0.52, 0.65),
    track(new THREE.MeshStandardMaterial({ map: stepsTex, roughness: 0.85 })),
  );
  stepsMesh.rotation.y = -Math.PI / 2;
  stepsMesh.position.set(2.585, 1.62, -1.6);
  scene.add(stepsMesh);
  boxAt(B.arch, 0.02, 0.71, 0.58, 2.60, 1.62, -1.6, 0x4c5860);
  // Door lever handle.
  boxAt(B.metal, 0.03, 0.03, 0.05, 2.53, 1.02, 0.05, 0x3c434b);
  boxAt(B.metal, 0.03, 0.025, 0.16, 2.53, 1.02, 0.14, 0x9aa2a9);

  // Ceiling troffers + under-cabinet strip (one unlit merged draw).
  // Emissive diffusers sit just BELOW the frame boxes (frames are dark
  // underneath: key light never reaches their undersides).
  const panelGeoA = place(new THREE.PlaneGeometry(1.2, 0.6), -0.5, 2.7045, -1.6, { rx: Math.PI / 2 });
  const panelGeoB = place(new THREE.PlaneGeometry(1.2, 0.6), 1.2, 2.7045, 0.0, { rx: Math.PI / 2 });
  B.glow.push(tint(panelGeoA, 0xf6faff), tint(panelGeoB, 0xf6faff));
  const stripGeo = place(new THREE.PlaneGeometry(1.0, 0.10), 1.95, 1.688, -2.86, { rx: -Math.PI / 2 });
  B.glow.push(tint(stripGeo, 0xffe3b0)); // warm under-cabinet strip
  boxAt(B.arch, 1.28, 0.045, 0.68, -0.5, 2.73, -1.6, 0xaeb8bf);
  boxAt(B.arch, 1.28, 0.045, 0.68, 1.2, 2.73, 0.0, 0xaeb8bf);
  boxAt(B.plastic, 1.02, 0.03, 0.12, 1.95, 1.70, -2.86, 0x8a9299); // strip housing

  // ---------------------------------------------------------- merged statics
  const merged = [];
  const addMerged = (list, mat, { ao = false } = {}) => {
    if (list.length === 0) return;
    // ExtrudeGeometry (rounded cushions) is non-indexed while Box/Cylinder/
    // Plane/Torus are indexed — normalize so the merge never fails.
    const flat = list.map((g) => (g.index ? g.toNonIndexed() : g));
    const geo = mergeGeometries(flat, false);
    if (ao) bakeGroundAO(geo);
    const mesh = new THREE.Mesh(geo, mat);
    scene.add(mesh);
    merged.push(mesh);
    return mesh;
  };
  addMerged(B.arch, matArch, { ao: true });
  addMerged(B.metal, matMetal);
  addMerged(B.vinyl, matVinyl);
  addMerged(B.plastic, matPlastic);
  addMerged(B.fabric, matFabric);
  addMerged(B.glow, matGlow);

  // ---------------------------------------------------------- baked contact + cast shadows
  // Soft radial blobs under the table, stool, tray, monitor, cabinet, bin
  // and at the patient/nurse floor marks, plus a long daylight cast thrown
  // to the +X side of the bed (window is on -X). One transparent draw.
  const blobGeos = [];
  const blob = (x, z, sx, sz, y = 0.004, opacity = 1) => {
    const g = new THREE.PlaneGeometry(1, 1);
    const col = new THREE.Color(1, 1, 1).multiplyScalar(opacity);
    const n = g.attributes.position.count;
    const arr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      arr[i * 3] = col.r;
      arr[i * 3 + 1] = col.g;
      arr[i * 3 + 2] = col.b;
    }
    g.setAttribute("color", new THREE.BufferAttribute(arr, 3));
    place(g, x, y, z, { rx: -Math.PI / 2, s: [sx, sz, 1] });
    blobGeos.push(g);
  };
  blob(TX, -1.70, 1.20, 2.20); // exam table footprint
  blob(TX + 0.55, -1.60, 0.90, 1.60, 0.0035, 0.55); // daylight cast to +X
  blob(-0.38, -1.05, 0.55, 0.55, 0.005, 0.9); // patient feet zone
  blob(0.68, -1.85, 0.55, 0.55, 0.005, 0.9); // nurse feet
  blob(MON.x, MON.z, 0.80, 0.80); // monitor stand
  blob(-1.32, -0.52, 0.60, 0.60); // stool
  blob(MAYO.x, MAYO.z, 0.60, 0.50); // mayo tray
  blob(1.80, -2.80, 1.75, 1.00); // counter
  blob(2.32, -2.25, 0.48, 0.48); // waste bin
  const matBlob = track(new THREE.MeshBasicMaterial({
    map: blobTex,
    vertexColors: true,
    transparent: true,
    depthWrite: false,
  }));
  const blobMesh = new THREE.Mesh(track(mergeGeometries(blobGeos, false)), matBlob);
  blobMesh.renderOrder = 2;
  scene.add(blobMesh);

  // Warm daylight pool on the floor beneath the window + soft counter glow.
  const glowMesh = new THREE.Mesh(
    track(new THREE.PlaneGeometry(1.9, 2.5)),
    track(new THREE.MeshBasicMaterial({
      map: glowTex, transparent: true, opacity: 0.34, depthWrite: false,
    })),
  );
  glowMesh.rotation.x = -Math.PI / 2;
  glowMesh.rotation.z = 0.25;
  glowMesh.position.set(-1.55, 0.003, -1.35);
  glowMesh.renderOrder = 1;
  scene.add(glowMesh);
  const counterGlow = new THREE.Mesh(
    track(new THREE.PlaneGeometry(1.3, 0.5)),
    track(new THREE.MeshBasicMaterial({
      map: glowTex, transparent: true, opacity: 0.22, depthWrite: false,
      color: 0xffe9c4,
    })),
  );
  counterGlow.position.set(1.95, 0.925, -2.85);
  counterGlow.rotation.x = -Math.PI / 2;
  counterGlow.renderOrder = 1;
  scene.add(counterGlow);

  // Fake daylight shafts from the window (static, ultra-subtle, no per-frame cost).
  const shaftMat = track(new THREE.MeshBasicMaterial({
    color: 0xfff4dd, transparent: true, opacity: 0.05,
    depthWrite: false, side: THREE.DoubleSide,
  }));
  const shaftA = new THREE.PlaneGeometry(1.5, 2.6);
  place(shaftA, -1.85, 1.45, -1.35, { ry: Math.PI / 2, rz: 0.5 });
  const shaftB = new THREE.PlaneGeometry(1.1, 2.6);
  place(shaftB, -1.80, 1.35, -1.85, { ry: Math.PI / 2, rz: 0.5 });
  const shaftMesh = new THREE.Mesh(track(mergeGeometries([shaftA, shaftB], false)), shaftMat);
  shaftMesh.renderOrder = 3;
  scene.add(shaftMesh);

  // Warm bounce wash on the accent wall behind the bed (daylight feel).
  const washMesh = new THREE.Mesh(
    track(new THREE.PlaneGeometry(2.6, 1.4)),
    track(new THREE.MeshBasicMaterial({
      map: glowTex, transparent: true, opacity: 0.14, depthWrite: false,
      color: 0xfff0d8,
    })),
  );
  washMesh.position.set(-1.0, 1.55, -3.18);
  washMesh.renderOrder = 1;
  scene.add(washMesh);

  // ---------------------------------------------------------- monitor drawing
  const S = screenCtx;
  const W = 1024;
  const H = 640;

  function pill(x, y, w, h, fill, text, fg = "#ffffff", font = "700 32px system-ui, sans-serif") {
    S.fillStyle = fill;
    S.beginPath();
    if (typeof S.roundRect === "function") S.roundRect(x, y, w, h, 12);
    else S.rect(x, y, w, h);
    S.fill();
    S.fillStyle = fg;
    S.font = font;
    S.textAlign = "center";
    S.textBaseline = "middle";
    // Never overflow the pill: truncate long dynamic labels (e.g. voice).
    let label = String(text ?? "");
    S.font = font;
    if (S.measureText(label).width > w - 28) label = fitLine(label, w - 28, font);
    S.fillText(label, x + w / 2, y + h / 2 + 1);
    S.textAlign = "left";
  }

  // Single-line fit that never splits a word: keep whole words and add the
  // ellipsis only at a word boundary. A lone over-wide token (vitals value,
  // URL) falls back to a measured hard truncate with ellipsis.
  function fitLine(text, maxWidth, font) {
    S.font = font;
    const t = String(text ?? "");
    if (S.measureText(t).width <= maxWidth) return t;
    const words = t.split(/\s+/).filter(Boolean);
    if (words.length > 1) {
      let out = "";
      for (const w of words) {
        const cand = out ? `${out} ${w}` : w;
        if (S.measureText(`${cand}…`).width > maxWidth) break;
        out = cand;
      }
      if (out) return `${out}…`;
    }
    let out = t;
    while (out.length && S.measureText(`${out}…`).width > maxWidth) {
      out = out.slice(0, out.length - 1);
    }
    return `${out}…`;
  }

  // Greedy word-wrap measured with the canvas: words are never split across
  // lines. Over-wide single tokens are hard-truncated with an ellipsis so
  // vitals/values can never overflow their box. Overflow past maxLines is
  // trimmed at a word boundary with an ellipsis on the last line.
  function wrapLines(text, maxWidth, font, maxLines = 2) {
    S.font = font;
    const words = String(text ?? "").split(/\s+/).filter(Boolean);
    if (words.length === 0) return [""];
    const lines = [];
    let cur = "";
    for (const w of words) {
      let tok = w;
      if (S.measureText(tok).width > maxWidth) {
        let s = tok;
        while (s.length && S.measureText(`${s}…`).width > maxWidth) {
          s = s.slice(0, s.length - 1);
        }
        tok = `${s}…`;
      }
      const cand = cur ? `${cur} ${tok}` : tok;
      if (S.measureText(cand).width <= maxWidth) {
        cur = cand;
      } else {
        if (cur) lines.push(cur);
        cur = tok;
      }
    }
    if (cur) lines.push(cur);
    if (lines.length <= maxLines) return lines;
    const kept = lines.slice(0, maxLines);
    let last = kept[maxLines - 1];
    while (last && S.measureText(`${last}…`).width > maxWidth) {
      const sp = last.lastIndexOf(" ");
      if (sp <= 0) {
        last = last.slice(0, -1);
        continue;
      }
      last = last.slice(0, sp);
    }
    kept[maxLines - 1] = `${last}…`;
    return kept;
  }

  // Concise clinical role: live speaker/processing first, then gaze, else team.
  // Stale activeActor never outranks live signals; used only when actorState
  // itself is live (names the live actor), never as a stale fallback.
  // Used for the status pill and dialogue prefixes (no engineering labels).
  function roleLabel(state, gazeLabel, speaker) {
    const s = String(speaker || "").toLowerCase();
    if (s === "nurse") return "NURSE";
    if (s === "patient") return "PATIENT";
    // Live processing/speaking beats any stale fallback.
    const ns = String(state?.nurseState ?? "").toLowerCase();
    const ps = String(state?.patientState ?? "").toLowerCase();
    if (ns === "speaking" || ns === "thinking") return "NURSE";
    if (ps === "speaking" || ps === "thinking") return "PATIENT";
    const as = String(state?.actorState ?? "").toLowerCase();
    if (as === "speaking" || as === "thinking") {
      const a = String(state?.activeActor ?? "").toLowerCase();
      if (a === "nurse") return "NURSE";
      if (a === "patient") return "PATIENT";
    }
    const g = String(gazeLabel || "").toLowerCase();
    if (g === "nurse") return "NURSE";
    if (g === "patient") return "PATIENT";
    return "TEAM";
  }

  // Concise care activity for the bedside display (clinical, not debug).
  function careActivity({ listening, processing, speaker, speaking }) {
    if (listening) return "LISTENING";
    if (speaker || speaking) return "SPEAKING";
    if (processing) return "PREPARING";
    return "READY";
  }

  // Monitor state: an ECG request is shown as requested only, never ready.
  // Requested outranks vitals gating so partial charting still shows it.
  function monitorStatus(chart, ecgRequested) {
    if (ecgRequested) return "ECG REQUESTED";
    const c = String(chart || "");
    if (!c) return "AWAITING VITALS";
    if (!c.includes("HR ")) return "AWAITING PULSE";
    return "MONITORING";
  }

  function traceStrip(x0, y0, w, h, fn, beats, color, headPhase, label) {
    S.fillStyle = "#04090e";
    S.fillRect(x0, y0, w, h);
    // Coarse grid only (was 44/34 px): fine grids shimmer once minified.
    S.strokeStyle = "rgba(70,100,120,0.32)";
    S.lineWidth = 2;
    for (let gx = x0; gx <= x0 + w; gx += 86) {
      S.beginPath(); S.moveTo(gx, y0); S.lineTo(gx, y0 + h); S.stroke();
    }
    for (let gy = y0; gy <= y0 + h; gy += 68) {
      S.beginPath(); S.moveTo(x0, gy); S.lineTo(x0 + w, gy); S.stroke();
    }
    S.strokeStyle = color;
    S.lineWidth = 7;
    S.lineJoin = "round";
    S.beginPath();
    const mid = y0 + h * 0.55;
    const amp = h * 0.34;
    for (let px = 0; px <= w; px += 4) {
      const frac = px / w;
      let ph = (frac * beats + headPhase) % 1;
      if (ph < 0) ph += 1;
      const v = fn(ph);
      const py = mid - v * amp;
      if (px === 0) S.moveTo(x0 + px, py);
      else S.lineTo(x0 + px, py);
    }
    S.stroke();
    // Sweep gap ahead of the write head.
    const headX = x0 + ((headPhase % 1) + 1) % 1 * w;
    S.fillStyle = "#04090e";
    S.fillRect(headX, y0, 70, h);
    S.fillStyle = color;
    S.beginPath();
    S.arc(headX, mid - fn(headPhase) * amp, 6, 0, Math.PI * 2);
    S.fill();
    S.fillStyle = "rgba(170,210,230,0.95)";
    S.font = "700 32px system-ui, sans-serif";
    S.textAlign = "left";
    S.textBaseline = "alphabetic";
    S.fillText(label, x0 + 12, y0 + 40);
  }

  function normGaze(g) {
    const v = String(g ?? "").toLowerCase();
    if (v === "patient" || v === "nurse") return v;
    return "";
  }

  function speakerOf(state) {
    if (!state) return "";
    if (state.patientState === "speaking") return "patient";
    if (state.nurseState === "speaking") return "nurse";
    if (state.actorState === "speaking") {
      return state.activeActor === "nurse" ? "nurse" : "patient";
    }
    return "";
  }

  function isThinking(state) {
    if (!state) return false;
    return state.actorState === "thinking" ||
      state.patientState === "thinking" ||
      state.nurseState === "thinking";
  }

  function sourceOf(state) {
    const raw = String(
      state?.replySource ?? state?.voiceReplySource ?? state?.lastReplySource ?? "",
    ).toLowerCase();
    if (raw.includes("replay") || raw.includes("repeat")) return "replay";
    if (raw.includes("script")) return "scripted";
    if (raw === "llm" || raw.includes("local") || raw.includes("llama") || raw.includes("mlx")) {
      return "local-llm";
    }
    return "";
  }

  function prettyRole(raw) {
    const v = String(raw ?? "").toLowerCase();
    if (v === "nurse") return "Nurse";
    if (v === "patient") return "Patient";
    return "";
  }

  // Latest dialogue as one clinical string ("Nurse: …" / "Patient: …").
  // Only nurse/patient speech reaches the glass; raw prompts, interim
  // transcripts and engine tags stay off screen. Bracket tags are stripped.
  function cleanDialogueText(text) {
    const pieces = String(text ?? "").split("]");
    const last = pieces.pop();
    const untagged = pieces.map((piece) => {
      const tag = piece.indexOf("[");
      return tag < 0 ? `${piece}]` : `${piece.slice(0, tag)} `;
    });
    const t = (untagged.join("") + last).replace(/\s+/g, " ")
      .replace(/\bE C G\b/g, "ECG").trim(); // spelled out for the voice only
    if (!t) return "";
    const low = t.toLowerCase();
    const looksEngine = /(transcrib|hearing you|prep voice|responding|processing|listening|captur|synthes|voice engine|reply source|raw prompt|\bstt\b|\btts\b)/.test(low);
    if (looksEngine && !/^(nurse|patient)\s*:/i.test(t)) return "";
    return t;
  }

  function lastLine(state) {
    const activeRaw = state?.activeLine ? cleanDialogueText(state.activeLine) : "";
    if (activeRaw) {
      const m = /^(nurse|patient) ?: ?(.*)$/i.exec(activeRaw);
      if (m) {
        const body = cleanDialogueText(m[2]);
        if (!body) return "";
        return `${m[1].toLowerCase() === "nurse" ? "Nurse" : "Patient"}: ${body}`;
      }
      return activeRaw;
    }
    const tr = state?.transcript;
    if (Array.isArray(tr)) {
      for (let i = tr.length - 1; i >= 0; i--) {
        const roleRaw = String(tr[i]?.role ?? "").toLowerCase();
        if (roleRaw !== "nurse" && roleRaw !== "patient") continue;
        const body = cleanDialogueText(tr[i]?.text);
        if (!body) continue;
        return `${roleRaw === "nurse" ? "Nurse" : "Patient"}: ${body}`;
      }
    }
    return "";
  }

  // Footer dialogue fitted to two full-width lines: start at 40px, shrink
  // to 36px then 34px only as needed so a ~100-char nurse vitals line fits.
  function footerLines(text) {
    const clean = String(text ?? "");
    const sizes = [40, 36, 34];
    for (const size of sizes) {
      const font = `600 ${size}px system-ui, sans-serif`;
      const raw = wrapLines(clean, W - 48, font, 99);
      if (raw.length <= 2) return { lines: raw.slice(0, 2), font };
    }
    const font = "600 34px system-ui, sans-serif";
    return { lines: wrapLines(clean, W - 48, font, 2), font };
  }

  let cachedText, cachedFooter;
  function drawMonitor(time, state, gaze, speaking) {
    const phase = String(state?.examPhase ?? "intro");
    const chart = state?.chartVitals || "";
    const hr = chart.includes("HR "), spo2 = chart.includes("SpO2 ");
    const bp = chart.includes("BP "), temp = chart.includes("T ");
    const speaker = speakerOf(state);
    const thinking = isThinking(state);
    const voiceStage = String(state?.voiceStage ?? state?.voice_state ?? "").toLowerCase();
    const listening = voiceStage.includes("listen") || voiceStage.includes("captur");
    const processing = thinking || voiceStage.includes("think") ||
      voiceStage.includes("process") || voiceStage.includes("transcrib") ||
      voiceStage.includes("synthes");
    const gazeLabel = normGaze(gaze) || normGaze(state?.gazeActor);

    // Backdrop + frame.
    S.fillStyle = "#0a141f";
    S.fillRect(0, 0, W, H);
    S.fillStyle = "#123c5c";
    S.fillRect(0, 0, W, 72);
    S.fillStyle = "#eaf6ff";
    S.font = "700 32px system-ui, sans-serif";
    S.textAlign = "left";
    S.textBaseline = "middle";
    S.fillText("EXAM 2 · CARDIAC MONITOR", 24, 38);
    pill(W - 224, 14, 200, 44, "#b45309", phase.toUpperCase(), "#ffffff", "700 28px system-ui, sans-serif");

    // Upper plot: live trace once a pulse is reported; otherwise a large
    // readable placeholder (no trace, no clinical data before disclosure).
    // Partial disclosure says "Awaiting pulse" so it never mislabels vitals
    // already on screen as still pending.
    const PLOT = { x: 24, y: 88, w: 676, h: 172 };
    if (hr) {
      traceStrip(PLOT.x, PLOT.y, PLOT.w, PLOT.h, ecgSample, 3, "#39ff6a",
        (time / HR_BEAT_SEC) % 1, state?.ecgRequested ? "II · ECG requested" : "II");
    } else {
      S.fillStyle = "#04090e";
      S.fillRect(PLOT.x, PLOT.y, PLOT.w, PLOT.h);
      S.textAlign = "center";
      S.textBaseline = "middle";
      const awaiting = chart ? "Awaiting pulse" : "Awaiting vitals";
      S.fillStyle = "#eaf6ff";
      S.font = "700 56px system-ui, sans-serif";
      S.fillText(
        fitLine(awaiting, PLOT.w - 48, "700 56px system-ui, sans-serif"),
        PLOT.x + PLOT.w / 2,
        PLOT.y + 62,
      );
      const urge = state?.ecgRequested ? "ECG requested — ask the nurse" : "Ask the nurse";
      S.fillStyle = "#fde68a";
      S.font = "600 40px system-ui, sans-serif";
      S.fillText(
        fitLine(urge, PLOT.w - 48, "600 40px system-ui, sans-serif"),
        PLOT.x + PLOT.w / 2,
        PLOT.y + 124,
      );
      S.textAlign = "left";
      S.textBaseline = "alphabetic";
    }

    // HR readout (gated).
    S.fillStyle = "#04120a";
    S.fillRect(716, 88, 284, 172);
    S.fillStyle = "#39ff6a";
    S.font = "700 38px system-ui, sans-serif";
    S.fillText("HR  bpm", 736, 126);
    S.font = "700 108px system-ui, sans-serif";
    S.textAlign = "right";
    S.fillStyle = hr ? "#39ff6a" : "#1f4d33";
    S.fillText(
      fitLine(hr ? String(CASE_VITALS.hr) : "--", 244, "700 108px system-ui, sans-serif"),
      980,
      238,
    );
    S.textAlign = "left";

    // Second row: SpO2 (mini pleth) / NIBP / TEMP.
    const rowY = 272;
    const rowH = 148;
    // SpO2
    S.fillStyle = "#04121a";
    S.fillRect(24, rowY, 320, rowH);
    S.fillStyle = "#38bdf8";
    S.font = "700 38px system-ui, sans-serif";
    S.fillText("SpO2  %", 44, rowY + 38);
    S.font = "700 88px system-ui, sans-serif";
    S.fillStyle = spo2 ? "#38bdf8" : "#1e4a5f";
    S.fillText(
      fitLine(spo2 ? String(CASE_VITALS.spo2) : "--", 260, "700 88px system-ui, sans-serif"),
      44,
      rowY + 124,
    );
    S.strokeStyle = spo2 ? "#38bdf8" : "#1e4a5f";
    S.lineWidth = 5;
    S.beginPath();
    if (spo2) {
      for (let px = 200; px <= 300; px += 3) {
        const ph = (((px - 200) / 100) * 1.5 + time / (HR_BEAT_SEC * 2)) % 1;
        const py = rowY + 120 - plethSample(ph) * 62;
        if (px === 200) S.moveTo(px, py);
        else S.lineTo(px, py);
      }
    }
    S.stroke();
    // NIBP
    S.fillStyle = "#140a0a";
    S.fillRect(360, rowY, 320, rowH);
    S.fillStyle = "#f87171";
    S.font = "700 38px system-ui, sans-serif";
    S.fillText("NIBP  mmHg", 380, rowY + 38);
    S.font = "700 72px system-ui, sans-serif";
    S.fillStyle = bp ? "#fca5a5" : "#5f2b2b";
    S.fillText(
      fitLine(
        bp ? `${CASE_VITALS.sys}/${CASE_VITALS.dia}` : "--/--",
        284,
        "700 72px system-ui, sans-serif",
      ),
      380,
      rowY + 108,
    );
    // TEMP
    S.fillStyle = "#141106";
    S.fillRect(696, rowY, 304, rowH);
    S.fillStyle = "#fbbf24";
    S.font = "700 38px system-ui, sans-serif";
    S.fillText("TEMP  °C", 716, rowY + 38);
    S.font = "700 72px system-ui, sans-serif";
    S.fillStyle = temp ? "#fde68a" : "#5f4c1e";
    S.fillText(
      fitLine(
        temp ? CASE_VITALS.tempC.toFixed(1) : "--.-",
        268,
        "700 72px system-ui, sans-serif",
      ),
      716,
      rowY + 108,
    );

    // Status row: concise clinical role + care activity + monitor state.
    // No engineering labels (gaze/source/engine). Reply-source tracking is
    // preserved in sourceOf()/sigOf() for refresh logic, never displayed.
    const stY = 452;
    const role = roleLabel(state, gazeLabel, speaker || String(state?.voiceActor ?? ""));
    const roleFill =
      role === "PATIENT" ? "#0284c7" : role === "NURSE" ? "#047857" : "#334155";
    pill(24, stY, 300, 52, roleFill, role);
    const activity = careActivity({ listening, processing, speaker, speaking });
    let activityFill = "#334155";
    if (activity === "LISTENING") {
      activityFill = "#475569";
    } else if (activity === "SPEAKING") {
      activityFill = "#1d4ed8";
    } else if (activity === "PREPARING") {
      activityFill = "#92610e";
    }
    pill(340, stY, 372, 52, activityFill, activity);
    const bedside = monitorStatus(chart, Boolean(state?.ecgRequested));
    const bedsideFill =
      bedside === "MONITORING" ? "#047857" : bedside === "ECG REQUESTED" ? "#155e75" : "#334155";
    pill(728, stY, 272, 52, bedsideFill, bedside);

    // Footer: two high-contrast dialogue lines, word-wrapped on spaces so
    // words are never clipped mid-word. Shrinks 40px to 36/34px only as
    // needed so a full ~100-char nurse vitals line still fits in two lines.
    S.fillStyle = "#0d2a40";
    S.fillRect(0, 524, W, H - 524);
    S.textAlign = "left";
    S.textBaseline = "middle";
    const text = lastLine(state) || "No dialogue yet.";
    if (text !== cachedText) {
      cachedFooter = footerLines(text);
      cachedText = text;
    }
    const footer = cachedFooter;
    S.font = footer.font;
    S.fillStyle = "#ffffff";
    const dialogue = footer.lines;
    S.fillText(dialogue[0] ?? "", 24, 558);
    if (dialogue.length > 1) S.fillText(dialogue[1], 24, 602);
    S.textAlign = "left";
    S.textBaseline = "alphabetic";
    S.strokeStyle = "#38bdf8";
    S.lineWidth = 4;
    S.strokeRect(2, 2, W - 4, H - 4);

    screenTex.needsUpdate = true;
  }

  // ---------------------------------------------------------- update
  let lastDraw = -Infinity;
  let lastSig = "";
  const DRAW_EVERY = 0.06; // ~16 Hz waveform refresh

  function sigOf(time, state, gaze, speaking) {
    const tr = state?.transcript;
    const trLen = tr?.length ?? 0;
    const trLast = trLen > 0 ? String(tr[trLen - 1]?.text ?? "") : "";
    return [
      state?.examPhase, state?.activeActor, state?.actorState,
      state?.patientState, state?.nurseState, state?.activeLine,
      state?.voiceStage, state?.voiceActor, state?.voiceEngine,
      state?.replySource, state?.ttsVersion, gaze, speaking,
      sourceOf(state), trLen, trLast.slice(-48),
    ].join("|");
  }

  function update({ time = 0, dt = 0, state = null, gazeActor = "", speaking = false } = {}) {
    void dt;
    const sig = sigOf(time, state, gazeActor, speaking);
    if (sig !== lastSig || time - lastDraw >= DRAW_EVERY) {
      lastSig = sig;
      lastDraw = time;
      drawMonitor(time, state, gazeActor, speaking);
    }
    // LED: steady green idle, steady quiet slate-blue while listening.
    const voiceStage = String(state?.voiceStage ?? "").toLowerCase();
    if (voiceStage.includes("listen")) {
      ledMat.color.setHex(0x7dd3fc);
    } else {
      ledMat.color.setHex(0x39ff6a);
    }
  }

  // First paint so the screen is never blank before update runs.
  drawMonitor(0, null, "", false);

  function dispose() {
    for (const d of disposables) {
      if (d && typeof d.dispose === "function") d.dispose();
    }
  }

  return { update, dispose };
}

export default createRoom;
