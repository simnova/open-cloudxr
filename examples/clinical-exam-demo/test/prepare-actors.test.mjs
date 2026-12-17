import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUNDLED_SRC,
  OVR_TO_MORPH,
  SELECTION,
  defaultSrc,
  describe,
  srcLabel,
} from "../prepare-actors.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "..", "prepare-actors.mjs");
const EXPECT = {
  patient: { joints: 138, anims: 4, morphs: 47 },
  nurse: { joints: 137, anims: 2, morphs: 47 },
};
const VISEMES = Object.values(OVR_TO_MORPH);
const hasPair = (dir) =>
  existsSync(path.join(dir, SELECTION.patient)) &&
  existsSync(path.join(dir, SELECTION.nurse));
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");

test("(prep0) default is the bundled pair", () => {
  assert.equal(srcLabel(BUNDLED_SRC), "bundled");
  assert.equal(defaultSrc(), BUNDLED_SRC);
  assert.equal(srcLabel("/custom/dir"), "explicit");
});

test("(prep1) bundled pair: role rig + 47 morphs incl. 15 visemes", () => {
  const dirs = [BUNDLED_SRC].filter(hasPair);
  assert.ok(dirs.length >= 1, "need at least one source pair");
  for (const dir of dirs) {
    for (const role of ["patient", "nurse"]) {
      const d = describe(dir, role);
      assert.equal(d.joints, EXPECT[role].joints, `${dir}/${role} joints`);
      assert.equal(d.anims, EXPECT[role].anims, `${dir}/${role} anims`);
      assert.equal(d.morphNames.length, EXPECT[role].morphs, `${dir}/${role} morphs`);
      for (const v of VISEMES) assert.ok(d.morphNames.includes(v), `${dir}/${role} missing ${v}`);
      assert.equal(d.sha256, sha(d.srcAbs), `${dir}/${role} sha repro`);
    }
  }
});

test("(prep2) bundled pair: prepare + check into temp out, manifest provenance", () => {
  const dirs = [BUNDLED_SRC].filter(hasPair);
  for (const dir of dirs) {
    const out = mkdtempSync(path.join(os.tmpdir(), "actors-"));
    execFileSync(process.execPath, [SCRIPT, "--src", dir, "--out", out], { stdio: "pipe" });
    const man = JSON.parse(readFileSync(path.join(out, "manifest.json"), "utf8"));
    assert.equal(man.source.dir, dir, `${dir} manifest source.dir`);
    assert.equal(man.source.label, srcLabel(dir), `${dir} manifest source.label`);
    assert.equal(man.source.explicit, true, `${dir} --src run marks explicit`);
    const vmap = JSON.parse(readFileSync(path.join(out, "viseme-map.json"), "utf8"));
    assert.deepEqual(vmap, OVR_TO_MORPH, `${dir} viseme-map`);
    for (const [role, file] of [["patient", "patient.glb"], ["nurse", "nurse.glb"]]) {
      const dest = path.join(out, file);
      assert.equal(sha(dest), man.provenance[role].sha256, `${dir}/${role} bit-exact`);
      assert.equal(sha(dest), sha(path.join(dir, SELECTION[role])), `${dir}/${role} repro hash`);
      assert.equal(readFileSync(dest).length, man.provenance[role].bytes, `${dir}/${role} bytes`);
    }
    execFileSync(process.execPath, [SCRIPT, "--src", dir, "--out", out, "--check"], { stdio: "pipe" });
  }
});

test("(prep3) explicit bad --src fails without silent fallback", () => {
  assert.throws(() =>
    execFileSync(process.execPath, [SCRIPT, "--src", "/nonexistent-dir-xyz", "--out", mkdtempSync(path.join(os.tmpdir(), "actors-"))], { stdio: "pipe" }),
  );
});
