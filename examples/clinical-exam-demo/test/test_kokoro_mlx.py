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
import importlib.util
import io
import json
import os
import socket
import struct
import subprocess
import sys
import threading
import time
import unittest
import urllib.error
import urllib.request
import wave
from http.server import ThreadingHTTPServer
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


# --- Offline clause-streaming tests (mocked synthesis, no model) ---
#
# split_clauses (kokoro_mlx) and POST /synthesize-clauses (tts-local) are
# exercised with synth_wav_bytes replaced by a fake that returns a real
# mono PCM16 WAV @24kHz, so no venv/model/cache is needed and the legacy
# POST /synthesize contract is re-checked against the same fake.

_TTS_LOCAL_MODULE = None


def load_tts_local():
    """Import tts-local.py (hyphenated) once, with the demo dir on sys.path."""
    global _TTS_LOCAL_MODULE
    if _TTS_LOCAL_MODULE is not None:
        return _TTS_LOCAL_MODULE
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    spec = importlib.util.spec_from_file_location("tts_local_under_test", TTS_LOCAL)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    _TTS_LOCAL_MODULE = module
    return module


def load_kokoro_mlx():
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    import kokoro_mlx

    return kokoro_mlx


def fake_wav_bytes(text: str) -> bytes:
    """Real WAV (silence, len(text)*10 ms) so duration parsing is exercised."""
    samples = max(240, len(text) * 240)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(24000)
        wf.writeframes(b"\x00\x00" * samples)
    return buf.getvalue()


def post_status(url: str, payload: dict, timeout: float = 30.0):
    data = json.dumps(payload).encode()
    req = urllib.request.Request(
        url, data=data, headers={"Content-Type": "application/json"}, method="POST"
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read()
            ctype = resp.headers.get("Content-Type", "")
            if "application/json" in ctype:
                return resp.status, json.loads(body.decode())
            return resp.status, body
    except urllib.error.HTTPError as err:
        body = err.read()
        try:
            return err.code, json.loads(body.decode())
        except (ValueError, UnicodeDecodeError):
            return err.code, body


class SplitClausesCase(unittest.TestCase):
    def test_empty_and_short_text(self) -> None:
        split = load_kokoro_mlx().split_clauses
        self.assertEqual(split(""), [])
        self.assertEqual(split("  \n\t "), [])
        self.assertEqual(split("Hello."), ["Hello."])
        self.assertEqual(split("  Hello   there.  "), ["Hello there."])

    def test_default_merges_short_fragments_forward(self) -> None:
        split = load_kokoro_mlx().split_clauses
        text = (
            "Yes, the pain is about a four right now. "
            "Rest, drink some water, and call us tomorrow if it worsens."
        )
        clauses = split(text)
        self.assertEqual(
            clauses,
            [
                "Yes, the pain is about a four right now.",
                "Rest, drink some water, and call us tomorrow if it worsens.",
            ],
        )
        # Every clause but a possible final tail meets min_chars.
        for clause in clauses[:-1]:
            self.assertGreaterEqual(len(clause), 24)
        self.assertEqual(" ".join(clauses), " ".join(text.split()))

    def test_small_min_chars_splits_on_semicolon_and_comma(self) -> None:
        split = load_kokoro_mlx().split_clauses
        self.assertEqual(
            split("One; two; three things to do right now today please.", min_chars=5),
            ["One; two;", "three things to do right now today please."],
        )
        # min_chars below 1 is treated as 1 (split at every boundary).
        self.assertEqual(
            split("Hi. There friend.", min_chars=0), ["Hi.", "There friend."]
        )

    def test_numbers_are_not_clause_boundaries(self) -> None:
        split = load_kokoro_mlx().split_clauses
        text = (
            "Your temperature is 98.6 degrees today. "
            "Take 1,000 milligrams; rest well now please."
        )
        clauses = split(text)
        joined = " ".join(clauses)
        self.assertEqual(joined, " ".join(text.split()))
        self.assertIn("98.6", joined)
        self.assertIn("1,000", joined)
        self.assertFalse(any(c.endswith("98.") or c.endswith("1,") for c in clauses))

    def test_titles_are_not_clause_boundaries(self) -> None:
        split = load_kokoro_mlx().split_clauses
        for text in (
            "I already told all of this to Dr. Patel yesterday morning.",
            "We saw Mr. Smith and Mrs. Jones today.",
            "Ms. Lee waved at DR. Patel yesterday.",
            "Dr. Patel checked it today.",
        ):
            for min_chars in (24, 1):
                with self.subTest(text=text, min_chars=min_chars):
                    self.assertEqual(split(text, min_chars=min_chars), [text])
        # Whole word only: "sudr." ends in a title but is not the title "Dr.".
        self.assertEqual(
            split("The code sudr. Patel checked it today.", min_chars=1),
            ["The code sudr.", "Patel checked it today."],
        )

    def test_dotted_abbreviations_stay_whole(self) -> None:
        split = load_kokoro_mlx().split_clauses
        cases = (
            ("The pain started at about 3 a.m. and it woke me up.", "a.m."),
            ("I take it at 8 a.m. every day with breakfast.", "a.m."),
            ("Take one tablet at 9 p.m. every night with food.", "p.m."),
            ("Take one tablet b.i.d. with food and water please.", "b.i.d."),
        )
        for text, abbrev in cases:
            for min_chars in (24, 1):
                with self.subTest(text=text, min_chars=min_chars):
                    clauses = split(text, min_chars=min_chars)
                    # Followed by a lowercase word, the final dot of the
                    # abbreviation is not a boundary either.
                    self.assertEqual(clauses, [text])
                    self.assertIn(abbrev, " ".join(clauses).split())
                    self.assertEqual(" ".join(clauses), " ".join(text.split()))

    def test_dotted_abbreviation_ends_clause_at_sentence_end(self) -> None:
        # Documented rule: the final dot of a dotted abbreviation ends a
        # clause only at a sentence end (end of text, or a space plus a
        # capitalized word after optional closing quotes/brackets).
        split = load_kokoro_mlx().split_clauses
        self.assertEqual(
            split("It was 3 a.m. The pain woke me up.", min_chars=1),
            ["It was 3 a.m.", "The pain woke me up."],
        )
        self.assertEqual(split("It ended at 3 a.m.", min_chars=1), ["It ended at 3 a.m."])
        self.assertEqual(
            split('He said "it ended at 3 a.m." Then he left.', min_chars=1),
            ['He said "it ended at 3 a.m."', "Then he left."],
        )

    def test_rejoining_clauses_preserves_text(self) -> None:
        split = load_kokoro_mlx().split_clauses
        for text in (
            "I already told all of this to Dr. Patel yesterday morning.",
            "The pain started at about 3 a.m. and it woke me up.",
            "Your temperature is 98.6 degrees today.",
            "Take 1,000 milligrams; rest well now please.",
            'She said "the pain is gone." Then she smiled.',
            "Wait... the pain is really bad?! Yes, it is.",
        ):
            for min_chars in (24, 1):
                with self.subTest(text=text, min_chars=min_chars):
                    self.assertEqual(
                        " ".join(split(text, min_chars=min_chars)),
                        " ".join(text.split()),
                    )

    def test_tts_local_reexports_same_helper(self) -> None:
        self.assertIs(load_tts_local().split_clauses, load_kokoro_mlx().split_clauses)


class SynthesizeClausesCase(unittest.TestCase):
    """POST /synthesize-clauses + legacy /synthesize, offline and mocked."""

    calls: list = []
    server = None
    thread = None
    base = ""
    tts = None

    @classmethod
    def setUpClass(cls) -> None:
        cls.tts = load_tts_local()
        cls._orig_synth = cls.tts.synth_wav_bytes
        cls._orig_voices = list(cls.tts.VOICES)
        cls._orig_log = cls.tts.Handler.log_message

        def fake_synth(text, voice, seed):
            cls.calls.append((text, voice, seed))
            return fake_wav_bytes(text), []

        cls.tts.synth_wav_bytes = fake_synth
        cls.tts.VOICES = ["af_heart", "am_adam"]
        cls.tts.Handler.log_message = lambda self, *args: None
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), cls.tts.Handler)
        cls.base = f"http://127.0.0.1:{cls.server.server_address[1]}"
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        if cls.server is not None:
            cls.server.shutdown()
            cls.server.server_close()
            cls.server = None
        if cls.thread is not None:
            cls.thread.join(timeout=5)
            cls.thread = None
        if cls.tts is not None:
            cls.tts.synth_wav_bytes = cls._orig_synth
            cls.tts.VOICES = cls._orig_voices
            cls.tts.Handler.log_message = cls._orig_log

    def setUp(self) -> None:
        self.calls.clear()

    def test_synthesize_clauses_shape_order_and_timing(self) -> None:
        split = load_kokoro_mlx().split_clauses
        text = (
            "Yes, the pain is about a four right now. "
            "Rest, drink some water, and call us tomorrow if it worsens."
        )
        status, body = post_status(
            f"{self.base}/synthesize-clauses",
            {"text": text, "voice": "af_heart", "seed": 7},
        )
        self.assertEqual(status, 200)
        self.assertEqual(set(body), {"ok", "clauses", "totalElapsedMs"})
        self.assertTrue(body["ok"])
        self.assertIsInstance(body["totalElapsedMs"], (int, float))
        self.assertGreaterEqual(body["totalElapsedMs"], 0)

        expected_texts = split(text)
        self.assertGreaterEqual(len(body["clauses"]), 2)
        self.assertEqual([c["text"] for c in body["clauses"]], expected_texts)
        self.assertEqual(
            [c["index"] for c in body["clauses"]], list(range(len(expected_texts)))
        )
        for clause in body["clauses"]:
            self.assertEqual(
                set(clause),
                {"index", "text", "wavBase64", "durationSec", "elapsedMs"},
            )
            wav = base64.b64decode(clause["wavBase64"])
            _, dur = wav_info(wav)
            self.assertAlmostEqual(clause["durationSec"], dur, places=2)
            self.assertGreater(clause["durationSec"], 0)
            self.assertIsInstance(clause["elapsedMs"], (int, float))
            self.assertGreaterEqual(clause["elapsedMs"], 0)
        # Clauses synthesized in order, voice/seed passed through unchanged.
        self.assertEqual(
            self.calls, [(t, "af_heart", 7) for t in expected_texts]
        )

    def test_synthesize_clauses_validation_and_404(self) -> None:
        status, body = post_status(
            f"{self.base}/synthesize-clauses", {"voice": "af_heart"}
        )
        self.assertEqual(status, 400)
        self.assertFalse(body["ok"])

        status, body = post_status(
            f"{self.base}/synthesize-clauses",
            {"text": "Hello there friend.", "voice": "no_such_voice"},
        )
        self.assertEqual(status, 400)
        self.assertFalse(body["ok"])
        self.assertIn("af_heart", body["voices"])

        status, body = post_status(
            f"{self.base}/synthesize-clauses",
            {"text": "Hello there friend.", "voice": "af_heart", "seed": "x"},
        )
        self.assertEqual(status, 400)
        self.assertFalse(body["ok"])

        status, body = post_status(
            f"{self.base}/nope", {"text": "Hello.", "voice": "af_heart"}
        )
        self.assertEqual(status, 404)
        self.assertFalse(body["ok"])
        self.assertEqual(self.calls, [])

    def test_legacy_synthesize_unchanged_against_mock(self) -> None:
        # aligned JSON variant
        status, body = post_status(
            f"{self.base}/synthesize",
            {"text": "Hello there friend.", "voice": "af_heart", "seed": 3,
             "aligned": True},
        )
        self.assertEqual(status, 200)
        wav = base64.b64decode(body["wavBase64"])
        self.assertEqual(wav[:4], b"RIFF")
        self.assertEqual(body["visemes"], [])
        # Raw WAV variant (no "aligned") still returns audio/wav bytes.
        status, raw = post_status(
            f"{self.base}/synthesize",
            {"text": "Hello there friend.", "voice": "am_adam", "seed": 3},
        )
        self.assertEqual(status, 200)
        self.assertIsInstance(raw, bytes)
        self.assertEqual(raw[:4], b"RIFF")
        self.assertEqual(
            self.calls,
            [("Hello there friend.", "af_heart", 3),
             ("Hello there friend.", "am_adam", 3)],
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
