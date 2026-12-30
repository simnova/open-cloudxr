// Clinic supervisor profile: local LLM + TTS selection (offline only).
// Auto: prefer .models/Qwen3-30B-A3B-Q4_K_M.gguf when >=48GB RAM and present,
// else cached Qwen3-4B baseline. Auto TTS: --device mlx when the local
// .venv-tts-mlx + .models/kokoro-8bit pair is complete (see kokoro_mlx.py).
import { existsSync, readdirSync } from "node:fs";
import { homedir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const LLM_30B_GGUF = "Qwen3-30B-A3B-Q4_K_M.gguf";
export const LLM_30B_ALIAS = "qwen3-30b-a3b";
export const LLM_4B_GGUF = "Qwen3-4B-Q4_K_M.gguf";
export const LLM_4B_ALIAS = "qwen3-4b";
export const MIN_30B_MEM_BYTES = 48 * 1024 ** 3;
export const READY_TIMEOUT_MS = 4 * 60 * 1000;
export const TTS_DEVICES = ["auto", "cpu", "mps", "mlx"];
export const CLINIC_RASTERS = [1680, 1792, 2048, 2176];
export const DEFAULT_CLINIC_RASTER = 1792;
export const DEFAULT_CLINIC_BITRATE = 18;
export const MIN_CLINIC_BITRATE = 8;
export const MAX_CLINIC_BITRATE = 60;

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const s = (v) => (v ?? "").toString().trim();
const ok = (exists, p) => { try { return !!exists(p); } catch { return false; } };

function hf4bRoot(env) {
  return join(
    s(env.HF_HUB_CACHE) ||
      join(s(env.HF_HOME) || join(homedir(), ".cache", "huggingface"), "hub"),
    "models--Qwen--Qwen3-4B-GGUF",
    "snapshots",
  );
}

export function find4bGguf({ env = process.env, demoDir = DEMO_DIR, exists = existsSync, readdir = readdirSync } = {}) {
  const local = join(demoDir, ".models", LLM_4B_GGUF);
  if (ok(exists, local)) return local;
  const root = hf4bRoot(env);
  try {
    for (const id of readdir(root)) {
      const p = join(root, id, LLM_4B_GGUF);
      if (ok(exists, p)) return p;
    }
  } catch { /* cache absent -> null below */ }
  return null;
}

function aliasToSize(alias) {
  const a = s(alias).toLowerCase();
  if (["30b", LLM_30B_ALIAS, "qwen3-30b", "qwen3-30b-a3b-q4_k_m"].includes(a)) return "30b";
  if (["4b", LLM_4B_ALIAS, "qwen3-4b-q4_k_m"].includes(a)) return "4b";
  return null;
}

function guessAlias(path) {
  const base = s(path).toLowerCase();
  if (base.includes("30b")) return LLM_30B_ALIAS;
  return LLM_4B_ALIAS;
}

export function selectLlm({ env = process.env, demoDir = DEMO_DIR, totalMemBytes, exists = existsSync, readdir = readdirSync } = {}) {
  const total = totalMemBytes ?? totalmem();
  const explicit = s(env.CLINIC_GGUF);
  if (explicit) {
    if (!ok(exists, explicit)) throw Error(`CLINIC_GGUF not found: ${explicit}. Set it to a local .gguf file (no downloads).`);
    const alias = s(env.CLINIC_LLM_MODEL) || guessAlias(explicit);
    return { gguf: explicit, alias, size: aliasToSize(alias) ?? (guessAlias(explicit).includes("30") ? "30b" : "4b"), reason: "explicit CLINIC_GGUF" };
  }
  const sizeRaw = s(env.CLINIC_LLM_SIZE).toLowerCase();
  const modelRaw = s(env.CLINIC_LLM_MODEL);
  let size = null;
  if (sizeRaw) {
    if (sizeRaw !== "4b" && sizeRaw !== "30b") throw Error(`Invalid CLINIC_LLM_SIZE=${env.CLINIC_LLM_SIZE}. Use 4b or 30b.`);
    size = sizeRaw;
  }
  if (modelRaw) {
    const fromModel = aliasToSize(modelRaw);
    if (!fromModel) throw Error(`Unknown CLINIC_LLM_MODEL=${modelRaw}. Use ${LLM_4B_ALIAS} or ${LLM_30B_ALIAS} (or CLINIC_LLM_SIZE=4b|30b).`);
    if (size && size !== fromModel) throw Error(`CLINIC_LLM_SIZE=${size} conflicts with CLINIC_LLM_MODEL=${modelRaw}. Align them or unset one.`);
    size = fromModel;
  }
  if (size === "30b") {
    const p = join(demoDir, ".models", LLM_30B_GGUF);
    if (!ok(exists, p)) throw Error(`CLINIC_LLM_SIZE=30b requested but missing ${p}. Provision .models/${LLM_30B_GGUF} or unset the override.`);
    return { gguf: p, alias: LLM_30B_ALIAS, size: "30b", reason: "explicit size/model override" };
  }
  if (size === "4b") {
    const p = find4bGguf({ env, demoDir, exists, readdir });
    if (!p) throw Error(`CLINIC_LLM_SIZE=4b requested but no cached Qwen3-4B found. Expected .models/${LLM_4B_GGUF} or HF cache ${hf4bRoot(env)}/<snap>/${LLM_4B_GGUF}. Set CLINIC_GGUF to a local file.`);
    return { gguf: p, alias: LLM_4B_ALIAS, size: "4b", reason: "explicit size/model override" };
  }
  const p30 = join(demoDir, ".models", LLM_30B_GGUF);
  const has30 = ok(exists, p30);
  const p4 = find4bGguf({ env, demoDir, exists, readdir });
  const ramOk = total >= MIN_30B_MEM_BYTES;
  if (has30 && ramOk) return { gguf: p30, alias: LLM_30B_ALIAS, size: "30b", reason: `auto: >=48GB RAM + local 30B` };
  if (p4) return { gguf: p4, alias: LLM_4B_ALIAS, size: "4b", reason: has30 ? "auto: 30B present but RAM <48GB, fallback cached 4B" : "auto: 30B unavailable, fallback cached 4B" };
  if (has30) return { gguf: p30, alias: LLM_30B_ALIAS, size: "30b", reason: "auto: only 30B available (RAM <48GB, may be slow)" };
  throw Error(`No local LLM found. Provision demo/.models/${LLM_30B_GGUF} or a cached Qwen3-4B (${hf4bRoot(env)}/<snap>/${LLM_4B_GGUF}), or set CLINIC_GGUF to a local file. No downloads.`);
}

export function resolveMlxDir({ env = process.env, demoDir = DEMO_DIR } = {}) {
  const raw = s(env.KOKORO_MLX_DIR);
  if (!raw) return join(demoDir, ".models", "kokoro-8bit");
  return raw.startsWith("/") ? raw : join(demoDir, raw);
}

export function mlxModelComplete({ env = process.env, demoDir = DEMO_DIR, exists = existsSync } = {}) {
  const base = resolveMlxDir({ env, demoDir });
  return ["kokoro-v1_0.safetensors", join("voices", "af_heart.safetensors"), join("voices", "am_adam.safetensors")]
    .every((f) => ok(exists, join(base, f)));
}

export function mlxVenvComplete({ demoDir = DEMO_DIR, exists = existsSync, readdir = readdirSync } = {}) {
  const venv = join(demoDir, ".venv-tts-mlx");
  if (!ok(exists, join(venv, "bin", "python"))) return false;
  if (!ok(exists, join(venv, "pyvenv.cfg"))) return false;
  try {
    for (const py of readdir(join(venv, "lib"))) {
      if (ok(exists, join(venv, "lib", py, "site-packages", "mlx_audio"))) return true;
    }
  } catch { /* lib unreadable -> incomplete */ }
  return false;
}

const LEGACY_KOKORO = () => join(homedir(), ".openclinxr-tools", "kokoro", "venv", "bin", "python");

export function mlxPythonPath(demoDir = DEMO_DIR) {
  return join(demoDir, ".venv-tts-mlx", "bin", "python");
}

export function isDemoMlxPython(python, demoDir = DEMO_DIR) {
  return s(python) === mlxPythonPath(demoDir);
}

// TTS launch matrix (venvs are NOT interchangeable):
//   .venv-tts-mlx (torch-free, mlx-audio only) runs device=mlx only.
//   legacy kokoro venv (torch+kokoro, no mlx_audio) runs auto|cpu|mps only.
// Rules: explicit SPEECH_TTS_DEVICE cpu|mps|auto pins the legacy python
// unless CLINIC_KOKORO_PYTHON is also explicit; auto selects mlx only when
// the local venv + model pair is complete, else legacy+auto; explicit
// CLINIC_KOKORO_PYTHON alone is assumed legacy unless it points at the
// demo .venv-tts-mlx python; device=mlx without the local MLX venv fails
// unless an explicit python takes responsibility.
export function selectTts({ env = process.env, demoDir = DEMO_DIR, exists = existsSync, readdir = readdirSync } = {}) {
  const venvOk = mlxVenvComplete({ demoDir, exists, readdir });
  const modelOk = mlxModelComplete({ env, demoDir, exists });
  const mlxReady = venvOk && modelOk;
  const mlxPython = mlxPythonPath(demoDir);
  const legacyPython = LEGACY_KOKORO();
  const explicitPy = s(env.CLINIC_KOKORO_PYTHON);
  const rawDevice = s(env.SPEECH_TTS_DEVICE).toLowerCase();

  if (rawDevice && !TTS_DEVICES.includes(rawDevice)) {
    throw Error(`Invalid SPEECH_TTS_DEVICE=${env.SPEECH_TTS_DEVICE}. Use auto|cpu|mps|mlx.`);
  }
  if (explicitPy && !ok(exists, explicitPy)) {
    throw Error(`CLINIC_KOKORO_PYTHON not found: ${explicitPy}. Set it to a local TTS venv python.`);
  }

  // Both overrides explicit: honor the pair; only validate the mlx model.
  if (explicitPy && rawDevice) {
    if (rawDevice === "mlx" && !modelOk) {
      throw Error(`SPEECH_TTS_DEVICE=mlx requested but ${resolveMlxDir({ env, demoDir })} is incomplete (need kokoro-v1_0.safetensors + voices/af_heart + voices/am_adam). Provision the local model or unset the override. No downloads.`);
    }
    return { python: explicitPy, device: rawDevice, reason: "explicit CLINIC_KOKORO_PYTHON + explicit SPEECH_TTS_DEVICE" };
  }

  // Explicit python alone: assumed legacy (torch path) unless it is the
  // demo MLX venv python, which can only run the mlx backend.
  if (explicitPy && !rawDevice) {
    if (isDemoMlxPython(explicitPy, demoDir)) {
      if (!mlxReady) {
        const why = !venvOk ? "local .venv-tts-mlx is incomplete (need bin/python + pyvenv.cfg + lib/*/site-packages/mlx_audio)"
          : "local MLX model is incomplete (need kokoro-v1_0.safetensors + voices/af_heart + voices/am_adam)";
        throw Error(`CLINIC_KOKORO_PYTHON points at the demo MLX venv but ${why}. Provision it or unset the override. No downloads.`);
      }
      return { python: explicitPy, device: "mlx", reason: "explicit demo MLX python + complete local MLX model" };
    }
    return { python: explicitPy, device: "auto", reason: "explicit CLINIC_KOKORO_PYTHON assumed legacy (torch), device auto" };
  }

  // Explicit device alone: cpu|mps|auto always use the legacy torch venv
  // (the MLX venv has no torch/kokoro); mlx requires the MLX venv + model.
  if (rawDevice === "cpu" || rawDevice === "mps" || rawDevice === "auto") {
    return { python: legacyPython, device: rawDevice, reason: "explicit SPEECH_TTS_DEVICE runs on legacy kokoro venv (MLX venv is torch-free)" };
  }
  if (rawDevice === "mlx") {
    if (!venvOk) {
      throw Error(`SPEECH_TTS_DEVICE=mlx requested but local .venv-tts-mlx is incomplete (need bin/python + pyvenv.cfg + lib/*/site-packages/mlx_audio). Provision the demo MLX venv or set CLINIC_KOKORO_PYTHON to a python with mlx_audio. No downloads.`);
    }
    if (!modelOk) {
      throw Error(`SPEECH_TTS_DEVICE=mlx requested but ${resolveMlxDir({ env, demoDir })} is incomplete (need kokoro-v1_0.safetensors + voices/af_heart + voices/am_adam). Provision the local model or unset the override. No downloads.`);
    }
    return { python: mlxPython, device: "mlx", reason: "explicit SPEECH_TTS_DEVICE=mlx with complete local MLX venv + model" };
  }

  // Auto: mlx only when the venv + model pair is complete; otherwise the
  // legacy torch venv resolves mps/cpu itself (MLX venv cannot run it).
  if (mlxReady) {
    return { python: mlxPython, device: "mlx", reason: "auto: complete .venv-tts-mlx + .models/kokoro-8bit" };
  }
  return { python: legacyPython, device: "auto", reason: "auto: local MLX resources incomplete, tts-local resolves mps/cpu" };
}

export function selectStream({ env = process.env } = {}) {
  const rasterRaw = s(env.CLINIC_RASTER);
  const bitrateRaw = s(env.CLINIC_BITRATE);
  let raster = DEFAULT_CLINIC_RASTER;
  let rasterReason = "default raster 1792";
  if (rasterRaw) {
    if (!/^\d+$/.test(rasterRaw)) {
      throw Error(`Invalid CLINIC_RASTER=${env.CLINIC_RASTER}. Use 1680, 1792, 2048, or 2176.`);
    }
    const parsed = Number(rasterRaw);
    if (!CLINIC_RASTERS.includes(parsed)) {
      throw Error(`Unsupported CLINIC_RASTER=${env.CLINIC_RASTER}. Use 1680, 1792, 2048, or 2176.`);
    }
    raster = parsed;
    rasterReason = "explicit CLINIC_RASTER";
  }
  let bitrate = DEFAULT_CLINIC_BITRATE;
  let bitrateReason = "default bitrate 18";
  if (bitrateRaw) {
    if (!/^\d+$/.test(bitrateRaw)) {
      throw Error(`Invalid CLINIC_BITRATE=${env.CLINIC_BITRATE}. Use an integer Mbps in [${MIN_CLINIC_BITRATE}, ${MAX_CLINIC_BITRATE}].`);
    }
    const parsed = Number(bitrateRaw);
    if (!Number.isSafeInteger(parsed) || parsed < MIN_CLINIC_BITRATE || parsed > MAX_CLINIC_BITRATE) {
      throw Error(`Unsupported CLINIC_BITRATE=${env.CLINIC_BITRATE}. Use an integer Mbps in [${MIN_CLINIC_BITRATE}, ${MAX_CLINIC_BITRATE}].`);
    }
    bitrate = parsed;
    bitrateReason = "explicit CLINIC_BITRATE";
  }
  const foveation = s(env.CLINIC_FOVEATION) || "auto";
  if (foveation !== "auto" && foveation !== "off") {
    throw Error(`Invalid CLINIC_FOVEATION=${env.CLINIC_FOVEATION}. Use auto or off.`);
  }
  return { raster, bitrate, foveation, reason: `${rasterReason} + ${bitrateReason}` };
}

export function selectClinicProfile(opts = {}) {
  const llm = selectLlm(opts);
  const tts = selectTts(opts);
  const stream = selectStream(opts);
  return { llm, tts, stream };
}

export function describeProfile(p) {
  const base = `LLM ${p.llm.alias} (${p.llm.size}, ${p.llm.gguf}) [${p.llm.reason}] | TTS device=${p.tts.device} python=${p.tts.python} [${p.tts.reason}]`;
  if (!p.stream) return base;
  return `${base} | Stream raster=${p.stream.raster} bitrate=${p.stream.bitrate} [${p.stream.reason}]`;
}
