// Correct the original gown hem and the depth bias at clothing seams.
import { FrontSide } from "three";

// Gown hem in bind space: everything below this follows the knees.
const HEM_Y = 0.78;
// Fraction of near-knee-link weight moved onto the ipsilateral thigh link.
const HEM_THIGH_SHARE = 0.5;

function findAll(scene, test) {
  const out = [];
  scene.traverse((o) => {
    if (test(o)) out.push(o);
  });
  return out;
}

function hideDeclaredShell(scene) {
  let n = 0;
  for (const o of findAll(
    scene,
    (o) => typeof o.name === "string" && o.name.includes("openclinxr_declared_upper_layers"),
  )) {
    o.visible = false;
    n++;
  }
  return n;
}

function polishGarmentMaterials(scene, nameTest) {
  let n = 0;
  for (const o of findAll(scene, (o) => o.isMesh || o.isSkinnedMesh)) {
    if (!nameTest(o.name)) continue;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m || typeof m !== "object" || !("polygonOffset" in m)) continue;
      // Garment wins where it is coplanar with skin (armholes, collar).
      // Units only: a slope factor grows without limit on cloth seen edge-on
      // and pulls the far side of a sleeve through the near side.
      m.polygonOffset = true;
      m.polygonOffsetFactor = 0;
      m.polygonOffsetUnits = -2;
      // The scrub shirt is modelled with its own lining. Drawing the lining's
      // back faces shows it as torn triangles along the hem.
      if (/scrub_shirt/.test(o.name)) m.side = FrontSide;
      n++;
    }
  }
  return n;
}

// Move knee-link gown weight onto the thighs so the seated lap drape follows
// the flexed thighs. Operates on the skinned position attribute (bind space).
function fitSeatedHem(gown) {
  if (!gown || !gown.isSkinnedMesh || !gown.skeleton) return 0;
  const { bones } = gown.skeleton;
  const idx = (name) => bones.findIndex((b) => b && (b.userData?.name || b.name) === name);
  const kneeL = idx("upperleg02.L");
  const kneeR = idx("upperleg02.R");
  const thighL = idx("upperleg01.L");
  const thighR = idx("upperleg01.R");
  if (kneeL < 0 || kneeR < 0 || thighL < 0 || thighR < 0) return 0;
  const pos = gown.geometry.getAttribute("position");
  const skin = gown.geometry.getAttribute("skinIndex");
  const wgt = gown.geometry.getAttribute("skinWeight");
  if (!pos || !skin || !wgt) return 0;
  // meshoptimizer interleaves positions, weights and indices. Attribute
  // accessors respect stride, offsets and normalized integer formats.
  const sIdx = new Uint16Array(4), wArr = new Float32Array(4);
  let touched = 0;
  const move = { [kneeL]: thighL, [kneeR]: thighR };
  for (let v = 0; v < pos.count; v++) {
    if (pos.getY(v) >= HEM_Y) continue;
    for (let i=0; i<4; i++) {
      sIdx[i]=skin.getComponent(v,i);
      wArr[i]=wgt.getComponent(v,i);
    }
    let changed = false;
    for (let k = 0; k < 4; k++) {
      const j = sIdx[k];
      const dst = move[j];
      if (dst === undefined || wArr[k] < 0.05) continue;
      const take = wArr[k] * HEM_THIGH_SHARE;
      wArr[k] -= take;
      // Add to an existing thigh slot on this vertex, else repurpose a
      // zero-weight slot; weights still sum to 1 either way.
      let slot = -1;
      for (let q = 0; q < 4; q++) {
        if (sIdx[q] === dst) { slot = q; break; }
      }
      if (slot < 0) {
        for (let q = 0; q < 4; q++) {
          if (wArr[q] === 0) { slot = q; sIdx[q] = dst; break; }
        }
      }
      if (slot >= 0) {
        wArr[slot] += take;
        changed = true;
      } else {
        wArr[k] += take; // no free slot: revert, keep sum exact
      }
    }
    if (changed) {
      skin.setXYZW(v,...sIdx);
      wgt.setXYZW(v,...wArr);
      touched++;
    }
  }
  if (touched > 0) {
    wgt.needsUpdate = true;
    skin.needsUpdate = true;
    gown.geometry.computeVertexNormals();
  }
  return touched;
}

export function fitWardrobe({ gltf, role, bones, group } = {}) {
  void bones;
  void group;
  const scene = gltf && gltf.scene ? gltf.scene : null;
  if (!scene) {
    throw new Error("fitWardrobe: need { gltf } with a .scene");
  }
  if (role === "patient") {
    hideDeclaredShell(scene);
    const gowns = findAll(
      scene,
      (o) =>
        (o.isMesh || o.isSkinnedMesh) &&
        typeof o.name === "string" &&
        o.name.includes("openclinxr_real_garment") &&
        o.name.includes("hospital_gown"),
    );
    polishGarmentMaterials(
      scene,
      (n) => typeof n === "string" && n.includes("openclinxr_real_garment"),
    );
    for (const g of gowns) fitSeatedHem(g);
    return null;
  }
  if (role === "nurse") {
    // Teal scrubs ship as real skinned garments; keep them, just settle
    // garment-over-skin seams the same way as the gown.
    polishGarmentMaterials(
      scene,
      (n) => typeof n === "string" && n.includes("scrub"),
    );
    return null;
  }
  return null;
}

export default fitWardrobe;
