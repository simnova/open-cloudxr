// Flaws that were visible in the recorded demo and that no other check caught.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as THREE from "three";
import { fitWardrobe } from "../public/clinical-wardrobe.mjs";
import { WALL_DRESSING } from "../public/layout.mjs";

const read = (name) => readFileSync(new URL(`../public/${name}`, import.meta.url), "utf8");
const ROOM = read("clinical-room.mjs");

test("garments use no slope-scaled depth bias, and the scrub shirt hides its lining", () => {
  const scene = new THREE.Group();
  for (const name of ["library_scrub_shirt", "library_scrub_pants"]) {
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(),
      new THREE.MeshStandardMaterial({ side: THREE.DoubleSide }));
    mesh.name = name;
    scene.add(mesh);
  }
  fitWardrobe({ gltf: { scene }, role: "nurse" });
  const [shirt, pants] = scene.children.map((m) => m.material);
  assert.equal(shirt.polygonOffsetFactor, 0);
  assert.equal(pants.polygonOffsetFactor, 0);
  assert.equal(shirt.side, THREE.FrontSide);
  assert.equal(pants.side, THREE.DoubleSide);
  const factors = [...read("robe.mjs").matchAll(/polygonOffsetFactor = (-?\d+)/g)].map((m) => Number(m[1]));
  assert.deepEqual(factors, [0, 0]);
});

test("the ECG placard leaves the visit-steps card uncovered", () => {
  const at = ROOM.match(/stepsMesh\.position\.set\(([^)]+)\)/)[1].split(",").map(Number);
  // The card's frame is 0.58 m wide, the placard's frame 0.04 m wider than it.
  const cardEdge = at[2] + 0.58 / 2;
  const { pos, size } = WALL_DRESSING.placard;
  assert.ok(pos.z - size[0] / 2 - 0.02 > cardEdge, "placard overlaps the visit-steps card");
});

test("the heart rate sits below its label", () => {
  const at = ROOM.match(/String\(CASE_VITALS\.hr\)[\s\S]*?980,\s*(\d+),/);
  const label = Number(ROOM.match(/fillText\("HR {2}bpm", \d+, (\d+)\)/)[1]);
  // Digits stand about 0.72 em above their baseline.
  assert.ok(Number(at[1]) - 108 * 0.72 > label + 8, "HR value touches its label");
});

test("the outdoor view is wider than the window opening", () => {
  const w = ROOM.match(/const viewW = ([\d.]+);/);
  assert.match(ROOM, /new THREE\.PlaneGeometry\(viewW, 1\.2\)/);
  assert.ok(Number(w[1]) >= 2.2, "view ends inside the angle seen from the bedside");
});
