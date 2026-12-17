// Check the actual transformed vertices before the static meshes are merged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { addWindowBlind, addBackrest } from "../public/clinical-room.mjs";

function bounds(geometry) {
  geometry.computeBoundingBox();
  return geometry.boundingBox;
}

test("blind slats stay horizontal, evenly spaced and inside the opening", () => {
  const plastic = [];
  addWindowBlind({plastic});
  const blades = plastic.filter(g => g.parameters?.depth > 1.4 && g.parameters.height < .02);
  assert.ok(blades.length > 2);
  const levels = blades.map(g => {
    const {min, max} = bounds(g);
    assert.ok(min.z > -2.4 && max.z < -.8 && min.y > 1 && max.y < 2.2);
    const p = g.attributes.position;
    const ends = [[], []];
    for (let i = 0; i < p.count; i++) ends[Number(p.getZ(i) > -1.6)].push(p.getY(i));
    assert.equal(Math.min(...ends[0]), Math.min(...ends[1]));
    assert.equal(Math.max(...ends[0]), Math.max(...ends[1]));
    return min.y;
  }).sort((a, b) => a - b);
  const step = levels[1] - levels[0];
  assert.ok(step > 0);
  levels.slice(1).forEach((y, i) => assert.ok(Math.abs(y - levels[i] - step) < 1e-5));
});

test("raised backrest and paper slope away from the seated patient", () => {
  const vinyl = [], plastic = [];
  addBackrest({vinyl, plastic, metal: []});
  for (const g of [vinyl[0], plastic[0]]) {
    const {min, max} = bounds(g);
    assert.ok(min.y < .55 && max.y > 1, "hinge meets seat and head end is raised");
    const p = g.attributes.position;
    for (let i = 0; i < p.count; i++) {
      if (p.getY(i) > 1) assert.ok(p.getZ(i) < -2.3, "upper end must lean toward back wall");
    }
    assert.ok(min.z > -2.84 && max.z < -1.8, "clear curtain and patient");
  }
});
