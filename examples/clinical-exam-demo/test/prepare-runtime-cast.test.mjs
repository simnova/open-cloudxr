// Headless tests for prepare-runtime-cast helpers. No git, no checkout
// access: manifest lookup/validation and file verification only.
//   node --test test/prepare-runtime-cast.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SELECTION } from "../prepare-actors.mjs";
import {
  GENERATED_PREFIX,
  lookupPair,
  validateEntry,
  verifyFile,
} from "./prepare-runtime-cast.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const entry = (filename, content = "x") => ({
  path: `${GENERATED_PREFIX}${filename}`,
  sha256: sha(content),
  bytes: Buffer.byteLength(content),
  gitBlob: "dc9af0c0c31224e56d96ad22f8a4d631b8fd949b",
});
const validManifest = () => ({
  entries: [
    entry("lod/mpfb-gown-ed-robert-hayes/tiers/room.glb", "lod-decoy"),
    entry(SELECTION.patient, "patient"),
    { path: "apps/ui-xr/public/xr-assets/other.glb", sha256: sha("o"), bytes: 1, gitBlob: "a".repeat(40) },
    entry(SELECTION.nurse, "nurse"),
  ],
});

test("(rc1) lookup finds exact top-level pair, ignores decoys", () => {
  const pair = lookupPair(validManifest());
  assert.equal(pair.patient.path, `${GENERATED_PREFIX}${SELECTION.patient}`);
  assert.equal(pair.nurse.path, `${GENERATED_PREFIX}${SELECTION.nurse}`);
  assert.equal(pair.nurse.gitBlob, "dc9af0c0c31224e56d96ad22f8a4d631b8fd949b");
});

test("(rc2) lookup throws on missing/duplicate/malformed manifest", () => {
  assert.throws(() => lookupPair({}), /missing entries/);
  const missing = validManifest();
  missing.entries = missing.entries.filter((e) => e.path !== `${GENERATED_PREFIX}${SELECTION.nurse}`);
  assert.throws(() => lookupPair(missing), /expected exactly 1 entry/);
  const dup = validManifest();
  dup.entries.push(entry(SELECTION.patient, "patient"));
  assert.throws(() => lookupPair(dup), /expected exactly 1 entry/);
});

test("(rc3) invalid sha256/gitBlob/bytes/path rejected", () => {
  const good = entry(SELECTION.patient, "patient");
  assert.equal(validateEntry(good), good);
  for (const bad of [
    { ...good, sha256: "xyz" },
    { ...good, sha256: "A".repeat(64) },
    { ...good, sha256: sha("patient").slice(1) },
    { ...good, gitBlob: "dc9af0c0" },
    { ...good, gitBlob: "../dc9af0c0c31224e56d96ad22f8a4d631b8fd949b" },
    { ...good, gitBlob: "g".repeat(40) },
    { ...good, bytes: 0 },
    { ...good, bytes: -1 },
    { ...good, bytes: 1.5 },
    { ...good, bytes: "7" },
    { ...good, path: "../etc/passwd" },
    { ...good, path: `${GENERATED_PREFIX}../escape.glb` },
  ]) {
    assert.throws(() => validateEntry(bad), /invalid/);
  }
  const badManifest = validManifest();
  badManifest.entries[3] = { ...badManifest.entries[3], sha256: "nope" };
  assert.throws(() => lookupPair(badManifest), /invalid sha256/);
});

test("(rc4) verifyFile passes only on both sha256 and size match", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "runtime-cast-test-"));
  const file = path.join(dir, "a.glb");
  const good = entry(SELECTION.patient, "patient-bytes");
  writeFileSync(file, "patient-bytes");
  assert.deepEqual(verifyFile(file, good), { bytes: good.bytes, sha256: good.sha256 });

  writeFileSync(file, "wrong-size!");
  assert.throws(() => verifyFile(file, good), /size mismatch/);

  // Same size, wrong content: must fail on sha256, not size.
  writeFileSync(file, "patient-byteX");
  assert.throws(() => verifyFile(file, good), /sha256 mismatch/);

  assert.throws(() => verifyFile(path.join(dir, "missing.glb"), good));
});
