# Local offline STT (`stt-local.py`)

Persistent offline speech recognition for the clinical-exam demo — CPU
fallback to `STT-MLX.md` — using the already-cached **Systran
`faster-whisper-base.en`** model. It speaks the same HTTP contract
`voice-bridge.mjs` already uses for hosted STT, so the bridge needs one env
var — no code changes. Shared HTTP and WAV/PCM validation lives in
`stt_service.py`; `stt-local.py` keeps only the faster-whisper backend,
warmup, and CLI defaults.

## Launch

```sh
# one-time venv (isolated; no system Python touched)
uv venv .venv-stt --python 3.13
VIRTUAL_ENV=$PWD/.venv-stt uv pip install -r requirements-stt.txt

# start the service (loopback only)
HF_HUB_OFFLINE=1 .venv-stt/bin/python stt-local.py \
  --host 127.0.0.1 --port 18792

# point the bridge at it (separate shell)
STT_BASE_URL=http://127.0.0.1:18792 node voice-bridge.mjs
```

The model resolves from the local HuggingFace cache only
(`local_files_only=True`); the service never touches the network after
startup. Run from the demo dir (or adjust the venv path).

## Contract (matches `STT_BASE_URL` in `voice-bridge.mjs`)

- `GET /health` → `{"ok": true, "ready": true, "model": "Systran/faster-whisper-base.en"}`
  (`ready` flips true only after the model loads **and** a warmup
  transcription succeeds, so the first real request is already fast).
- `POST /v1/audio/transcriptions`
  multipart `file=<wav>` (alias field `audio` accepted; optional
  `model`/`language` fields accepted, `language` defaults to `en`)
  → `200 {"text": "..."}`.
- Silence gate: audio below the shared RMS threshold in `stt_service.py` returns `200 {"text": ""}` without calling the model, so Whisper cannot invent words from silence.
- Errors are JSON: `400` missing/empty part, invalid WAV, audio longer than
  `STT_MAX_SECONDS`; `413` body over `STT_MAX_MB`; `500` transcription
  failure (never leaks audio/tracebacks). On any STT error the bridge keeps
  running and falls back to scripted replies.

## Safety properties

- **Loopback only**: default bind is `127.0.0.1`; any non-loopback `--host`
  is refused unless `STT_ALLOW_REMOTE=1`.
- **No persistence**: audio and transcripts live only in memory; the service
  never writes files (only reads the cached model weights).
- **Bounded payloads**: default max body 8 MiB (`STT_MAX_MB`), max audio
  60 s (`STT_MAX_SECONDS`); oversize bodies are drained then answered `413`.
- **Offline**: `local_files_only=True`; set `HF_HUB_OFFLINE=1` for belt and
  braces.

## Tuning

| env / flag | default | notes |
|---|---|---|
| `STT_MODEL` | `Systran/faster-whisper-base.en` | HF id, cache only |
| `STT_MODEL_PATH` | — | local dir wins over `STT_MODEL` |
| `STT_DEVICE` / `STT_COMPUTE` | `cpu` / `int8` | tested on macOS arm64 |
| `STT_BEAM_SIZE` | `5` | beam 1 (greedy) falls into `// //` repetition traps on short padded clips; beam 5 decodes cleanly and is still fast |
| `STT_TEMPERATURE` | `0.0` | disables the upstream temperature-fallback schedule, which retries bad decodes with sampling: nondeterministic and multi-second |

Warm transcriptions of short clinical lines stay interactive on Apple
Silicon CPU; exact numbers depend on load — measure yours with
`test/stt-local-check.py`, which prints per-line latency.

## Proof / tests

```sh
# offline contract tests (stub server, no model): always run
node --test test/stt-local.test.mjs
# shared HTTP + PCM validation (no model, no network): always run
python3 test/test_stt_service.py
# live proof against a running service (synthesizes via say, asserts exact text)
STT_LIVE_URL=http://127.0.0.1:18792 node --test test/stt-local.test.mjs
# standalone end-to-end proof script, prints per-line latency
.venv-stt/bin/python test/stt-local-check.py http://127.0.0.1:18792
```
