#!/usr/bin/env python3
"""Fast local speech recognition for the clinical-exam demo (Apple Silicon).

MLX Whisper service (default mlx-community/whisper-base.en-mlx from the
local HuggingFace cache) speaking the same HTTP contract the demo voice
bridge already uses for hosted STT::

    POST $STT_BASE_URL/v1/audio/transcriptions
      multipart/form-data: file=<wav bytes; field name "file"> (+ optional
      "model" / "language" fields, accepted and ignored except language=en
      default)
      -> 200 {"text": "..."}   (JSON, OpenAI-compatible subset)

Loopback only (default 127.0.0.1:18794), no transcript/audio persistence
(everything stays in memory), bounded payloads, warmup-backed /health.

Shared HTTP + PCM validation lives in stt_service.py (same directory);
this entry point keeps only the MLX backend, silence gate, warmup, and
CLI defaults.

Launch:
    .venv-mlx/bin/python examples/clinical-exam-demo/stt-mlx.py
    STT_BASE_URL=http://127.0.0.1:18794 node voice-bridge.mjs

Environment:
    STT_HOST          bind host, must be loopback unless STT_ALLOW_REMOTE=1
                      (default 127.0.0.1)
    STT_PORT          bind port (default 18794)
    STT_MODEL         HF repo id or local dir, resolved from the local cache
                      after first download
                      (default mlx-community/whisper-base.en-mlx)
    STT_MAX_MB        max request body in MiB (default 8)
    STT_MAX_SECONDS   max audio seconds per request (default 60)
    STT_ALLOW_REMOTE  set to 1 to allow a non-loopback STT_HOST (default off)
    STT_CLINICAL_VOCAB
                      set to 1 to pass a fixed clinical-vocabulary
                      initial_prompt to MLX Whisper on warmup and on every
                      request (default off; generic words only, no case
                      facts or personal info)
    HF_HUB_OFFLINE    set to 1 after provisioning to force cache-only loads

Dependencies: see requirements-mlx.txt (mlx-whisper only; HTTP is stdlib
so the service itself needs no web framework). Requires Apple Silicon
macOS (MLX). No ffmpeg needed: the service decodes WAV with the stdlib
and passes float32 arrays directly to mlx-whisper.
"""

import argparse
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import stt_service
from stt_service import SttHttpError

import numpy as np

TARGET_RATE = stt_service.TARGET_RATE
DEFAULT_MODEL = "mlx-community/whisper-base.en-mlx"
DEFAULT_PORT = 18794

# Opt-in clinical vocabulary bias (default off). Generic wording only: no
# personal info, no answers, no actual case facts. Passed as Whisper
# initial_prompt (a hint, not a transcript) on both warmup and every
# request when STT_CLINICAL_VOCAB=1.
CLINICAL_VOCAB_PROMPT = (
    "Clinical interview. Vital signs, vitals, pulse, blood pressure, "
    "oxygen saturation, temperature, symptoms, allergies, medications."
)

# Bounded local recovery: MLX Whisper sometimes echoes the initial_prompt
# hint (or a fixed garble) on noisy/unclear audio instead of transcribing.
# Suspect outputs trigger exactly ONE retry of the same audio WITHOUT
# initial_prompt. No fabricated replacements: if the retry is still
# suspect, blank/filler, or fails, the first rejected string is preserved
# so the downstream voice guard can ask for clarification. A hint prefix
# with genuine trailing content is stripped and the trailing content
# preserved (no retry needed).
SUSPECT_HINT_ECHOES = frozenset(
    {
        "Clinical interview.",
        "What are the latest titles in PAL?",
        "Where does it hurt now that is the pressure right now?",
        "Where does it hurt and how does the pressure right now?",
    }
)

# Distinctive verbatim fragment of CLINICAL_VOCAB_PROMPT. Required together
# with a second vocab marker so short legitimate questions (e.g. "What
# medications do you take?") never trigger a retry.
_VOCAB_LIST_FRAGMENT = "Vital signs, vitals, pulse, blood pressure"

# Only reject fillers on a suspect retry. A first-pass thank-you is genuine.
RETRY_FILLER_TEXTS = frozenset({"you", "thank you", "thanks for watching", "thank you for watching"})


def is_blank_or_filler(text):
    t = (text or "").strip().rstrip(".!?").strip().casefold()
    return not t or t in RETRY_FILLER_TEXTS


def strip_hint_prefix(text):
    """Return trailing genuine content after a hint prefix, else None.

    Handles "Clinical interview. <question>" and "<full vocab prompt>
    <question>" by stripping the exact prefix and preserving the rest.
    Returns None for exact-prefix matches (handled as suspect echoes),
    blank/filler/suspect remainders, or very short remainders, so the
    normal suspect-retry path applies. Narrow by design: exact,
    case-sensitive prefix plus a genuine remainder (>=3 chars with a
    letter) is required.
    """
    t = (text or "").strip()
    if not t:
        return None
    for prefix in (CLINICAL_VOCAB_PROMPT.strip(), "Clinical interview."):
        if t == prefix:
            continue
        if t.startswith(prefix):
            rest = t[len(prefix):].strip()
            if not rest:
                return None
            if len(rest) < 3:
                return None
            if not any(ch.isalpha() for ch in rest):
                return None
            if is_blank_or_filler(rest):
                return None
            if is_suspect_hint_echo(rest):
                return None
            return rest
    return None


def is_suspect_hint_echo(text):
    """True only for narrow hint-echo / fixed-garble outputs.

    Exact matches for known fixed strings, exact match for the
    full vocab prompt, or a verbatim vocab-list echo containing the core
    list fragment plus a second marker. Case-sensitive and whitespace
    trimmed so legitimate short questions are never intercepted.
    """
    t = (text or "").strip()
    if not t:
        return False
    if t in SUSPECT_HINT_ECHOES:
        return True
    if t == CLINICAL_VOCAB_PROMPT.strip():
        return True
    if _VOCAB_LIST_FRAGMENT in t and "oxygen saturation" in t:
        return True
    return False


def transcribe_audio_with_retry(audio, language, model_id):
    """Transcribe once (with vocab hint if enabled), retry once on echo.

    If the first output is a hint prefix plus genuine trailing content,
    strips the prefix and returns the trailing question. On a suspect
    hint echo, retries ONCE with the same audio and NO initial_prompt.
    If the retry is still suspect, blank/filler, or fails, preserves and
    returns the first rejected string -- no empty/fabricated replacement
    -- so the downstream voice guard can clarify. A hint-prefixed retry
    with genuine trailing content returns the stripped trailing content.
    Never logs transcript text (privacy). Raises if the first attempt
    fails.
    """
    import mlx_whisper

    first_kwargs = clinical_vocab_kwargs()
    with STATE.lock:
        result = mlx_whisper.transcribe(
            audio,
            path_or_hf_repo=model_id,
            language=language,
            task="transcribe",
            temperature=0.0,
            condition_on_previous_text=False,
            verbose=None,
            **first_kwargs,
        )
    text = str(result.get("text", "") or "").strip()
    stripped = strip_hint_prefix(text)
    if stripped is not None:
        log("hint prefix stripped; preserving trailing content")
        return stripped
    if not is_suspect_hint_echo(text):
        return text
    if "initial_prompt" not in first_kwargs:
        # No hint was used, so a no-prompt retry would be identical.
        return text
    try:
        with STATE.lock:
            retry_result = mlx_whisper.transcribe(
                audio,
                path_or_hf_repo=model_id,
                language=language,
                task="transcribe",
                temperature=0.0,
                condition_on_previous_text=False,
                verbose=None,
            )
        retry_text = str(retry_result.get("text", "") or "").strip()
    except Exception:
        log("hint-echo retry failed; preserving first result")
        return text
    retry_stripped = strip_hint_prefix(retry_text)
    if retry_stripped is not None:
        log("hint prefix stripped on retry; preserving trailing content")
        return retry_stripped
    if is_suspect_hint_echo(retry_text):
        log("hint-echo persists after retry; preserving first result")
        return text
    if is_blank_or_filler(retry_text):
        log("hint-echo retry blank/filler; preserving first result")
        return text
    log("hint-echo recovered on retry")
    return retry_text


def clinical_vocab_kwargs():
    """Extra mlx-whisper kwargs for the opt-in clinical vocabulary.

    Returns {"initial_prompt": ...} only when STT_CLINICAL_VOCAB=1,
    otherwise {} so default transcription behavior is unchanged.
    """
    if os.environ.get("STT_CLINICAL_VOCAB", "") == "1":
        return {"initial_prompt": CLINICAL_VOCAB_PROMPT}
    return {}


# Backward-compatible re-exports: shared validation used to live here.
raw_pcm_to_float_mono = stt_service.raw_pcm_to_float_mono
decode_wav_mono16k = stt_service.decode_wav_mono16k
parse_multipart = stt_service.parse_multipart
is_loopback = stt_service.is_loopback


def log(*args):
    print("[stt-mlx]", *args, flush=True, file=sys.stderr)


class SttState:
    def __init__(self):
        self.lock = threading.Lock()
        self.model_id = DEFAULT_MODEL
        self.ready = False
        self.max_seconds = 60


STATE = SttState()


class Handler(BaseHTTPRequestHandler):
    server_version = "stt-mlx/1.0"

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
                stt_service.health_payload(STATE.ready, STATE.model_id, backend="mlx-whisper"),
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
        # Energy gate: pure digital silence (or mic dead air that slips past
        # VAD) hallucinates ("You") in whisper-base.en; return empty fast
        # instead so the bridge logs empty-transcript and stays listening.
        if stt_service.is_silence(audio):
            log("silence gate rms=%.4f -> empty" % (stt_service.rms_energy(audio),))
            self._send_json(200, {"text": ""})
            return
        t0 = time.monotonic()
        try:
            text = transcribe_audio_with_retry(audio, language, STATE.model_id)
        except Exception as exc:  # never leak tracebacks / audio to clients
            log("transcribe failed:", exc)
            self._send_json(500, {"error": "transcription failed"})
            return
        dt_ms = (time.monotonic() - t0) * 1000.0
        log("transcribed %.1fs audio in %.0fms" % (len(audio) / 16000.0, dt_ms))
        self._send_json(200, {"text": text})

    def log_message(self, fmt, *args):
        log("%s - %s" % (self.address_string(), fmt % args))


def warmup(model_id):
    """Load the model and run one silent second so /health is warm-backed."""
    import mlx_whisper

    log("loading model %r ..." % (model_id,))
    t0 = time.monotonic()
    warm = np.zeros(TARGET_RATE, dtype=np.float32)
    with STATE.lock:
        result = mlx_whisper.transcribe(
            warm,
            path_or_hf_repo=model_id,
            language="en",
            task="transcribe",
            temperature=0.0,
            condition_on_previous_text=False,
            verbose=None,
            **clinical_vocab_kwargs(),
        )
    log("model ready in %.1fs" % (time.monotonic() - t0,))
    STATE.ready = True


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default=os.environ.get("STT_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("STT_PORT", str(DEFAULT_PORT))))
    parser.add_argument("--model", default=os.environ.get("STT_MODEL", DEFAULT_MODEL))
    parser.add_argument("--model-path", default=os.environ.get("STT_MODEL_PATH", ""))
    parser.add_argument("--max-mb", type=float, default=float(os.environ.get("STT_MAX_MB", "8")))
    parser.add_argument("--max-seconds", type=float, default=float(os.environ.get("STT_MAX_SECONDS", "60")))
    args = parser.parse_args(argv)

    if stt_service.refuse_non_loopback(args.host):
        print(
            "refusing non-loopback host %r without STT_ALLOW_REMOTE=1" % (args.host,),
            file=sys.stderr,
        )
        return 2

    stt_service.set_max_bytes_env(args.max_mb)
    STATE.model_id = args.model_path or args.model
    STATE.max_seconds = max(1.0, args.max_seconds)

    try:
        warmup(STATE.model_id)
    except Exception as exc:
        print("failed to load/warm model: %s" % (exc,), file=sys.stderr)
        print("hint: the MLX model must download once from HF; check STT_MODEL.", file=sys.stderr)
        return 1

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.daemon_threads = True
    log("ready on http://%s:%d (model=%s backend=mlx-whisper max=%.0fMB/%.0fs)" % (
        args.host, args.port, STATE.model_id, args.max_mb, args.max_seconds))
    # The supervisor sends SIGTERM. Follow the same cleanup path as Ctrl-C
    # so Python also releases multiprocessing semaphores on interpreter exit.
    import signal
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
