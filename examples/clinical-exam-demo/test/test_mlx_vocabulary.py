#!/usr/bin/env python3
"""Offline tests for the opt-in MLX clinical-vocabulary prompt.

No model, no microphone, no network beyond loopback: mlx-whisper is
stubbed and HTTP is exercised against an ephemeral loopback server.

Covers the brief: STT_CLINICAL_VOCAB=1 passes the fixed generic
initial_prompt on both warmup and per-request transcription, and the
default (unset/anything-but-"1") passes no initial_prompt so behavior
is unchanged. The prompt holds generic words only: no personal info,
no answers, no case facts.

Run from the demo dir:
    python3 test/test_mlx_vocabulary.py
Run from the repo root:
    python3 examples/clinical-exam-demo/test/test_mlx_vocabulary.py
"""

import importlib.util
import io
import json
import math
import os
import struct
import sys
import threading
import unittest
import urllib.request
import wave
from http.server import ThreadingHTTPServer
from types import ModuleType

HERE = os.path.dirname(os.path.abspath(__file__))
DEMO_DIR = os.path.dirname(HERE)
for path in (DEMO_DIR, HERE):
    if path not in sys.path:
        sys.path.insert(0, path)

EXPECTED_PROMPT = (
    "Clinical interview. Vital signs, vitals, pulse, blood pressure, "
    "oxygen saturation, temperature, symptoms, allergies, medications."
)


def _load_stt_mlx():
    spec = importlib.util.spec_from_file_location(
        "stt_mlx", os.path.join(DEMO_DIR, "stt-mlx.py")
    )
    mod = importlib.util.module_from_spec(spec)
    sys.modules["stt_mlx"] = mod
    spec.loader.exec_module(mod)
    return mod


stt_mlx = _load_stt_mlx()


class FakeMlxWhisper(ModuleType):
    """Stub mlx_whisper that records transcribe kwargs."""

    def __init__(self):
        super().__init__("mlx_whisper")
        self.calls = []

    def transcribe(self, audio, **kwargs):
        self.calls.append({"audio": audio, "kwargs": dict(kwargs)})
        return {"text": "stub transcript"}


def _install_fake_whisper():
    fake = FakeMlxWhisper()
    sys.modules["mlx_whisper"] = fake
    return fake


def _loud_wav_bytes(seconds=1.0, freq=220, rate=16000, amp=10000):
    n = int(seconds * rate)
    samples = [
        int(round(math.sin(2 * math.pi * freq * i / rate) * amp)) for i in range(n)
    ]
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(b"".join(struct.pack("<h", s) for s in samples))
    return buf.getvalue()


def _multipart_body(wav_bytes):
    boundary = "vocab-test-boundary"
    body = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
        'filename="utt.wav"\r\nContent-Type: audio/wav\r\n\r\n'
    ).encode() + wav_bytes + b"\r\n" + f"--{boundary}--\r\n".encode()
    content_type = f"multipart/form-data; boundary={boundary}"
    return content_type, body


def _post_transcription(port, wav_bytes):
    content_type, body = _multipart_body(wav_bytes)
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/v1/audio/transcriptions",
        data=body,
        headers={"Content-Type": content_type},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        return resp.status, json.loads(resp.read().decode("utf-8"))


class TestClinicalVocabHelper(unittest.TestCase):
    def tearDown(self):
        os.environ.pop("STT_CLINICAL_VOCAB", None)

    def test_disabled_by_default(self):
        os.environ.pop("STT_CLINICAL_VOCAB", None)
        self.assertEqual(stt_mlx.clinical_vocab_kwargs(), {})

    def test_disabled_for_non_one_values(self):
        for value in ("", "0", "true", "yes", "2"):
            with self.subTest(value=value):
                os.environ["STT_CLINICAL_VOCAB"] = value
                self.assertEqual(stt_mlx.clinical_vocab_kwargs(), {})

    def test_enabled_returns_exact_generic_prompt(self):
        os.environ["STT_CLINICAL_VOCAB"] = "1"
        self.assertEqual(
            stt_mlx.clinical_vocab_kwargs(), {"initial_prompt": EXPECTED_PROMPT}
        )
        self.assertEqual(stt_mlx.CLINICAL_VOCAB_PROMPT, EXPECTED_PROMPT)


class TestClinicalVocabWiredIn(unittest.TestCase):
    def tearDown(self):
        os.environ.pop("STT_CLINICAL_VOCAB", None)

    def test_warmup_passes_prompt_when_enabled(self):
        os.environ["STT_CLINICAL_VOCAB"] = "1"
        fake = _install_fake_whisper()
        stt_mlx.STATE.ready = False
        stt_mlx.warmup("fake-model")
        self.assertTrue(stt_mlx.STATE.ready)
        self.assertEqual(len(fake.calls), 1)
        self.assertEqual(
            fake.calls[0]["kwargs"].get("initial_prompt"), EXPECTED_PROMPT
        )

    def test_warmup_omits_prompt_when_disabled(self):
        os.environ.pop("STT_CLINICAL_VOCAB", None)
        fake = _install_fake_whisper()
        stt_mlx.STATE.ready = False
        stt_mlx.warmup("fake-model")
        self.assertTrue(stt_mlx.STATE.ready)
        self.assertEqual(len(fake.calls), 1)
        self.assertNotIn("initial_prompt", fake.calls[0]["kwargs"])

    def _run_request(self):
        fake = _install_fake_whisper()
        stt_mlx.STATE.model_id = "fake-model"
        stt_mlx.STATE.max_seconds = 60
        server = ThreadingHTTPServer(("127.0.0.1", 0), stt_mlx.Handler)
        server.daemon_threads = True
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            status, payload = _post_transcription(
                server.server_address[1], _loud_wav_bytes()
            )
        finally:
            server.shutdown()
            thread.join()
            server.server_close()
        return fake, status, payload

    def test_request_passes_prompt_when_enabled(self):
        os.environ["STT_CLINICAL_VOCAB"] = "1"
        fake, status, payload = self._run_request()
        self.assertEqual(status, 200)
        self.assertEqual(payload, {"text": "stub transcript"})
        self.assertEqual(len(fake.calls), 1)
        self.assertEqual(
            fake.calls[0]["kwargs"].get("initial_prompt"), EXPECTED_PROMPT
        )

    def test_request_omits_prompt_when_disabled(self):
        os.environ.pop("STT_CLINICAL_VOCAB", None)
        fake, status, payload = self._run_request()
        self.assertEqual(status, 200)
        self.assertEqual(payload, {"text": "stub transcript"})
        self.assertEqual(len(fake.calls), 1)
        self.assertNotIn("initial_prompt", fake.calls[0]["kwargs"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
