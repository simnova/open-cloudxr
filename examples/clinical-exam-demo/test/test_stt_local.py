#!/usr/bin/env python3
"""Offline isolated tests for stt-local.py (faster-whisper backend).

No faster-whisper install, no model download, no microphone: the model is
mocked, WAV fixtures are synthesized in memory, and HTTP is exercised
against an ephemeral loopback server.

Run from the demo dir:
    python3 test/test_stt_local.py
Run from the repo root:
    python3 -m unittest discover -s examples/clinical-exam-demo/test -p 'test_stt_*.py'
"""

import contextlib
import importlib.util
import io
import json
import math
import os
import signal
import struct
import sys
import threading
import unittest
import urllib.error
import urllib.request
import wave
from http.server import ThreadingHTTPServer
from types import SimpleNamespace
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
DEMO_DIR = os.path.dirname(HERE)
for path in (DEMO_DIR, HERE):
    if path not in sys.path:
        sys.path.insert(0, path)


def _load_stt_local():
    name = "stt_local"
    # Reload cleanly so tests don't share mutated STATE across runs.
    sys.modules.pop(name, None)
    spec = importlib.util.spec_from_file_location(
        name, os.path.join(DEMO_DIR, "stt-local.py")
    )
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def _make_wav_bytes(samples, rate=16000):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(b"".join(struct.pack("<h", s) for s in samples))
    return buf.getvalue()


def _sine_samples(n, freq=220, rate=16000, amp=10000):
    return [
        int(round(math.sin(2 * math.pi * freq * i / rate) * amp)) for i in range(n)
    ]


def _loud_wav_bytes(seconds=1.0, rate=16000):
    return _make_wav_bytes(_sine_samples(int(seconds * rate), rate=rate), rate=rate)


def _silence_wav_bytes(seconds=1.0, rate=16000):
    return _make_wav_bytes([0] * int(seconds * rate), rate=rate)


def _multipart_body(wav_bytes, field="file", filename="utt.wav"):
    boundary = "local-test-boundary"
    body = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="{field}"; '
        f'filename="{filename}"\r\nContent-Type: audio/wav\r\n\r\n'
    ).encode() + wav_bytes + b"\r\n"
    body += f"--{boundary}--\r\n".encode()
    return f"multipart/form-data; boundary={boundary}", body


class FakeWhisperModel:
    """faster-whisper stand-in: transcribe() -> (segments, info)."""

    def __init__(self, text="hello world", fail=False):
        self.text = text
        self.fail = fail
        self.calls = []
        self.lock = threading.Lock()

    def transcribe(self, audio, language=None, beam_size=None, temperature=None, **kwargs):
        with self.lock:
            self.calls.append(
                {
                    "audio": audio,
                    "language": language,
                    "beam_size": beam_size,
                    "temperature": temperature,
                    "kwargs": dict(kwargs),
                }
            )
        if self.fail:
            raise RuntimeError("boom")
        return [SimpleNamespace(text=self.text)], SimpleNamespace(language=language)


def _start_server(mod):
    server = ThreadingHTTPServer(("127.0.0.1", 0), mod.Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, server.server_address[1]


def _http_post(port, path, body=b"", content_type="application/octet-stream"):
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}{path}",
        data=body,
        headers={"Content-Type": content_type},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        return exc.code, json.loads(exc.read().decode("utf-8"))


def _post_transcription(port, wav_bytes):
    content_type, body = _multipart_body(wav_bytes)
    return _http_post(
        port, "/v1/audio/transcriptions", body=body, content_type=content_type
    )


class TestImportWithoutFasterWhisper(unittest.TestCase):
    def test_module_loads_without_faster_whisper_installed(self):
        # faster_whisper=None makes any import of it fail; stt-local.py
        # only imports it lazily inside load_model, so loading the module
        # (and serving via a mocked model) must still work.
        with mock.patch.dict(sys.modules, {"faster_whisper": None}):
            mod = _load_stt_local()
            self.assertTrue(hasattr(mod, "Handler"))
            self.assertTrue(hasattr(mod, "main"))


class TestHttpEndpoints(unittest.TestCase):
    def setUp(self):
        self.mod = _load_stt_local()
        self.fake_model = FakeWhisperModel(text="hello world")
        self.mod.STATE = self.mod.SttState()
        self.mod.STATE.model = self.fake_model
        self.mod.STATE.model_id = "test/model"
        self.mod.STATE.ready = True
        self.mod.STATE.max_seconds = 60
        self.mod.stt_service.set_max_bytes_env(8)
        self.server, self.port = _start_server(self.mod)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def test_silent_wav_returns_empty_and_never_calls_model(self):
        # Even though the (mocked) model would hallucinate "You" on
        # silence, the gate must return empty without calling it.
        self.fake_model.text = "You"
        status, body = _post_transcription(self.port, _silence_wav_bytes(1.0))
        self.assertEqual(status, 200)
        self.assertEqual(body, {"text": ""})
        self.assertEqual(self.fake_model.calls, [])

    def test_audible_tone_calls_model_once_and_returns_text(self):
        status, body = _post_transcription(self.port, _loud_wav_bytes(1.0))
        self.assertEqual(status, 200)
        self.assertEqual(body, {"text": "hello world"})
        self.assertEqual(len(self.fake_model.calls), 1)
        call = self.fake_model.calls[0]
        self.assertIsNotNone(call["audio"])
        self.assertGreater(len(call["audio"]), 0)

    def test_malformed_body_returns_400(self):
        # Bad WAV bytes inside an otherwise well-formed multipart body.
        content_type, body = _multipart_body(b"not a wav")
        status, resp = _http_post(
            self.port,
            "/v1/audio/transcriptions",
            body=body,
            content_type=content_type,
        )
        self.assertEqual(status, 400)
        self.assertIn("error", resp)
        self.assertEqual(self.fake_model.calls, [])

        # Non-multipart body.
        status, resp = _http_post(
            self.port,
            "/v1/audio/transcriptions",
            body=b"hello",
            content_type="text/plain",
        )
        self.assertEqual(status, 400)
        self.assertIn("error", resp)
        self.assertEqual(self.fake_model.calls, [])

    def test_logs_contain_no_transcript_text(self):
        secret = "secret transcript phrase xyzzy"
        self.fake_model.text = secret
        buf = io.StringIO()
        with contextlib.redirect_stderr(buf):
            status, body = _post_transcription(self.port, _loud_wav_bytes(0.5))
            self.assertEqual(status, 200)
            self.assertEqual(body, {"text": secret})
            status, body = _post_transcription(self.port, _silence_wav_bytes(0.5))
            self.assertEqual(status, 200)
            self.assertEqual(body, {"text": ""})
        logs = buf.getvalue()
        self.assertNotIn(secret, logs)
        # Silence gate logs the RMS only.
        self.assertIn("silence gate", logs)
        self.assertIn("rms=", logs)


class TestSigtermHandling(unittest.TestCase):
    def test_sigterm_handler_installed_before_serve_and_clean_exit(self):
        mod = _load_stt_local()
        fake_model = FakeWhisperModel(text="warm")
        events = []
        captured = {}

        class FakeServer:
            def __init__(self, addr, handler):
                captured["addr"] = addr
                captured["handler_cls"] = handler

            def serve_forever(self):
                events.append("serve_forever")
                # signal.default_int_handler turns SIGTERM into
                # KeyboardInterrupt, which main() catches.
                raise KeyboardInterrupt

            def server_close(self):
                events.append("server_close")

        def fake_signal(signum, handler):
            events.append("signal")
            captured["signum"] = signum
            captured["handler"] = handler

        with mock.patch.object(mod, "load_model", return_value=fake_model), \
            mock.patch.object(mod, "ThreadingHTTPServer", FakeServer), \
            mock.patch.object(mod.signal, "signal", side_effect=fake_signal):
            rc = mod.main(["--host", "127.0.0.1", "--port", "0"])

        self.assertEqual(rc, 0)
        self.assertEqual(captured["signum"], signal.SIGTERM)
        self.assertIs(captured["handler"], signal.default_int_handler)
        # Handler is installed before serve_forever, and the server is
        # closed on the way out (clean exit path).
        self.assertLess(events.index("signal"), events.index("serve_forever"))
        self.assertIn("server_close", events)
        # The installed handler really converts SIGTERM to KeyboardInterrupt.
        with self.assertRaises(KeyboardInterrupt):
            captured["handler"](signal.SIGTERM, None)


if __name__ == "__main__":
    unittest.main()
