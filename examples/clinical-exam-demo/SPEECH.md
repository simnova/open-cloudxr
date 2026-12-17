# Local speech output (Kokoro + Rhubarb)

`speech-output.mjs` is the demo's local low-latency voice synthesis +
timed-viseme helper. One entry point:

```js
import { synthesizeSpeech } from "./speech-output.mjs";
const { wav, visemes, engine } = await synthesizeSpeech({ actor, text });
// actor: 'nurse' | 'patient' (anything else -> 'patient')
// wav: Buffer, mono PCM16 WAV (drop-in for POST /hook/speak { wavBase64 })
// visemes: [{ t, v, open, wide, round }] matching GET /tts/visemes.json
// engine: 'kokoro-rhubarb' | 'kokoro' | 'say-rhubarb' | 'say' | 'tone'
```

Nothing here edits the bridge or the server: the returned `wav`/`visemes`
are exactly what `POST /hook/speak` already accepts, and `visemes` round-trips
verbatim through `GET /tts/visemes.json` (covered by test s10).

## Voices

| actor   | Kokoro voice (warm service) | macOS say fallback          |
|---------|-----------------------------|-----------------------------|
| nurse   | `af_heart` (female)         | `Samantha`                  |
| patient | `am_adam` (male)            | `Daniel`                    |

Kokoro-82M v1.0 ships no child voice; same rule as the factory slice:
female voice for the nurse, male for the patient. Overrides:
`SPEECH_KOKORO_NURSE_VOICE` / `SPEECH_KOKORO_PATIENT_VOICE` (Kokoro),
`OPENCLINXR_NURSE_VOICE` / `OPENCLINXR_PATIENT_VOICE` (say, shared with
voice-bridge.mjs). Identical text through both actors produces different
audio (test s9 asserts this).

Licence: Kokoro-82M code + `hexgrad/Kokoro-82M` weights are Apache-2.0,
cleared. espeak-ng (GPL-3.0) is a build-time G2P tool installed outside the
repo, never shipped; its licence does not attach to the WAVs. No weights are
committed.

## Setup

```sh
# 1. Provision once (network: PyPI + Hugging Face weight download only)
python3 -m venv .venv-tts && .venv-tts/bin/pip install -r requirements-tts.txt
# CPU torch (much smaller than the default CUDA wheel):
# .venv-tts/bin/pip install torch --index-url https://download.pytorch.org/whl/cpu
brew install espeak-ng   # English G2P, build-time only

# 2. Start the warmed loopback service (refuses non-127 hosts)
.venv-tts/bin/python tts-local.py --port 18793
# Apple-Silicon default is --device auto (MPS when torch reports it usable,
# else CPU with a safe fallback; override --device cpu|mps or $SPEECH_TTS_DEVICE).
# Weights load from $HF_HOME (defaults to the shared Kokoro cache);
# HF_HUB_OFFLINE=1 keeps runtime offline after provisioning.

# 3. Point the bridge at it (supervisor start-clinic.mjs does all of this)
SPEECH_LOCAL_URL=http://127.0.0.1:18793 node voice-bridge.mjs --demo-stdin
```

`tts-local.py` keeps one `KPipeline` in memory and serves `POST /synthesize
{text, voice, seed?}` -> `audio/wav` (mono PCM16 @ 24 kHz). `GET /health`
reports `{ ok, warmed, voices, sampleRateHz, model, device,
requestedDevice, fallback, mpsAvailable }` (the first five fields are the
pre-existing contract; the last four are additive diagnostics).
`--warm-text` warms **both** demo voices at startup so the first real nurse
*and* patient lines skip kernel compile. CPU threads are pinned
(`set_num_threads($OMP_NUM_THREADS||2)`, interop 1) to cut variance under
load. Alignment is unchanged: `aligned_visemes()` on the finished
`KPipeline` results, zero extra inference. Optional `seed` (int) makes
output byte-deterministic (torch+numpy+random seeded); unset gives natural
per-line variation. No downloads at runtime.

The supervisor default TTS python is `$CLINIC_KOKORO_PYTHON` (else
`~/.openclinxr-tools/kokoro/venv/bin/python` when that shared box venv
exists); the test override is `$OPENCLINXR_KOKORO_PYTHON`.

## MLX option (Apple Silicon, `SPEECH_TTS_DEVICE=mlx`)

`tts-local.py --device mlx` (or `SPEECH_TTS_DEVICE=mlx`) switches synthesis
to `kokoro_mlx.py`: one persistent mlx-audio Kokoro model
(`mlx-community/Kokoro-82M-8bit` weights, local copy) plus a
`KokoroPipeline(lang_code='a')` that runs **real English G2P on every new
line** (misaki + espeak-ng fallback, same stack as torch `KPipeline` --
digits like `141`/`89` normalize to vowel phonemes, never cached).
Per-chunk `pred_dur` feeds the unchanged `aligned_visemes()` path, so the
HTTP contract is identical: same `POST /synthesize` WAV bytes shape, same
`aligned` viseme track. `GET /health` keeps every existing field and adds
`engine: "mlx"`, `mlxDir`, `mlxReady`/`mlxReadyReason`, and `g2p`. The
torch MPS/CPU path is untouched and stays the default when MLX is not
requested. No repeated imports: mlx/misaki import once per process at first
load; per-request work is G2P + forward only. Offline once provisioned.

```sh
# 1. Provision once (network: PyPI + spacy model + local weight copy only)
uv venv .venv-tts-mlx --python 3.13
uv pip install --python .venv-tts-mlx/bin/python -r requirements-tts-mlx.txt
VIRTUAL_ENV=$PWD/.venv-tts-mlx .venv-tts-mlx/bin/python \
    -m spacy download en_core_web_sm
brew install espeak-ng   # English G2P, build-time only
# copy config.json + kokoro-v1_0.safetensors + voices/{af_heart,am_adam}.safetensors
# into .models/kokoro-8bit/ (provenance mlx-community/Kokoro-82M-8bit)

# 2. Start the warmed loopback service (refuses non-127 hosts)
SPEECH_TTS_DEVICE=mlx HF_HUB_OFFLINE=1 \
    .venv-tts-mlx/bin/python tts-local.py --port 18793 --device mlx

# 3. Point the bridge at it (unchanged)
SPEECH_LOCAL_URL=http://127.0.0.1:18793 node voice-bridge.mjs --demo-stdin
```

`KOKORO_MLX_DIR` overrides the model dir (default `.models/kokoro-8bit`,
relative values resolve against the demo dir). Readiness: `/health`
reports `mlxReady: true` once weights + both voices resolve locally.
Latency on this box (warm service, novel lines): short clinical lines
~0.5-1 s, long vitals lines (~6 s audio) ~2.5 s; first boot warmup pays a
one-time ~17 s compile for the first voice, ~0.5 s for the second. Test
with `test/test_kokoro_mlx.py` (boots an ephemeral port, 10 novel lines
incl. digits/drug names, asserts vowel-bearing visemes + voice parity).

## Fallback chain (all graceful, never throws except on empty text)

1. `POST $SPEECH_LOCAL_URL/synthesize` (default `http://127.0.0.1:8766`;
   supervisor uses `:18793`; 30 s timeout). Unreachable / non-WAV -> next.
2. macOS `/usr/bin/say` (darwin only), per-actor voice, 22.05 kHz mono.
3. 220 Hz tone WAV so the lip-sync pipeline still animates.

Visemes: Rhubarb `-r phonetic` timed mouth cues mapped to OVR
(`X->sil A->PP B->SS C->E D->aa E->oh F->ou G->FF H->nn`; the `B` clenched
generic consonant maps to `SS`, `H` long-L to `nn`), one keyframe per cue
plus closing `sil`, validated through `normalizeExternalVisemes()`.
Disabled with `SPEECH_RHUBARB=0`, custom binary with `SPEECH_RHUBARB_BIN`,
threads with `SPEECH_RHUBARB_THREADS` (default 4). Any Rhubarb failure
falls back to `textToVisemes()` grapheme alignment modulated by the WAV's
own 30 Hz RMS envelope (same math as the server), so the track is always
non-empty and always matches the `/tts/visemes.json` shape.

Warm replies cost roughly one synthesis plus Rhubarb (~0.3x audio length);
the grapheme path (`SPEECH_RHUBARB=0`) is sub-second. Measure your own box:
the bridge logs per-reply `synthMs`, and `test/test_tts_device.py` boots an
ephemeral service to assert the contract end to end.

## Env knobs

| var | default | effect |
|---|---|---|
| `SPEECH_LOCAL_URL` | `http://127.0.0.1:8766` | Kokoro service base URL (supervisor: `:18793`) |
| `SPEECH_TTS_DEVICE` | `auto` | `auto` (MPS if usable, else CPU, with safe CPU fallback) / `cpu` / `mps` / `mlx` (MLX backend, `kokoro_mlx.py` + `.models/kokoro-8bit`); CLI `--device` overrides |
| `KOKORO_MLX_DIR` | `.models/kokoro-8bit` | MLX model dir (relative to demo dir); device `mlx` only |
| `OPENCLINXR_KOKORO_MLX_PYTHON` | `.venv-tts-mlx/bin/python` | python for the MLX test to boot the service |
| `SPEECH_KOKORO_NURSE_VOICE` / `SPEECH_KOKORO_PATIENT_VOICE` | `af_heart` / `am_adam` | Kokoro voice ids |
| `OPENCLINXR_NURSE_VOICE` / `OPENCLINXR_PATIENT_VOICE` | `Samantha` / `Daniel` | say voices (shared with bridge) |
| `SPEECH_RHUBARB` | unset (enabled) | `=0` disables Rhubarb, graphemes only |
| `SPEECH_RHUBARB_BIN` | PATH, then shared-box `rhubarb` | Rhubarb binary |
| `SPEECH_RHUBARB_THREADS` | `4` | Rhubarb worker threads |
| `OPENCLINXR_KOKORO_PYTHON` | shared-box kokoro venv python | python for tests to boot the service |
| `SPEECH_TEST_PORT` | `18766` | port for the test-booted service |
| `TTS_DEVICE_TEST_QUICK` | unset | `=1` skips the second (CPU) boot in `test_tts_device.py` |

## Tests

```sh
node --test test/speech-output.test.mjs   # 12 tests, incl. live synthesis
~/.openclinxr-tools/kokoro/venv/bin/python test/test_tts_device.py -v
.venv-tts-mlx/bin/python test/test_kokoro_mlx.py -v   # MLX backend, 10 novel lines
```

s1-s8/s11-s12 are pure unit tests (WAV utils, Rhubarb mapping, voice
resolution, fallback shape, opt-out). s9 boots `tts-local.py` on
`SPEECH_TEST_PORT` when `SPEECH_LOCAL_URL` is unreachable and the Kokoro
venv exists (else skips), synthesizes real nurse+patient lines, and asserts
engine/wav/viseme shape plus voice distinctness. s10 round-trips the
output through `POST /hook/speak` -> `GET /tts/visemes.json` verbatim.
The device test boots the service on an ephemeral free loopback port (never
touches a running service) and asserts `/health` diagnostics, both-voice
warmup, valid WAV + monotonic aligned visemes, voice distinctness, and an
explicit `--device cpu` boot; it skips when the venv or cached voices are
absent. `npm test` (`test/demo.test.mjs`) is untouched and still passes.
