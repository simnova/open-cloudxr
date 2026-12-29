#!/usr/bin/env python3
"""Resident Apple Silicon MLX motion sidecar for the clinical exam demo.

Uses kimodo-mlx (Kimodo-SOMA-RP-v1.2 + Qwen3-0.6B adapter in BF16) to generate
near-realtime (~1.0-1.4s on M1 Max; ~530 ms burst with --fast at 8 steps)
upper-body/exam action clips on demand,
returning compact world-aligned MPFB delta rotation vectors over loopback HTTP.

Endpoints (loopback only, default 127.0.0.1:18795):
  GET  /health   -> { ok, ready, model, encoder, precision, cacheSize }
  POST /generate -> { ok, prompt, role, duration, frames, elapsedMs, cached, tracks }
"""

from __future__ import annotations

import argparse
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import threading
import time

import numpy as np
from scipy.spatial.transform import Rotation

DEFAULT_STEPS = 15
FAST_STEPS = 8  # --fast live mode: ~530 ms burst latency on M1 Max
MIN_STEPS = 6  # lowest per-request step count MotionEngine.generate accepts
MAX_STEPS = 40

# This sidecar is loopback-only (see module docstring): /generate runs
# unauthenticated GPU inference, so a non-loopback bind is always refused.
# There is intentionally no remote opt-in flag or environment variable.
LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "::1")


def is_loopback_host(host) -> bool:
    """True only for the loopback bind addresses allowed by this sidecar."""
    if not isinstance(host, str):
        return False
    return host in LOOPBACK_HOSTS or host.lower() == "localhost"


# Alias matching stt_service.is_loopback, for sibling parity.
is_loopback = is_loopback_host


def refuse_non_loopback(host) -> bool:
    """True when host must be refused (anything other than loopback)."""
    return not is_loopback_host(host)


def _require_loopback_host(host) -> None:
    if refuse_non_loopback(host):
        raise SystemExit(
            f"refusing non-loopback host {host!r} "
            "(motion-mlx is loopback only; use 127.0.0.1, localhost, or ::1)"
        )


# Canonical SOMA77 joint indices matching nvidia/Kimodo-SOMA-RP-v1.2
SOMA = {
    "Hips": 0,
    "Spine1": 1,
    "Spine2": 2,
    "Chest": 3,
    "Neck": 4,
    "Head": 6,
    "LeftShoulder": 11,
    "LeftArm": 12,
    "LeftForeArm": 13,
    "LeftHand": 14,
    "RightShoulder": 39,
    "RightArm": 40,
    "RightForeArm": 41,
    "RightHand": 42,
}

# Strictly within clinical-cast ANIMATED_BONE_NAMES so animatedRest resets
# every driven bone each frame with zero cumulative drift.
# Mapping: mpfb_bone -> (soma_name, scale, max_deg)
ACTION_BONE_MAP = {
    "spine01": ("Spine1", 0.75, 22.0),
    "spine02": ("Spine2", 0.85, 25.0),
    "spine03": ("Chest", 0.55, 25.0),
    "spine04": ("Chest", 0.55, 25.0),
    "neck02": ("Neck", 0.45, 22.0),
    "neck03": ("Neck", 0.45, 22.0),
    "head": ("Head", 0.85, 32.0),
    "shoulder01.L": ("LeftShoulder", 0.85, 22.0),
    "shoulder01.R": ("RightShoulder", 0.85, 22.0),
    "upperarm01.L": ("LeftArm", 0.95, 78.0),
    "upperarm01.R": ("RightArm", 0.95, 78.0),
    "lowerarm01.L": ("LeftForeArm", 0.95, 75.0),
    "lowerarm01.R": ("RightForeArm", 0.95, 75.0),
    "wrist.L": ("LeftHand", 0.85, 40.0),
    "wrist.R": ("RightHand", 0.85, 40.0),
}


def _extract_rot_mats(clip) -> tuple[np.ndarray, np.ndarray, float]:
    """Extract (local_rot_mats, global_rot_mats, fps) [T, 77, 3, 3] from a kimodo-mlx clip."""
    fps = float(getattr(clip, "fps", 30.0) or 30.0)
    lrot = getattr(clip, "local_rot_mats", None)
    grot = getattr(clip, "global_rot_mats", None)
    if isinstance(clip, dict):
        lrot = clip.get("local_rot_mats", lrot)
        grot = clip.get("global_rot_mats", grot)
        fps = float(clip.get("fps", fps) or 30.0)
    if lrot is None or grot is None:
        raise ValueError("kimodo-mlx clip missing local_rot_mats/global_rot_mats")
    l_np = np.asarray(lrot, dtype=np.float64)
    g_np = np.asarray(grot, dtype=np.float64)
    if l_np.ndim == 4:
        l_np = l_np[0] if l_np.shape[0] == 1 else l_np
    if g_np.ndim == 4:
        g_np = g_np[0] if g_np.shape[0] == 1 else g_np
    if l_np.ndim == 5:
        l_np = l_np[0]
    if g_np.ndim == 5:
        g_np = g_np[0]
    return l_np, g_np, fps


def clip_to_mpfb_tracks(
    lrot: np.ndarray,
    grot: np.ndarray,
    fps: float = 30.0,
    target_fps: float = 15.0,
) -> tuple[dict[str, list[float]], int, float]:
    """Convert SOMA77 [T, 77, 3, 3] rotations into world-aligned MPFB delta rotvecs.

    Deltas are measured relative to frame 0 so one-shot exam actions (raising an
    arm, leaning forward, turning head) depart smoothly from the actor's rest pose.
    """
    t_len = int(lrot.shape[0])
    if t_len < 4:
        raise ValueError(f"clip too short: {t_len} frames")
    duration = round(t_len / max(fps, 1.0), 3)
    n_out = max(12, min(90, int(round(duration * target_fps))))
    src_x = np.arange(t_len, dtype=np.float64)
    dst_x = np.linspace(0.0, t_len - 1, n_out, dtype=np.float64)

    tracks: dict[str, list[float]] = {}
    for mpfb_bone, (soma_name, scale, max_deg) in ACTION_BONE_MAP.items():
        idx = SOMA[soma_name]
        r0 = lrot[0, idx]
        rg0 = grot[0, idx]
        # Local incremental rotation from frame 0, conjugated into world (+Y up, +Z fwd)
        dl = np.einsum("ij,tjk->tik", r0.T, lrot[:, idx])
        dw = np.einsum("ij,tjk,lk->til", rg0, dl, rg0)
        rv = Rotation.from_matrix(dw).as_rotvec() * scale
        res = np.stack([np.interp(dst_x, src_x, rv[:, c]) for c in range(3)], axis=-1)

        max_rad = np.radians(max_deg)
        mag = np.linalg.norm(res, axis=-1, keepdims=True)
        over = mag > max_rad
        if np.any(over):
            res = np.where(over, res * (max_rad / np.maximum(mag, 1e-8)), res)

        # Skip nearly-static bones to keep payload compact
        if float(np.linalg.norm(res, axis=-1).max()) < 0.008:
            continue
        tracks[mpfb_bone] = [round(float(v), 4) for v in res.reshape(-1)]

    return tracks, n_out, duration


class MotionEngine:
    def __init__(self, models_dir: str, precision: str = "bf16", default_steps: int = DEFAULT_STEPS, cache_max: int = 64, fast: bool = False):
        self.models_dir = models_dir
        self.precision = precision
        # --fast (fast=True) pins the 8-step live default; an explicit
        # non-fast default is clamped into the accepted [MIN_STEPS,
        # MAX_STEPS] range so /generate can never run below the floor.
        self.fast = bool(fast)
        requested = FAST_STEPS if self.fast else default_steps
        self.default_steps = int(min(MAX_STEPS, max(MIN_STEPS, int(requested))))
        self.cache_max = cache_max
        self._lock = threading.Lock()
        self._cache: OrderedDict[tuple, dict] = OrderedDict()
        self._pipe = None
        self.ready = False

    def load(self, warmup: bool = True) -> None:
        from kimodo_mlx import Pipeline

        pipe = Pipeline(text_encoder="qwen", precision=self.precision, models_dir=self.models_dir)
        pipe.warmup()
        if warmup:
            _ = pipe.generate("A seated person raises their right arm slowly.", duration=3.0, steps=self.default_steps, seed=1)
        self._pipe = pipe
        self.ready = True

    def generate(self, prompt: str, role: str = "patient", duration: float = 3.2, steps: int | None = None, seed: int = 42) -> dict:
        clean_prompt = " ".join(str(prompt or "").strip().split())[:240]
        if not clean_prompt:
            raise ValueError("prompt is required")
        role_norm = "nurse" if role == "nurse" else "patient"
        dur = float(min(6.0, max(2.0, float(duration))))
        # Per-request steps may go down to MIN_STEPS (6) for live bursts;
        # anything lower is clamped up, anything above MAX_STEPS down.
        st = int(min(MAX_STEPS, max(MIN_STEPS, int(steps if steps is not None else self.default_steps))))
        sd = int(seed) & 0x7FFFFFFF

        key = (clean_prompt.lower(), role_norm, round(dur, 1), st, sd)
        with self._lock:
            hit = self._cache.get(key)
            if hit is not None:
                self._cache.move_to_end(key)
                return {**hit, "cached": True, "elapsedMs": 0.5}

            if self._pipe is None:
                raise RuntimeError("kimodo-mlx pipeline not loaded")

            t0 = time.perf_counter()
            clip = self._pipe.generate(clean_prompt, duration=dur, steps=st, seed=sd)
            lrot, grot, fps = _extract_rot_mats(clip)
            tracks, frames, out_dur = clip_to_mpfb_tracks(lrot, grot, fps=fps)
            elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)

            result = {
                "ok": True,
                "prompt": clean_prompt,
                "role": role_norm,
                "duration": out_dur,
                "frames": frames,
                "steps": st,
                "elapsedMs": elapsed_ms,
                "cached": False,
                "tracks": tracks,
            }
            self._cache[key] = result
            while len(self._cache) > self.cache_max:
                self._cache.popitem(last=False)
            return result


def make_handler(engine: MotionEngine):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def _send_json(self, code: int, obj: dict):
            raw = json.dumps(obj, separators=(",", ":")).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            if self.path.split("?", 1)[0] == "/health":
                self._send_json(200 if engine.ready else 503, {
                    "ok": engine.ready,
                    "ready": engine.ready,
                    "model": "Kimodo-SOMA-RP-v1.2",
                    "encoder": "qwen3-0.6b-adapter",
                    "precision": engine.precision,
                    "defaultSteps": engine.default_steps,
                    "fast": engine.fast,
                    "cacheSize": len(engine._cache),
                })
                return
            self._send_json(404, {"ok": False, "error": "not found"})

        def do_POST(self):
            if self.path.split("?", 1)[0] != "/generate":
                self._send_json(404, {"ok": False, "error": "not found"})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0 or length > 65536:
                    self._send_json(400, {"ok": False, "error": "invalid content length"})
                    return
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                out = engine.generate(
                    prompt=body.get("prompt", ""),
                    role=body.get("role", "patient"),
                    duration=body.get("duration", 3.2),
                    steps=body.get("steps"),
                    seed=body.get("seed", 42),
                )
                self._send_json(200, out)
            except Exception as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})

    return Handler


def _http_server_class_for_host(host):
    """Server class for a (validated loopback) host.

    ThreadingHTTPServer is IPv4-only, so ::1 needs an AF_INET6 subclass to
    actually bind. The subclass derives from the module-global
    ThreadingHTTPServer at call time so tests can patch it with a fake class.
    """
    if host != "::1":
        return ThreadingHTTPServer
    if not isinstance(ThreadingHTTPServer, type):
        # A test double patched in place of the class: use it as-is.
        return ThreadingHTTPServer

    class ThreadingHTTPServerV6(ThreadingHTTPServer):
        address_family = socket.AF_INET6

    return ThreadingHTTPServerV6


def main():
    p = argparse.ArgumentParser(description="Resident kimodo-mlx near-realtime motion sidecar")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=int(os.environ.get("MOTION_PORT", "18795")))
    p.add_argument("--models-dir", default=os.environ.get("KIMODO_MODELS_DIR", ".models/kimodo-mlx"))
    p.add_argument("--precision", default="bf16", choices=["bf16", "fp16", "fp32"])
    p.add_argument("--steps", type=int, default=DEFAULT_STEPS)
    p.add_argument("--fast", action="store_true",
                   help="Fast 8-step live mode (~530 ms M1 Max burst latency); "
                        "sets the engine default_steps to 8 (overrides --steps).")
    p.add_argument("--no-warmup", action="store_true")
    args = p.parse_args()

    # Refuse before constructing/loading the engine or binding any socket.
    _require_loopback_host(args.host)

    engine = MotionEngine(models_dir=str(Path(args.models_dir)), precision=args.precision,
                          default_steps=args.steps, fast=args.fast)
    print(f"[motion-mlx] Loading Kimodo-SOMA-RP-v1.2 + Qwen3-0.6B ({args.precision}, steps={engine.default_steps})...", flush=True)
    t0 = time.perf_counter()
    engine.load(warmup=not args.no_warmup)
    print(f"[motion-mlx] Ready in {time.perf_counter() - t0:.2f}s on http://{args.host}:{args.port}", flush=True)

    srv = _http_server_class_for_host(args.host)((args.host, args.port), make_handler(engine))
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
