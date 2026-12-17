# STT-MLX — fast local STT for the clinical-exam demo (Apple Silicon)

`stt-mlx.py` is the default STT for the supervisor (`start-clinic.mjs`
launches it on `:18794`): an MLX Whisper service, faster than the CPU
`stt-local.py` fallback (see `STT.md`). It speaks the same HTTP contract
the voice bridge already uses (`voice-bridge.mjs` → `transcribeViaHttp`),
so the bridge needs no changes — just point it at this service. Shared
HTTP and WAV/PCM validation lives in `stt_service.py`; both entry points
import it and keep only their backend, warmup, and CLI defaults.

- Loopback only: default `127.0.0.1:18794` (faster-whisper service uses
  `18792`, so both can run side by side).
- OpenAI-compatible subset: `POST /v1/audio/transcriptions`
  (`multipart/form-data`, field `file`, optional `model`/`language`) →
  `200 {"text": "..."}`. `GET /health` (and `/v1/health`) →
  `{ok, ready, model, backend}`; `ready` is false until warmup succeeds.
- Safe/bounded: max body 8 MiB (`STT_MAX_MB`), max 60 s audio
  (`STT_MAX_SECONDS`), non-loopback bind refused without
  `STT_ALLOW_REMOTE=1`, no audio/transcript persistence (memory only),
  error responses never include audio or tracebacks.
- Warmed: the model loads once at startup plus one silent-second
  transcription; per-request calls reuse the in-memory model under a lock.
- Silence gate: sub-0.01 RMS input returns `{"text": ""}` in ~1 ms instead
  of hallucinating (`whisper-base.en` returns `"You"` on digital silence).
  The bridge treats that as `empty-transcript` and keeps listening.
- Clinical vocabulary (off when launched directly, on via `npm run clinic`): `STT_CLINICAL_VOCAB=1` passes a
  fixed generic `initial_prompt` ("Clinical interview. Vital signs, vitals,
  pulse, blood pressure, oxygen saturation, temperature, symptoms, allergies,
  medications.") to MLX Whisper on warmup and on every request. Generic
  wording only — no personal info, answers, or case facts. Transcripts are
  never logged either way.
- Apple Silicon only (MLX). No ffmpeg needed: WAV is decoded with the
  stdlib and float32 16 kHz mono is passed directly to `mlx-whisper`.

## Setup (exact)

```sh
# one-time provisioning (network: PyPI + Hugging Face model download only)
uv venv .venv-mlx --python 3.13
VIRTUAL_ENV=$PWD/.venv-mlx \
  uv pip install -r requirements-mlx.txt
# pre-fetch the model into the local HF cache (same venv)
.venv-mlx/bin/python -c \
  "from huggingface_hub import snapshot_download; snapshot_download('mlx-community/whisper-base.en-mlx')"
```

## Run

```sh
HF_HUB_OFFLINE=1 .venv-mlx/bin/python stt-mlx.py \
  --host 127.0.0.1 --port 18794

# bridge against it (no bridge changes needed):
STT_BASE_URL=http://127.0.0.1:18794 node voice-bridge.mjs
```

Env defaults: `STT_HOST=127.0.0.1`, `STT_PORT=18794`,
`STT_MODEL=mlx-community/whisper-base.en-mlx`, `STT_MAX_MB=8`,
`STT_MAX_SECONDS=60`, `STT_CLINICAL_VOCAB` unset (= off). Offline after provisioning via `HF_HUB_OFFLINE=1`
(uses the warm HF cache, no network). `stt-mlx.py --help` documents every
flag; `STT-MLX.md` stays in sync with that output.

## Proof / tests

```sh
# shared HTTP + PCM validation incl. the MLX silence-gate contract (no model)
python3 test/test_stt_service.py
# MLX clinical-vocabulary opt-in (no model: mlx-whisper is stubbed)
python3 test/test_mlx_vocabulary.py
# live proof: start the service, synthesize lines with /usr/bin/say
# (--data-format=LEI16@16000), POST each WAV as multipart file to
# /v1/audio/transcriptions, check exact text; also exercise bad-request
# (400), oversize (413), non-loopback refusal, and /health
```

Warm per-request transcription of short clinical lines is comfortably
interactive on Apple Silicon; measure your own box
with the POST loop above rather than trusting any printed table.
End-to-end through the bridge's `transcribeUtterance` path stays in the
same regime (covered by the bridge tests with an injected transcriber).
