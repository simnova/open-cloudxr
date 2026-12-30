#!/usr/bin/env python3
"""Shared HTTP + PCM validation for the clinical-exam demo STT services.

Both entry points speak the same OpenAI-compatible subset::

    POST /v1/audio/transcriptions
      multipart/form-data: file=<wav bytes; field name "file">
      (+ optional "model" / "language" fields; only language matters,
      default "en")
      -> 200 {"text": "..."}
    GET /health, /v1/health -> {"ok": True, "ready": ..., "model": ...}

This module owns everything the two backends duplicated:

- WAV/PCM validation (``raw_pcm_to_float_mono``, ``decode_wav_mono16k``)
- multipart parsing + request validation (``parse_multipart``,
  ``parse_boundary``, ``validate_transcription_request``)
- bounded body reads with drain-then-413 semantics
  (``read_bounded_body``)
- loopback guard, language normalization, silence RMS gate,
  JSON helpers, and per-request orchestration
  (``prepare_audio_for_transcription``)

Backends (``stt-local.py`` faster-whisper, ``stt-mlx.py`` MLX Whisper) keep
only model load / warmup / transcribe calls plus their CLI defaults, log
prefix, ``server_version``, and health ``backend`` label. No audio or
transcript is ever written to disk here; everything stays in memory.

Offline and stdlib except for numpy (PCM math only).
"""

import io
import json
import os
import wave

import numpy as np

TARGET_RATE = 16000
SILENCE_RMS_THRESHOLD = 0.01
# Silence gating uses 20 ms windows (320 samples at 16 kHz), matching the
# bridge VAD frame size, so pauses inside an utterance do not dilute the
# whole-clip average below the threshold.
SILENCE_WINDOW_SAMPLES = 320
# More than one loud window is required (in a clip spanning more than one
# window) so a single isolated click is still treated as silence.
SILENCE_MIN_LOUD_WINDOWS = 2
LOOPBACK_HOSTS = ("127.0.0.1", "::1", "localhost")

TRANSCRIPTION_PATH = "/v1/audio/transcriptions"
HEALTH_PATHS = ("/health", "/v1/health")
EXPECT_MULTIPART_ERROR = "expected multipart/form-data with a 'file' WAV part"


class SttHttpError(Exception):
    """Validated-request failure carrying an HTTP status + JSON error."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def is_loopback(host):
    """True for loopback hosts (IPv4/IPv6/localhost name)."""
    return host in LOOPBACK_HOSTS


def refuse_non_loopback(host):
    """True when host must be refused (non-loopback without opt-in)."""
    return not is_loopback(host) and os.environ.get("STT_ALLOW_REMOTE") != "1"


def max_bytes_from_env(default_mb=8.0):
    """Byte cap for request bodies (STT_MAX_BYTES env, set from --max-mb)."""
    try:
        return int(os.environ.get("STT_MAX_BYTES", "0") or "0")
    except ValueError:
        return 0


def set_max_bytes_env(max_mb):
    """Record the byte cap derived from --max-mb for request handlers."""
    os.environ["STT_MAX_BYTES"] = str(int(max_mb * 1024 * 1024))


def raw_pcm_to_float_mono(raw, n_channels, sampwidth):
    """Raw PCM bytes -> float32 mono samples in [-1, 1] (no audioop)."""
    if sampwidth == 1:  # 8-bit unsigned
        arr = np.frombuffer(raw, dtype=np.uint8).astype(np.float32)
        arr = (arr - 128.0) / 128.0
    elif sampwidth == 2:
        arr = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    elif sampwidth == 3:  # 24-bit little-endian signed
        b = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 3)
        i32 = (
            b[:, 0].astype(np.int32)
            | (b[:, 1].astype(np.int32) << 8)
            | (b[:, 2].astype(np.int32) << 16)
        )
        i32 = np.where(i32 >= 0x800000, i32 - 0x1000000, i32)
        arr = i32.astype(np.float32) / 8388608.0
    elif sampwidth == 4:
        arr = np.frombuffer(raw, dtype=np.int32).astype(np.float32) / 2147483648.0
    else:  # guarded by caller, kept for clarity
        raise ValueError("unsupported sample width %r" % (sampwidth,))
    if n_channels > 1:
        arr = arr.reshape(-1, n_channels).mean(axis=1).astype(np.float32)
    return arr


def decode_wav_mono16k(data, max_seconds):
    """Decode WAV bytes -> float32 mono 16 kHz numpy array (memory only).

    Raises ValueError on unsupported/oversize input.
    """
    try:
        with wave.open(io.BytesIO(data), "rb") as wf:
            n_channels = wf.getnchannels()
            sampwidth = wf.getsampwidth()
            rate = wf.getframerate()
            n_frames = wf.getnframes()
            if n_frames <= 0:
                raise ValueError("empty WAV")
            if rate <= 0 or rate > 192000:
                raise ValueError("unsupported sample rate %r" % (rate,))
            if n_channels < 1 or n_channels > 8:
                raise ValueError("unsupported channel count %r" % (n_channels,))
            if sampwidth not in (1, 2, 3, 4):
                raise ValueError("unsupported sample width %r" % (sampwidth,))
            raw = wf.readframes(n_frames)
    except (wave.Error, EOFError) as exc:
        raise ValueError("invalid WAV: %s" % (exc,)) from exc
    if not raw:
        raise ValueError("empty WAV")

    pcm = raw_pcm_to_float_mono(raw, n_channels, sampwidth)

    if rate != TARGET_RATE:
        duration = len(pcm) / float(rate)
        if duration > max_seconds + 1e-6:
            raise ValueError("audio too long: %.1fs > %ss" % (duration, max_seconds))
        want = int(round(len(pcm) * TARGET_RATE / float(rate)))
        if want <= 0:
            raise ValueError("empty WAV after resample")
        old = np.linspace(0.0, 1.0, num=len(pcm), dtype=np.float64)
        new = np.linspace(0.0, 1.0, num=want, dtype=np.float64)
        pcm = np.interp(new, old, pcm).astype(np.float32)
    elif len(pcm) / float(TARGET_RATE) > max_seconds + 1e-6:
        raise ValueError(
            "audio too long: %.1fs > %ss" % (len(pcm) / float(TARGET_RATE), max_seconds)
        )
    if pcm.size == 0:
        raise ValueError("empty WAV")
    return pcm


def parse_multipart(body, boundary):
    """Minimal multipart/form-data parser -> (files, fields).

    files: {field: (filename, bytes)}; fields: {field: str}.
    Raises ValueError on malformed input.
    """
    if not boundary:
        raise ValueError("missing boundary")
    parts = body.split(b"--" + boundary)
    files = {}
    fields = {}
    for part in parts:
        if not part or part in (b"--", b"--\r\n", b"\r\n"):
            continue
        if part.endswith(b"--"):
            part = part[:-2]
        head, sep, content = part.partition(b"\r\n\r\n")
        if not sep:
            continue
        if content.endswith(b"\r\n"):
            content = content[:-2]
        headers = head.decode("latin1", "replace").split("\r\n")
        disp = next(
            (h for h in headers if h.lower().startswith("content-disposition")),
            "",
        )
        name = None
        filename = None
        for token in disp.split(";"):
            token = token.strip()
            if token.startswith("name="):
                name = token[5:].strip().strip('"')
            elif token.startswith("filename="):
                filename = token[9:].strip().strip('"')
        if not name:
            continue
        if filename:
            files[name] = (filename, content)
        else:
            fields[name] = content.decode("utf-8", "replace")
    return files, fields


def parse_boundary(content_type):
    """Extract the multipart boundary from a Content-Type header.

    Raises SttHttpError(400) when absent (callers map it to a JSON error).
    """
    for token in (content_type or "").split(";"):
        token = token.strip()
        if token.startswith("boundary="):
            boundary = token[len("boundary="):].strip().strip('"').encode("ascii", "ignore")
            if boundary:
                return boundary
    raise SttHttpError(400, "missing boundary")


def normalize_language(fields):
    """Request language, defaulting blank/missing values to 'en'."""
    return ((fields or {}).get("language") or "en").strip() or "en"


def pick_audio_bytes(files):
    """Return the uploaded WAV bytes (field 'file', alias 'audio').

    Raises SttHttpError(400) when the part is missing or empty.
    """
    picked = (files or {}).get("file") or (files or {}).get("audio")
    if picked is None:
        raise SttHttpError(400, "missing 'file' part")
    _, wav_bytes = picked
    if not wav_bytes:
        raise SttHttpError(400, "empty 'file' part")
    return wav_bytes


def validate_transcription_request(content_type, body):
    """Validate content-type + multipart body -> (wav_bytes, language).

    Raises SttHttpError(400) with a client-safe message. Never touches audio
    content beyond field extraction.
    """
    if "multipart/form-data" not in (content_type or ""):
        raise SttHttpError(400, EXPECT_MULTIPART_ERROR)
    boundary = parse_boundary(content_type)
    try:
        files, fields = parse_multipart(body, boundary)
    except ValueError as exc:
        raise SttHttpError(400, str(exc)) from exc
    return pick_audio_bytes(files), normalize_language(fields)


def decode_request_audio(wav_bytes, max_seconds):
    """Decode uploaded WAV bytes, mapping ValueError -> SttHttpError(400)."""
    try:
        return decode_wav_mono16k(wav_bytes, max_seconds)
    except ValueError as exc:
        raise SttHttpError(400, str(exc)) from exc


def prepare_audio_for_transcription(content_type, body, max_seconds):
    """Full validation pipeline: multipart -> WAV bytes -> mono 16k audio.

    Returns (audio, language). Raises SttHttpError(400) on any client error.
    """
    wav_bytes, language = validate_transcription_request(content_type, body)
    return decode_request_audio(wav_bytes, max_seconds), language


def read_bounded_body(rfile, content_length, max_bytes):
    """Read a request body with drain-then-413 oversize semantics.

    Returns (body, too_large): oversize bodies are drained (read and
    discarded) so the client reliably receives the 413 JSON instead of a
    connection reset. Returns (None, False) for empty/unreadable bodies
    and (None, True) for oversize bodies.
    """
    try:
        length = int(content_length or "0")
    except (ValueError, TypeError):
        return None, False
    if length <= 0:
        return None, False
    if max_bytes and length > max_bytes:
        remaining = length
        while remaining > 0:
            chunk = rfile.read(min(65536, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
        return None, True
    remaining = length
    chunks = []
    while remaining > 0:
        chunk = rfile.read(min(65536, remaining))
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    body = b"".join(chunks)
    if len(body) != length:
        return None, False
    return body, False


def send_json(handler, code, obj):
    """Send a JSON response with no-store caching (shared handler helper)."""
    payload = json.dumps(obj).encode("utf-8")
    handler.send_response(code)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(payload)))
    handler.send_header("Cache-Control", "no-store")
    handler.end_headers()
    handler.wfile.write(payload)


def health_payload(ready, model_id, backend=None):
    """Shared /health body; backend label only for the MLX entry point."""
    payload = {"ok": True, "ready": bool(ready), "model": model_id}
    if backend is not None:
        payload["backend"] = backend
    return payload


def rms_energy(audio):
    """Root-mean-square energy of mono float32 audio (silence gating)."""
    try:
        return float(np.sqrt(np.mean(audio.astype(np.float64) ** 2)))
    except Exception:
        return 1.0


def is_silence(audio, threshold=SILENCE_RMS_THRESHOLD):
    """True when input is digital silence / dead air (skip the model).

    Decided from short-window (20 ms) energy rather than the whole-clip
    RMS: pauses inside quiet speech would otherwise dilute the clip
    average below ``threshold`` and discard a valid utterance. A clip is
    non-silence only when more than one window reaches ``threshold`` (so
    a single click in an otherwise silent clip stays silence); clips
    spanning a single window keep the whole-clip decision. Empty input
    is silence. Never logs or stores the audio.
    """
    try:
        samples = np.asarray(audio, dtype=np.float64).ravel()
    except Exception:
        # Mirror rms_energy's fallback: unusable input is not gated here.
        return False
    if samples.size == 0:
        return True
    window = SILENCE_WINDOW_SAMPLES
    n_windows = (samples.size + window - 1) // window
    if n_windows == 1:
        return rms_energy(samples) < threshold
    loud_windows = 0
    n_full = samples.size // window
    if n_full:
        full = samples[: n_full * window].reshape(n_full, window)
        window_rms = np.sqrt(np.mean(full**2, axis=1))
        loud_windows += int(np.count_nonzero(window_rms >= threshold))
    remainder = samples[n_full * window :]
    if remainder.size:
        if rms_energy(remainder) >= threshold:
            loud_windows += 1
    return loud_windows < SILENCE_MIN_LOUD_WINDOWS
