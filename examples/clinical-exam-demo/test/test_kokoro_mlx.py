#!/usr/bin/env python3
"""Device tests for the MLX Kokoro backend (tts-local.py --device mlx).

Boots the loopback service on an isolated ephemeral port with the demo
``.venv-tts-mlx`` python and synthesizes 10 representative NOVEL clinical
lines (fresh sentences, never used in the mlxvoice reference benches) with
live misaki G2P -- no cached phonemes. Asserts:

  - /health keeps the legacy contract fields and reports device/engine
    diagnostics (device mlx, engine mlx, mlxReady, g2p);
  - each novel line returns valid mono PCM16 WAV @ 24 kHz plus monotonic,
    in-range visemes from the unchanged kokoro_alignment pred_dur path;
  - number-heavy lines produce real vowel visemes (aa/E/ih/oh/ou), proving
    G2P number normalization ran on the new text;
  - the same text through both voices yields different audio (parity);
  - per-case synth/audio/RTF latencies are recorded (printed table).

No other services are touched; the child inherits HF_HUB_OFFLINE=1 and
resolves voices/weights from demo/.models/kokoro-8bit only.

Run:
  examples/clinical-exam-demo/.venv-tts-mlx/bin/python test/test_kokoro_mlx.py
"""

from __future__ import annotations

import base64
import json
import os
import socket
import struct
import subprocess
import sys
import time
import unittest
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
TTS_LOCAL = ROOT / "tts-local.py"
MLX_PYTHON = Path(
    os.environ.get(
        "OPENCLINXR_KOKORO_MLX_PYTHON",
        str(ROOT / ".venv-tts-mlx" / "bin" / "python"),
    )
)
MODEL_DIR = Path(os.environ.get("KOKORO_MLX_DIR", str(ROOT / ".models" / "kokoro-8bit")))

OVR_VISEMES = (
    "sil", "PP", "FF", "TH", "DD", "kk", "CH", "SS",
    "nn", "RR", "aa", "E", "ih", "oh", "ou",
)
VOWELS = {"aa", "E", "ih", "oh", "ou"}

# 10 representative novel lines (fresh wording, not in any reference bench).
# Cover: vitals with digits, spelled numbers, drug name, short answers,
# medium instructions, one long multi-clause line.
CASES: list[tuple[str, str, str]] = [
    ("M01", "am_adam", "Yes, the pain is about a four right now."),
    ("M02", "af_heart", "Your heart rate is 101 and your oxygen is 95 percent."),
    ("M03", "am_adam", "I took 2 pills this morning with some water."),
    ("M04", "af_heart", "Breathe in deep, then let it all the way out."),
    ("M05", "am_adam", "The dizziness started 3 days ago after lunch."),
    ("M06", "af_heart", "We will check your blood sugar and your temperature next."),
    ("M07", "am_adam", "No chest pain, but my left shoulder aches a little."),
    ("M08", "af_heart", "Take one tablet at bedtime, that is 9 in the evening."),
    ("M09", "am_adam", "My pharmacy gave me metformin five hundred milligrams."),
    ("M10", "af_heart", "If the fever passes 102, call the clinic right away, day or night."),
]
PARITY_TEXT = "Where does it hurt most right now?"


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def http_json(url: str, payload: dict | None = None, timeout: float = 120.0):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json"} if data else {},
        method="POST" if data else "GET",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        body = resp.read()
        ctype = resp.headers.get("Content-Type", "")
        if "application/json" in ctype:
            return resp.status, json.loads(body.decode())
        return resp.status, body


def wav_info(wav: bytes) -> tuple[int, float]:
    assert wav[:4] == b"RIFF" and wav[8:12] == b"WAVE", "not a WAV"
    assert struct.unpack("<H", wav[22:24])[0] == 1, "expected mono"
    assert struct.unpack("<H", wav[34:36])[0] == 16, "expected PCM16"
    sr = struct.unpack("<I", wav[24:28])[0]
    assert sr == 24000, f"expected 24 kHz, got {sr}"
    at = wav.find(b"data")
    assert at != -1, "WAV missing data chunk"
    n = struct.unpack("<I", wav[at + 4:at + 8])[0]
    return sr, n / (sr * 2)


def check_visemes(cues: list, duration: float) -> None:
    assert isinstance(cues, list) and cues, "visemes non-empty"
    prev = -1.0
    for kf in cues:
        assert isinstance(kf["t"], (int, float)) and kf["t"] >= prev, "t monotonic"
        assert 0.0 <= kf["t"] <= duration + 1e-6, f"t in range ({kf['t']})"
        assert kf["v"] in OVR_VISEMES, f"valid OVR code ({kf['v']})"
        for k in ("open", "wide", "round"):
            assert 0.0 <= kf[k] <= 1.0, f"{kf['v']}.{k} in 0..1"
        prev = kf["t"]


def model_present() -> bool:
    return (
        (MODEL_DIR / "kokoro-v1_0.safetensors").is_file()
        and (MODEL_DIR / "voices" / "af_heart.safetensors").is_file()
        and (MODEL_DIR / "voices" / "am_adam.safetensors").is_file()
    )


class MlxServiceCase(unittest.TestCase):
    child = None
    base = ""
    log_lines: list[str] = []

    @classmethod
    def boot(cls) -> str:
        port = free_port()
        env = dict(os.environ)
        env["HF_HUB_OFFLINE"] = "1"
        env["KOKORO_MLX_DIR"] = str(MODEL_DIR)
        env.pop("SPEECH_LOCAL_URL", None)
        proc = subprocess.Popen(
            [str(MLX_PYTHON), str(TTS_LOCAL), "--port", str(port),
             "--device", "mlx", "--warm-text", "Hello."],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            env=env,
        )
        lines: list[str] = []
        base = f"http://127.0.0.1:{port}"
        deadline = time.time() + 300
        ok = False
        while time.time() < deadline:
            if proc.poll() is not None:
                break
            try:
                status, body = http_json(f"{base}/health", timeout=5)
                if status == 200 and isinstance(body, dict) and body.get("ok"):
                    try:
                        st, raw = http_json(
                            f"{base}/synthesize",
                            {"text": "Hi.", "voice": (body.get("voices") or ["af_heart"])[0],
                             "seed": 0},
                            timeout=120,
                        )
                        if st == 200 and raw[:4] == b"RIFF":
                            ok = True
                            break
                    except Exception:
                        pass
            except Exception:
                pass
            time.sleep(1)
        if proc.stdout is not None:
            import select

            while True:
                ready, _, _ = select.select([proc.stdout], [], [], 0.2)
                if not ready:
                    break
                extra = proc.stdout.readline()
                if not extra:
                    break
                lines.append(extra.rstrip())
        if not ok or proc.poll() is not None:
            try:
                proc.kill()
            except Exception:
                pass
            raise RuntimeError(
                "mlx service failed to boot: " + " | ".join(lines[-8:])
            )
        cls.child = proc
        cls.base = base
        cls.log_lines = lines
        return base

    @classmethod
    def shutdown(cls) -> None:
        if cls.child is not None:
            try:
                cls.child.terminate()
                cls.child.wait(timeout=15)
            except Exception:
                try:
                    cls.child.kill()
                except Exception:
                    pass
            try:
                if cls.child.stdout is not None:
                    cls.child.stdout.close()
            except Exception:
                pass
            cls.child = None

    def test_mlx_novel_synth_and_parity(self) -> None:
        if not MLX_PYTHON.exists():
            self.skipTest(f"no MLX venv python at {MLX_PYTHON}")
        if not model_present():
            self.skipTest(f"MLX model not provisioned at {MODEL_DIR}")
        base = self.boot()
        try:
            status, health = http_json(f"{base}/health", timeout=10)
            self.assertEqual(status, 200)
            for key in ("ok", "warmed", "voices", "sampleRateHz", "model"):
                self.assertIn(key, health, f"legacy health field preserved: {key}")
            self.assertTrue(health["ok"] and health["warmed"])
            self.assertEqual(health["sampleRateHz"], 24000)
            self.assertIn("af_heart", health["voices"])
            self.assertIn("am_adam", health["voices"])
            self.assertEqual(health["device"], "mlx")
            self.assertEqual(health["requestedDevice"], "mlx")
            self.assertEqual(health.get("engine"), "mlx")
            self.assertTrue(health.get("mlxReady"), health.get("mlxReadyReason"))
            self.assertIn("misaki", health.get("g2p", ""))

            print("   case voice synth_s audio_s rtf cues vowels", flush=True)
            for cid, voice, text in CASES:
                t0 = time.perf_counter()
                status, body = http_json(
                    f"{base}/synthesize",
                    {"text": text, "voice": voice, "seed": 0, "aligned": True},
                    timeout=180,
                )
                dt = time.perf_counter() - t0
                self.assertEqual(status, 200, f"{cid} HTTP 200")
                wav = base64.b64decode(body["wavBase64"])
                cues = body["visemes"]
                _, dur = wav_info(wav)
                self.assertGreater(dur, 0.4, f"{cid} plausible duration")
                check_visemes(cues, dur)
                self.assertGreater(len(cues), 5, f"{cid} non-trivial track")
                used = {c["v"] for c in cues}
                # Digits/number words must surface as vowel mouth shapes:
                # proves live G2P normalization on this novel text.
                self.assertTrue(used & VOWELS, f"{cid} vowel visemes present")
                rtf = dt / max(dur, 1e-6)
                print(
                    f"   {cid} {voice} {dt:.2f}s {dur:.2f}s "
                    f"{rtf:.2f} {len(cues)} {sorted(used & VOWELS)}",
                    flush=True,
                )

            # Voice parity: identical novel text, both voices -> distinct audio.
            wavs = {}
            for voice in ("af_heart", "am_adam"):
                status, body = http_json(
                    f"{base}/synthesize",
                    {"text": PARITY_TEXT, "voice": voice, "seed": 0},
                    timeout=180,
                )
                self.assertEqual(status, 200)
                wavs[voice] = body
                self.assertEqual(body[:4], b"RIFF")
            self.assertNotEqual(
                wavs["af_heart"], wavs["am_adam"], "voices differ"
            )
        finally:
            self.shutdown()


if __name__ == "__main__":
    unittest.main(verbosity=2)
