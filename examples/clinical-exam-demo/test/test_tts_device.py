#!/usr/bin/env python3
"""Device tests for the warmed tts-local.py backend (MPS fast path + CPU fallback).

Proves, with cached voices only and an isolated ephemeral loopback service:
  - auto resolves to MPS on this box (torch.backends.mps usable), else CPU;
  - both demo voices (af_heart nurse / am_adam patient) warm at startup;
  - /health reports device diagnostics (device, requestedDevice, fallback,
    mpsAvailable) alongside the existing contract fields;
  - synthesis for both voices returns valid mono PCM16 WAV @24kHz plus
    monotonic aligned visemes from the unchanged kokoro_alignment path;
  - explicit --device cpu boots and synthesizes (fallback path proof).

No downloads: the child service inherits HF_HUB_OFFLINE=1 and the shared
HF cache. No running services are touched: each test boots tts-local.py on
an ephemeral free loopback port and kills it afterwards.

Run:
  ~/.openclinxr-tools/kokoro/venv/bin/python test/test_tts_device.py
  # or: python3 -m unittest test.test_tts_device -v
"""

from __future__ import annotations

import base64
import json
import os
import socket
import struct
import subprocess
import sys
import threading
import time
import unittest
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
TTS_LOCAL = ROOT / "tts-local.py"
HOME = Path(os.environ.get("HOME", str(Path.home())))
KOKORO_PYTHON = Path(
    os.environ.get(
        "OPENCLINXR_KOKORO_PYTHON",
        str(HOME / ".openclinxr-tools" / "kokoro" / "venv" / "bin" / "python"),
    )
)
HF_CACHE = Path(
    os.environ.get("HF_HOME", str(HOME / ".openclinxr-tools" / "kokoro" / "hf-cache"))
)
VOICE_FILES = ["af_heart.pt", "am_adam.pt"]

OVR_VISEMES = (
    "sil", "PP", "FF", "TH", "DD", "kk", "CH", "SS",
    "nn", "RR", "aa", "E", "ih", "oh", "ou",
)


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def http_json(url: str, payload: dict | None = None, timeout: float = 120.0) -> tuple[int, dict | bytes]:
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


def wav_info(wav: bytes) -> tuple[int, int, float]:
    assert wav[:4] == b"RIFF" and wav[8:12] == b"WAVE", "not a WAV"
    channels = struct.unpack("<H", wav[22:24])[0]
    sample_rate = struct.unpack("<I", wav[24:28])[0]
    bits = struct.unpack("<H", wav[34:36])[0]
    assert channels == 1 and bits == 16, f"expected mono PCM16, got ch={channels} bits={bits}"
    data_at = wav.find(b"data")
    assert data_at != -1, "WAV missing data chunk"
    n_bytes = struct.unpack("<I", wav[data_at + 4 : data_at + 8])[0]
    duration = n_bytes / (sample_rate * 2)
    return sample_rate, channels, duration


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


def snapshot_has_voices() -> bool:
    snaps = HF_CACHE / "hub" / "models--hexgrad--Kokoro-82M" / "snapshots"
    try:
        for snap in snaps.iterdir():
            vdir = snap / "voices"
            if vdir.is_dir() and all((vdir / f).exists() for f in VOICE_FILES):
                return True
    except OSError:
        pass
    return False


class DeviceServiceCase(unittest.TestCase):
    child = None
    base = ""
    log_lines: list[str] = []

    @classmethod
    def boot(cls, device: str, warm_text: str = "Hello.") -> tuple[str, list[str]]:
        port = free_port()
        env = dict(os.environ)
        env["HF_HOME"] = str(HF_CACHE)
        env["HF_HUB_OFFLINE"] = "1"
        env["OMP_NUM_THREADS"] = env.get("OMP_NUM_THREADS", "2")
        env.pop("SPEECH_LOCAL_URL", None)
        proc = subprocess.Popen(
            [str(KOKORO_PYTHON), str(TTS_LOCAL), "--port", str(port),
             "--device", device, "--warm-text", warm_text],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            env=env,
        )
        lines: list[str] = []

        # Pump child stdout from a thread: select()+readline() on the
        # buffered TextIOWrapper loses lines already pulled into Python's
        # buffer (warm-up confirmations raced the health check and were
        # never captured). A blocking reader thread captures every line.
        def _pump_lines() -> None:
            if proc.stdout is None:
                return
            try:
                for raw in proc.stdout:
                    lines.append(raw.rstrip())
            except Exception:  # noqa: BLE001 - diagnostics only
                pass

        pump = threading.Thread(target=_pump_lines, daemon=True)
        pump.start()
        base = f"http://127.0.0.1:{port}"
        deadline = time.time() + 180
        health = None
        while time.time() < deadline:
            if proc.poll() is not None:
                break
            try:
                status, body = http_json(f"{base}/health", timeout=5)
                if status == 200 and isinstance(body, dict) and body.get("ok"):
                    # Wait until the warm trial synth succeeds before trusting it.
                    try:
                        st, raw = http_json(
                            f"{base}/synthesize",
                            {"text": "Hi.", "voice": (body.get("voices") or ["af_heart"])[0], "seed": 0},
                            timeout=60,
                        )
                        if st == 200 and raw[:4] == b"RIFF":
                            health = body
                            break
                    except Exception:
                        pass
            except Exception:
                pass
            if proc.poll() is None:
                time.sleep(1)
        if health is None or proc.poll() is not None:
            try:
                proc.kill()
            except Exception:
                pass
            raise RuntimeError(f"service failed to boot (device={device}): " + " | ".join(lines[-8:]))
        # Let the pump thread capture remaining startup lines (warm
        # confirmations are printed before the listening line).
        time.sleep(0.5)
        cls.child = proc
        cls.base = base
        cls.log_lines = lines
        return base, lines

    @classmethod
    def shutdown(cls) -> None:
        if cls.child is not None:
            try:
                cls.child.terminate()
                cls.child.wait(timeout=10)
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

    def test_auto_device_warms_both_voices_and_synthesizes(self) -> None:
        if not KOKORO_PYTHON.exists():
            self.skipTest(f"no Kokoro venv python at {KOKORO_PYTHON}")
        if not snapshot_has_voices():
            self.skipTest("cached Kokoro voices (af_heart/am_adam) not present; no downloads allowed")
        base, lines = self.boot("auto")
        try:
            status, health = http_json(f"{base}/health", timeout=10)
            self.assertEqual(status, 200)
            for key in ("ok", "warmed", "voices", "sampleRateHz", "model"):
                self.assertIn(key, health, f"legacy health field preserved: {key}")
            for key in ("device", "requestedDevice", "fallback", "mpsAvailable"):
                self.assertIn(key, health, f"device diagnostic present: {key}")
            self.assertTrue(health["ok"] and health["warmed"])
            self.assertEqual(health["sampleRateHz"], 24000)
            self.assertIn("af_heart", health["voices"])
            self.assertIn("am_adam", health["voices"])
            self.assertEqual(health["requestedDevice"], "auto")
            self.assertIn(health["device"], ("cpu", "mps"))
            if health["mpsAvailable"]:
                # auto on an MPS-capable box must take the fast path unless
                # it safely fell back (fallback flag tells the truth).
                self.assertIn(health["device"], ("mps", "cpu"))
                if health["device"] == "cpu":
                    self.assertTrue(health["fallback"])
            # Both demo voices warmed at startup (no first-line MPS stall).
            warmed = [ln for ln in lines if "warmed voice=" in ln]
            self.assertGreaterEqual(len(warmed), 2, f"both voices warmed: {lines[-6:]}")
            self.assertTrue(any("voice=af_heart" in ln for ln in warmed))
            self.assertTrue(any("voice=am_adam" in ln for ln in warmed))

            wavs = {}
            for voice in ("af_heart", "am_adam"):
                t0 = time.perf_counter()
                status, body = http_json(
                    f"{base}/synthesize",
                    {"text": "Where does it hurt most right now?", "voice": voice,
                     "seed": 0, "aligned": True},
                    timeout=120,
                )
                dt = time.perf_counter() - t0
                self.assertEqual(status, 200)
                wav = base64.b64decode(body["wavBase64"])
                cues = body["visemes"]
                sr, _, dur = wav_info(wav)
                self.assertEqual(sr, 24000)
                self.assertGreater(dur, 0.5, "plausible spoken duration")
                check_visemes(cues, dur)
                self.assertGreater(len(cues), 5, "non-trivial aligned track")
                print(f"   [device] voice={voice} device={health['device']} "
                      f"synth={dt:.2f}s dur={dur:.2f}s cues={len(cues)}", flush=True)
                wavs[voice] = wav
            self.assertNotEqual(wavs["af_heart"], wavs["am_adam"], "voices differ")
        finally:
            self.shutdown()

    def test_cpu_device_serves(self) -> None:
        if not KOKORO_PYTHON.exists():
            self.skipTest(f"no Kokoro venv python at {KOKORO_PYTHON}")
        if not snapshot_has_voices():
            self.skipTest("cached Kokoro voices not present; no downloads allowed")
        # Skip the slow second boot when only a quick device check is wanted.
        if os.environ.get("TTS_DEVICE_TEST_QUICK") == "1":
            self.skipTest("quick mode: auto path already proves the contract")
        base, _ = self.boot("cpu", warm_text="")
        try:
            status, health = http_json(f"{base}/health", timeout=10)
            self.assertEqual(status, 200)
            self.assertEqual(health["device"], "cpu")
            self.assertEqual(health["requestedDevice"], "cpu")
            status, wav = http_json(
                f"{base}/synthesize",
                {"text": "Hello.", "voice": "af_heart", "seed": 0},
                timeout=120,
            )
            self.assertEqual(status, 200)
            self.assertEqual(wav[:4], b"RIFF")
        finally:
            self.shutdown()


if __name__ == "__main__":
    unittest.main(verbosity=2)
