// hair-fit: no procedural cap; F12 patient hides only the fitted bob.
// Run with: node --test test/hair-fit.test.mjs (no GLBs, no renderer).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import {styleHair, F12_MARKER, FITTED_BOB_MAT} from "../public/hair.mjs";

const MARKER = "patient_robert_hayes_v1-curv-cav-1024";
const MAT = "openclinxr_fitted_hair_toigo_blunt_bob_with_bangs_mpfb_robert_reference_mat";

function mesh(name, matName) {
  const m = new THREE.Mesh(
    new THREE.BufferGeometry(),
    new THREE.MeshBasicMaterial(),
  );
  m.name = name;
  m.material.name = matName;
  return m;
}

function gltfWith({ images, objects }) {
  const scene = new THREE.Group();
  for (const o of objects) scene.add(o);
  const gltf = { scene };
  if (images !== undefined) gltf.parser = { json: { images } };
  return gltf;
}

function countMeshes(scene) {
  let n = 0;
  scene.traverse((o) => {
    if (o.isMesh || o.isSkinnedMesh) n++;
  });
  return n;
}

test("(hair0) entry is sync, marker + material constants exact", () => {
  assert.equal(typeof styleHair, "function");
  assert.equal(F12_MARKER, MARKER);
  assert.equal(FITTED_BOB_MAT, MAT);
  assert.throws(() => styleHair({}), /need \{ gltf \}/);
  const out = styleHair({ role: "patient", gltf: gltfWith({ images: [], objects: [] }) });
  assert.equal(out, null, "no marker must be a no-op");
  assert.ok(!(out instanceof Promise), "styleHair must stay sync");
});

test("(hair1) F12 patient hides only the fitted bob, keeps everything else", () => {
  const bob = mesh("hair", MAT);
  const body = mesh("mpfb_robert_reference_body", "skin_mat");
  const otherHair = mesh("hair_other", `${MAT}_extra`);
  const gltf = gltfWith({ images: [{ name: MARKER }], objects: [bob, body, otherHair] });
  const before = countMeshes(gltf.scene);
  const out = styleHair({ role: "patient", gltf });
  assert.deepEqual(out, { mesh: null, hidden: 1, triangles: 0 });
  assert.equal(bob.visible, false);
  assert.equal(body.visible, true);
  assert.equal(otherHair.visible, true, "exact material match only");
  assert.equal(countMeshes(gltf.scene), before, "no new assets, no removals");
  assert.ok(bob.geometry && bob.material, "no disposal of hidden mesh");
  assert.equal(bob.material.name, MAT);
});

test("(hair2) idempotent, array materials, no-marker/nurse/unknown retain hair", () => {
  const bob = mesh("hair", MAT);
  const gltf = gltfWith({ images: [{ name: MARKER }], objects: [bob] });
  const first = styleHair({ role: "patient", gltf });
  const second = styleHair({ role: "patient", gltf });
  assert.equal(first.hidden, 1);
  assert.equal(second.hidden, 1);
  assert.equal(bob.visible, false);
  assert.equal(countMeshes(gltf.scene), 1);

  // Material arrays: exact name hides, partial does not.
  const arrHit = mesh("hair_arr", "other");
  arrHit.material = [new THREE.MeshBasicMaterial(), new THREE.MeshBasicMaterial()];
  arrHit.material[1].name = MAT;
  const arrMiss = mesh("hair_arr_miss", "other");
  arrMiss.material = [new THREE.MeshBasicMaterial()];
  arrMiss.material[0].name = "blunt_bob";
  const g2 = gltfWith({ images: [{ name: MARKER }], objects: [arrHit, arrMiss] });
  const r2 = styleHair({ role: "patient", gltf: g2 });
  assert.equal(r2.hidden, 1);
  assert.equal(arrHit.visible, false);
  assert.equal(arrMiss.visible, true);

  // No marker variants retain authored hair.
  for (const images of [undefined, [], [{ name: "something_else" }], [{ name: `${MARKER}_x` }]]) {
    const b = mesh("hair", MAT);
    const g = gltfWith({ images, objects: [b] });
    assert.equal(styleHair({ role: "patient", gltf: g }), null);
    assert.equal(b.visible, true, `images=${JSON.stringify(images)} must retain hair`);
  }
  // Roles other than patient are no-ops even with the marker.
  for (const role of ["nurse", "unknown", undefined]) {
    const b = mesh("hair", MAT);
    const g = gltfWith({ images: [{ name: MARKER }], objects: [b] });
    assert.equal(styleHair({ role, gltf: g }), null, `${role} must be a no-op`);
    assert.equal(b.visible, true);
  }
});

test("no second hair mesh is attached to the posed head", () => {
  const head = new THREE.Bone();
  head.name = "head";
  const bob = mesh("hair", MAT);
  const gltf = gltfWith({ images: [{ name: MARKER }], objects: [head, bob] });
  const rotation = head.quaternion.clone();
  styleHair({ role: "patient", gltf, bones: {head}, group: gltf.scene });
  assert.equal(countMeshes(head), 0);
  assert.equal(countMeshes(gltf.scene), 1);
  assert.equal(bob.visible, false);
  assert.ok(head.quaternion.equals(rotation));
});
