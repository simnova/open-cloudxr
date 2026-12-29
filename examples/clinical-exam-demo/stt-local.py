#!/usr/bin/env python3
"""Persistent offline local speech recognition for the clinical-exam demo.

Offline faster-whisper service (default Systran/faster-whisper-base.en from
the local HuggingFace cache) speaking the same HTTP contract the demo
voice bridge already uses for hosted STT::

    POST $STT_BASE_URL/v1/audio/transcriptions
      multipart/form-data: file=<wav bytes; field name "file"> (+ optional
      "model" / "language" fields, accepted and ignored except language=en
      default)
      -> 200 {"text": "..."}   (JSON, OpenAI-compatible subset)

Loopback only (default 127.0.0.1), no transcript/audio persistence
(everything stays in memory), bounded payloads, warmup-backed /health.

Shared HTTP + PCM validation lives in stt_service.py (same directory);
this entry point keeps only the faster-whisper backend, warmup, and CLI
defaults.

Launch:
    .venv-stt/bin/python examples/clinical-exam-demo/stt-local.py
    STT_BASE_URL=http://127.0.0.1:18792 node voice-bridge.mjs

Environment:
    STT_HOST          bind host, must be loopback unless STT_ALLOW_REMOTE=1
                      (default 127.0.0.1)
    STT_PORT          bind port (default 18792)
    STT_MODEL         HF model id, resolved from the local cache only
                      (default Systran/faster-whisper-base.en)
    STT_MODEL_PATH    local model directory override (wins over STT_MODEL)
    STT_DEVICE        ctranslate2 device (default cpu; mps is experimental)
    STT_COMPUTE       compute type (default int8)
    STT_BEAM_SIZE     decoding beam size (default 5: avoids greedy
                      "// //" repetition traps and is still fast on CPU)
    STT_TEMPERATURE   sampling temperature (default 0.0 = greedy,
                      deterministic, bounded latency; the upstream fallback
                      schedule retries bad decodes with sampling, which costs
                      seconds and is nondeterministic)
    STT_MAX_MB        max request body in MiB (default 8)
    STT_MAX_SECONDS   max audio seconds per request (default 60)
    STT_ALLOW_REMOTE  set to 1 to allow a non-loopback STT_HOST (default off)

Dependencies: see requirements-stt.txt (faster-whisper only; HTTP is stdlib
so the service itself needs no web framework).
"""

import argparse
import os
import signal
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import stt_service
from stt_service import SttHttpError

import numpy as np

TARGET_RATE = stt_service.TARGET_RATE

# Backward-compatible re-exports: shared validation used to live here.
raw_pcm_to_float_mono = stt_service.raw_pcm_to_float_mono
decode_wav_mono16k = stt_service.decode_wav_mono16k
parse_multipart = stt_service.parse_multipart
is_loopback = stt_service.is_loopback


def log(*args):
    print("[stt-local]", *args, flush=True, file=sys.stderr)


class SttState:
    def __init__(self):
        self.lock = threading.Lock()
        self.model = None
        self.model_id = ""
        self.ready = False
        self.beam_size = 5
        self.max_seconds = 60
        self.temperature = 0.0


STATE = SttState()


class Handler(BaseHTTPRequestHandler):
    server_version = "stt-local/1.0"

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
                stt_service.health_payload(STATE.ready, STATE.model_id),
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
            with STATE.lock:
                segments, _info = STATE.model.transcribe(
                    audio,
                    language=language,
                    beam_size=STATE.beam_size,
                    temperature=STATE.temperature,
                )
                text = "".join(seg.text for seg in segments).strip()
        except Exception as exc:  # never leak tracebacks / audio to clients
            log("transcribe failed:", exc)
            self._send_json(500, {"error": "transcription failed"})
            return
        dt_ms = (time.monotonic() - t0) * 1000.0
        log("transcribed %.1fs audio in %.0fms" % (len(audio) / 16000.0, dt_ms))
        self._send_json(200, {"text": text})

    def log_message(self, fmt, *args):
        log("%s - %s" % (self.address_string(), fmt % args))


def load_model(model_id, model_path, device, compute_type):
    from faster_whisper import WhisperModel

    target = model_path or model_id
    log("loading model %r (device=%s compute=%s) ..." % (target, device, compute_type))
    t0 = time.monotonic()
    # local_files_only keeps the service strictly offline (warm cache).
    model = WhisperModel(
        target, device=device, compute_type=compute_type, local_files_only=True
    )
    log("model loaded in %.1fs" % (time.monotonic() - t0))
    return model


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default=os.environ.get("STT_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("STT_PORT", "18792")))
    parser.add_argument("--model", default=os.environ.get("STT_MODEL", "Systran/faster-whisper-base.en"))
    parser.add_argument("--model-path", default=os.environ.get("STT_MODEL_PATH", ""))
    parser.add_argument("--device", default=os.environ.get("STT_DEVICE", "cpu"))
    parser.add_argument("--compute", default=os.environ.get("STT_COMPUTE", "int8"))
    parser.add_argument("--beam-size", type=int, default=int(os.environ.get("STT_BEAM_SIZE", "5")))
    parser.add_argument("--temperature", type=float, default=float(os.environ.get("STT_TEMPERATURE", "0.0")))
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
    STATE.beam_size = max(1, args.beam_size)
    STATE.temperature = max(0.0, args.temperature)
    STATE.max_seconds = max(1.0, args.max_seconds)

    try:
        STATE.model = load_model(args.model, args.model_path or None, args.device, args.compute)
    except Exception as exc:
        print("failed to load model: %s" % (exc,), file=sys.stderr)
        print("hint: the model must be in the local HF cache; check STT_MODEL / STT_MODEL_PATH.", file=sys.stderr)
        return 1

    # Warmup primes ctranslate2 so the first real request is fast and
    # /health only reports ready after end-to-end transcription works.
    try:
        warm = np.zeros(TARGET_RATE, dtype=np.float32)
        with STATE.lock:
            list(STATE.model.transcribe(
                warm, language="en", beam_size=STATE.beam_size,
                temperature=STATE.temperature)[0])
        STATE.ready = True
    except Exception as exc:
        print("warmup transcription failed: %s" % (exc,), file=sys.stderr)
        return 1

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.daemon_threads = True
    log("ready on http://%s:%d (model=%s beam=%d temp=%.1f max=%.0fMB/%.0fs)" % (
        args.host, args.port, STATE.model_id, STATE.beam_size, STATE.temperature, args.max_mb, args.max_seconds))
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
