// Offline doctor/profile tests: temp dirs + injected probes only.
// No services, no network, no adb/headset, no port binds.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PARAKEET_MODEL,
  DEMO_PROFILES,
  REQUIRED_PORTS,
  STAGED_BUNDLED_FILES,
  chooseProfile,
  demoEnv,
  findParakeetModel,
  findWhisperModel,
  formatReport,
  parseArgs,
  resolveParakeetModelId,
  runDoctor,
} from "../demo-doctor.mjs";
import { selectSttService } from "../start-clinic.mjs";

const touch = (p, exec = false) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, "x");
  if (exec) chmodSync(p, 0o755);
};
const byId = (result) => Object.fromEntries(result.checks.map((c) => [c.id, c]));

function provisionedDemo() {
  const demoDir = mkdtempSync(join(tmpdir(), "demo-doctor-"));
  const hfCache = mkdtempSync(join(tmpdir(), "demo-hf-"));
  for (const f of [
    "voice-bridge.mjs", "server.mjs", "tts-local.py", "stt-mlx.py",
    "public/clinical-cast.mjs", "public/clinical-room.mjs", "vendor.mjs",
    "public/actors/patient.glb", "public/actors/nurse.glb",
    "public/actors/mpfb-gown-ed-robert-hayes.cxrhair",
    "public/actors/mpfb-clinical-nurse-adult.cxrhair",
    "public/actors/strand-hair.json",
    "public/xr-assets/medical-equipment/ecg-cart-12-lead.glb",
    "public/xr-assets/medical-equipment/iv-pole-with-pump.glb",
    "public/vendor/strand-hair/index.js",
    "public/vendor/strand-hair/strand-hair-worker.js",
    ".models/Qwen3-30B-A3B-Q4_K_M.gguf", ".models/Qwen3-4B-Q4_K_M.gguf",
    ".models/kokoro-8bit/kokoro-v1_0.safetensors",
    ".models/kokoro-8bit/voices/af_heart.safetensors",
    ".models/kokoro-8bit/voices/am_adam.safetensors",
    ".venv-mlx/pyvenv.cfg",
    ".venv-mlx/lib/python3.13/site-packages/mlx_whisper/__init__.py",
    ".venv-tts-mlx/pyvenv.cfg",
    ".venv-tts-mlx/lib/python3.13/site-packages/mlx_audio/__init__.py",
    "models--mlx-community--whisper-base.en-mlx/snapshots/snap1/config.json",
    "models--mlx-community--whisper-base.en-mlx/snapshots/snap1/weights.safetensors",
  ]) {
    touch(join(f.startsWith("models--") ? hfCache : demoDir, f));
  }
  touch(join(demoDir, ".venv-mlx", "bin", "python"), true);
  touch(join(demoDir, ".venv-tts-mlx", "bin", "python"), true);
  const hostBin = join(demoDir, "bin", "opencloudxr");
  touch(hostBin, true);
  const env = { HF_HUB_CACHE: hfCache, CLINIC_HOST_BIN: hostBin, PATH: "/usr/bin:/bin" };
  return { demoDir, hfCache, env, hostBin };
}

function doctorOpts(overrides = {}) {
  const base = provisionedDemo();
  return {
    demoDir: base.demoDir,
    env: base.env,
    offline: true,
    platformName: "darwin",
    archName: "arm64",
    nodeVersion: "v22.11.0",
    chip: "Apple M1 Max",
    ramGB: 64,
    which: (name) => (name === "adb" ? null : `/fake/bin/${name}`),
    checkPort: async () => true,
    networkInterfacesFn: () => ({ en0: [{ address: "192.168.1.20", family: "IPv4", internal: false }] }),
    execAdb: async () => { throw Error("adb must not be called in offline tests"); },
    ...overrides,
    __base: base,
  };
}

function hfCacheWith(snapshots) {
  const hfCache = mkdtempSync(join(tmpdir(), "demo-hf-"));
  for (const [id, files] of Object.entries(snapshots)) {
    for (const f of files) {
      touch(join(hfCache, "models--mlx-community--whisper-base.en-mlx", "snapshots", id, f));
    }
  }
  return hfCache;
}
const HF_SNAPSHOT = (hfCache, id) =>
  join(hfCache, "models--mlx-community--whisper-base.en-mlx", "snapshots", id);

function parakeetHfCache(snapshots = { snap1: ["config.json"] }) {
  const hfCache = mkdtempSync(join(tmpdir(), "demo-hf-parakeet-"));
  for (const [id, files] of Object.entries(snapshots)) {
    const dir = join(hfCache, "models--mlx-community--parakeet-tdt-0.6b-v3", "snapshots", id);
    mkdirSync(dir, { recursive: true });
    for (const f of files) touch(join(dir, f));
  }
  return hfCache;
}
const PARAKEET_SNAPSHOT = (hfCache, id) =>
  join(hfCache, "models--mlx-community--parakeet-tdt-0.6b-v3", "snapshots", id);

test("chooseProfile auto: M1 Max 64GB is exactly 2176/15/72, base M chips go lower", () => {
  assert.deepEqual(
    chooseProfile({ chip: "Apple M1 Max", ramGB: 64, profile: "auto", env: {} }),
    { CLINIC_RASTER: "2176", CLINIC_BITRATE: "15", CLINIC_HOST_HZ: "72" },
  );
  for (const chip of ["Apple M1", "M2", "Apple M3", "M4"]) {
    const env = chooseProfile({ chip, ramGB: 16, env: {} });
    assert.equal(env.CLINIC_RASTER, "1792", chip);
    assert.ok(Number(env.CLINIC_RASTER) < 2176, chip);
    assert.equal(typeof env.CLINIC_RASTER, "string");
    assert.equal(typeof env.CLINIC_BITRATE, "string");
    assert.equal(typeof env.CLINIC_HOST_HZ, "string");
  }
  assert.equal(chooseProfile({ chip: "Apple M2 Pro", ramGB: 16, env: {} }).CLINIC_RASTER, "2048");
  assert.equal(chooseProfile({ chip: "Apple M1 Ultra", ramGB: 64, env: {} }).CLINIC_RASTER, "2176");
  assert.equal(chooseProfile({ chip: "Apple M3 Max", ramGB: 36, env: {} }).CLINIC_RASTER, "2176");
});

test("chooseProfile named profiles: high 2176, balanced 2048, light 1792", () => {
  assert.equal(DEMO_PROFILES.high.raster, 2176);
  assert.equal(DEMO_PROFILES.balanced.raster, 2048);
  assert.equal(DEMO_PROFILES.light.raster, 1792);
  assert.equal(chooseProfile({ profile: "high", chip: "Apple M1", ramGB: 8, env: {} }).CLINIC_RASTER, "2176");
  assert.equal(chooseProfile({ profile: "balanced", chip: "Apple M1 Max", ramGB: 64, env: {} }).CLINIC_RASTER, "2048");
  assert.equal(chooseProfile({ profile: "light", chip: "Apple M1 Max", ramGB: 64, env: {} }).CLINIC_RASTER, "1792");
  assert.equal(chooseProfile({ profile: "HIGH", env: {} }).CLINIC_RASTER, "2176");
  assert.throws(() => chooseProfile({ profile: "turbo", env: {} }), /Invalid DEMO_PROFILE.*auto, high, balanced, or light/);
});

test("chooseProfile: DEMO_PROFILE from env, explicit arg wins, CLINIC_* env overrides win", () => {
  assert.equal(chooseProfile({ chip: "Apple M1 Max", ramGB: 64, env: { DEMO_PROFILE: "light" } }).CLINIC_RASTER, "1792");
  assert.equal(chooseProfile({ profile: "high", chip: "Apple M1", ramGB: 8, env: { DEMO_PROFILE: "light" } }).CLINIC_RASTER, "2176");
  const overridden = chooseProfile({
    profile: "light",
    chip: "Apple M1",
    ramGB: 16,
    env: { CLINIC_RASTER: "1680", CLINIC_BITRATE: "24", CLINIC_HOST_HZ: "60" },
  });
  assert.deepEqual(overridden, { CLINIC_RASTER: "1680", CLINIC_BITRATE: "24", CLINIC_HOST_HZ: "60" });
  // Partial override: only the named knob changes.
  assert.deepEqual(
    chooseProfile({ profile: "balanced", env: { CLINIC_BITRATE: "30" } }),
    { CLINIC_RASTER: "2048", CLINIC_BITRATE: "30", CLINIC_HOST_HZ: "72" },
  );
  assert.throws(() => chooseProfile({ env: { CLINIC_RASTER: "1024" } }), /CLINIC_RASTER/);
  assert.throws(() => chooseProfile({ env: { CLINIC_BITRATE: "999" } }), /CLINIC_BITRATE/);
  assert.throws(() => chooseProfile({ env: { CLINIC_HOST_HZ: "120" } }), /CLINIC_HOST_HZ/);
});

test("chooseProfile with no hints still returns a valid string triple", () => {
  const env = chooseProfile({ env: {} });
  assert.ok(["1680", "1792", "2048", "2176"].includes(env.CLINIC_RASTER));
  assert.match(env.CLINIC_BITRATE, /^\d+$/);
  assert.ok(["60", "72", "90"].includes(env.CLINIC_HOST_HZ));
});

test("demoEnv merges env with settings, does not mutate input, drops secrets", () => {
  const input = { FOO: "bar", SECRET_TOKEN: "do-not-leak", CLINIC_RASTER: "2048", PATH: "/usr/bin" };
  const merged = demoEnv({ chip: "Apple M1", ramGB: 16, env: input });
  assert.equal(merged.FOO, "bar");
  assert.equal(merged.PATH, "/usr/bin");
  assert.equal(merged.CLINIC_RASTER, "2048");
  assert.equal(merged.CLINIC_BITRATE, "15");
  assert.equal(merged.CLINIC_HOST_HZ, "72");
  assert.equal("SECRET_TOKEN" in merged, false);
  assert.deepEqual(input, { FOO: "bar", SECRET_TOKEN: "do-not-leak", CLINIC_RASTER: "2048", PATH: "/usr/bin" });

  // Plain env-style overrides in the options object also win.
  assert.equal(demoEnv({ chip: "Apple M1", ramGB: 16, CLINIC_RASTER: "2048" }).CLINIC_RASTER, "2048");

  const fromProcess = demoEnv();
  assert.equal(fromProcess.PATH, process.env.PATH);
  assert.ok(["1680", "1792", "2048", "2176"].includes(fromProcess.CLINIC_RASTER));
});

test("findWhisperModel: STT_MODEL_PATH, .models copy, and HF cache snapshot", () => {
  const { demoDir, env } = provisionedDemo();
  const cached = findWhisperModel({ demoDir, env });
  assert.equal(cached.source, "HF cache mlx-community/whisper-base.en-mlx");
  assert.match(cached.path, /whisper-base\.en-mlx/);

  const local = provisionedDemo();
  touch(join(local.demoDir, ".models", "whisper-base.en-mlx", "config.json"));
  touch(join(local.demoDir, ".models", "whisper-base.en-mlx", "weights.npz"));
  assert.equal(
    findWhisperModel({ demoDir: local.demoDir, env: { ...local.env, HF_HUB_CACHE: local.demoDir } }).source,
    ".models/whisper-base.en-mlx",
  );

  const viaPath = provisionedDemo();
  assert.equal(
    findWhisperModel({ demoDir: viaPath.demoDir, env: { STT_MODEL_PATH: ".models/kokoro-8bit" } }).source,
    "STT_MODEL_PATH",
  );
  assert.equal(findWhisperModel({ demoDir: viaPath.demoDir, env: { STT_MODEL_PATH: ".models/nope" } }), null);
});

test("findWhisperModel: local .models copy needs BOTH weights.npz and config.json", () => {
  // config only -> incomplete: with no HF cache fallback it is not usable.
  const configOnly = provisionedDemo();
  touch(join(configOnly.demoDir, ".models", "whisper-base.en-mlx", "config.json"));
  assert.equal(
    findWhisperModel({ demoDir: configOnly.demoDir, env: { ...configOnly.env, HF_HUB_CACHE: configOnly.demoDir } }),
    null,
  );

  // weights only -> incomplete: must not shadow a complete HF cache snapshot...
  const weightsOnly = provisionedDemo();
  touch(join(weightsOnly.demoDir, ".models", "whisper-base.en-mlx", "weights.npz"));
  assert.equal(
    findWhisperModel({ demoDir: weightsOnly.demoDir, env: weightsOnly.env }).source,
    "HF cache mlx-community/whisper-base.en-mlx",
  );
  // ...and with no cache it is null, never the partial local copy.
  assert.equal(
    findWhisperModel({ demoDir: weightsOnly.demoDir, env: { ...weightsOnly.env, HF_HUB_CACHE: weightsOnly.demoDir } }),
    null,
  );

  // An explicit STT_MODEL_PATH at the local copy is held to the same rule.
  assert.equal(
    findWhisperModel({ demoDir: weightsOnly.demoDir, env: { STT_MODEL_PATH: ".models/whisper-base.en-mlx" } }),
    null,
  );
  touch(join(weightsOnly.demoDir, ".models", "whisper-base.en-mlx", "config.json"));
  assert.equal(
    findWhisperModel({ demoDir: weightsOnly.demoDir, env: { STT_MODEL_PATH: ".models/whisper-base.en-mlx" } }).source,
    "STT_MODEL_PATH",
  );
});

test("findWhisperModel: HF cache snapshot needs config.json AND a weights file", () => {
  const { demoDir } = provisionedDemo();
  // Config-only (interrupted download) is not a usable model.
  assert.equal(
    findWhisperModel({ demoDir, env: { HF_HUB_CACHE: hfCacheWith({ snap1: ["config.json"] }) } }),
    null,
  );
  // Weights-only is likewise incomplete, for each weights name.
  for (const weights of ["weights.npz", "weights.safetensors", "model.safetensors"]) {
    assert.equal(
      findWhisperModel({ demoDir, env: { HF_HUB_CACHE: hfCacheWith({ snap1: [weights] }) } }),
      null,
      weights,
    );
  }
  // Config plus each weights name is accepted.
  for (const weights of ["weights.npz", "weights.safetensors", "model.safetensors"]) {
    const hfCache = hfCacheWith({ snap1: ["config.json", weights] });
    const found = findWhisperModel({ demoDir, env: { HF_HUB_CACHE: hfCache } });
    assert.ok(found, weights);
    assert.equal(found.source, "HF cache mlx-community/whisper-base.en-mlx", weights);
    assert.equal(found.path, HF_SNAPSHOT(hfCache, "snap1"), weights);
  }
});

test("findWhisperModel: incomplete HF snapshot listed before a complete one is skipped", () => {
  const { demoDir } = provisionedDemo();
  const hfCache = hfCacheWith({
    "snap-incomplete": ["config.json"],
    "snap-complete": ["config.json", "weights.npz"],
  });
  // Injected readdir pins the listing order: incomplete first.
  const found = findWhisperModel({
    demoDir,
    env: { HF_HUB_CACHE: hfCache },
    readdir: () => ["snap-incomplete", "snap-complete"],
  });
  assert.ok(found);
  assert.equal(found.path, HF_SNAPSHOT(hfCache, "snap-complete"));
  assert.equal(found.source, "HF cache mlx-community/whisper-base.en-mlx");
});

test("doctor fails when the only HF cache Whisper snapshot is incomplete", async () => {
  for (const files of [
    ["config.json"],
    ["weights.npz"],
    ["weights.safetensors"],
    ["model.safetensors"],
  ]) {
    const opts = doctorOpts();
    opts.env = { ...opts.env, HF_HUB_CACHE: hfCacheWith({ snap1: files }) };
    const result = await runDoctor(opts);
    const checks = byId(result);
    assert.equal(checks["whisper-model"].status, "fail", files.join(", "));
    assert.notEqual(checks["whisper-model"].status, "pass", files.join(", "));
  }
});

test("staged bundled files mirror the pinned assets/sha256.json staging (actors, grooms, equipment, renderer)", () => {
  assert.deepEqual([...STAGED_BUNDLED_FILES], [
    "public/actors/patient.glb",
    "public/actors/nurse.glb",
    "public/actors/mpfb-gown-ed-robert-hayes.cxrhair",
    "public/actors/mpfb-clinical-nurse-adult.cxrhair",
    "public/actors/strand-hair.json",
    "public/xr-assets/medical-equipment/ecg-cart-12-lead.glb",
    "public/xr-assets/medical-equipment/iv-pole-with-pump.glb",
    "public/vendor/strand-hair/index.js",
    "public/vendor/strand-hair/strand-hair-worker.js",
  ]);
  // One staged output per pinned input in assets/sha256.json (demo-assets.mjs).
  const pinned = JSON.parse(readFileSync(new URL("../assets/sha256.json", import.meta.url), "utf8"));
  assert.equal(Object.keys(pinned).length, STAGED_BUNDLED_FILES.length);
});

test("offline doctor passes a fully provisioned temp demo and skips headset/network checks", async () => {
  const opts = doctorOpts();
  const result = await runDoctor(opts);
  const checks = byId(result);
  assert.equal(result.ok, true, formatReport(result));
  assert.equal(result.summary.fail, 0);
  assert.equal(checks["llm-model"].status, "pass");
  assert.equal(checks["kokoro-model"].status, "pass");
  assert.equal(checks["whisper-model"].status, "pass");
  assert.equal(checks["host-binary"].status, "pass");
  assert.equal(checks["actor-assets"].status, "pass");
  assert.equal(checks["profile-env"].status, "pass");
  assert.match(checks["profile-env"].detail, /CLINIC_RASTER=2176/);
  assert.equal(checks["lan-address"].status, "skip");
  assert.equal(checks["udp-4433"].status, "skip");
  assert.match(checks["udp-4433"].remediation, /UDP 4433/);
  assert.equal(checks["adb-quest"].status, "skip");
  assert.deepEqual(result.profile, { CLINIC_RASTER: "2176", CLINIC_BITRATE: "15", CLINIC_HOST_HZ: "72" });
});

test("offline doctor reports missing provisioned paths with remediation, without throwing", async () => {
  const empty = mkdtempSync(join(tmpdir(), "demo-doctor-empty-"));
  const hf = mkdtempSync(join(tmpdir(), "demo-hf-empty-"));
  const hostBin = join(empty, "bin", "opencloudxr");
  const result = await runDoctor({
    demoDir: empty,
    env: { HF_HUB_CACHE: hf, CLINIC_HOST_BIN: hostBin, PATH: "/usr/bin" },
    offline: true,
    platformName: "darwin",
    archName: "arm64",
    nodeVersion: "v22.0.0",
    chip: "Apple M1",
    ramGB: 16,
    which: () => null,
    checkPort: async () => true,
  });
  const checks = byId(result);
  assert.equal(result.ok, false);
  for (const id of ["supervisor-files", "host-binary", "stt-python", "llama-server", "llm-model", "whisper-model", "actor-assets"]) {
    assert.equal(checks[id].status, "fail", id);
    assert.match(checks[id].remediation, /./, `${id} needs remediation`);
  }
  assert.match(checks["llm-model"].detail, /Qwen3-4B|No local LLM/i);
  assert.match(checks["llm-model"].remediation, /make demo-setup/);
  assert.match(checks["whisper-model"].detail, /whisper-base\.en-mlx/);
  assert.match(checks["whisper-model"].remediation, /make demo-setup/);
  assert.match(checks["whisper-model"].remediation, /weights\.npz/);
  assert.match(checks["whisper-model"].remediation, /config\.json/);
  assert.match(checks["actor-assets"].detail, /patient\.glb/);
  assert.match(checks["actor-assets"].detail, /medical-equipment/);
  assert.match(checks["actor-assets"].detail, /vendor\/strand-hair/);
  assert.match(checks["actor-assets"].remediation, /make demo-setup/);
  assert.equal(checks["ffmpeg"].status, "warn");
  assert.match(checks["ffmpeg"].remediation, /ffmpeg/);
});

test("doctor fails (not warns) when a staged actor, groom, equipment or renderer file is missing", async () => {
  for (const missing of [
    "public/actors/nurse.glb",
    "public/actors/mpfb-gown-ed-robert-hayes.cxrhair",
    "public/xr-assets/medical-equipment/ecg-cart-12-lead.glb",
    "public/vendor/strand-hair/strand-hair-worker.js",
  ]) {
    const opts = doctorOpts();
    rmSync(join(opts.__base.demoDir, missing));
    const result = await runDoctor(opts);
    const checks = byId(result);
    assert.equal(result.ok, false, missing);
    assert.equal(checks["actor-assets"].status, "fail", missing);
    assert.match(checks["actor-assets"].detail, new RegExp(missing.replace(/\//g, "\\/")), missing);
    assert.match(checks["actor-assets"].remediation, /make demo-setup/, missing);
  }
});

test("doctor fails when the local Whisper copy is incomplete, naming the missing file", async () => {
  for (const present of ["weights.npz", "config.json"]) {
    const { demoDir, env } = provisionedDemo();
    touch(join(demoDir, ".models", "whisper-base.en-mlx", present));
    const hf = mkdtempSync(join(tmpdir(), "demo-hf-empty-"));
    const result = await runDoctor({
      demoDir,
      env: { ...env, HF_HUB_CACHE: hf },
      offline: true,
      platformName: "darwin",
      archName: "arm64",
      nodeVersion: "v22.11.0",
      chip: "Apple M1 Max",
      ramGB: 64,
      which: (n) => `/fake/bin/${n}`,
      checkPort: async () => true,
    });
    const checks = byId(result);
    assert.equal(result.ok, false, present);
    assert.equal(checks["whisper-model"].status, "fail", present);
    assert.match(checks["whisper-model"].detail, /incomplete/, present);
    assert.match(
      checks["whisper-model"].detail,
      present === "weights.npz" ? /missing: config\.json/ : /missing: weights\.npz/,
      present,
    );
    assert.match(checks["whisper-model"].remediation, /make demo-setup/, present);
    assert.match(checks["whisper-model"].remediation, /weights\.npz/, present);
    assert.match(checks["whisper-model"].remediation, /config\.json/, present);
  }
});

test("doctor flags wrong platform/arch/Node and invalid profile env as failures", async () => {
  const { demoDir, env } = provisionedDemo();
  const base = {
    demoDir, env, offline: true, chip: "Apple M1 Max", ramGB: 64,
    which: (n) => `/fake/bin/${n}`, checkPort: async () => true,
  };
  const bad = byId(await runDoctor({ ...base, platformName: "linux", archName: "x64", nodeVersion: "v20.9.0" }));
  assert.equal(bad.platform.status, "fail");
  assert.equal(bad.arch.status, "fail");
  assert.match(bad.arch.remediation, /Apple Silicon/);
  assert.equal(bad.node.status, "fail");
  assert.match(bad.node.remediation, /Node\.js 22/);

  const badProfile = byId(await runDoctor({ ...base, env: { ...env, DEMO_PROFILE: "turbo" } }));
  assert.equal(badProfile["profile-env"].status, "fail");
  assert.match(badProfile["profile-env"].detail, /Invalid DEMO_PROFILE/);
});

test("doctor flags busy clinic ports with a close-the-previous-demo remediation", async () => {
  const opts = doctorOpts({ checkPort: async (port) => port !== 8080 });
  const result = await runDoctor(opts);
  const checks = byId(result);
  assert.equal(result.ok, false);
  assert.equal(checks["ports-free"].status, "fail");
  assert.match(checks["ports-free"].detail, /8080/);
  assert.match(checks["ports-free"].remediation, /previous demo/);
  assert.deepEqual(REQUIRED_PORTS, [2567, 8080, 18791, 18793, 18794]);
});

test("online doctor discovers a Quest via injected adb and hints LAN/UDP 4433", async () => {
  const opts = doctorOpts({
    offline: false,
    which: (name) => `/fake/bin/${name}`,
    execAdb: async () => "List of devices attached\nemulator-1\tdevice product:sdk model:Quest_3 device:quest\n",
  });
  const result = await runDoctor(opts);
  const checks = byId(result);
  assert.equal(checks["adb-quest"].status, "pass");
  assert.equal(checks["lan-address"].status, "pass");
  assert.equal(checks["udp-4433"].status, "warn");
  assert.match(checks["udp-4433"].remediation, /UDP 4433/);
  assert.equal(result.ok, true, formatReport(result));
});

test("online doctor warns when no Quest is authorized and fails when adb is missing", async () => {
  const noDevice = doctorOpts({
    offline: false,
    which: (name) => `/fake/bin/${name}`,
    execAdb: async () => "List of devices attached\n\n",
  });
  const noDeviceChecks = byId(await runDoctor(noDevice));
  assert.equal(noDeviceChecks["adb-quest"].status, "warn");
  assert.match(noDeviceChecks["adb-quest"].remediation, /USB|USB debugging/);

  const unauthorized = doctorOpts({
    offline: false,
    which: (name) => `/fake/bin/${name}`,
    execAdb: async () => "List of devices attached\nabc123\tunauthorized\n",
  });
  const unauthChecks = byId(await runDoctor(unauthorized));
  assert.equal(unauthChecks["adb-quest"].status, "warn");
  assert.match(unauthChecks["adb-quest"].detail, /unauthorized/);

  const missingAdb = doctorOpts({
    offline: false,
    which: (name) => (name === "adb" ? null : `/fake/bin/${name}`),
    execAdb: async () => { throw Error("must not run without adb"); },
  });
  const missingChecks = byId(await runDoctor(missingAdb));
  assert.equal(missingChecks["adb-quest"].status, "fail");
  assert.match(missingChecks["adb-quest"].remediation, /adb/);
});

test("doctor report never contains env secrets", async () => {
  const opts = doctorOpts();
  opts.env = { ...opts.env, SECRET_TOKEN: "super-secret-value", MY_PASSWORD: "hunter2-value" };
  const result = await runDoctor(opts);
  const report = `${formatReport(result)}\n${JSON.stringify(result)}`;
  assert.ok(!report.includes("super-secret-value"));
  assert.ok(!report.includes("hunter2-value"));
});

test("parseArgs handles --offline/--json/--profile/--demo-dir and rejects unknowns", () => {
  assert.deepEqual(parseArgs([]), {
    offline: false, json: false, help: false, profile: undefined, demoDir: undefined, skipPorts: false,
  });
  const parsed = parseArgs(["--offline", "--json", "--profile", "balanced", "--demo-dir=/tmp/demo"]);
  assert.equal(parsed.offline, true);
  assert.equal(parsed.json, true);
  assert.equal(parsed.profile, "balanced");
  assert.equal(parsed.demoDir, "/tmp/demo");
  assert.equal(parseArgs(["--help"]).help, true);
  assert.throws(() => parseArgs(["--bogus"]), /Unknown argument/);
  assert.throws(() => parseArgs(["--profile"]), /needs a value/);
});

const WHISPER_OFFLINE_CHECK_IDS = [
  "platform", "arch", "node", "chip-ram", "profile-env", "supervisor-files",
  "host-binary", "stt-python", "tts-selection", "llama-server", "llm-model",
  "kokoro-model", "whisper-model", "actor-assets", "ffmpeg", "ffprobe",
  "ports-free", "lan-address", "udp-4433", "adb-quest",
];

test("STT backend unset or whisper: check IDs, statuses and texts are unchanged", async () => {
  for (const backend of [undefined, "whisper", " WHISPER "]) {
    const opts = doctorOpts();
    if (backend !== undefined) opts.env = { ...opts.env, CLINIC_STT_BACKEND: backend };
    const result = await runDoctor(opts);
    const checks = byId(result);
    assert.equal(result.ok, true, `${String(backend)}: ${formatReport(result)}`);
    assert.deepEqual(result.checks.map((c) => c.id), WHISPER_OFFLINE_CHECK_IDS, String(backend));
    assert.equal("parakeet-model" in checks, false, String(backend));
    assert.equal("stt-selection" in checks, false, String(backend));
    assert.equal(checks["supervisor-files"].status, "pass");
    assert.match(checks["supervisor-files"].detail, /stt-mlx\.py/);
    assert.doesNotMatch(checks["supervisor-files"].detail, /stt-parakeet\.py/);
    assert.equal(checks["whisper-model"].status, "pass");
    assert.match(checks["whisper-model"].label, /Whisper/);
    assert.match(checks["whisper-model"].detail, /whisper-base\.en-mlx/);
    assert.match(checks["stt-python"].remediation, /mlx-whisper/);
    assert.doesNotMatch(checks["stt-python"].remediation, /parakeet-mlx/);
  }
});

test("parakeet (any case, with spaces): requires stt-parakeet.py not stt-mlx.py, missing Whisper model is not a failure", async () => {
  for (const backend of ["parakeet", " PARAKEET ", "Parakeet"]) {
    const opts = doctorOpts();
    const { demoDir } = opts.__base;
    // Whisper service + model gone, Parakeet service + model present.
    rmSync(join(demoDir, "stt-mlx.py"));
    touch(join(demoDir, "stt-parakeet.py"));
    opts.env = {
      ...opts.env,
      CLINIC_STT_BACKEND: backend,
      HF_HUB_CACHE: parakeetHfCache(),
    };
    const result = await runDoctor(opts);
    const checks = byId(result);
    assert.equal(result.ok, true, `${backend}: ${formatReport(result)}`);
    assert.equal(checks["supervisor-files"].status, "pass", backend);
    assert.match(checks["supervisor-files"].detail, /stt-parakeet\.py/, backend);
    assert.doesNotMatch(checks["supervisor-files"].detail, /stt-mlx\.py/, backend);
    assert.equal("whisper-model" in checks, false, backend);
    assert.equal(checks["parakeet-model"].status, "pass", backend);
    assert.match(checks["parakeet-model"].detail, /parakeet-tdt-0\.6b-v3/);
    assert.equal(checks["stt-python"].status, "pass", backend);
    assert.match(checks["stt-python"].remediation, /parakeet-mlx/, backend);
    assert.doesNotMatch(checks["stt-python"].remediation, /mlx-whisper/, backend);
  }
});

test("parakeet with stt-parakeet.py missing: doctor fails supervisor-files (clinic would refuse to start)", async () => {
  const opts = doctorOpts();
  // provisionedDemo ships stt-mlx.py but no stt-parakeet.py.
  opts.env = { ...opts.env, CLINIC_STT_BACKEND: "parakeet", HF_HUB_CACHE: parakeetHfCache() };
  const result = await runDoctor(opts);
  const checks = byId(result);
  assert.equal(result.ok, false);
  assert.equal(checks["supervisor-files"].status, "fail");
  assert.match(checks["supervisor-files"].detail, /stt-parakeet\.py/);
  assert.doesNotMatch(checks["supervisor-files"].detail, /stt-mlx\.py/);
});

test("findParakeetModel: PARAKEET_MODEL > STT_MODEL_PATH > STT_MODEL > default, local dir or HF snapshot (injected exists/readdir)", () => {
  const demoDir = "/fake/demo";
  const hf = "/fake/hf";
  const noReaddir = () => { throw Error("readdir must not be called for a local hit"); };

  // PARAKEET_MODEL (local dir) wins over STT_MODEL_PATH, STT_MODEL and HF.
  const localWins = new Set([
    join(demoDir, ".models", "parakeet-custom"),
    join(demoDir, ".models", "other"),
    join(hf, "models--mlx-community--parakeet-tdt-0.6b-v3", "snapshots", "snap1"),
  ]);
  assert.deepEqual(
    findParakeetModel({
      demoDir,
      env: {
        HF_HUB_CACHE: hf,
        PARAKEET_MODEL: ".models/parakeet-custom",
        STT_MODEL_PATH: ".models/other",
        STT_MODEL: "mlx-community/parakeet-tdt-0.6b-v3",
      },
      exists: (p) => localWins.has(p),
      readdir: noReaddir,
    }),
    { path: join(demoDir, ".models", "parakeet-custom"), source: "PARAKEET_MODEL=.models/parakeet-custom" },
  );

  // STT_MODEL_PATH wins when PARAKEET_MODEL is unset/blank.
  assert.deepEqual(
    findParakeetModel({
      demoDir,
      env: { HF_HUB_CACHE: hf, PARAKEET_MODEL: "  ", STT_MODEL_PATH: "/abs/parakeet-model", STT_MODEL: "org/other" },
      exists: (p) => p === "/abs/parakeet-model",
      readdir: noReaddir,
    }),
    { path: "/abs/parakeet-model", source: "STT_MODEL_PATH=/abs/parakeet-model" },
  );

  // STT_MODEL as a repo id resolves through the HF cache snapshot.
  const sttModelSnap = join(hf, "models--custom-org--parakeet-custom", "snapshots", "snap9");
  const seenCacheDirs = [];
  assert.deepEqual(
    findParakeetModel({
      demoDir,
      env: { HF_HUB_CACHE: hf, STT_MODEL: "custom-org/parakeet-custom" },
      exists: (p) => p === sttModelSnap,
      readdir: (dir) => { seenCacheDirs.push(dir); return ["snap9"]; },
    }),
    { path: sttModelSnap, source: "HF cache custom-org/parakeet-custom" },
  );
  assert.deepEqual(seenCacheDirs, [join(hf, "models--custom-org--parakeet-custom", "snapshots")]);

  // Default repo when no env var names a model.
  const defaultSnap = join(hf, "models--mlx-community--parakeet-tdt-0.6b-v3", "snapshots", "snap1");
  assert.deepEqual(
    findParakeetModel({
      demoDir,
      env: { HF_HUB_CACHE: hf },
      exists: (p) => p === defaultSnap,
      readdir: () => ["snap1"],
    }),
    { path: defaultSnap, source: `HF cache ${DEFAULT_PARAKEET_MODEL}` },
  );
  assert.equal(resolveParakeetModelId({}).value, DEFAULT_PARAKEET_MODEL);
  assert.equal(resolveParakeetModelId({ STT_MODEL: "org/x" }).value, "org/x");

  // First named model wins even when missing: no fallback to STT_MODEL's snapshot.
  assert.equal(
    findParakeetModel({
      demoDir,
      env: { HF_HUB_CACHE: hf, PARAKEET_MODEL: "org/missing", STT_MODEL: "custom-org/parakeet-custom" },
      exists: (p) => p === sttModelSnap,
      readdir: () => ["snap9"],
    }),
    null,
  );

  // Not found: snapshot dir absent, and readdir throwing, both read-only null.
  assert.equal(
    findParakeetModel({ demoDir, env: { HF_HUB_CACHE: hf }, exists: () => false, readdir: () => ["snap1"] }),
    null,
  );
  assert.equal(
    findParakeetModel({ demoDir, env: { HF_HUB_CACHE: hf }, exists: () => false, readdir: () => { throw Error("no cache"); } }),
    null,
  );
});

test("parakeet with no Parakeet model: parakeet-model fails naming HF_HUB_OFFLINE=1 fix, Whisper absence is not the failure", async () => {
  const opts = doctorOpts();
  const { demoDir } = opts.__base;
  touch(join(demoDir, "stt-parakeet.py"));
  const emptyHf = mkdtempSync(join(tmpdir(), "demo-hf-empty-"));
  opts.env = { ...opts.env, CLINIC_STT_BACKEND: "parakeet", HF_HUB_CACHE: emptyHf };
  const result = await runDoctor(opts);
  const checks = byId(result);
  assert.equal(result.ok, false);
  assert.equal(checks["parakeet-model"].status, "fail");
  assert.match(checks["parakeet-model"].detail, /mlx-community\/parakeet-tdt-0\.6b-v3/);
  assert.match(checks["parakeet-model"].remediation, /HF_HUB_OFFLINE=1/);
  assert.match(checks["parakeet-model"].remediation, /PARAKEET_MODEL/);
  assert.match(checks["parakeet-model"].remediation, /downloads nothing/);
  assert.equal("whisper-model" in checks, false);
});

test("parakeet model env precedence at doctor level: PARAKEET_MODEL local dir passes, missing named model fails", async () => {
  // Local dir via PARAKEET_MODEL (real temp dir through injected-by-default fs).
  const opts = doctorOpts();
  const { demoDir } = opts.__base;
  touch(join(demoDir, "stt-parakeet.py"));
  mkdirSync(join(demoDir, ".models", "parakeet-local"), { recursive: true });
  opts.env = {
    ...opts.env,
    CLINIC_STT_BACKEND: "parakeet",
    HF_HUB_CACHE: mkdtempSync(join(tmpdir(), "demo-hf-empty-")),
    PARAKEET_MODEL: ".models/parakeet-local",
    STT_MODEL: "mlx-community/whisper-base.en-mlx",
  };
  const okResult = await runDoctor(opts);
  const okChecks = byId(okResult);
  assert.equal(okChecks["parakeet-model"].status, "pass", formatReport(okResult));
  assert.match(okChecks["parakeet-model"].detail, /parakeet-local/);
  assert.match(okChecks["parakeet-model"].detail, /PARAKEET_MODEL/);

  // A named-but-missing PARAKEET_MODEL fails even though the default
  // Parakeet snapshot exists in the HF cache (first value wins).
  const opts2 = doctorOpts();
  touch(join(opts2.__base.demoDir, "stt-parakeet.py"));
  opts2.env = {
    ...opts2.env,
    CLINIC_STT_BACKEND: "parakeet",
    HF_HUB_CACHE: parakeetHfCache(),
    PARAKEET_MODEL: "org/no-such-parakeet",
  };
  const badResult = await runDoctor(opts2);
  const badChecks = byId(badResult);
  assert.equal(badResult.ok, false);
  assert.equal(badChecks["parakeet-model"].status, "fail");
  assert.match(badChecks["parakeet-model"].detail, /org\/no-such-parakeet/);
  assert.match(badChecks["parakeet-model"].remediation, /HF_HUB_OFFLINE=1/);
});

test("unknown STT backend: failed check shows the selectSttService message and the doctor does not throw", async () => {
  const opts = doctorOpts();
  opts.env = { ...opts.env, CLINIC_STT_BACKEND: "nope" };
  const result = await runDoctor(opts); // must not throw
  const checks = byId(result);
  assert.equal(result.ok, false);
  let expectedMessage = "";
  try {
    selectSttService({ CLINIC_STT_BACKEND: "nope" });
  } catch (err) {
    expectedMessage = err.message;
  }
  assert.ok(expectedMessage);
  const failed = result.checks.filter((c) => c.status === "fail");
  assert.ok(
    failed.some((c) => c.detail === expectedMessage),
    `expected a failed check with detail ${JSON.stringify(expectedMessage)}, got ${JSON.stringify(failed)}`,
  );
  assert.equal(checks["stt-selection"].status, "fail");
  assert.equal(checks["stt-selection"].detail, expectedMessage);
  assert.match(checks["stt-selection"].detail, /CLINIC_STT_BACKEND must be "whisper" or "parakeet"/);
});

test("parakeet HF snapshot found via injected readdir at doctor level", async () => {
  const hfCache = parakeetHfCache({ "snap-b": ["config.json"], "snap-a": ["config.json"] });
  const opts = doctorOpts();
  touch(join(opts.__base.demoDir, "stt-parakeet.py"));
  opts.env = { ...opts.env, CLINIC_STT_BACKEND: "parakeet", HF_HUB_CACHE: hfCache };
  // Pin snapshot order through injected readdir; the first listed existing
  // snapshot wins. selectLlm also receives readdir, so delegate by path.
  opts.readdir = (dir) => {
    if (String(dir).includes("parakeet-tdt")) return ["snap-b", "snap-a"];
    return readdirSync(dir);
  };
  const result = await runDoctor(opts);
  const checks = byId(result);
  assert.equal(checks["parakeet-model"].status, "pass", formatReport(result));
  assert.equal(checks["parakeet-model"].detail, `${PARAKEET_SNAPSHOT(hfCache, "snap-b")} [HF cache ${DEFAULT_PARAKEET_MODEL}]`);
});
