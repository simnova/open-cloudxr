// macgear — premium dressed ER equipment layer for the clinical exam bay.
//
// addEquipment(scene, opts) parks a 12-lead ECG cart + leads by the right
// wall (right of the nurse), an IV pole + pump in the same bay, and generic
// wall clinical dressing. It never touches the room, monitor, avatars or
// lights, adds no shadow passes, and shows NO invented test results:
// the cart placard / standby tag carry identity text only ("12-LEAD ECG",
// "STANDBY"), the pump screen stays blank, the IV label is blank.
//
// Sources (READ ONLY reference, never imported at runtime):
//   /path/to/openclinxr/apps/ui-xr/public/xr-assets/medical-equipment/
//   ecg-cart-12-lead.glb (TRELLIS.2 R5-BEST derivative, 37,828 tris, 1.8 MB)
//   iv-pole-with-pump.glb (repo-authored fixture, 144 tris, 6 KB)
// Provisioning: see ASSETS.md. If a GLB is missing/unreadable the matching
// parametric fallback is used so the bay still reads dressed.
//
// Budget: ~9 extra draws (2 GLB + 1 merged parametric + 3 placard/panel
// planes + 1 blob shadow + pump LED), 0 lights, 0 per-frame allocation.
// Mac-first; the ECG GLB (~1.8 MB) is the only heavy asset and loads async
// without blocking the room.
//
// API:
//   const eq = await addEquipment(scene, { assetBase });
//   eq.update({ time }); // slow charging-LED pulse only
//   eq.dispose();
//   await eq.ready; // { ecg: 'glb'|'fallback', iv: 'glb'|'fallback' }

import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { ECG_CART, IV_POLE, WALL_DRESSING } from "./layout.mjs";

const _m4 = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _s = new THREE.Vector3();

function xform(geo, x, y, z, o = {}) {
  _e.set(o.rx || 0, o.ry || 0, o.rz || 0);
  _q.setFromEuler(_e);
  _p.set(x, y, z);
  const s = o.s === undefined ? 1 : o.s;
  if (Array.isArray(s)) _s.set(s[0], s[1], s[2]);
  else _s.set(s, s, s);
  _m4.compose(_p, _q, _s);
  geo.applyMatrix4(_m4);
  return geo;
}

function paint(geo, hex) {
  const c = new THREE.Color(hex);
  const n = geo.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    arr[i * 3] = c.r;
    arr[i * 3 + 1] = c.g;
    arr[i * 3 + 2] = c.b;
  }
  geo.setAttribute("color", new THREE.BufferAttribute(arr, 3));
  return geo;
}

function makeCanvas(w, h) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

// Identity-only placard: device name + lead labels. No values, no findings.
function placardCanvas() {
  const c = makeCanvas(512, 256);
  const x = c.getContext("2d");
  x.fillStyle = "#123845";
  x.fillRect(0, 0, 512, 256);
  x.strokeStyle = "#cfe0e6";
  x.lineWidth = 6;
  x.strokeRect(10, 10, 492, 236);
  x.fillStyle = "#f2f7f9";
  x.textAlign = "center";
  x.font = "700 64px system-ui, sans-serif";
  x.fillText("12-LEAD ECG", 256, 96);
  x.fillStyle = "#9fc3cf";
  x.font = "600 30px system-ui, sans-serif";
  x.fillText("PARKED · V1–V6 · RA LA LL", 256, 148);
  // Generic lead-colour dots (identity, not data).
  const cols = ["#e8e8e8", "#222222", "#c03a2c", "#3a6ea5", "#3f8a52",
    "#b06a1e", "#7a4fa3", "#a34f7e", "#2b8a8a", "#6a7a2b"];
  cols.forEach((col, i) => {
    x.fillStyle = col;
    x.beginPath();
    x.arc(56 + i * 44, 200, 15, 0, Math.PI * 2);
    x.fill();
    x.strokeStyle = "rgba(255,255,255,0.6)";
    x.lineWidth = 2;
    x.stroke();
  });
  return c;
}

// Blank gas panel face: two outlets + blank gauge rings. No labels/values.
function gasCanvas() {
  const c = makeCanvas(512, 205);
  const x = c.getContext("2d");
  x.fillStyle = "#dfe5e9";
  x.fillRect(0, 0, 512, 205);
  x.strokeStyle = "#8a97a0";
  x.lineWidth = 8;
  x.strokeRect(6, 6, 500, 193);
  const outlet = (cx, col) => {
    x.fillStyle = "#4a545e";
    x.beginPath();
    x.arc(cx, 102, 44, 0, Math.PI * 2);
    x.fill();
    x.fillStyle = col;
    x.beginPath();
    x.arc(cx, 102, 26, 0, Math.PI * 2);
    x.fill();
    x.fillStyle = "rgba(0,0,0,0.45)";
    x.beginPath();
    x.arc(cx, 102, 9, 0, Math.PI * 2);
    x.fill();
  };
  outlet(150, "#2f9e5f");
  outlet(362, "#e8ecef");
  return c;
}

// Cart standby tag: identity only. Deliberately no signal art — a drawn
// line could be misread, and any rhythm graphics would be invented results.
function standbyCanvas() {
  const c = makeCanvas(256, 96);
  const x = c.getContext("2d");
  x.fillStyle = "#0a1418";
  x.fillRect(0, 0, 256, 96);
  x.strokeStyle = "rgba(90,160,180,0.35)";
  x.lineWidth = 1;
  for (let gx = 0; gx <= 256; gx += 16) {
    x.beginPath(); x.moveTo(gx, 0); x.lineTo(gx, 96); x.stroke();
  }
  for (let gy = 0; gy <= 96; gy += 16) {
    x.beginPath(); x.moveTo(0, gy); x.lineTo(256, gy); x.stroke();
  }
  x.fillStyle = "#7fd4c1";
  x.font = "700 34px system-ui, sans-serif";
  x.textAlign = "center";
  x.fillText("STANDBY", 128, 60);
  return c;
}

function canvasTex(canvas) {
  const t = new THREE.CanvasTexture(canvas);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

export async function addEquipment(scene, opts = {}) {
  const assetBase = opts.assetBase ?? "./xr-assets/medical-equipment/";
  const disposables = [];
  const track = (o) => (disposables.push(o), o);
  const group = new THREE.Group();
  group.name = "macgear-equipment";
  scene.add(group);

  const OPAQUE = []; // merged parametric bucket (vertex colours)
  const box = (w, h, d, x, y, z, hex, o) =>
    OPAQUE.push(paint(xform(new THREE.BoxGeometry(w, h, d), x, y, z, o), hex));
  const cyl = (rt, rb, h, seg, x, y, z, hex, o) =>
    OPAQUE.push(paint(xform(new THREE.CylinderGeometry(rt, rb, h, seg), x, y, z, o), hex));
  const tor = (r, t, x, y, z, hex, o, arc) =>
    OPAQUE.push(paint(xform(new THREE.TorusGeometry(r, t, 10, 28, arc ?? Math.PI * 2), x, y, z, o), hex));

  // ------------------------------------------------- ECG cart dressing
  // Local frame = cart footprint (GLB and fallback share it): front +Z.
  const C = ECG_CART;
  const cosY = Math.cos(C.yaw);
  const sinY = Math.sin(C.yaw);
  // Local (lx,lz) -> world, for dressing placed relative to the cart.
  const toWorld = (lx, lz) => ({
    x: C.pos.x + lx * cosY + lz * sinY,
    z: C.pos.z - lx * sinY + lz * cosY,
  });
  const topY = 0.958; // measured GLB max y (0.49999) + lift

  // Paper tray on the cart top (generic, blank).
  {
    const w = toWorld(0, -0.02);
    box(0.3, 0.03, 0.22, w.x, topY + 0.015, w.z, 0xeef2f4, { ry: C.yaw });
    box(0.26, 0.012, 0.18, w.x, topY + 0.036, w.z, 0xffffff, { ry: C.yaw });
  }
  // Lead hook arm on the room-facing side + 4 coiled lead loops with
  // coloured snap tips (identity colours, parked — not on the patient).
  {
    const arm = toWorld(0.1, 0.28);
    box(0.03, 0.03, 0.12, arm.x, 0.78, arm.z, 0x3a4148, { ry: C.yaw });
    const tipCols = [0xc03a2c, 0x3a6ea5, 0x3f8a52, 0xb06a1e];
    for (let i = 0; i < 4; i++) {
      const lw = toWorld(0.1 + i * 0.035, 0.36);
      tor(0.075 - i * 0.008, 0.011, lw.x, 0.62 - i * 0.012, lw.z, 0x2b3138,
        { ry: C.yaw + Math.PI / 2 });
      const tw = toWorld(0.1 + i * 0.035, 0.36);
      const tip = new THREE.SphereGeometry(0.016, 10, 8);
      OPAQUE.push(paint(xform(tip, tw.x, 0.545 - i * 0.012, tw.z), tipCols[i]));
    }
    // Electrode cup under the loops.
    const cw = toWorld(0.16, 0.36);
    box(0.16, 0.07, 0.1, cw.x, 0.42, cw.z, 0xd6dce0, { ry: C.yaw });
    for (let i = 0; i < 3; i++) {
      const ew = toWorld(0.11 + i * 0.05, 0.36);
      cyl(0.012, 0.012, 0.012, 8, ew.x, 0.46, ew.z, 0x9aa2a9);
    }
  }
  // Charging LED (front-top edge) + power cable catenary to the wall strip.
  const ledMat = track(new THREE.MeshBasicMaterial({ color: 0x39ff6a }));
  ledMat.toneMapped = false;
  {
    const lw = toWorld(-0.12, 0.2);
    const led = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.012, 0.008), ledMat);
    const fwd = { x: sinY, z: cosY };
    led.position.set(lw.x + fwd.x * 0.02, topY - 0.03, lw.z + fwd.z * 0.02);
    led.rotation.y = C.yaw;
    group.add(led);
    const tail = toWorld(-0.1, -0.24);
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(tail.x, 0.12, tail.z),
      new THREE.Vector3((tail.x + 2.58) / 2, 0.03, (tail.z + -1.25) / 2),
      new THREE.Vector3(2.56, 0.3, -1.25),
    ]);
    OPAQUE.push(paint(new THREE.TubeGeometry(curve, 20, 0.008, 6), 0x1c2228));
  }
  // Standby tag on the cart front-top edge (identity only, no trace).
  const standbyTex = track(canvasTex(standbyCanvas()));
  {
    const sw = toWorld(0.05, 0.235);
    const tag = new THREE.Mesh(
      new THREE.PlaneGeometry(0.2, 0.075),
      track(new THREE.MeshBasicMaterial({ map: standbyTex })),
    );
    tag.material.toneMapped = false;
    tag.position.set(sw.x, topY - 0.1, sw.z);
    tag.rotation.y = C.yaw;
    tag.translateZ(0.005);
    group.add(tag);
  }

  // ------------------------------------------------------- IV dressing
  // Bag (translucent, blank label) + drip chamber + parked coiled tube.
  const IV = IV_POLE;
  {
    const bx = IV.pos.x;
    const bz = IV.pos.z;
    // Bag shell + saline fill (60%) + blank label with blue stripe.
    box(0.16, 0.26, 0.05, bx, 1.71, bz, 0xdfe9ee, { ry: IV.yaw });
    box(0.14, 0.15, 0.056, bx, 1.655, bz, 0xbcd7e8, { ry: IV.yaw });
    box(0.1, 0.08, 0.058, bx, 1.73, bz, 0xf4f7f9, { ry: IV.yaw });
    box(0.1, 0.02, 0.059, bx, 1.755, bz, 0x3a6ea5, { ry: IV.yaw });
    // Drip chamber below the bag.
    cyl(0.016, 0.016, 0.09, 10, bx, 1.53, bz, 0xe8f0f4);
    cyl(0.016, 0.016, 0.035, 10, bx, 1.505, bz, 0xbcd7e8);
    // Parked line: short drop then two coils clipped at the mast (capped,
    // coiled — clearly not connected to anyone).
    const coil = new THREE.CatmullRomCurve3([
      new THREE.Vector3(bx, 1.48, bz),
      new THREE.Vector3(bx + 0.1, 1.3, bz + 0.05),
      new THREE.Vector3(bx + 0.14, 1.05, bz + 0.02),
      new THREE.Vector3(bx + 0.1, 0.9, bz - 0.02),
      new THREE.Vector3(bx + 0.02, 0.86, bz),
      new THREE.Vector3(bx - 0.04, 0.95, bz + 0.02),
      new THREE.Vector3(bx - 0.02, 1.02, bz),
    ]);
    OPAQUE.push(paint(new THREE.TubeGeometry(coil, 32, 0.006, 6), 0xcfd9de));
    box(0.03, 0.05, 0.03, bx - 0.02, 1.04, bz, 0x3a6ea5); // line clip
  }

  // ------------------------------------------------------- wall dressing
  // Outlet strip (low, behind cart) + raceway stub.
  {
    const o = WALL_DRESSING.outletStrip;
    box(0.03, o.size[1], o.size[0], 2.585, o.pos.y, o.pos.z, 0xd6dce0);
    box(0.012, 0.05, 0.08, 2.568, o.pos.y, o.pos.z - 0.08, 0x4a545e);
    box(0.012, 0.05, 0.08, 2.568, o.pos.y, o.pos.z + 0.08, 0x4a545e);
  }
  // Gas panel + hose loop on the front wall (blank: no labels, no values).
  {
    const g = WALL_DRESSING.gasPanel;
    box(g.size[0], g.size[1], 0.05, g.pos.x, g.pos.y, g.pos.z, 0xdfe5e9);
    const h = WALL_DRESSING.hoseLoop;
    tor(h.r, 0.016, h.pos.x, h.pos.y, h.pos.z, 0x9fb3bd, {});
    tor(h.r * 0.7, 0.016, h.pos.x, h.pos.y - 0.02, h.pos.z + 0.012, 0x8a9da8, {});
    box(0.06, 0.1, 0.04, g.pos.x + 0.18, g.pos.y - 0.18, -3.17, 0x4a545e);
  }

  const matOpaque = track(new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.55, metalness: 0.08,
  }));
  const opaqueMesh = new THREE.Mesh(
    track(mergeGeometries(OPAQUE.map((g) => (g.index ? g.toNonIndexed() : g)), false)),
    matOpaque,
  );
  group.add(opaqueMesh);

  // Placard + gas face (textured planes + thin frames).
  const placardTex = track(canvasTex(placardCanvas()));
  {
    const pl = WALL_DRESSING.placard;
    const frame = new THREE.Mesh(
      new THREE.BoxGeometry(0.02, pl.size[1] + 0.04, pl.size[0] + 0.04),
      track(new THREE.MeshStandardMaterial({ color: 0x4c5860, roughness: 0.6 })),
    );
    frame.position.set(pl.pos.x + 0.005, pl.pos.y, pl.pos.z);
    group.add(frame);
    const face = new THREE.Mesh(
      new THREE.PlaneGeometry(pl.size[0], pl.size[1]),
      track(new THREE.MeshStandardMaterial({ map: placardTex, roughness: 0.85 })),
    );
    face.rotation.y = -Math.PI / 2;
    face.position.set(pl.pos.x - 0.006, pl.pos.y, pl.pos.z);
    group.add(face);
  }
  {
    const g = WALL_DRESSING.gasPanel;
    const gasTex = track(canvasTex(gasCanvas()));
    const face = new THREE.Mesh(
      new THREE.PlaneGeometry(g.size[0], g.size[1]),
      track(new THREE.MeshStandardMaterial({ map: gasTex, roughness: 0.4 })),
    );
    face.position.set(g.pos.x, g.pos.y, g.pos.z + 0.026);
    group.add(face);
  }

  // Baked contact blobs under cart + IV pole (one transparent draw).
  {
    const blob = makeCanvas(128, 128);
    const bx = blob.getContext("2d");
    const grad = bx.createRadialGradient(64, 64, 6, 64, 64, 62);
    grad.addColorStop(0, "rgba(10,12,16,0.55)");
    grad.addColorStop(0.6, "rgba(10,12,16,0.25)");
    grad.addColorStop(1, "rgba(10,12,16,0)");
    bx.fillStyle = grad;
    bx.fillRect(0, 0, 128, 128);
    const blobTex = track(canvasTex(blob));
    const geos = [];
    const splat = (x, z, sx, sz) => {
      const geo = new THREE.PlaneGeometry(1, 1);
      xform(geo, x, 0.006, z, { rx: -Math.PI / 2, s: [sx, sz, 1] });
      geos.push(geo);
    };
    splat(C.pos.x, C.pos.z, 0.95, 1.0);
    splat(IV.pos.x, IV.pos.z, 0.8, 0.8);
    const mat = track(new THREE.MeshBasicMaterial({
      map: blobTex, transparent: true, depthWrite: false,
    }));
    const mesh = new THREE.Mesh(track(mergeGeometries(geos, false)), mat);
    mesh.renderOrder = 2;
    group.add(mesh);
  }

  // ------------------------------------------------------- GLB equipment
  // Loaded in parallel, never blocking: parametric dressing above is
  // already in place. Missing assets fall back to compact stand-ins.
  let LoaderClass = opts.loader ?? null;
  async function loader() {
    if (LoaderClass) return new LoaderClass();
    const mod = await import("three/addons/loaders/GLTFLoader.js");
    LoaderClass = mod.GLTFLoader;
    return new LoaderClass();
  }

  function fallbackCart() {
    const g = [];
    const fb = (w, h, d, x, y, z, hex, o) =>
      g.push(paint(xform(new THREE.BoxGeometry(w, h, d), x, y, z, o), hex));
    const fc = (rt, rb, h, seg, x, y, z, hex, o) =>
      g.push(paint(xform(new THREE.CylinderGeometry(rt, rb, h, seg), x, y, z, o), hex));
    // Body + top + handle + 4 casters, built in the cart local frame
    // (mesh is positioned at C.pos); same footprint as the GLB.
    fb(0.5, 0.62, 0.4, 0, 0.45, 0, 0x9fb3bd);
    fb(0.52, 0.05, 0.42, 0, 0.79, 0, 0x37414b);
    fb(0.3, 0.02, 0.24, 0, 0.83, 0, 0x20262c);
    for (const [ox, oz] of [[-0.2, -0.15], [0.2, -0.15], [-0.2, 0.15], [0.2, 0.15]]) {
      fc(0.035, 0.035, 0.05, 10, ox, 0.025, oz, 0x2c343c);
    }
    const m = new THREE.Mesh(
      track(mergeGeometries(g.map((geo) => (geo.index ? geo.toNonIndexed() : geo)), false)),
      matOpaque,
    );
    m.position.set(C.pos.x, 0, C.pos.z);
    m.rotation.y = C.yaw;
    return m;
  }

  function fallbackPole() {
    const g = [];
    const w = IV.pos;
    g.push(paint(xform(new THREE.CylinderGeometry(0.025, 0.025, 1.85, 10), w.x, 0.95, w.z), 0xb4bdc6));
    g.push(paint(xform(new THREE.CylinderGeometry(0.2, 0.22, 0.03, 14), w.x, 0.03, w.z), 0x6b747d));
    g.push(paint(xform(new THREE.BoxGeometry(0.16, 0.2, 0.07), w.x + 0.18, 1.1, w.z, { ry: IV.yaw }), 0xd6dce0));
    return new THREE.Mesh(
      track(mergeGeometries(g.map((geo) => (geo.index ? geo.toNonIndexed() : geo)), false)),
      matOpaque,
    );
  }

  const status = { ecg: "pending", iv: "pending" };
  const ready = (async () => {
    try {
      const l = await loader();
      const load = (file) => new Promise((resolve, reject) => {
        l.load(assetBase + file, resolve, undefined, reject);
      });
      const [ecg, iv] = await Promise.allSettled([
        load("ecg-cart-12-lead.glb"),
        load("iv-pole-with-pump.glb"),
      ]);
      if (ecg.status === "fulfilled") {
        const m = ecg.value.scene;
        m.position.set(C.pos.x, C.liftY, C.pos.z);
        m.rotation.y = C.yaw;
        group.add(m);
        status.ecg = "glb";
      } else {
        // Local-frame fallback shares the GLB footprint (see layout.mjs).
        const f = fallbackCart();
        group.add(f);
        status.ecg = "fallback";
      }
      if (iv.status === "fulfilled") {
        const m = iv.value.scene;
        m.position.set(IV.pos.x, 0, IV.pos.z);
        m.rotation.y = IV.yaw;
        group.add(m);
        status.iv = "glb";
      } else {
        group.add(fallbackPole());
        status.iv = "fallback";
      }
    } catch {
      group.add(fallbackCart());
      group.add(fallbackPole());
      status.ecg = "fallback";
      status.iv = "fallback";
    }
    return { ...status };
  })();

  let disposed = false;
  return {
    ready,
    status,
    update({ time }) {
      if (disposed) return;
      // Slow charging pulse only; no allocations, no geometry churn.
      const k = 0.72 + 0.28 * Math.sin(time * Math.PI * 2 * 0.4);
      ledMat.color.setRGB(0.22 * k, 1.0 * k, 0.42 * k);
    },
    dispose() {
      disposed = true;
      scene.remove(group);
      group.traverse((o) => {
        if (o.geometry) o.geometry.dispose();
      });
      for (const d of disposables) {
        if (d && typeof d.dispose === "function") {
          try { d.dispose(); } catch { /* already disposed */ }
        }
      }
    },
  };
}
