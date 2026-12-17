// F12 Robert already has a close crop in his skin texture. Hide only his
// separate fitted bob. Other bakes keep their authored hair.
export const F12_MARKER = "patient_robert_hayes_v1-curv-cav-1024";
export const FITTED_BOB_MAT =
  "openclinxr_fitted_hair_toigo_blunt_bob_with_bangs_mpfb_robert_reference_mat";

function hasF12Marker(gltf) {
  const images = gltf?.parser?.json?.images;
  return Array.isArray(images) && images.some((img) => img?.name === F12_MARKER);
}

function isFittedBob(object) {
  const mats = Array.isArray(object.material) ? object.material : [object.material];
  return mats.some((m) => m?.name === FITTED_BOB_MAT);
}

export function styleHair({ role, gltf } = {}) {
  const scene = gltf?.scene;
  if (!scene) throw new Error("styleHair: need { gltf } with a .scene");
  if (role !== "patient") return null;
  if (!hasF12Marker(gltf)) return null;
  let hidden = 0;
  scene.traverse((o) => {
    if (!o.isMesh && !o.isSkinnedMesh) return;
    if (isFittedBob(o)) {
      o.visible = false;
      hidden++;
    }
  });
  return { mesh: null, hidden, triangles: 0 };
}

export default styleHair;
