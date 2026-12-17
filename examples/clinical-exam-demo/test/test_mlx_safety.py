#!/usr/bin/env python3
"""Focused safety tests: seeding under lock + owned snapshots (CPU & MLX).

No models, no services, no network. Fake pipelines stand in for the real
Kokoro/MLX backends; the test proves the wrapper contract from the brief:
seed Python+numpy+engine only under the inference lock, take an owned
np.array(copy=True) snapshot plus host dur list/phonemes while locked so
WAV bytes and visemes stay aligned under concurrent distinct seeded lines.

Runs in either venv: missing torch/mlx modules are stubbed (wrappers only
touch them inside the inference lock, which is what is under test).
"""

from __future__ import annotations

import importlib.util
import sys
import threading
import unittest
from pathlib import Path
from types import ModuleType, SimpleNamespace

import numpy as np

DEMO_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DEMO_DIR))

import kokoro_alignment as ka
import kokoro_mlx


def _load_tts_local():
    spec = importlib.util.spec_from_file_location(
        "tts_local", str(DEMO_DIR / "tts-local.py")
    )
    mod = importlib.util.module_from_spec(spec)
    sys.modules["tts_local"] = mod
    spec.loader.exec_module(mod)
    return mod


tts = _load_tts_local()


# --- Missing-engine stubs (only when the real package is absent) ---
try:
    import mlx.core as _mx  # noqa: F401
except Exception:
    mx_stub = ModuleType("mlx.core")
    mx_stub.eval = lambda *args: None
    mx_rand = SimpleNamespace(seed=lambda s: None)
    mx_stub.random = mx_rand
    mlx_pkg = ModuleType("mlx")
    mlx_pkg.core = mx_stub
    sys.modules["mlx"] = mlx_pkg
    sys.modules["mlx.core"] = mx_stub


class FakeTorchTensor:
    def __init__(self, arr: np.ndarray):
        self._arr = arr

    def detach(self):
        return self

    def to(self, _device):
        return self

    def numpy(self):
        return self._arr


try:
    import torch as _torch  # noqa: F401
except Exception:
    torch_stub = ModuleType("torch")
    torch_stub.Tensor = FakeTorchTensor
    torch_stub.manual_seed = lambda s: None
    sys.modules["torch"] = torch_stub


def _wav_duration(wav: bytes) -> float:
    import struct
    sr = struct.unpack("<I", wav[24:28])[0]
    assert sr == 24000, sr
    at = wav.find(b"data")
    n = struct.unpack("<I", wav[at + 4:at + 8])[0]
    return n / (sr * 2)


def _check_track(track, total: float) -> None:
    assert len(track) > 5, f"non-trivial track, got {len(track)}"
    prev = -1.0
    for f in track:
        # +1e-3 tolerance: aligned_visemes rounds t to 4 decimals, so a
        # closing frame at `total` can round up by <50us (pre-existing).
        assert f["t"] >= prev and 0.0 <= f["t"] <= total + 1e-3, (f["t"], total)
        assert f["v"] in ka.OVR_VISEMES, f["v"]
        prev = f["t"]


class FakeMlxOut:
    def __init__(self, audio, pred_dur):
        self.audio = audio
        self.pred_dur = pred_dur


class FakeMlxResult:
    # Mirrors installed mlx-audio Result: flat properties delegate to output.
    def __init__(self, phonemes: str, audio, pred_dur):
        self.graphemes = phonemes
        self.phonemes = phonemes
        self.tokens = None
        self.output = FakeMlxOut(audio, pred_dur)

    @property
    def audio(self):
        return None if self.output is None else self.output.audio

    @property
    def pred_dur(self):
        return None if self.output is None else self.output.pred_dur


class FakeMlxPipeline:
    """Deterministic from the *global* RNGs: races surface as flakiness."""

    def __call__(self, text, voice=None):
        n = 2400 + (len(text) * 37) % 2400
        audio = (np.random.randn(n) * 0.2).astype(np.float32)
        ph = "h@lo wErld"  # multi-phone: stress/marker-free, all in vocab
        durs = [2] + [3] * len(ph) + [2]
        try:
            import mlx.core as mx

            mx_audio, mx_dur = mx.array(audio), mx.array(durs)
        except Exception:
            mx_audio, mx_dur = audio, np.array(durs, dtype=np.int32)
        return [FakeMlxResult(ph, mx_audio, mx_dur)]


class TestMlxSafety(unittest.TestCase):
    def setUp(self):
        self.pipe = FakeMlxPipeline()
        kokoro_mlx.ensure_loaded = lambda model_dir=None: (None, self.pipe)
        kokoro_mlx.resolve_voices = lambda model_dir=None: ["af_heart", "am_adam"]

    def test_concurrent_distinct_seeds_are_stable(self):
        first: dict[int, bytes] = {}

        def run_once(seed: int, text: str) -> bytes:
            _, chunks = kokoro_mlx.synth_text(text, "af_heart", seed=seed)
            return np.concatenate(chunks).tobytes()

        for _ in range(3):  # repeat: races would flip bytes between rounds
            out: dict[int, bytes] = {}
            errors: list = {}

            def target(s: int):
                try:
                    out[s] = run_once(
                        s, "Hello nurse." if s % 2 == 0 else "Where does it hurt?"
                    )
                except Exception as err:  # surface thread failures
                    errors.setdefault(s, err)

            threads = [threading.Thread(target=target, args=(s,)) for s in (0, 1) * 4]
            for th in threads:
                th.start()
            for th in threads:
                th.join()
            self.assertFalse(errors, f"thread errors: {errors}")
            self.assertEqual(set(out), {0, 1})
            for seed, blob in out.items():
                if seed not in first:
                    first[seed] = blob
                self.assertEqual(first[seed], blob, f"seed {seed} raced")

    def test_chunks_owned_and_visemes_agree_with_wav(self):
        results, chunks = kokoro_mlx.synth_text("Hello nurse.", "af_heart", seed=7)
        self.assertTrue(chunks and all(isinstance(c, np.ndarray) for c in chunks))
        for c in chunks:
            self.assertEqual(c.dtype, np.float32)
            self.assertEqual(c.ndim, 1)
        # Owned: a later synthesis must not mutate the earlier snapshot.
        frozen = [c.tobytes() for c in chunks]
        kokoro_mlx.synth_text("Where does it hurt?", "af_heart", seed=99)
        for c, blob in zip(chunks, frozen):
            self.assertEqual(c.tobytes(), blob)
        total = sum(len(c) for c in chunks) / 24000
        track = ka.aligned_visemes(results)
        _check_track(track, total)
        # Flat properties (installed backend) expose timing: not frozen-sil.
        self.assertIsNotNone(results[0].pred_dur)
        self.assertIsNotNone(results[0].audio)


class FakeTorchPipeline:
    def __call__(self, text, voice=None):
        n = 2400 + (len(text) * 53) % 2400
        ph = "h@lo wErld"
        try:
            import torch as _real_torch

            have_real = hasattr(_real_torch, "randn")
        except Exception:
            have_real = False
        if have_real:
            import torch as _rt

            audio = (_rt.randn(n) * 0.2).to("cpu")
            return [
                SimpleNamespace(
                    audio=audio,
                    phonemes=ph,
                    pred_dur=[2] + [3] * len(ph) + [2],
                    tokens=None,
                )
            ]
        # No real torch here: emulate the CPU KPipeline, which hands back
        # plain numpy (see _audio_to_numpy).
        audio = (np.random.randn(n) * 0.2).astype(np.float32)
        return [
            SimpleNamespace(
                audio=audio,
                phonemes=ph,
                pred_dur=[2] + [3] * len(ph) + [2],
                tokens=None,
            )
        ]


class TestTorchSafety(unittest.TestCase):
    def setUp(self):
        self.pipe = FakeTorchPipeline()
        tts.get_pipeline = lambda: self.pipe
        tts.DEVICE = "cpu"

    def test_concurrent_distinct_seeds_stable_and_aligned(self):
        first: dict[int, bytes] = {}

        def run(seed: int):
            return tts.synth_wav_bytes("Where does it hurt?", "af_heart", seed)

        for _ in range(3):
            out: dict[int, tuple] = {}
            errors: list = []

            def target(s: int):
                try:
                    out[s] = run(s)
                except Exception as err:  # surface thread failures
                    errors.append(err)

            threads = [threading.Thread(target=target, args=(s,)) for s in (11, 22) * 4]
            for th in threads:
                th.start()
            for th in threads:
                th.join()
            self.assertFalse(errors, f"thread errors: {errors[:1]}")
            self.assertEqual(set(out), {11, 22})
            for seed, (wav, cues) in out.items():
                if seed not in first:
                    first[seed] = wav
                self.assertEqual(first[seed], wav, f"torch seed {seed} raced")
                _check_track(cues, _wav_duration(wav))
        # Distinct seeds give distinct audio (seeds actually take effect).
        self.assertNotEqual(first[11], first[22])


if __name__ == "__main__":
    unittest.main(verbosity=2)
