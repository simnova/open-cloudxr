// Opt-in: materialize the current matched actor pair from an OpenClinXR
// checkout's runtime-assets manifest, verify it, then run prepare-actors.
//
//   node test/prepare-runtime-cast.mjs /path/to/openclinxr [--out dir] [--check]
//
// Default --out: <demo>/public/actors. Checkout is read-only: files are
// staged in a unique temp dir (removed in finally), verified by BOTH
// sha256 and bytes, before prepare-actors.mjs is invoked.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SELECTION } from "../prepare-actors.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEMO_DIR = path.resolve(HERE, "..");
export const GENERATED_PREFIX = "apps/ui-xr/public/generated-humanoids/";
export const RUNTIME_ASSETS_REL = "tools/openclinxr/asset-store/runtime-assets.json";
export const GIT = "/usr/bin/git";
const PREPARE_ACTORS = path.join(DEMO_DIR, "prepare-actors.mjs");
const DEFAULT_OUT = path.join(DEMO_DIR, "public", "actors");
const USAGE =
  "usage: node test/prepare-runtime-cast.mjs <openclinxr-checkout> [--out dir] [--check]";

export function validateEntry(entry) {
  if (!entry || typeof entry !== "object") throw new Error("runtime-assets: entry missing");
  const p = entry.path;
  if (
    typeof p !== "string" ||
    !p.startsWith(GENERATED_PREFIX) ||
    p.split("/").includes("..")
  ) {
    throw new Error(`runtime-assets: invalid entry path ${p}`);
  }
  if (!/^[0-9a-f]{64}$/.test(entry.sha256 ?? "")) {
    throw new Error(`runtime-assets: invalid sha256 for ${p}`);
  }
  if (!Number.isSafeInteger(entry.bytes) || entry.bytes <= 0) {
    throw new Error(`runtime-assets: invalid bytes for ${p}`);
  }
  if (!/^[0-9a-f]{40}$/.test(entry.gitBlob ?? "")) {
    throw new Error(`runtime-assets: invalid gitBlob for ${p}`);
  }
  return entry;
}

export function lookupPair(manifest, selection = SELECTION) {
  if (!Array.isArray(manifest?.entries)) {
    throw new Error("runtime-assets: missing entries array");
  }
  const out = {};
  for (const [role, filename] of Object.entries(selection)) {
    const want = `${GENERATED_PREFIX}${filename}`;
    const hits = manifest.entries.filter((e) => e?.path === want);
    if (hits.length !== 1) {
      throw new Error(`runtime-assets: expected exactly 1 entry for ${want}, found ${hits.length}`);
    }
    out[role] = validateEntry(hits[0]);
  }
  return out;
}

export function verifyFile(file, entry) {
  validateEntry(entry);
  const bytes = statSync(file).size;
  if (bytes !== entry.bytes) {
    throw new Error(`${file}: size mismatch ${bytes} != ${entry.bytes} (${entry.path})`);
  }
  const sha256 = createHash("sha256").update(readFileSync(file)).digest("hex");
  if (sha256 !== entry.sha256) {
    throw new Error(`${file}: sha256 mismatch ${sha256} != ${entry.sha256} (${entry.path})`);
  }
  return { bytes, sha256 };
}

function materialize(checkout, entry, dest) {
  const actual = path.join(checkout, entry.path);
  if (existsSync(actual)) {
    let verified = false;
    try {
      verifyFile(actual, entry);
      verified = true;
    } catch (err) {
      console.warn("Using pinned Git blob instead of checkout file:", err.message);
    }
    if (verified) {
      copyFileSync(actual, dest);
      return;
    }
  }
  const fd = openSync(dest, "w");
  try {
    execFileSync(GIT, ["-C", checkout, "cat-file", "blob", entry.gitBlob], {
      stdio: ["ignore", fd, "inherit"],
    });
  } finally {
    closeSync(fd);
  }
}

function parseArgs(argv) {
  let checkout = null;
  let check = false;
  let outDir = DEFAULT_OUT;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") check = true;
    else if (a === "--out") {
      if (++i >= argv.length) throw new Error(`${USAGE}\n--out needs a directory`);
      outDir = argv[i];
    } else if (a === "--help" || a === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else if (a.startsWith("--")) {
      throw new Error(`unknown option ${a}\n${USAGE}`);
    } else if (!checkout) {
      checkout = a;
    } else {
      throw new Error(`unexpected argument ${a}\n${USAGE}`);
    }
  }
  if (!checkout) throw new Error(USAGE);
  return { check, checkout: path.resolve(checkout), outDir: path.resolve(outDir) };
}

function main() {
  const { check, checkout, outDir } = parseArgs(process.argv.slice(2));
  const manifestPath = path.join(checkout, RUNTIME_ASSETS_REL);
  const pair = lookupPair(JSON.parse(readFileSync(manifestPath, "utf8")));
  const tmp = mkdtempSync(path.join(os.tmpdir(), "runtime-cast-"));
  try {
    for (const [role, filename] of Object.entries(SELECTION)) {
      const entry = pair[role];
      const dest = path.join(tmp, filename);
      materialize(checkout, entry, dest);
      verifyFile(dest, entry);
    }
    execFileSync(process.execPath, [PREPARE_ACTORS, "--src", tmp, "--out", outDir, ...(check ? ["--check"] : [])], {
      stdio: "inherit",
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
