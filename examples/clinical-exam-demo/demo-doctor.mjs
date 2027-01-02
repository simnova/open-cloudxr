// Offline-first diagnostics for the Apple Silicon clinical exam demo.
// Run from this directory after provisioning:  node demo-doctor.mjs [--offline] [--json]
// Checks only: it starts no services, downloads nothing, and prints no secrets.
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { arch as osArch, cpus as osCpus, homedir, networkInterfaces as osNetworkInterfaces, platform as osPlatform, totalmem } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  CLINIC_RASTERS,
  MAX_CLINIC_BITRATE,
  MIN_CLINIC_BITRATE,
  mlxModelComplete,
  selectLlm,
  selectTts,
} from "./clinic-profile.mjs";
import { selectSttService } from "./start-clinic.mjs";
import { trimEndChars } from "./trim-chars.mjs";

const execFileAsync = promisify(execFile);
const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const GB = 1024 ** 3;
const s = (v) => (v ?? "").toString().trim();

// Stream profiles. Raster is the headline knob; bitrate/host pacing mirror
// the rounds preset (2176 px, 15 Mbps, 72 Hz) that M1 Max already handles.
export const DEMO_PROFILES = Object.freeze({
  high: Object.freeze({ raster: 2176, bitrate: 15, hostHz: 72 }),
  balanced: Object.freeze({ raster: 2048, bitrate: 15, hostHz: 72 }),
  light: Object.freeze({ raster: 1792, bitrate: 15, hostHz: 72 }),
});
export const PROFILE_NAMES = Object.freeze(["auto", ...Object.keys(DEMO_PROFILES)]);
// Ports start-clinic.mjs refuses to start over (exam, host, LLM, TTS, STT).
export const REQUIRED_PORTS = Object.freeze([2567, 8080, 18791, 18793, 18794]);
export const WEBTRANSPORT_UDP_PORT = 4433;
export const SUPERVISOR_FILES = Object.freeze([
  "voice-bridge.mjs",
  "server.mjs",
  "tts-local.py",
  "stt-mlx.py",
  "public/clinical-cast.mjs",
  "public/clinical-room.mjs",
  "vendor.mjs",
]);
export const DEFAULT_WHISPER_MODEL = "mlx-community/whisper-base.en-mlx";
export const DEFAULT_PARAKEET_MODEL = "mlx-community/parakeet-tdt-0.6b-v3";
// Staged runtime copies of the pinned bundles in assets/sha256.json, as
// staged by demo-assets.mjs: actors/*.glb -> public/actors/{patient,nurse}.glb,
// equipment/* -> public/xr-assets/medical-equipment/*,
// strands/* -> public/vendor/strand-hair/*. A missing staged file is a hard
// failure: the clinic cannot render the cast, grooms, equipment or strand
// renderer without them.
export const STAGED_ACTOR_FILES = Object.freeze([
  "public/actors/patient.glb",
  "public/actors/nurse.glb",
]);
export const STAGED_GROOM_FILES = Object.freeze([
  "public/actors/mpfb-gown-ed-robert-hayes.cxrhair",
  "public/actors/mpfb-clinical-nurse-adult.cxrhair",
  "public/actors/strand-hair.json",
]);
export const STAGED_EQUIPMENT_FILES = Object.freeze([
  "public/xr-assets/medical-equipment/ecg-cart-12-lead.glb",
  "public/xr-assets/medical-equipment/iv-pole-with-pump.glb",
]);
export const STAGED_RENDERER_FILES = Object.freeze([
  "public/vendor/strand-hair/index.js",
  "public/vendor/strand-hair/strand-hair-worker.js",
]);
export const STAGED_BUNDLED_FILES = Object.freeze([
  ...STAGED_ACTOR_FILES,
  ...STAGED_GROOM_FILES,
  ...STAGED_EQUIPMENT_FILES,
  ...STAGED_RENDERER_FILES,
]);
// The local .models/whisper-base.en-mlx copy staged by make demo-setup
// (demo-models.json) is only usable with BOTH of these files present.
export const LOCAL_WHISPER_REQUIRED_FILES = Object.freeze(["weights.npz", "config.json"]);
// A Hugging Face cache snapshot is only usable with config.json AND at
// least one weights file (the default mlx-community snapshot uses
// weights.npz). A partial snapshot from an interrupted download must not
// pass as a usable model.
const HF_WHISPER_WEIGHT_FILES = Object.freeze(["weights.npz", "weights.safetensors", "model.safetensors"]);
const HOST_HZ_VALUES = [60, 72, 90];
const SECRET_KEY_RE = /(TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL)/i;

function coerceRamGB({ ramGB, totalMemBytes } = {}) {
  if (ramGB !== undefined && ramGB !== null && ramGB !== "") {
    const text = typeof ramGB === "string" ? ramGB.trim().replace(/(?:gb|gib)$/i, "").trimEnd() : ramGB;
    const n = Number(text);
    if (!Number.isFinite(n) || n < 0) throw Error(`Invalid ramGB=${ramGB}. Pass RAM in GiB, e.g. 64.`);
    return n;
  }
  if (totalMemBytes !== undefined && totalMemBytes !== null && totalMemBytes !== "") {
    const n = Number(totalMemBytes);
    if (!Number.isFinite(n) || n < 0) throw Error(`Invalid totalMemBytes=${totalMemBytes}. Pass bytes.`);
    return n / GB;
  }
  return totalmem() / GB;
}

function detectChip(cpusFn) {
  try {
    const list = (cpusFn || osCpus)();
    return s(list?.[0]?.model);
  } catch {
    return "";
  }
}

function requestedProfile(profile, env) {
  const raw = s(profile ?? env?.DEMO_PROFILE ?? "auto").toLowerCase();
  if (raw === "auto" || raw === "default" || raw === "") return "auto";
  if (Object.hasOwn(DEMO_PROFILES, raw)) return raw;
  throw Error(`Invalid DEMO_PROFILE=${raw}. Use auto, high, balanced, or light.`);
}

function autoProfileName(chip, ramGB, cpusFn) {
  const c = s(chip ?? detectChip(cpusFn)).toLowerCase();
  const gb = ramGB === undefined || ramGB === null ? null : Number(ramGB);
  if (c && /intel|x86_64|amd64|i386/.test(c)) return "light";
  if (/\b(max|ultra)\b/.test(c)) return gb === null || !Number.isFinite(gb) || gb >= 32 ? "high" : "balanced";
  if (/\bpro\b/.test(c)) return gb === null || !Number.isFinite(gb) || gb >= 16 ? "balanced" : "light";
  if (/\bm\d+\b/.test(c)) return "light"; // base M1/M2/M3/M4: stay below 2176
  if (gb === null || !Number.isFinite(gb)) return "light";
  return gb >= 32 ? "high" : gb >= 16 ? "balanced" : "light";
}

function overlayEnvKeys(opts, base) {
  const out = { ...(base || {}) };
  for (const [key, value] of Object.entries(opts || {})) {
    if (/^[A-Z_][A-Z0-9_]*$/.test(key)) out[key] = value;
  }
  return out;
}

function baseEnvFor(opts, envArg) {
  if (envArg !== undefined) return overlayEnvKeys(opts, envArg);
  if (opts?.env !== undefined) return overlayEnvKeys(opts, opts.env);
  if (opts?.processEnv !== undefined) return overlayEnvKeys(opts, opts.processEnv);
  if (opts?.overrides !== undefined) return overlayEnvKeys(opts, { ...process.env, ...opts.overrides });
  return overlayEnvKeys(opts, process.env);
}

// chooseProfile({chip, ramGB, profile, env?}) -> env object with string
// CLINIC_RASTER / CLINIC_BITRATE / CLINIC_HOST_HZ. Explicit CLINIC_* env
// values beat the named profile; DEMO_PROFILE beats the auto default.
export function chooseProfile(opts = {}, envArg) {
  if (typeof opts === "string") opts = { profile: opts };
  if (!opts || typeof opts !== "object") opts = {};
  const env = baseEnvFor(opts, envArg) || {};
  const requested = requestedProfile(opts.profile, env);
  const ramGB = coerceRamGB(opts);
  const resolved = requested === "auto"
    ? autoProfileName(opts.chip, ramGB, opts.cpusFn || opts.cpus)
    : requested;
  const table = DEMO_PROFILES[resolved];
  const out = {
    CLINIC_RASTER: String(table.raster),
    CLINIC_BITRATE: String(table.bitrate),
    CLINIC_HOST_HZ: String(table.hostHz),
  };

  const rasterRaw = s(env.CLINIC_RASTER);
  if (rasterRaw) {
    if (!/^\d+$/.test(rasterRaw) || !CLINIC_RASTERS.includes(Number(rasterRaw))) {
      throw Error(`Invalid CLINIC_RASTER=${env.CLINIC_RASTER}. Use ${CLINIC_RASTERS.join(", ")}.`);
    }
    out.CLINIC_RASTER = String(Number(rasterRaw));
  }
  const bitrateRaw = s(env.CLINIC_BITRATE);
  if (bitrateRaw) {
    const parsed = /^\d+$/.test(bitrateRaw) ? Number(bitrateRaw) : NaN;
    if (!Number.isSafeInteger(parsed) || parsed < MIN_CLINIC_BITRATE || parsed > MAX_CLINIC_BITRATE) {
      throw Error(`Invalid CLINIC_BITRATE=${env.CLINIC_BITRATE}. Use an integer Mbps in [${MIN_CLINIC_BITRATE}, ${MAX_CLINIC_BITRATE}].`);
    }
    out.CLINIC_BITRATE = String(parsed);
  }
  const hzRaw = s(env.CLINIC_HOST_HZ);
  if (hzRaw) {
    if (!HOST_HZ_VALUES.includes(Number(hzRaw)) || !/^\d+$/.test(hzRaw)) {
      throw Error(`Invalid CLINIC_HOST_HZ=${env.CLINIC_HOST_HZ}. Use ${HOST_HZ_VALUES.join(", ")}.`);
    }
    out.CLINIC_HOST_HZ = String(Number(hzRaw));
  }
  return out;
}

// demoEnv({...}) -> merged env (process.env by default) with profile
// settings applied. Never mutates the source env; secret-looking keys are
// dropped so a child process env cannot leak credentials by accident.
export function demoEnv(opts = {}) {
  if (typeof opts === "string") opts = { profile: opts };
  if (!opts || typeof opts !== "object") opts = {};
  const env = baseEnvFor(opts) || {};
  const picked = chooseProfile({ ...opts, env });
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value === null) continue;
    if (SECRET_KEY_RE.test(key)) continue;
    out[key] = String(value);
  }
  return { ...out, ...picked };
}

function resolveDemoPath(demoDir, p) {
  const text = s(p);
  return isAbsolute(text) ? text : join(demoDir, text);
}

function isExecutable(path, exists, access) {
  try {
    if (!exists(path)) return false;
  } catch { return false; }
  if (!access) return true;
  try {
    access(path, constants.X_OK);
    return true;
  } catch { return false; }
}

function defaultWhich(name, { demoDir, env, exists, access }) {
  if (!name) return null;
  if (name.includes("/")) {
    const p = resolveDemoPath(demoDir, name);
    return isExecutable(p, exists, access) ? p : null;
  }
  for (const dir of s(env.PATH || env.Path).split(":")) {
    if (!dir) continue;
    const p = join(dir, name);
    if (isExecutable(p, exists, access)) return p;
  }
  return null;
}

function hfHubRoot(env) {
  if (s(env.HF_HUB_CACHE)) return s(env.HF_HUB_CACHE);
  return join(s(env.HF_HOME) || join(homedir(), ".cache", "huggingface"), "hub");
}

// Locate the MLX Whisper model the supervisor will load: STT_MODEL_PATH,
// then the shipped .models/whisper-base.en-mlx copy, then the HF cache
// snapshot for STT_MODEL (default whisper-base.en-mlx). Read-only. The
// local .models copy needs BOTH weights.npz and config.json; a partial
// copy left by an interrupted setup must not shadow a complete HF-cache
// snapshot (run make demo-setup to re-provision the local models). An HF
// cache snapshot likewise needs config.json AND a weights file.
export function findWhisperModel({ demoDir = DEMO_DIR, env = process.env, exists = existsSync, readdir = readdirSync } = {}) {
  const ok = (p) => { try { return !!exists(p); } catch { return false; } };
  const local = join(demoDir, ".models", "whisper-base.en-mlx");
  const localComplete = LOCAL_WHISPER_REQUIRED_FILES.every((f) => ok(join(local, f)));
  const norm = (p) => trimEndChars(s(p), "/");
  const usable = (p) => ok(p) && (norm(p) !== norm(local) || localComplete);
  const modelPath = s(env.STT_MODEL_PATH);
  if (modelPath) {
    const p = resolveDemoPath(demoDir, modelPath);
    return usable(p) ? { path: p, source: "STT_MODEL_PATH" } : null;
  }
  if (localComplete) return { path: local, source: ".models/whisper-base.en-mlx" };
  const repo = s(env.STT_MODEL) || DEFAULT_WHISPER_MODEL;
  if (repo.includes("/") && (repo.startsWith(".") || repo.startsWith("/") || ok(resolveDemoPath(demoDir, repo)))) {
    const p = resolveDemoPath(demoDir, repo);
    if (usable(p)) return { path: p, source: `STT_MODEL=${repo}` };
  }
  const cacheDir = join(hfHubRoot(env), `models--${repo.replace(/\//g, "--")}`, "snapshots");
  let snapshots = [];
  try { snapshots = readdir(cacheDir); } catch { return null; }
  for (const id of snapshots || []) {
    const dir = join(cacheDir, id);
    if (ok(dir) && ok(join(dir, "config.json")) && HF_WHISPER_WEIGHT_FILES.some((f) => ok(join(dir, f)))) {
      return { path: dir, source: `HF cache ${repo}` };
    }
  }
  return null;
}

// The Parakeet model id/path the supervisor will load, mirroring
// stt-parakeet.py resolve_model_id: PARAKEET_MODEL, then STT_MODEL_PATH,
// then STT_MODEL, then the default repo. The first non-empty value wins;
// there is no fallback to a later variable when it is missing locally,
// because the clinic runs with HF_HUB_OFFLINE=1.
export function resolveParakeetModelId(env = process.env) {
  if (s(env?.PARAKEET_MODEL)) return { value: s(env.PARAKEET_MODEL), envVar: "PARAKEET_MODEL" };
  if (s(env?.STT_MODEL_PATH)) return { value: s(env.STT_MODEL_PATH), envVar: "STT_MODEL_PATH" };
  if (s(env?.STT_MODEL)) return { value: s(env.STT_MODEL), envVar: "STT_MODEL" };
  return { value: DEFAULT_PARAKEET_MODEL, envVar: "default" };
}

// Locate the Parakeet model the supervisor will load: the resolved id/path
// as a local directory, or as a Hugging Face cache snapshot for that repo.
// Read-only (exists/readdir only): the doctor downloads nothing.
export function findParakeetModel({ demoDir = DEMO_DIR, env = process.env, exists = existsSync, readdir = readdirSync } = {}) {
  const ok = (p) => { try { return !!exists(p); } catch { return false; } };
  const { value: model, envVar } = resolveParakeetModelId(env);
  const localPath = resolveDemoPath(demoDir, model);
  const localSource = envVar === "default" ? model : `${envVar}=${model}`;
  const looksLocal = isAbsolute(model) || model.startsWith(".") || model.startsWith("/");
  if (looksLocal) {
    return ok(localPath) ? { path: localPath, source: localSource } : null;
  }
  if (ok(localPath)) return { path: localPath, source: localSource };
  const cacheDir = join(hfHubRoot(env), `models--${model.replace(/\//g, "--")}`, "snapshots");
  let snapshots = [];
  try { snapshots = readdir(cacheDir); } catch { return null; }
  for (const id of snapshots || []) {
    const dir = join(cacheDir, id);
    if (ok(dir)) return { path: dir, source: `HF cache ${model}` };
  }
  return null;
}

export function isPortFree(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}

async function defaultExecAdb(adbPath, args) {
  const { stdout } = await execFileAsync(adbPath, args, { timeout: 5000, encoding: "utf8" });
  return stdout;
}

function parseAdbDevices(out) {
  const text = typeof out === "string" ? out : s(out?.stdout);
  const devices = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("List of devices")) continue;
    const parts = t.split(/\s+/);
    if (parts.length < 2) continue;
    devices.push({ serial: parts[0], state: parts[1], detail: t });
  }
  return devices;
}

export async function runDoctor(opts = {}) {
  const {
    demoDir = DEMO_DIR,
    env = process.env,
    offline = false,
    profile,
    chip,
    ramGB,
    totalMemBytes,
    platformName = osPlatform(),
    archName = osArch(),
    nodeVersion = process.version,
    exists = existsSync,
    readdir = readdirSync,
    access,
    cpusFn,
    which: whichFn,
    checkPort,
    networkInterfacesFn = osNetworkInterfaces,
    execAdb,
    adbDevices,
    skipPorts = false,
  } = opts;
  const checks = [];
  const add = (id, label, status, detail, remediation = "") => {
    checks.push({ id, label, status, detail: s(detail), remediation: s(remediation) });
  };
  const accessFn = access || ((p, mode) => accessSync(p, mode));
  const executable = (p) => isExecutable(p, exists, accessFn);
  const which = (name) => {
    if (whichFn) {
      try {
        const r = whichFn(name, { demoDir, env });
        if (r === true) return name;
        return r ? String(r) : null;
      } catch { return null; }
    }
    return defaultWhich(name, { demoDir, env, exists, access: accessFn });
  };

  add("platform", "Operating system", platformName === "darwin" ? "pass" : "fail",
    platformName === "darwin" ? "macOS" : `found ${platformName || "unknown"}`,
    "Run this doctor on the Apple Silicon Mac that hosts the demo (macOS required).");
  add("arch", "CPU architecture", archName === "arm64" ? "pass" : "fail",
    archName === "arm64" ? "arm64 (Apple Silicon)" : `found ${archName || "unknown"}`,
    "Use an Apple Silicon Mac (M1 or later); MLX STT/TTS paths require arm64.");

  const nodeMajor = Number(/v?(\d+)/.exec(s(nodeVersion))?.[1]);
  add("node", "Node.js >= 22", Number.isFinite(nodeMajor) && nodeMajor >= 22 ? "pass" : "fail",
    `${s(nodeVersion) || "unknown"}${Number.isFinite(nodeMajor) ? ` (major ${nodeMajor})` : ""}`,
    "Install Node.js 22 or newer (e.g. via nvm or Homebrew), then re-run: node demo-doctor.mjs --offline");

  const chipLabel = s(chip) || detectChip(cpusFn);
  let ramValue = null;
  let ramError = "";
  try {
    ramValue = coerceRamGB({ ramGB, totalMemBytes });
  } catch (err) {
    ramError = err.message;
  }
  const ramText = ramValue === null ? "unknown" : `${Math.round(ramValue * 10) / 10} GiB`;
  add("chip-ram", "Chip and RAM", ramError ? "fail" : ramValue !== null && ramValue < 16 ? "warn" : "pass",
    `${chipLabel || "chip not detected"} · ${ramText} RAM`,
    ramError || "Give the demo a Mac with at least 16 GiB RAM; close other memory-heavy apps if the LLM swap-thrashes.");

  let profileEnv = null;
  try {
    profileEnv = chooseProfile({ chip: chipLabel, ramGB: ramValue ?? undefined, profile, env });
    const requested = requestedProfile(profile, env);
    const resolved = requested === "auto" ? autoProfileName(chipLabel, ramValue, cpusFn) : requested;
    add("profile-env", "Demo stream profile", "pass",
      `DEMO_PROFILE=${requested} -> ${resolved}: CLINIC_RASTER=${profileEnv.CLINIC_RASTER} CLINIC_BITRATE=${profileEnv.CLINIC_BITRATE} CLINIC_HOST_HZ=${profileEnv.CLINIC_HOST_HZ}`,
      "Set DEMO_PROFILE=auto|high|balanced|light, or override CLINIC_RASTER (1680/1792/2048/2176), CLINIC_BITRATE (8-60) or CLINIC_HOST_HZ (60/72/90) explicitly.");
  } catch (err) {
    add("profile-env", "Demo stream profile", "fail", err.message,
      "Set DEMO_PROFILE=auto|high|balanced|light, or override CLINIC_RASTER (1680/1792/2048/2176), CLINIC_BITRATE (8-60) or CLINIC_HOST_HZ (60/72/90) explicitly.");
  }

  // Check the STT service the clinic will actually start: reuse
  // start-clinic's own selection (CLINIC_STT_BACKEND, whisper by default)
  // instead of always requiring stt-mlx.py. An unknown backend is a failed
  // check carrying selectSttService's message, never a thrown doctor.
  let sttSelection = null;
  let sttError = "";
  try {
    sttSelection = selectSttService(env);
  } catch (err) {
    sttError = err.message;
  }
  if (sttError) {
    add("stt-selection", "STT backend selection", "fail", sttError,
      'Set CLINIC_STT_BACKEND="whisper" or CLINIC_STT_BACKEND="parakeet" (see start-clinic.mjs). The doctor downloads nothing and starts nothing.');
  }
  const isParakeetStt = !!sttSelection && sttSelection.script === "stt-parakeet.py";
  const supervisorFiles = sttSelection
    ? SUPERVISOR_FILES.map((f) => (f === "stt-mlx.py" ? sttSelection.script : f))
    : SUPERVISOR_FILES;
  const missingFiles = supervisorFiles.filter((f) => {
    try { return !exists(join(demoDir, f)); } catch { return true; }
  });
  add("supervisor-files", "Supervisor files (start-clinic paths)", missingFiles.length ? "fail" : "pass",
    missingFiles.length ? `missing: ${missingFiles.join(", ")}` : supervisorFiles.join(", "),
    "Run the doctor from the provisioned demo directory and restore missing files from this checkout (see README setup). The doctor downloads nothing.");

  const hostPath = resolveDemoPath(demoDir, s(env.CLINIC_HOST_BIN) || "../../bin/opencloudxr");
  add("host-binary", "OpenCloudXR host binary", executable(hostPath) ? "pass" : "fail",
    hostPath,
    "Build the host at ../../bin/opencloudxr (see repo README) or set CLINIC_HOST_BIN to a built Apple Silicon binary.");

  const sttPython = resolveDemoPath(demoDir, s(env.CLINIC_STT_PYTHON) || ".venv-mlx/bin/python");
  add("stt-python", "STT Python (.venv-mlx)", executable(sttPython) ? "pass" : "fail",
    sttPython,
    isParakeetStt
      ? "Provision the demo venv (uv venv .venv-mlx + requirements-mlx.txt, see STT-MLX.md) or set CLINIC_STT_PYTHON to a python with parakeet-mlx."
      : "Provision the demo venv (uv venv .venv-mlx + requirements-mlx.txt, see STT-MLX.md) or set CLINIC_STT_PYTHON to a python with mlx-whisper.");

  let ttsSelection = null;
  let ttsError = "";
  try {
    ttsSelection = selectTts({ env, demoDir, exists, readdir });
  } catch (err) {
    ttsError = err.message;
  }
  if (ttsError) {
    add("tts-selection", "TTS python/device selection", "fail", ttsError,
      "Fix the TTS inputs named above: provision .venv-tts-mlx + .models/kokoro-8bit, or set CLINIC_KOKORO_PYTHON / SPEECH_TTS_DEVICE consistently (see SPEECH.md).");
  } else {
    add("tts-selection", "TTS python/device selection", executable(ttsSelection.python) ? "pass" : "fail",
      `device=${ttsSelection.device} python=${ttsSelection.python}`,
      "Provision the selected TTS venv (see SPEECH.md) or point CLINIC_KOKORO_PYTHON at an existing python.");
  }

  const llamaName = s(env.CLINIC_LLAMA_BIN) || "llama-server";
  const llamaPath = which(llamaName);
  add("llama-server", "llama-server binary", llamaPath ? "pass" : "fail",
    llamaPath || `${llamaName} not found on PATH`,
    "Install/build llama.cpp for Apple Silicon so llama-server is on PATH, or set CLINIC_LLAMA_BIN to its full path.");

  let llmSelection = null;
  let llmError = "";
  try {
    llmSelection = selectLlm({ env, demoDir, totalMemBytes: ramValue === null ? undefined : ramValue * GB, exists, readdir });
  } catch (err) {
    llmError = err.message;
  }
  if (llmError) {
    add("llm-model", "LLM model (.models GGUF)", "fail", llmError,
      "Run make demo-setup from the repository root to provision the missing local models. Or provision .models/Qwen3-4B-Q4_K_M.gguf (or the cached Qwen3-4B / .models/Qwen3-30B-A3B-Q4_K_M.gguf on >=48GB Macs), or set CLINIC_GGUF to a local file. Doctor downloads nothing.");
  } else {
    let local4b = "";
    try { local4b = exists(join(demoDir, ".models", "Qwen3-4B-Q4_K_M.gguf")) ? "local 4B present; " : ""; } catch { local4b = ""; }
    add("llm-model", "LLM model (.models GGUF)", "pass",
      `${local4b}selected ${llmSelection.alias} (${llmSelection.size}) at ${llmSelection.gguf} [${llmSelection.reason}]`,
      "Run make demo-setup from the repository root to provision the missing local models. Or provision .models/Qwen3-4B-Q4_K_M.gguf (or the cached Qwen3-4B / .models/Qwen3-30B-A3B-Q4_K_M.gguf on >=48GB Macs), or set CLINIC_GGUF to a local file. Doctor downloads nothing.");
  }

  const kokoroComplete = (() => { try { return mlxModelComplete({ env, demoDir, exists }); } catch { return false; } })();
  const kokoroDir = resolveDemoPath(demoDir, s(env.KOKORO_MLX_DIR) || join(".models", "kokoro-8bit"));
  const kokoroStatus = kokoroComplete ? "pass" : (ttsSelection?.device === "mlx" || ttsError) ? "fail" : "warn";
  add("kokoro-model", "Kokoro TTS model (.models/kokoro-8bit)", kokoroStatus,
    kokoroComplete ? `${kokoroDir} complete (kokoro-v1_0.safetensors + voices/af_heart + voices/am_adam)` : `${kokoroDir} incomplete or missing`,
    "Run make demo-setup from the repository root to provision the missing local models. Or provision .models/kokoro-8bit with kokoro-v1_0.safetensors and voices/{af_heart,am_adam}.safetensors (see SPEECH.md), or keep the legacy Kokoro venv working.");

  if (isParakeetStt) {
    // Parakeet selected: a missing Whisper model is not a failure. Look for
    // the Parakeet model read-only (local dir or HF cache snapshot); the
    // clinic runs with HF_HUB_OFFLINE=1, so a missing model cannot be
    // downloaded at startup and the doctor downloads nothing either.
    const parakeet = findParakeetModel({ demoDir, env, exists, readdir });
    const parakeetRepo = resolveParakeetModelId(env).value;
    add("parakeet-model", "Parakeet STT model (parakeet-tdt-0.6b-v3)", parakeet ? "pass" : "fail",
      parakeet ? `${parakeet.path} [${parakeet.source}]` : `no local model found for ${parakeetRepo}`,
      `Pre-download ${parakeetRepo} once into a local directory or the Hugging Face cache while online, or copy it to a local directory and set PARAKEET_MODEL, STT_MODEL_PATH, or STT_MODEL to that directory: start-clinic.mjs runs with HF_HUB_OFFLINE=1, so the model must already be present locally and cannot be downloaded at startup. The doctor downloads nothing.`);
  } else {
    const whisper = findWhisperModel({ demoDir, env, exists, readdir });
    const whisperRepo = s(env.STT_MODEL) || DEFAULT_WHISPER_MODEL;
    let whisperDetail;
    if (whisper) {
      whisperDetail = `${whisper.path} [${whisper.source}]`;
    } else {
      const localDir = join(demoDir, ".models", "whisper-base.en-mlx");
      let localMissing = [];
      try {
        if (exists(localDir)) {
          localMissing = LOCAL_WHISPER_REQUIRED_FILES.filter((f) => {
            try { return !exists(join(localDir, f)); } catch { return true; }
          });
        }
      } catch { localMissing = []; }
      whisperDetail = localMissing.length
        ? `.models/whisper-base.en-mlx incomplete (missing: ${localMissing.join(", ")}); no complete model found for ${whisperRepo}`
        : `no local model found for ${whisperRepo}`;
    }
    add("whisper-model", "Whisper STT model (whisper-base.en-mlx)", whisper ? "pass" : "fail",
      whisperDetail,
      `Run make demo-setup from the repository root to provision the missing local models, including .models/whisper-base.en-mlx with both weights.npz and config.json. Or pre-fetch ${whisperRepo} into the local HF cache (see STT-MLX.md), or copy it to .models/whisper-base.en-mlx and set STT_MODEL_PATH=.models/whisper-base.en-mlx. Runtime stays offline.`);
  }

  const missingStaged = STAGED_BUNDLED_FILES.filter((f) => {
    try { return !exists(join(demoDir, f)); } catch { return true; }
  });
  add("actor-assets", "Staged bundled assets (actors, grooms, equipment, renderer)", missingStaged.length ? "fail" : "pass",
    missingStaged.length ? `missing: ${missingStaged.join(", ")}` : `${STAGED_BUNDLED_FILES.length} staged files present (actors, grooms, equipment, strand renderer)`,
    "Run make demo-setup from the repository root to stage the pinned bundled assets (assets/sha256.json) into public/.");

  const ffmpegPath = which("ffmpeg");
  add("ffmpeg", "ffmpeg binary", ffmpegPath ? "pass" : "warn",
    ffmpegPath || "ffmpeg not found on PATH",
    "Install ffmpeg (brew install ffmpeg) if you use --record; the live clinic itself does not require it.");
  const ffprobePath = which("ffprobe");
  add("ffprobe", "ffprobe binary", ffprobePath ? "pass" : "warn",
    ffprobePath || "ffprobe not found on PATH",
    "Install ffmpeg (brew install ffprobe is part of the ffmpeg formula) if you use --record.");

  if (skipPorts) {
    add("ports-free", "Clinic ports free", "skip", `skipped (${REQUIRED_PORTS.join(", ")})`, "Free these ports before npm run clinic: close any previous demo instance.");
  } else {
    const busy = [];
    const portCheck = checkPort || isPortFree;
    for (const port of REQUIRED_PORTS) {
      let free = false;
      try { free = await portCheck(port); } catch { free = false; }
      if (!free) busy.push(port);
    }
    add("ports-free", "Clinic ports free", busy.length ? "fail" : "pass",
      busy.length ? `busy: ${busy.join(", ")} (needed: ${REQUIRED_PORTS.join(", ")})` : `free: ${REQUIRED_PORTS.join(", ")}`,
      "Close the previous demo/clinic instance occupying the port (lsof -nP -iTCP:<port>), then retry.");
  }

  if (offline) {
    add("lan-address", "LAN address (Quest media)", "skip", "skipped by --offline",
      "Keep the Quest and this Mac on the same LAN/Wi-Fi; the media stream uses WebTransport to the Mac over the network.");
    add("udp-4433", "WebTransport UDP 4433 hint", "skip", "skipped by --offline (doctor sends no packets)",
      `Allow incoming UDP ${WEBTRANSPORT_UDP_PORT} for the opencloudxr host binary (macOS Firewall), disable AP/client isolation, and keep Quest + Mac on the same LAN.`);
    add("adb-quest", "adb Quest discovery", "skip", "skipped by --offline",
      "Connect the Quest by USB, enable USB debugging / developer mode, authorize this Mac, then re-run without --offline.");
  } else {
    let lanAddresses = [];
    try {
      const ifaces = networkInterfacesFn() || {};
      for (const list of Object.values(ifaces)) {
        for (const iface of list || []) {
          if (iface && !iface.internal && (iface.family === "IPv4" || iface.family === 4) && iface.address) lanAddresses.push(iface.address);
        }
      }
    } catch { lanAddresses = []; }
    add("lan-address", "LAN address (Quest media)", lanAddresses.length ? "pass" : "warn",
      lanAddresses.length ? lanAddresses.join(", ") : "no non-loopback IPv4 address found",
      "Connect this Mac to the same LAN/Wi-Fi as the Quest (WebTransport media needs a routable LAN address).");

    add("udp-4433", "WebTransport UDP 4433 hint", "warn",
      `default WebTransport media port is UDP ${WEBTRANSPORT_UDP_PORT}; not probed (doctor sends no packets)`,
      `Allow incoming UDP ${WEBTRANSPORT_UDP_PORT} for the opencloudxr host binary (macOS Firewall), disable AP/client isolation, and keep Quest + Mac on the same LAN. If media stays black, check the live wt port in /api/status.`);

    const adbName = s(env.CLINIC_ADB_BIN) || s(env.ADB) || "adb";
    const adbPath = which(adbName);
    if (!adbPath) {
      add("adb-quest", "adb Quest discovery", "fail", `${adbName} not found on PATH`,
        "Install Android platform-tools so adb is on PATH (or set CLINIC_ADB_BIN), connect the Quest by USB, then retry.");
    } else {
      try {
        const raw = adbDevices ? await adbDevices() : await (execAdb || defaultExecAdb)(adbPath, ["devices", "-l"]);
        const devices = parseAdbDevices(raw);
        const readyQuest = devices.filter((d) => d.state === "device" && /quest/i.test(d.detail));
        const readyAny = devices.filter((d) => d.state === "device");
        const blocked = devices.filter((d) => d.state === "unauthorized" || d.state === "offline");
        if (readyQuest.length) {
          add("adb-quest", "adb Quest discovery", "pass", `${readyQuest.length} Quest device(s) ready via adb`, "Keep the Quest awake and USB-authorized; run npm run quest in a second terminal.");
        } else if (readyAny.length) {
          add("adb-quest", "adb Quest discovery", "warn", "adb sees a device, but none looks like a Quest",
            "Connect the Quest (not another Android device), enable USB debugging, and authorize this Mac.");
        } else if (blocked.length) {
          add("adb-quest", "adb Quest discovery", "warn", `Quest not ready (${blocked.map((d) => d.state).join(", ")})`,
            "Unlock the Quest, accept the USB-debugging authorization prompt on the headset, and retry adb devices.");
        } else {
          add("adb-quest", "adb Quest discovery", "warn", "no adb devices found",
            "Connect the Quest by USB, enable USB debugging / developer mode, authorize this Mac, and keep it awake.");
        }
      } catch (err) {
        add("adb-quest", "adb Quest discovery", "warn", `adb discovery failed: ${s(err?.message).split("\n")[0] || "unknown error"}`,
          "Check adb is installed and the Quest is connected by USB with USB debugging authorized, then retry.");
      }
    }
  }

  const summary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const c of checks) summary[c.status] = (summary[c.status] || 0) + 1;
  return {
    ok: summary.fail === 0,
    demoDir,
    offline: !!offline,
    profile: profileEnv,
    summary,
    checks,
  };
}

export const diagnoseDemo = runDoctor;
export const runDiagnostics = runDoctor;

export function formatReport(result) {
  const lines = [
    `Clinical exam demo doctor (${result.offline ? "offline" : "online"}) — ${result.ok ? "OK" : "issues found"}`,
    `demoDir: ${result.demoDir}`,
  ];
  if (result.profile) {
    lines.push(`profile: CLINIC_RASTER=${result.profile.CLINIC_RASTER} CLINIC_BITRATE=${result.profile.CLINIC_BITRATE} CLINIC_HOST_HZ=${result.profile.CLINIC_HOST_HZ}`);
  }
  for (const c of result.checks) {
    lines.push(`[${c.status.toUpperCase()}] ${c.label}: ${c.detail}`);
    if (c.status !== "pass" && c.remediation) lines.push(`       Fix: ${c.remediation}`);
  }
  const { pass, warn, fail, skip } = result.summary;
  lines.push(`Summary: ${pass} pass, ${warn} warn, ${fail} fail, ${skip} skip`);
  return lines.join("\n");
}

export function parseArgs(argv = []) {
  const out = { offline: false, json: false, help: false, profile: undefined, demoDir: undefined, skipPorts: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const takeValue = (flag) => {
      if (arg.includes("=")) return arg.slice(arg.indexOf("=") + 1);
      const next = argv[++i];
      if (!next || next.startsWith("--")) throw Error(`${flag} needs a value. Usage: node demo-doctor.mjs --offline [--json] [--profile auto|high|balanced|light]`);
      return next;
    };
    if (arg === "--offline" || arg === "--no-network") out.offline = true;
    else if (arg === "--json") out.json = true;
    else if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg === "--skip-ports") out.skipPorts = true;
    else if (arg === "--profile" || arg.startsWith("--profile=")) out.profile = takeValue("--profile");
    else if (arg === "--demo-profile" || arg.startsWith("--demo-profile=")) out.profile = takeValue("--demo-profile");
    else if (arg === "--demo-dir" || arg.startsWith("--demo-dir=")) out.demoDir = takeValue("--demo-dir");
    else throw Error(`Unknown argument ${arg}. Usage: node demo-doctor.mjs --offline [--json] [--profile auto|high|balanced|light] [--demo-dir <path>]`);
  }
  return out;
}

export const USAGE = "Usage: node demo-doctor.mjs [--offline] [--json] [--profile auto|high|balanced|light] [--demo-dir <path>] [--skip-ports]\n" +
  "Checks the provisioned Apple Silicon clinical demo from its demo directory.\n" +
  "--offline skips Quest/adb and LAN/WebTransport checks; no services are started and nothing is downloaded.";

export async function main(argv = process.argv.slice(2), io = {}) {
  const print = io.print || ((line) => console.log(line));
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    print(err.message);
    return 2;
  }
  if (args.help) {
    print(USAGE);
    return 0;
  }
  const result = await runDoctor({
    demoDir: args.demoDir || DEMO_DIR,
    offline: args.offline,
    profile: args.profile,
    skipPorts: args.skipPorts,
  });
  print(args.json ? JSON.stringify(result, null, 2) : formatReport(result));
  return result.ok ? 0 : 1;
}

const invokedAsScript = (() => {
  try {
    const entry = process.argv[1] || "";
    return !!entry && (pathToFileURL(entry).href === import.meta.url || entry.endsWith("/demo-doctor.mjs") || entry === "demo-doctor.mjs");
  } catch {
    return false;
  }
})();
if (invokedAsScript) {
  main().then((code) => { process.exitCode = code; }).catch((err) => {
    console.error(err?.message || err);
    process.exitCode = 1;
  });
}
