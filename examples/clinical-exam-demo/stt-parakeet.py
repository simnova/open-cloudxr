#!/usr/bin/env python3
"""Fast local speech recognition for the clinical-exam demo (Apple Silicon).

Parakeet TDT 0.6B v3 service (default mlx-community/parakeet-tdt-0.6b-v3
from the local HuggingFace cache) speaking the same HTTP contract the demo
voice bridge already uses for hosted STT::

    POST $STT_BASE_URL/v1/audio/transcriptions
      multipart/form-data: file=<wav bytes; field name "file"> (+ optional
      "model" / "language" fields, accepted and ignored except language
      default)
      -> 200 {"text": "..."}   (JSON, OpenAI-compatible subset)

Loopback only (default 127.0.0.1:18794), no transcript/audio persistence
(everything stays in memory), bounded payloads, warmup-backed /health.

Shared HTTP + PCM validation lives in stt_service.py (same directory);
this entry point keeps only the Parakeet backend, silence gate, warmup,
and CLI defaults.

Launch:
    .venv-mlx/bin/python examples/clinical-exam-demo/stt-parakeet.py
    STT_BASE_URL=http://127.0.0.1:18794 node voice-bridge.mjs

Environment:
    STT_HOST          bind host, must be loopback unless STT_ALLOW_REMOTE=1
                      (default 127.0.0.1)
    STT_PORT          bind port (default 18794)
    PARAKEET_MODEL    HF repo id or local dir for the Parakeet model
                      (default mlx-community/parakeet-tdt-0.6b-v3)
    STT_MODEL_PATH    alternate env for the model path/repo id
    STT_MODEL         fallback model env (drop-in compat with stt-mlx)
    STT_MAX_MB        max request body in MiB (default 8)
    STT_MAX_SECONDS   max audio seconds per request (default 60)
    STT_ALLOW_REMOTE  set to 1 to allow a non-loopback STT_HOST (default off)
    STT_CLINICAL_VOCAB
                      accepted for contract compatibility (default off).
                      Parakeet TDT does not use a Whisper-style prompt hint;
                      the flag is recorded but does not alter transcription.
    HF_HUB_OFFLINE    set to 1 after provisioning to force cache-only loads

Dependencies: parakeet-mlx (+ mlx) on Apple Silicon macOS. HTTP/PCM decode
is stdlib + numpy via stt_service.py. No ffmpeg needed: the service decodes
WAV with the stdlib and passes float32 arrays directly to the model.
"""

import argparse
import os
import signal
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import stt_service
from stt_service import SttHttpError

import numpy as np

TARGET_RATE = stt_service.TARGET_RATE
DEFAULT_MODEL = "mlx-community/parakeet-tdt-0.6b-v3"
DEFAULT_PORT = 18794
INSTALL_HINT = (
    "parakeet_mlx is not installed. Install it in the Apple Silicon MLX "
    "environment, e.g.: pip install parakeet-mlx"
)


def log(*args):
    print("[stt-parakeet]", *args, flush=True, file=sys.stderr)


class SttState:
    def __init__(self):
        self.lock = threading.Lock()
        self.model_id = DEFAULT_MODEL
        self.model = None
        self.ready = False
        self.max_seconds = 60


STATE = SttState()


def clinical_vocab_enabled():
    """Contract-compatible flag; Parakeet does not consume a prompt hint."""
    return os.environ.get("STT_CLINICAL_VOCAB", "") == "1"


def _import_parakeet():
    try:
        from parakeet_mlx import from_pretrained
    except ImportError as exc:
        raise ImportError(INSTALL_HINT) from exc
    return from_pretrained


def load_model(model_id):
    """Load and return a resident Parakeet model."""
    from_pretrained = _import_parakeet()
    log("loading model %r ..." % (model_id,))
    t0 = time.monotonic()
    model = from_pretrained(model_id)
    log("model loaded in %.1fs" % (time.monotonic() - t0,))
    return model


def _result_text(result):
    """Extract transcript text from common parakeet-mlx return shapes."""
    if result is None:
        return ""
    if isinstance(result, str):
        return result.strip()
    if isinstance(result, dict):
        return str(result.get("text", "") or "").strip()
    text = getattr(result, "text", None)
    if text is None and hasattr(result, "sentences"):
        # Some versions expose sentence objects; join defensively.
        parts = []
        for sent in getattr(result, "sentences") or []:
            part = getattr(sent, "text", None)
            if part:
                parts.append(str(part))
        text = " ".join(parts)
    return str(text or "").strip()


def transcribe_audio(audio, language, model):
    """Transcribe mono 16 kHz float32 audio with the resident model.

    The model is kept resident by the caller (STATE.model). The lock is
    held by the caller so only one transcription uses the model at a time.
    Uses parakeet-mlx's in-memory ``get_logmel`` + ``model.generate(mel)``
    path when available (zero temp files, no ffmpeg), falling back to
    ``model.transcribe`` for alternate/mocked backends.
    """
    _ = language  # accepted by contract; parakeet v3 is multilingual
    if hasattr(model, "generate") and hasattr(model, "preprocessor_config"):
        import mlx.core as mx
        from parakeet_mlx.audio import get_logmel

        arr = mx.array(np.asarray(audio, dtype=np.float32))
        mel = get_logmel(arr, model.preprocessor_config).astype(mx.bfloat16)
        out = model.generate(mel)
        result = out[0] if isinstance(out, (list, tuple)) and out else out
        return _result_text(result)
    try:
        result = model.transcribe(audio)
    except TypeError:
        result = model.transcribe(audio=audio)
    return _result_text(result)


class Handler(BaseHTTPRequestHandler):
    server_version = "stt-parakeet/1.0"

    def _send_json(self, code, obj):
        stt_service.send_json(self, code, obj)

    def _bounded_body(self):
        """Read the request body, enforcing the byte cap (drain on oversize)."""
        return stt_service.read_bounded_body(
            self.rfile,
            self.headers.get("Content-Length"),
            stt_service.max_bytes_from_env(),
        )

    def do_GET(self):  # noqa: N802
        path = self.path.split("?", 1)[0]
        if path in stt_service.HEALTH_PATHS:
            self._send_json(
                200,
                stt_service.health_payload(
                    STATE.ready, STATE.model_id, backend="parakeet-mlx"
                ),
            )
            return
        self._send_json(404, {"error": "not found"})

    def do_POST(self):  # noqa: N802
        path = self.path.split("?", 1)[0]
        if path != stt_service.TRANSCRIPTION_PATH:
            self._bounded_body()  # drain so the client gets the 404 JSON
            self._send_json(404, {"error": "not found"})
            return
        # Read (and drain, if oversize) the body first so the client always
        # gets a JSON status instead of a connection reset.
        body, too_large = self._bounded_body()
        if body is None:
            self._send_json(
                413 if too_large else 400,
                {"error": "oversize body" if too_large else "empty body"},
            )
            return
        try:
            audio, language = stt_service.prepare_audio_for_transcription(
                self.headers.get("Content-Type") or "",
                body,
                STATE.max_seconds,
            )
        except SttHttpError as exc:
            self._send_json(exc.code, {"error": exc.message})
            return
        # Energy gate: pure digital silence / dead air should return empty
        # fast instead of wasting inference and risking hallucinated output.
        if stt_service.is_silence(audio):
            log("silence gate rms=%.4f -> empty" % (stt_service.rms_energy(audio),))
            self._send_json(200, {"text": ""})
            return
        if STATE.model is None:
            self._send_json(503, {"error": "model not ready"})
            return
        t0 = time.monotonic()
        try:
            with STATE.lock:
                text = transcribe_audio(audio, language, STATE.model)
        except Exception as exc:  # never leak tracebacks / audio to clients
            log("transcribe failed:", exc)
            self._send_json(500, {"error": "transcription failed"})
            return
        dt_ms = (time.monotonic() - t0) * 1000.0
        log("transcribed %.1fs audio in %.0fms" % (len(audio) / 16000.0, dt_ms))
        self._send_json(200, {"text": text})

    def log_message(self, fmt, *args):
        log("%s - %s" % (self.address_string(), fmt % args))


def warmup(model, model_id):
    """Run one silent second so /health is warm-backed and model is resident."""
    log("warming model %r ..." % (model_id,))
    t0 = time.monotonic()
    warm = np.zeros(TARGET_RATE, dtype=np.float32)
    with STATE.lock:
        transcribe_audio(warm, "en", model)
    log("model ready in %.1fs" % (time.monotonic() - t0,))
    STATE.ready = True


def resolve_model_id(args):
    # CLI --model/--model-path win; then env vars per contract.
    return (
        args.model_path
        or args.model
        or os.environ.get("PARAKEET_MODEL")
        or os.environ.get("STT_MODEL_PATH")
        or os.environ.get("STT_MODEL")
        or DEFAULT_MODEL
    )


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default=os.environ.get("STT_HOST", "127.0.0.1"))
    parser.add_argument(
        "--port", type=int, default=int(os.environ.get("STT_PORT", str(DEFAULT_PORT)))
    )
    # No env defaults for these flags: resolve_model_id() reads the env with
    # PARAKEET_MODEL > STT_MODEL_PATH > STT_MODEL precedence, while explicit
    # flags still win over all env values.
    parser.add_argument("--model", default="")
    parser.add_argument("--model-path", default="")
    parser.add_argument(
        "--max-mb", type=float, default=float(os.environ.get("STT_MAX_MB", "8"))
    )
    parser.add_argument(
        "--max-seconds",
        type=float,
        default=float(os.environ.get("STT_MAX_SECONDS", "60")),
    )
    parser.add_argument(
        "--no-warmup",
        action="store_true",
        help="Load model but skip the warm transcription (health becomes ready after load).",
    )
    args = parser.parse_args(argv)

    if stt_service.refuse_non_loopback(args.host):
        print(
            "refusing non-loopback host %r without STT_ALLOW_REMOTE=1" % (args.host,),
            file=sys.stderr,
        )
        return 2

    stt_service.set_max_bytes_env(args.max_mb)
    STATE.model_id = resolve_model_id(args)
    STATE.max_seconds = max(1.0, args.max_seconds)
    if clinical_vocab_enabled():
        log("STT_CLINICAL_VOCAB=1 accepted (no prompt hint for parakeet backend)")

    try:
        STATE.model = load_model(STATE.model_id)
    except ImportError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except Exception as exc:
        print("failed to load model: %s" % (exc,), file=sys.stderr)
        print("hint: the Parakeet model must download once from HF; check model id.", file=sys.stderr)
        return 1

    try:
        if args.no_warmup:
            STATE.ready = True
            log("skipping warmup (--no-warmup); model is resident")
        else:
            warmup(STATE.model, STATE.model_id)
    except Exception as exc:
        print("failed to warm model: %s" % (exc,), file=sys.stderr)
        return 1

    # Use single-threaded HTTPServer so MLX runs on the same thread that loaded
    # the model (MLX 0.33 binds CPU/GPU streams per-thread and raises if called
    # from ThreadingHTTPServer worker threads; requests are serialized anyway).
    server = HTTPServer((args.host, args.port), Handler)
    log(
        "ready on http://%s:%d (model=%s backend=parakeet-mlx max=%.0fMB/%.0fs)"
        % (args.host, args.port, STATE.model_id, args.max_mb, args.max_seconds)
    )
    # The supervisor sends SIGTERM. Follow the same cleanup path as Ctrl-C
    # so Python also releases multiprocessing semaphores on interpreter exit.
    if threading.current_thread() is threading.main_thread():
        signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    log("stopped")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
