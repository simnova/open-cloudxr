// Offline profile-selection tests (temp dirs only, no launches, no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLINIC_RASTERS,
  DEFAULT_CLINIC_BITRATE,
  DEFAULT_CLINIC_RASTER,
  MAX_CLINIC_BITRATE,
  MIN_CLINIC_BITRATE,
  LLM_30B_ALIAS,
  LLM_30B_GGUF,
  LLM_4B_ALIAS,
  LLM_4B_GGUF,
  MIN_30B_MEM_BYTES,
  READY_TIMEOUT_MS,
  describeProfile,
  find4bGguf,
  isDemoMlxPython,
  mlxModelComplete,
  mlxPythonPath,
  mlxVenvComplete,
  selectClinicProfile,
  selectLlm,
  selectStream,
  selectTts,
} from "../clinic-profile.mjs";

const GB = 1024 ** 3;
const touch = (p) => { mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, "x"); };
const demo = () => mkdtempSync(join(tmpdir(), "clinic-"));
const put30b = (d) => touch(join(d, ".models", LLM_30B_GGUF));
const putMlxModel = (d) => {
  touch(join(d, ".models", "kokoro-8bit", "kokoro-v1_0.safetensors"));
  touch(join(d, ".models", "kokoro-8bit", "voices", "af_heart.safetensors"));
  touch(join(d, ".models", "kokoro-8bit", "voices", "am_adam.safetensors"));
};
const putMlxVenv = (d) => {
  touch(join(d, ".venv-tts-mlx", "bin", "python"));
  touch(join(d, ".venv-tts-mlx", "pyvenv.cfg"));
  touch(join(d, ".venv-tts-mlx", "lib", "python3.13", "site-packages", "mlx_audio", "__init__.py"));
};
const putHf4b = (cache) => touch(join(cache, "models--Qwen--Qwen3-4B-GGUF", "snapshots", "snap1", LLM_4B_GGUF));

test("READY_TIMEOUT_MS is 4min for cold start", () => {
  assert.equal(READY_TIMEOUT_MS, 4 * 60 * 1000);
});

test("auto prefers 30B on >=48GB RAM when present", () => {
  const d = demo();
  put30b(d);
  const llm = selectLlm({ env: {}, demoDir: d, totalMemBytes: 64 * GB });
  assert.equal(llm.gguf, join(d, ".models", LLM_30B_GGUF));
  assert.equal(llm.alias, LLM_30B_ALIAS);
  assert.equal(llm.size, "30b");
});

test("auto falls back to cached 4B when RAM <48GB or 30B missing", () => {
  const d = demo();
  put30b(d);
  const cache = mkdtempSync(join(tmpdir(), "hf-"));
  putHf4b(cache);
  const lowRam = selectLlm({ env: { HF_HUB_CACHE: cache }, demoDir: d, totalMemBytes: 16 * GB });
  assert.equal(lowRam.alias, LLM_4B_ALIAS);
  assert.equal(lowRam.size, "4b");
  const no30 = selectLlm({ env: { HF_HUB_CACHE: cache }, demoDir: demo(), totalMemBytes: 64 * GB });
  assert.equal(no30.alias, LLM_4B_ALIAS);
});

test("auto with only low-RAM 30B still selects it; with neither throws helpfully", () => {
  const d = demo();
  put30b(d);
  const only = selectLlm({ env: { HF_HUB_CACHE: demo() }, demoDir: d, totalMemBytes: 8 * GB });
  assert.equal(only.size, "30b");
  assert.throws(() => selectLlm({ env: { HF_HUB_CACHE: demo() }, demoDir: demo(), totalMemBytes: 64 * GB }), /No local LLM found/);
});

test("explicit CLINIC_GGUF wins; missing file fails helpfully", () => {
  const d = demo();
  const gguf = join(d, "custom.gguf");
  touch(gguf);
  const llm = selectLlm({ env: { CLINIC_GGUF: gguf }, demoDir: d, totalMemBytes: 8 * GB });
  assert.equal(llm.gguf, gguf);
  assert.throws(() => selectLlm({ env: { CLINIC_GGUF: join(d, "nope.gguf") }, demoDir: d }), /CLINIC_GGUF not found/);
});

test("CLINIC_LLM_SIZE / CLINIC_LLM_MODEL overrides + conflicts fail helpfully", () => {
  const d = demo();
  put30b(d);
  const cache = mkdtempSync(join(tmpdir(), "hf-"));
  putHf4b(cache);
  const env = { HF_HUB_CACHE: cache };
  assert.equal(selectLlm({ env: { ...env, CLINIC_LLM_SIZE: "30b" }, demoDir: d }).size, "30b");
  assert.equal(selectLlm({ env: { ...env, CLINIC_LLM_SIZE: "4b" }, demoDir: demo() }).size, "4b");
  assert.equal(selectLlm({ env: { ...env, CLINIC_LLM_MODEL: LLM_30B_ALIAS }, demoDir: d }).size, "30b");
  assert.throws(() => selectLlm({ env: { CLINIC_LLM_SIZE: "70b" }, demoDir: d }), /Invalid CLINIC_LLM_SIZE/);
  assert.throws(() => selectLlm({ env: { CLINIC_LLM_MODEL: "qwen9-99b" }, demoDir: d }), /Unknown CLINIC_LLM_MODEL/);
  assert.throws(() => selectLlm({ env: { CLINIC_LLM_SIZE: "4b", CLINIC_LLM_MODEL: LLM_30B_ALIAS }, demoDir: d }), /conflicts/);
  assert.throws(() => selectLlm({ env: { CLINIC_LLM_SIZE: "30b" }, demoDir: demo() }), /missing .*30b|requested but missing/);
  assert.throws(() => selectLlm({ env: { CLINIC_LLM_SIZE: "4b", HF_HUB_CACHE: demo() }, demoDir: demo() }), /no cached Qwen3-4B/i);
});

test("find4bGguf prefers demo .models over HF cache", () => {
  const d = demo();
  const cache = mkdtempSync(join(tmpdir(), "hf-"));
  putHf4b(cache);
  touch(join(d, ".models", LLM_4B_GGUF));
  assert.equal(find4bGguf({ env: { HF_HUB_CACHE: cache }, demoDir: d }), join(d, ".models", LLM_4B_GGUF));
});

test("TTS auto prefers mlx when venv + model complete; else auto", () => {
  const full = demo();
  putMlxVenv(full);
  putMlxModel(full);
  assert.ok(mlxVenvComplete({ demoDir: full }));
  assert.ok(mlxModelComplete({ demoDir: full }));
  const tts = selectTts({ env: {}, demoDir: full });
  assert.equal(tts.device, "mlx");
  assert.equal(tts.python, join(full, ".venv-tts-mlx", "bin", "python"));

  const bare = demo(); // incomplete installs
  assert.equal(mlxVenvComplete({ demoDir: bare }), false);
  assert.equal(mlxModelComplete({ demoDir: bare }), false);
  assert.equal(selectTts({ env: {}, demoDir: bare }).device, "auto");

  const noVoices = demo(); // model missing one voice -> incomplete
  putMlxVenv(noVoices);
  touch(join(noVoices, ".models", "kokoro-8bit", "kokoro-v1_0.safetensors"));
  touch(join(noVoices, ".models", "kokoro-8bit", "voices", "af_heart.safetensors"));
  assert.equal(mlxModelComplete({ demoDir: noVoices }), false);
  assert.equal(selectTts({ env: {}, demoDir: noVoices }).device, "auto");

  const noPkg = demo(); // venv missing mlx_audio marker -> incomplete
  touch(join(noPkg, ".venv-tts-mlx", "bin", "python"));
  touch(join(noPkg, ".venv-tts-mlx", "pyvenv.cfg"));
  putMlxModel(noPkg);
  assert.equal(mlxVenvComplete({ demoDir: noPkg }), false);
  assert.equal(selectTts({ env: {}, demoDir: noPkg }).device, "auto");
});

test("TTS overrides respected; bad explicit choices fail helpfully", () => {
  const d = demo();
  putMlxVenv(d);
  putMlxModel(d);
  const py = join(d, "kokoro-py");
  touch(py);
  assert.equal(selectTts({ env: { CLINIC_KOKORO_PYTHON: py }, demoDir: d }).python, py);
  assert.equal(selectTts({ env: { SPEECH_TTS_DEVICE: "cpu" }, demoDir: d }).device, "cpu");
  assert.throws(() => selectTts({ env: { CLINIC_KOKORO_PYTHON: join(d, "missing") }, demoDir: d }), /CLINIC_KOKORO_PYTHON not found/);
  assert.throws(() => selectTts({ env: { SPEECH_TTS_DEVICE: "cuda" }, demoDir: d }), /Invalid SPEECH_TTS_DEVICE/);
  assert.throws(() => selectTts({ env: { SPEECH_TTS_DEVICE: "mlx" }, demoDir: demo() }), /incomplete/);
});

test("explicit cpu|mps|auto pins legacy python even when MLX is complete", () => {
  const d = demo();
  putMlxVenv(d);
  putMlxModel(d);
  const legacy = join(homedir(), ".openclinxr-tools", "kokoro", "venv", "bin", "python");
  for (const device of ["cpu", "mps", "auto"]) {
    const tts = selectTts({ env: { SPEECH_TTS_DEVICE: device }, demoDir: d });
    assert.equal(tts.device, device);
    assert.equal(tts.python, legacy);
  }
  // Explicit python wins over the legacy pin.
  const custom = join(d, "custom-py");
  touch(custom);
  for (const device of ["cpu", "mps", "auto"]) {
    const tts = selectTts({ env: { SPEECH_TTS_DEVICE: device, CLINIC_KOKORO_PYTHON: custom }, demoDir: d });
    assert.equal(tts.python, custom);
    assert.equal(tts.device, device);
  }
});

test("auto with MLX venv but missing model falls back to legacy python", () => {
  const d = demo();
  putMlxVenv(d); // venv complete, model absent
  assert.ok(mlxVenvComplete({ demoDir: d }));
  assert.equal(mlxModelComplete({ demoDir: d }), false);
  const tts = selectTts({ env: {}, demoDir: d });
  assert.equal(tts.device, "auto");
  assert.equal(tts.python, join(homedir(), ".openclinxr-tools", "kokoro", "venv", "bin", "python"));
  assert.notEqual(tts.python, mlxPythonPath(d));
});

test("explicit CLINIC_KOKORO_PYTHON alone is legacy unless it is the demo MLX python", () => {
  const d = demo();
  putMlxVenv(d);
  putMlxModel(d);
  const custom = join(d, "legacy-py");
  touch(custom);
  const assumed = selectTts({ env: { CLINIC_KOKORO_PYTHON: custom }, demoDir: d });
  assert.equal(assumed.python, custom);
  assert.equal(assumed.device, "auto");

  const mlxPy = mlxPythonPath(d);
  assert.ok(isDemoMlxPython(mlxPy, d));
  assert.equal(isDemoMlxPython(custom, d), false);
  const mlx = selectTts({ env: { CLINIC_KOKORO_PYTHON: mlxPy }, demoDir: d });
  assert.equal(mlx.python, mlxPy);
  assert.equal(mlx.device, "mlx");

  const broken = demo();
  putMlxVenv(broken); // venv present, model missing -> explicit MLX python cannot run torch path
  assert.throws(() => selectTts({ env: { CLINIC_KOKORO_PYTHON: mlxPythonPath(broken) }, demoDir: broken }), /MLX/);
});

test("device=mlx without MLX venv fails unless explicit python takes responsibility", () => {
  const d = demo();
  putMlxModel(d); // model complete, venv absent
  assert.equal(mlxVenvComplete({ demoDir: d }), false);
  assert.throws(() => selectTts({ env: { SPEECH_TTS_DEVICE: "mlx" }, demoDir: d }), /.venv-tts-mlx is incomplete/);
  const custom = join(d, "bring-your-own-py");
  touch(custom);
  const bypass = selectTts({ env: { SPEECH_TTS_DEVICE: "mlx", CLINIC_KOKORO_PYTHON: custom }, demoDir: d });
  assert.equal(bypass.python, custom);
  assert.equal(bypass.device, "mlx");
  // mlx device still requires the local model even with explicit python.
  const noModel = demo();
  touch(join(noModel, "other-py"));
  assert.throws(
    () => selectTts({ env: { SPEECH_TTS_DEVICE: "mlx", CLINIC_KOKORO_PYTHON: join(noModel, "other-py") }, demoDir: noModel }),
    /is incomplete/,
  );
});

test("MIN_30B_MEM_BYTES is 48GB; profile describes engines", () => {
  assert.equal(MIN_30B_MEM_BYTES, 48 * GB);
  const d = demo();
  put30b(d);
  putMlxVenv(d);
  putMlxModel(d);
  const p = selectClinicProfile({ env: {}, demoDir: d, totalMemBytes: 64 * GB });
  assert.ok(existsSync(p.llm.gguf));
  const line = describeProfile(p);
  assert.match(line, /qwen3-30b-a3b/);
  assert.match(line, /device=mlx/);
});

test("stream defaults to raster 1792 + bitrate 18", () => {
  assert.deepEqual(CLINIC_RASTERS, [1680, 1792, 2048, 2176]);
  assert.equal(DEFAULT_CLINIC_RASTER, 1792);
  assert.equal(DEFAULT_CLINIC_BITRATE, 18);
  assert.equal(selectStream({ env: {} }).raster, 1792);
  assert.equal(selectStream({ env: {} }).bitrate, 18);
});

test("stream accepts every supported raster and required bitrates", () => {
  for (const raster of [1680, 1792, 2048, 2176]) {
    assert.equal(selectStream({ env: { CLINIC_RASTER: String(raster) } }).raster, raster);
  }
  for (const bitrate of [18, 24, 28, 32, 36]) {
    assert.equal(selectStream({ env: { CLINIC_BITRATE: String(bitrate) } }).bitrate, bitrate);
  }
  assert.equal(selectStream({ env: { CLINIC_BITRATE: String(MIN_CLINIC_BITRATE) } }).bitrate, MIN_CLINIC_BITRATE);
  assert.equal(selectStream({ env: { CLINIC_BITRATE: String(MAX_CLINIC_BITRATE) } }).bitrate, MAX_CLINIC_BITRATE);
});

test("stream rejects out-of-range or partial raster/bitrate input", () => {
  for (const raster of ["1024", "2048x", "1792.0", "1792abc", "0", "1793"]) {
    assert.throws(() => selectStream({ env: { CLINIC_RASTER: raster } }), /CLINIC_RASTER/);
  }
  for (const bitrate of ["0", "-18", "7", "61", "100", "24mbps", "18.5", "18abc", "high"]) {
    assert.throws(() => selectStream({ env: { CLINIC_BITRATE: bitrate } }), /CLINIC_BITRATE/);
  }
});

test("clinic profile carries validated stream and describes it", () => {
  const d = demo();
  put30b(d);
  putMlxVenv(d);
  putMlxModel(d);
  const base = { HF_HUB_CACHE: demo() };
  const p = selectClinicProfile({ env: base, demoDir: d, totalMemBytes: 64 * GB });
  assert.equal(p.stream.raster, 1792);
  assert.equal(p.stream.bitrate, 18);
  assert.equal(p.stream.foveation, "auto");
  assert.equal(selectStream({ env: { CLINIC_FOVEATION: "off" } }).foveation, "off");
  assert.throws(() => selectStream({ env: { CLINIC_FOVEATION: "eye" } }), /CLINIC_FOVEATION/);
  const explicit = selectClinicProfile({
    env: { ...base, CLINIC_RASTER: "2048", CLINIC_BITRATE: "32" },
    demoDir: d,
    totalMemBytes: 64 * GB,
  });
  assert.equal(explicit.stream.raster, 2048);
  assert.equal(explicit.stream.bitrate, 32);
  assert.match(describeProfile(explicit), /raster=2048/);
  assert.match(describeProfile(explicit), /bitrate=32/);
  assert.throws(
    () => selectClinicProfile({ env: { ...base, CLINIC_RASTER: "1024" }, demoDir: d, totalMemBytes: 64 * GB }),
    /CLINIC_RASTER/,
  );
  assert.throws(
    () => selectClinicProfile({ env: { ...base, CLINIC_BITRATE: "999" }, demoDir: d, totalMemBytes: 64 * GB }),
    /CLINIC_BITRATE/,
  );
});
