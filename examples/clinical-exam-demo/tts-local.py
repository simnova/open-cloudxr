#!/usr/bin/env python3
"""Warmed local Kokoro TTS loopback service for the clinical exam demo.

Keeps one KPipeline in memory so per-line synthesis stays at practical warm
latency (~0.6 s for a few seconds of audio) instead of paying the ~2 s cold
model load on every line. Loopback only: binds 127.0.0.1 by default.

Endpoints:
  GET  /health                  -> { ok, voices, sampleRateHz, model, warmed,
                                     device, requestedDevice, fallback,
                                     mpsAvailable }
  POST /synthesize { text, voice, seed? } -> audio/wav (mono PCM16 @ 24 kHz)
  POST /synthesize-clauses { text, voice, seed? }
      -> JSON { ok, clauses: [{ index, text, wavBase64, durationSec,
           elapsedMs }], totalElapsedMs } (clause-streamed fast path:
           split_clauses in kokoro_mlx.py, clauses synthesized in order)

Run:
  ~/.openclinxr-tools/kokoro/venv/bin/python tts-local.py --port 8766
  # then: SPEECH_LOCAL_URL=http://127.0.0.1:8766 node voice-bridge.mjs

Env:
  HF_HOME            HF cache dir (default ~/.openclinxr-tools/kokoro/hf-cache)
  HF_HUB_OFFLINE     default 1 (use cached weights, no network stalls)
  SPEECH_TTS_VOICES  comma list overriding the voice allowlist
  SPEECH_TTS_DEVICE  auto (default) | cpu | mps | mlx. auto uses MPS when
                     torch.backends.mps is available, else CPU; if the
                     auto-MPS pipeline fails to load, the service falls
                     back to CPU instead of exiting. mlx selects the
                     Apple-Silicon MLX backend (kokoro_mlx.py, local
                     .models/kokoro-8bit weights, live misaki G2P).
                     No downloads: voices/weights come from local caches
                     (HF cache for torch, .models/kokoro-8bit for MLX).
  KOKORO_MLX_DIR     MLX model dir (default .models/kokoro-8bit relative to
                     the demo dir); only used with device mlx.

  CLI override: --device auto|cpu|mps|mlx (takes precedence over the env).

Voices (Kokoro-82M v1.0, Apache-2.0 code + weights):
  nurse   -> af_heart (female)
  patient -> am_adam  (male)
The allowlist is read from the checkpoint voices dir (*.pt) so any cached
voice tensor works; the demo only uses the two cleared voices above.

Licence note: Kokoro's English G2P shells to espeak-ng (GPL-3.0) at
synthesis time. It is a build-time tool installed outside the repo and its
licence does not attach to the WAVs the Apache-2.0 weights generate.
"""

from __future__ import annotations

import argparse
import base64
from kokoro_alignment import aligned_visemes
from kokoro_mlx import split_clauses
import io
import json
import os
import random
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SAMPLE_RATE_HZ = 24000
MODEL_REVISION = (
    "hexgrad/Kokoro-82M v1.0 kokoro-v1_0.pth "
    "sha256:496dba118d1a58f5f3db2efc88dbdc216e0483fc89fe6e47ee1f2c53f18ad1e4"
)
MLX_MODEL_REVISION = (
    "mlx-community/Kokoro-82M-8bit kokoro-v1_0.safetensors "
    "(local .models/kokoro-8bit, offline)"
)
DEFAULT_PORT = 8766

HOME = Path.home()
KOKORO_CACHE = HOME / ".openclinxr-tools" / "kokoro" / "hf-cache"
os.environ.setdefault("HF_HOME", str(KOKORO_CACHE))
os.environ.setdefault("HF_HUB_OFFLINE", "1")

_pipeline = None
_pipeline_lock = threading.Lock()

# --- Device selection (MPS fast path, safe CPU fallback) ---
# auto (default): MPS when torch reports it usable, else CPU. If the
# auto-MPS pipeline fails to construct, fall back to CPU so the loopback
# service still starts. Explicit cpu/mps honor the request; an explicit
# mps that fails surfaces per-request errors (no silent downgrade).


def _requested_device() -> str:
    raw = os.environ.get("SPEECH_TTS_DEVICE", "auto").strip().lower()
    return raw if raw in ("auto", "cpu", "mps", "mlx") else "auto"


def _mps_usable() -> bool:
    try:
        import torch

        return bool(
            torch.backends.mps.is_available() and torch.backends.mps.is_built()
        )
    except Exception:
        return False


def _resolve_device(requested: str) -> str:
    if requested == "cpu":
        return "cpu"
    if requested == "mps":
        return "mps"
    if requested == "mlx":
        return "mlx"
    return "mps" if _mps_usable() else "cpu"


def _pin_threads() -> None:
    try:
        import torch

        try:
            threads = int(os.environ.get("OMP_NUM_THREADS", "2") or 2)
        except ValueError:
            threads = 2
        torch.set_num_threads(max(1, min(threads, 8)))
        torch.set_num_interop_threads(1)
    except Exception:
        pass


REQUESTED_DEVICE: str = _requested_device()
DEVICE: str = _resolve_device(REQUESTED_DEVICE)
DEVICE_FALLBACK: bool = False
MPS_AVAILABLE: bool = _mps_usable()
_pin_threads()


def resolve_voices() -> list[str]:
    override = os.environ.get("SPEECH_TTS_VOICES", "").strip()
    if override:
        return [v.strip() for v in override.split(",") if v.strip()]
    if DEVICE == "mlx":
        try:
            import kokoro_mlx

            found = kokoro_mlx.resolve_voices()
            if found:
                return sorted(set(found))
        except Exception:
            pass
        return ["af_heart", "am_adam"]
    voices_dir = (
        KOKORO_CACHE
        / "hub"
        / "models--hexgrad--Kokoro-82M"
        / "snapshots"
    )
    found: list[str] = []
    try:
        for snap in voices_dir.iterdir():
            vdir = snap / "voices"
            if vdir.is_dir():
                found.extend(sorted(p.stem for p in vdir.glob("*.pt")))
    except OSError:
        pass
    if found:
        return sorted(set(found))
    return ["af_heart", "am_adam"]


VOICES: list[str] = resolve_voices()


def get_pipeline():
    global _pipeline, DEVICE, DEVICE_FALLBACK
    with _pipeline_lock:
        if _pipeline is None:
            from kokoro import KPipeline

            try:
                _pipeline = KPipeline(lang_code="a", device=DEVICE)
            except Exception:
                if REQUESTED_DEVICE == "auto" and DEVICE == "mps":
                    DEVICE_FALLBACK = True
                    _pipeline = KPipeline(lang_code="a", device="cpu")
                    DEVICE = "cpu"
                else:
                    raise
        return _pipeline


def _engine() -> str:
    return "mlx" if DEVICE == "mlx" else "torch"


def _model_desc() -> str:
    return MLX_MODEL_REVISION if DEVICE == "mlx" else MODEL_REVISION


def _mlx_info() -> dict:
    if DEVICE != "mlx":
        return {}
    try:
        import kokoro_mlx

        model_dir = kokoro_mlx.resolve_model_dir()
        ready, reason = kokoro_mlx.model_ready(model_dir)
        return {
            "mlxDir": str(model_dir),
            "mlxReady": ready,
            "mlxReadyReason": reason,
            "g2p": kokoro_mlx.G2P_DESC,
        }
    except Exception as err:  # noqa: BLE001 - diagnostics must not break /health
        return {"mlxDir": "", "mlxReady": False, "mlxReadyReason": str(err)}


def _audio_to_numpy(chunk):
    # KPipeline on MPS may hand back torch tensors on the mps device;
    # move to CPU before numpy. CPU path returns numpy already.
    try:
        import torch

        if isinstance(chunk, torch.Tensor):
            return chunk.detach().to("cpu").numpy()
    except Exception:
        pass
    import numpy as np

    return np.asarray(chunk)


def synth_wav_bytes(text: str, voice: str, seed: int | None) -> tuple[bytes, list[dict]]:
    import numpy as np

    if DEVICE == "mlx":
        import kokoro_mlx

        # Seeding happens inside kokoro_mlx.synth_text while holding its
        # inference lock (process-global RNGs must not be touched here on
        # the HTTP thread).
        results, chunks = kokoro_mlx.synth_text(text.strip()[:2000], voice, seed)
        if not chunks:
            raise RuntimeError("kokoro produced no audio chunks")
        wave_f32 = np.concatenate(chunks, axis=0).astype(np.float64)
        pcm16 = (np.clip(wave_f32, -1.0, 1.0) * 32767).astype(np.int16)
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(SAMPLE_RATE_HZ)
            wf.writeframes(pcm16.tobytes())
        return buf.getvalue(), aligned_visemes(results)

    pipeline = get_pipeline()
    with _pipeline_lock:
        # Seed only while holding the inference lock, immediately before
        # synthesis: random/np/torch seeds are process-global.
        if seed is not None:
            random.seed(seed)
            np.random.seed(seed)
            import torch

            torch.manual_seed(seed)
        results = list(pipeline(text, voice=voice))
        chunks = [_audio_to_numpy(item.audio) for item in results]
    if not chunks:
        raise RuntimeError("kokoro produced no audio chunks")
    wave_f32 = np.concatenate(chunks, axis=0).astype(np.float64)
    pcm16 = (np.clip(wave_f32, -1.0, 1.0) * 32767).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE_HZ)
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue(), aligned_visemes(results)


def _wav_duration_sec(wav: bytes) -> float:
    """Duration (seconds) of a WAV payload; 0.0 if it cannot be parsed."""
    try:
        with wave.open(io.BytesIO(wav), "rb") as wf:
            rate = wf.getframerate()
            frames = wf.getnframes()
            if rate:
                return round(frames / rate, 3)
    except Exception:  # noqa: BLE001 - fall back to the raw data chunk
        pass
    at = wav.find(b"data")
    if at != -1 and len(wav) >= at + 8:
        n_bytes = int.from_bytes(wav[at + 4 : at + 8], "little")
        return round(n_bytes / (SAMPLE_RATE_HZ * 2), 3)
    return 0.0


def synthesize_clauses(text: str, voice: str, seed: int | None = None) -> dict:
    """Clause-streamed fast path behind POST /synthesize-clauses.

    Splits *text* with ``kokoro_mlx.split_clauses`` and synthesizes each
    clause in order via the unchanged ``synth_wav_bytes`` (so the backing
    MLX/torch inference lock stays the only serialization point; the win
    is that the first clause is ready -- and playable -- without waiting
    for the whole reply). Returns the response payload:
    ``{ ok, clauses: [{ index, text, wavBase64, durationSec, elapsedMs }],
    totalElapsedMs }``.
    """
    clause_texts = split_clauses((text or "").strip()[:2000])
    total_t0 = time.perf_counter()
    clauses: list[dict] = []
    for index, clause_text in enumerate(clause_texts):
        t0 = time.perf_counter()
        wav, _cues = synth_wav_bytes(clause_text, voice, seed)
        clauses.append(
            {
                "index": index,
                "text": clause_text,
                "wavBase64": base64.b64encode(wav).decode("ascii"),
                "durationSec": _wav_duration_sec(wav),
                "elapsedMs": round((time.perf_counter() - t0) * 1000.0, 1),
            }
        )
    return {
        "ok": True,
        "clauses": clauses,
        "totalElapsedMs": round((time.perf_counter() - total_t0) * 1000.0, 1),
    }


class Handler(BaseHTTPRequestHandler):
    server_version = "tts-local/1.0"

    def _json(self, code: int, obj: dict) -> None:
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        if self.path.split("?")[0] == "/health":
            warmed = _pipeline is not None
            if DEVICE == "mlx":
                try:
                    import kokoro_mlx

                    warmed = kokoro_mlx.is_loaded()
                except Exception:  # noqa: BLE001 - diagnostics must not break /health
                    warmed = False
            payload = {
                "ok": True,
                "warmed": warmed,
                "voices": VOICES,
                "sampleRateHz": SAMPLE_RATE_HZ,
                "model": _model_desc(),
                "device": DEVICE,
                "requestedDevice": REQUESTED_DEVICE,
                "fallback": DEVICE_FALLBACK,
                "mpsAvailable": MPS_AVAILABLE,
                "engine": _engine(),
            }
            payload.update(_mlx_info())
            self._json(200, payload)
        else:
            self._json(404, {"ok": False, "error": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        route = self.path.split("?")[0]
        if route not in ("/synthesize", "/synthesize-clauses"):
            self._json(404, {"ok": False, "error": "not found"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > 64 * 1024:
            self._json(400, {"ok": False, "error": "body must be 1..64KiB JSON"})
            return
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            self._json(400, {"ok": False, "error": "invalid JSON"})
            return
        if not isinstance(payload, dict):
            self._json(400, {"error": "expected an object"})
            return
        text = payload.get("text")
        voice = payload.get("voice")
        seed = payload.get("seed")
        if not isinstance(text, str) or not text.strip():
            self._json(400, {"ok": False, "error": "text is required"})
            return
        if voice not in VOICES:
            self._json(
                400, {"ok": False, "error": f"unknown voice {voice!r}", "voices": VOICES}
            )
            return
        if seed is not None and not isinstance(seed, int):
            self._json(400, {"ok": False, "error": "seed must be an int"})
            return
        if route == "/synthesize-clauses":
            try:
                result = synthesize_clauses(text, voice, seed)
            except Exception as err:  # noqa: BLE001 - report synthesis failures as JSON
                self._json(500, {"ok": False, "error": f"synthesis failed: {err}"})
                return
            self._json(200, result)
            return
        try:
            wav, cues = synth_wav_bytes(text.strip()[:2000], voice, seed)
        except Exception as err:  # noqa: BLE001 - report synthesis failures as JSON
            self._json(500, {"ok": False, "error": f"synthesis failed: {err}"})
            return
        if payload.get("aligned") is True:
            self._json(200, {"wavBase64": base64.b64encode(wav).decode("ascii"), "visemes": cues})
            return
        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Content-Length", str(len(wav)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(wav)

    def log_message(self, fmt: str, *args) -> None:
        import sys

        sys.stderr.write(f"[tts-local] {fmt % args}\n")


def main() -> int:
    global REQUESTED_DEVICE, DEVICE, MPS_AVAILABLE, VOICES
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument(
        "--device",
        default=None,
        choices=["auto", "cpu", "mps", "mlx"],
        help="Compute device (default: $SPEECH_TTS_DEVICE or auto).",
    )
    parser.add_argument(
        "--warm-text",
        default="Hello.",
        help="Short line synthesized once at startup so the first real "
        "request hits warm caches (set to '' to skip).",
    )
    args = parser.parse_args()
    if args.device is not None:
        REQUESTED_DEVICE = args.device
        MPS_AVAILABLE = _mps_usable()
        DEVICE = _resolve_device(REQUESTED_DEVICE)
        # Re-resolve voices for the effective device; the import-time
        # VOICES reflects the env device and would otherwise admit torch
        # ids the MLX tree lacks (or vice versa).
        VOICES = resolve_voices()
    if args.host not in ("127.0.0.1", "localhost", "::1"):
        raise SystemExit("refusing non-loopback host (local loopback only)")
    if args.warm_text:
        import time

        preferred = [v for v in ("af_heart", "am_adam") if v in VOICES]
        warm_voices = preferred if len(preferred) == 2 else VOICES[:2]
        for voice in warm_voices:
            try:
                t0 = time.perf_counter()
                synth_wav_bytes(args.warm_text, voice, seed=0)
                dt = time.perf_counter() - t0
                print(
                    f"[tts-local] warmed voice={voice} device={DEVICE} "
                    f"fallback={DEVICE_FALLBACK} ({dt:.2f}s)",
                    flush=True,
                )
            except Exception as err:  # noqa: BLE001 - warm failure must not kill the service
                print(
                    f"[tts-local] warm-up failed (voice={voice} "
                    f"device={DEVICE}): {err}",
                    flush=True,
                )
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    actual_port = server.server_address[1]
    print(
        f"[tts-local] listening on http://{args.host}:{actual_port}/ "
        f"(voices={','.join(VOICES)} device={DEVICE} "
        f"requested={REQUESTED_DEVICE} fallback={DEVICE_FALLBACK} "
        f"mpsAvailable={MPS_AVAILABLE})",
        flush=True,
    )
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
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
