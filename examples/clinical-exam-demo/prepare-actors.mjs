// Prepare offline GLTF actor assets for the clinical exam demo.
//
// Copies the two selected OpenClinXR humanoids bit-exact (materials, face
// morphs and rig preserved) into public/actors/ for Three.js GLTFLoader
// offline use, and writes public/actors/manifest.json + viseme-map.json.
//
// Sources are READ ONLY; this script never edits them and never needs
// Blender, network, or credentials. Outputs are gitignored.
//
//   node prepare-actors.mjs [--src <humanoids-dir>] [--out <dir>] [--check]
//
// Sources default to the pinned pair shipped with this demo.
//   --out  <this-dir>/public/actors
//   --check verifies existing outputs + manifest without writing.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BUNDLED_SRC = path.join(HERE, "assets", "actors");
const ENV_SRC = process.env.OPENCLINXR_HUMANOIDS_DIR || "";
export function srcLabel(dir) {
  return dir === BUNDLED_SRC ? "bundled" : "explicit";
}
export function defaultSrc() { return BUNDLED_SRC; }
const DEFAULT_OUT = path.join(HERE, "public", "actors");

export const SELECTION = {
  patient: "mpfb-gown-ed-robert-hayes.glb",
  nurse: "mpfb-clinical-nurse-adult.glb",
};

// OVR lip-sync codes (demo/visemes.mjs) -> morph target names in the GLBs.
export const OVR_TO_MORPH = {
  sil: "viseme_sil",
  PP: "viseme_PP",
  FF: "viseme_FF",
  TH: "viseme_TH",
  DD: "viseme_DD",
  kk: "viseme_kk",
  CH: "viseme_CH",
  SS: "viseme_SS",
  nn: "viseme_nn",
  RR: "viseme_RR",
  aa: "viseme_aa",
  E: "viseme_E",
  ih: "viseme_I",
  oh: "viseme_O",
  ou: "viseme_U",
};

function parseArgs(argv) {
  const out = { src: ENV_SRC || null, srcExplicit: Boolean(ENV_SRC), outDir: DEFAULT_OUT, check: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") out.check = true;
    else if (a === "--src") { out.src = argv[++i]; out.srcExplicit = true; }
    else if (a === "--out") out.outDir = argv[++i];
    else if (a === "--help" || a === "-h") {
      console.log(
        "usage: node prepare-actors.mjs [--src <humanoids-dir>] [--out <dir>] [--check]\n" +
        `default --src: ${BUNDLED_SRC}\n` +
        "explicit --src / $OPENCLINXR_HUMANOIDS_DIR always wins (no auto-fallback)",
      );
      process.exit(0);
    }
  }
  if (!out.src) out.src = defaultSrc();
  return out;
}

function sha256(file) {
  const h = createHash("sha256");
  h.update(readFileSync(file));
  return h.digest("hex");
}

// Minimal GLB inspection: header + JSON chunk only (no full buffer decode).
// Returns { bytes, meshes, materials, images, skins, joints, anims, nodes,
// tris, morphNames }. Exported for headless tests (no GLB writes).
export function inspectGlb(file) {
  const buf = readFileSync(file);
  if (buf.length < 20 || buf.toString("ascii", 0, 4) !== "glTF") {
    throw new Error(`${file}: not a GLB (bad magic)`);
  }
  const jsonLen = buf.readUInt32LE(12);
  const js = JSON.parse(buf.toString("utf8", 20, 20 + jsonLen));
  const accessors = js.accessors ?? [];
  let tris = 0;
  for (const m of js.meshes ?? []) {
    for (const p of m.primitives ?? []) {
      if (p.indices !== undefined && accessors[p.indices]) {
        tris += Math.floor((accessors[p.indices].count ?? 0) / 3);
      }
    }
  }
  let joints = 0;
  for (const s of js.skins ?? []) joints += (s.joints ?? []).length;
  const morphNames = [];
  for (const m of js.meshes ?? []) {
    const names = m?.extras?.targetNames;
    if (Array.isArray(names)) {
      for (const n of names) if (!morphNames.includes(n)) morphNames.push(n);
    }
  }
  return {
    bytes: buf.length,
    meshes: (js.meshes ?? []).length,
    materials: (js.materials ?? []).length,
    images: (js.images ?? []).length,
    skins: (js.skins ?? []).length,
    joints,
    anims: (js.animations ?? []).length,
    nodes: (js.nodes ?? []).length,
    tris,
    morphNames,
  };
}

export function describe(srcDir, role) {
  const srcFile = SELECTION[role];
  const abs = path.join(srcDir, srcFile);
  if (!existsSync(abs)) {
    throw new Error(`missing source ${role}: ${abs} (pass --src <humanoids-dir>)`);
  }
  const meta = inspectGlb(abs);
  for (const morph of Object.values(OVR_TO_MORPH)) {
    if (!meta.morphNames.includes(morph)) {
      throw new Error(`${abs}: missing morph target ${morph}`);
    }
  }
  return { role, srcFile, srcAbs: abs, sha256: sha256(abs), ...meta };
}

function main() {
  const { src: srcOpt, srcExplicit, outDir, check } = parseArgs(process.argv);
  const src = srcOpt;
  const patient = describe(src, "patient");
  const nurse = describe(src, "nurse");
  const manifest = {
    schema: "clinical-exam-demo.actors-manifest.v1",
    generatedAt: new Date().toISOString(),
    command: `node prepare-actors.mjs --src ${src} --out ${outDir}`,
    source: { dir: src, label: srcLabel(src), explicit: srcExplicit },
    outFiles: { patient: "patient.glb", nurse: "nurse.glb" },
    visemeMap: OVR_TO_MORPH,
    provenance: {
      patient: {
        src: patient.srcAbs,
        bytes: patient.bytes,
        sha256: patient.sha256,
        tris: patient.tris,
        joints: patient.joints,
        morphs: patient.morphNames.length,
        actor: "patient_robert_hayes_v1 (adult male, 52y/178cm ref, hospital gown)",
      },
      nurse: {
        src: nurse.srcAbs,
        bytes: nurse.bytes,
        sha256: nurse.sha256,
        tris: nurse.tris,
        joints: nurse.joints,
        morphs: nurse.morphNames.length,
        actor: "nurse_maria_alvarez_v1 (adult, teal scrubs)",
      },
    },
    detail: { patient, nurse },
    terms:
      "hm08 body/teeth/tongue CC0 by operator ruling 2026-09-10 (row-07); " +
      "eyes/hair/brows/lashes/shoes CC0 subsets (rows 09/10/13/22/27); patient gown first-party procedural; " +
      "nurse scrubs WojackOWL CC-BY (attribution required); MPFB2 code GPL-3.0-or-later, bundled assets CC0. " +
      "See ACTORS.md for full provenance.",
  };

  if (check) {
    for (const [role, file] of [["patient", "patient.glb"], ["nurse", "nurse.glb"]]) {
      const dest = path.join(outDir, file);
      const want = role === "patient" ? patient : nurse;
      if (!existsSync(dest)) throw new Error(`[check] missing ${dest}; run without --check first`);
      const got = sha256(dest);
      if (got !== want.sha256) {
        throw new Error(`[check] ${file} hash mismatch: ${got} != source ${want.sha256}`);
      }
      inspectGlb(dest); // revalidates GLB structure + morphs
    }
    const man = JSON.parse(readFileSync(path.join(outDir, "manifest.json"), "utf8"));
    if (man?.provenance?.patient?.sha256 !== patient.sha256) {
      throw new Error("[check] manifest patient sha mismatch; re-run prepare");
    }
    if (man?.provenance?.nurse?.sha256 !== nurse.sha256) {
      throw new Error("[check] manifest nurse sha mismatch; re-run prepare");
    }
    console.log(`[prepare-actors] check ok: ${outDir}/patient.glb + nurse.glb match sources`);
    return;
  }

  mkdirSync(outDir, { recursive: true });
  copyFileSync(patient.srcAbs, path.join(outDir, "patient.glb"));
  copyFileSync(nurse.srcAbs, path.join(outDir, "nurse.glb"));
  writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(path.join(outDir, "viseme-map.json"), JSON.stringify(OVR_TO_MORPH, null, 2) + "\n");
  console.log(
    `[prepare-actors] patient ${patient.bytes}B sha=${patient.sha256.slice(0, 12)} ` +
      `tris=${patient.tris} joints=${patient.joints} morphs=${patient.morphNames.length}`,
  );
  console.log(
    `[prepare-actors] nurse ${nurse.bytes}B sha=${nurse.sha256.slice(0, 12)} ` +
      `tris=${nurse.tris} joints=${nurse.joints} morphs=${nurse.morphNames.length}`,
  );
  console.log(`[prepare-actors] wrote ${outDir}/patient.glb, nurse.glb, manifest.json, viseme-map.json`);
}

if (process.argv[1]?.endsWith("prepare-actors.mjs")) main();
