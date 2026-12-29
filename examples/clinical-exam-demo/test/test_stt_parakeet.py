#!/usr/bin/env python3
"""Offline isolated tests for stt-parakeet.py (Parakeet TDT backend).

No model download, no microphone, no external network: parakeet_mlx is
mocked, WAV fixtures are synthesized in memory, and HTTP is exercised
against an ephemeral loopback server.

Run from the demo dir:
    python3 test/test_stt_parakeet.py
Run from the repo root:
    python3 examples/clinical-exam-demo/test/test_stt_parakeet.py
"""

import importlib.util
import io
import json
import math
import os
import struct
import sys
import threading
import time
import unittest
import urllib.error
import urllib.request
import wave
from http.server import ThreadingHTTPServer
from types import ModuleType, SimpleNamespace
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
DEMO_DIR = os.path.dirname(HERE)
for path in (DEMO_DIR, HERE):
    if path not in sys.path:
        sys.path.insert(0, path)


def _load_stt_parakeet():
    name = "stt_parakeet"
    # Reload cleanly so tests don't share mutated STATE across runs.
    sys.modules.pop(name, None)
    spec = importlib.util.spec_from_file_location(
        name, os.path.join(DEMO_DIR, "stt-parakeet.py")
    )
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def _make_wav_bytes(samples, rate=16000, n_channels=1, sampwidth=2):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(n_channels)
        wf.setsampwidth(sampwidth)
        wf.setframerate(rate)
        if sampwidth == 2:
            wf.writeframes(b"".join(struct.pack("<h", s) for s in samples))
        elif sampwidth == 1:
            wf.writeframes(bytes(max(0, min(255, s // 256 + 128)) for s in samples))
        else:
            raise AssertionError("unsupported test sampwidth")
    return buf.getvalue()


def _sine_samples(n, freq=220, rate=16000, amp=10000):
    return [
        int(round(math.sin(2 * math.pi * freq * i / rate) * amp)) for i in range(n)
    ]


def _loud_wav_bytes(seconds=1.0, rate=16000):
    return _make_wav_bytes(_sine_samples(int(seconds * rate), rate=rate), rate=rate)


def _silence_wav_bytes(seconds=1.0, rate=16000):
    return _make_wav_bytes([0] * int(seconds * rate), rate=rate)


def _multipart_body(wav_bytes, language=None, field="file", filename="utt.wav"):
    boundary = "parakeet-test-boundary"
    body = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="{field}"; '
        f'filename="{filename}"\r\nContent-Type: audio/wav\r\n\r\n'
    ).encode() + wav_bytes + b"\r\n"
    if language is not None:
        body += (
            f'--{boundary}\r\nContent-Disposition: form-data; name="language"'
            f"\r\n\r\n{language}\r\n"
        ).encode()
    body += f"--{boundary}--\r\n".encode()
    return f"multipart/form-data; boundary={boundary}", body


class FakeParakeetModel:
    def __init__(self, text="hello world", fail=False):
        self.text = text
        self.fail = fail
        self.calls = []
        self.lock = threading.Lock()

    def transcribe(self, audio=None, **kwargs):
        with self.lock:
            self.calls.append({"audio": audio, "kwargs": dict(kwargs)})
        if self.fail:
            raise RuntimeError("boom")
        return SimpleNamespace(text=self.text)


class FakeParakeetModule(ModuleType):
    def __init__(self, model=None, fail_load=False):
        super().__init__("parakeet_mlx")
        self.model = model or FakeParakeetModel()
        self.fail_load = fail_load
        self.from_pretrained_calls = []

    def from_pretrained(self, model_id):
        self.from_pretrained_calls.append(model_id)
        if self.fail_load:
            raise RuntimeError("load failed")
        return self.model


def _install_fake(fake):
    sys.modules["parakeet_mlx"] = fake
    return fake


def _uninstall_fake():
    sys.modules.pop("parakeet_mlx", None)


class _EnvGuard:
    def __init__(self, **updates):
        self.updates = updates
        self.saved = {}

    def __enter__(self):
        for k, v in self.updates.items():
            self.saved[k] = os.environ.get(k)
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        return self

    def __exit__(self, exc_type, exc, tb):
        for k, old in self.saved.items():
            if old is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = old


def _start_server(mod):
    server = ThreadingHTTPServer(("127.0.0.1", 0), mod.Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, server.server_address[1]


def _http_get_json(port, path):
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", method="GET")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        return exc.code, json.loads(exc.read().decode("utf-8"))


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


def _post_transcription(port, wav_bytes, language=None):
    content_type, body = _multipart_body(wav_bytes, language=language)
    return _http_post(
        port, "/v1/audio/transcriptions", body=body, content_type=content_type
    )


class TestModuleImport(unittest.TestCase):
    def test_import_without_parakeet_mlx_installed(self):
        _uninstall_fake()
        mod = _load_stt_parakeet()
        self.assertEqual(mod.DEFAULT_MODEL, "mlx-community/parakeet-tdt-0.6b-v3")
        self.assertEqual(mod.DEFAULT_PORT, 18794)


class TestCliParsing(unittest.TestCase):
    def setUp(self):
        _uninstall_fake()
        self.mod = _load_stt_parakeet()

    def test_resolve_model_default(self):
        with _EnvGuard(PARAKEET_MODEL=None, STT_MODEL_PATH=None, STT_MODEL=None):
            args = self.mod.argparse.Namespace(model="", model_path="")
            self.assertEqual(self.mod.resolve_model_id(args), self.mod.DEFAULT_MODEL)

    def test_resolve_model_env_precedence(self):
        # PARAKEET_MODEL > STT_MODEL_PATH > STT_MODEL > default
        with _EnvGuard(PARAKEET_MODEL="env-parakeet", STT_MODEL_PATH="env-path", STT_MODEL="env-stt"):
            args = self.mod.argparse.Namespace(model="", model_path="")
            self.assertEqual(self.mod.resolve_model_id(args), "env-parakeet")
        with _EnvGuard(PARAKEET_MODEL=None, STT_MODEL_PATH="env-path", STT_MODEL="env-stt"):
            args = self.mod.argparse.Namespace(model="", model_path="")
            self.assertEqual(self.mod.resolve_model_id(args), "env-path")
        with _EnvGuard(PARAKEET_MODEL=None, STT_MODEL_PATH=None, STT_MODEL="env-stt"):
            args = self.mod.argparse.Namespace(model="", model_path="")
            self.assertEqual(self.mod.resolve_model_id(args), "env-stt")

    def test_resolve_model_cli_wins(self):
        with _EnvGuard(PARAKEET_MODEL="env-parakeet", STT_MODEL_PATH="env-path", STT_MODEL="env-stt"):
            args = self.mod.argparse.Namespace(model="cli-model", model_path="")
            self.assertEqual(self.mod.resolve_model_id(args), "cli-model")
            args = self.mod.argparse.Namespace(model="", model_path="cli-path")
            self.assertEqual(self.mod.resolve_model_id(args), "cli-path")
            args = self.mod.argparse.Namespace(model="cli-model", model_path="cli-path")
            self.assertEqual(self.mod.resolve_model_id(args), "cli-path")

    def test_main_refuses_non_loopback(self):
        mod = self.mod
        with _EnvGuard(STT_ALLOW_REMOTE=None):
            rc = mod.main(["--host", "0.0.0.0", "--no-warmup"])
        self.assertEqual(rc, 2)

    def test_main_missing_parakeet_import_has_install_hint(self):
        mod = self.mod
        _uninstall_fake()
        # Ensure import fails by installing a module without from_pretrained.
        sys.modules["parakeet_mlx"] = ModuleType("parakeet_mlx")
        buf = io.StringIO()
        old_stderr = sys.stderr
        try:
            sys.stderr = buf
            with _EnvGuard(PARAKEET_MODEL=None, STT_MODEL_PATH=None, STT_MODEL=None, STT_ALLOW_REMOTE=None):
                rc = mod.main(["--model", "fake/model", "--no-warmup"])
        finally:
            sys.stderr = old_stderr
        self.assertEqual(rc, 1)
        self.assertIn("parakeet-mlx", buf.getvalue().lower())
        self.assertIn("pip install", buf.getvalue().lower())

    def test_main_no_warmup_loads_and_marks_ready(self):
        mod = _load_stt_parakeet()
        fake_model = FakeParakeetModel(text="warm")
        fake = _install_fake(FakeParakeetModule(model=fake_model))
        # Run main in a thread; it will serve forever, so stop via server close.
        # Easier: call pieces directly to avoid blocking.
        with _EnvGuard(PARAKEET_MODEL=None, STT_MODEL_PATH=None, STT_MODEL=None, STT_ALLOW_REMOTE=None):
            # Simulate the no-warmup branch logic without serve_forever.
            mod.STATE = mod.SttState()
            mod.stt_service.set_max_bytes_env(8)
            mod.STATE.model_id = "fake/model"
            mod.STATE.model = mod.load_model(mod.STATE.model_id)
            mod.STATE.ready = True
        self.assertIs(mod.STATE.model, fake_model)
        self.assertTrue(mod.STATE.ready)
        self.assertEqual(fake.from_pretrained_calls, ["fake/model"])
        # no-warmup means no transcription call happened
        self.assertEqual(fake_model.calls, [])

    def test_cli_port_and_host_from_env(self):
        mod = self.mod
        with _EnvGuard(
            STT_HOST="127.0.0.1",
            STT_PORT="19999",
            PARAKEET_MODEL="env-model",
            STT_MODEL_PATH="env-path",
            STT_MODEL="env-stt",
        ):
            parser = mod.argparse.ArgumentParser()
            # Mirror main()'s defaults: model flags default to "" so that
            # resolve_model_id() (not argparse defaults) applies env
            # precedence PARAKEET_MODEL > STT_MODEL_PATH > STT_MODEL.
            parser.add_argument("--host", default=os.environ.get("STT_HOST", "127.0.0.1"))
            parser.add_argument("--port", type=int, default=int(os.environ.get("STT_PORT", str(mod.DEFAULT_PORT))))
            parser.add_argument("--model", default="")
            parser.add_argument("--model-path", default="")
            parser.add_argument("--no-warmup", action="store_true")
            args = parser.parse_args([])
            self.assertEqual(args.host, "127.0.0.1")
            self.assertEqual(args.port, 19999)
            self.assertEqual(args.model, "")
            self.assertEqual(args.model_path, "")
            self.assertEqual(mod.resolve_model_id(args), "env-model")
            self.assertFalse(args.no_warmup)


class TestWarmupAndLoad(unittest.TestCase):
    def setUp(self):
        _uninstall_fake()
        self.mod = _load_stt_parakeet()
        self.fake_model = FakeParakeetModel(text="ok")
        self.fake = _install_fake(FakeParakeetModule(model=self.fake_model))

    def tearDown(self):
        _uninstall_fake()

    def test_load_model_uses_from_pretrained(self):
        model = self.mod.load_model("my/model")
        self.assertIs(model, self.fake_model)
        self.assertEqual(self.fake.from_pretrained_calls, ["my/model"])

    def test_load_model_missing_import_has_hint(self):
        _uninstall_fake()
        # Missing module entirely
        sys.modules.pop("parakeet_mlx", None)
        real_import = __builtins__.__import__ if hasattr(__builtins__, "__import__") else __import__

        def fake_import(name, *a, **k):
            if name == "parakeet_mlx":
                raise ImportError("nope")
            return real_import(name, *a, **k)

        with mock.patch("builtins.__import__", side_effect=fake_import):
            with self.assertRaises(ImportError) as ctx:
                self.mod._import_parakeet()
        self.assertIn("pip install parakeet-mlx", str(ctx.exception))

    def test_warmup_transcribes_silence_and_marks_ready(self):
        mod = self.mod
        mod.STATE = mod.SttState()
        mod.STATE.model = self.fake_model
        mod.STATE.model_id = "my/model"
        mod.STATE.ready = False
        mod.warmup(self.fake_model, "my/model")
        self.assertTrue(mod.STATE.ready)
        self.assertEqual(len(self.fake_model.calls), 1)
        audio = self.fake_model.calls[0]["audio"]
        self.assertEqual(len(audio), mod.TARGET_RATE)
        self.assertTrue(float((audio ** 2).mean()) == 0.0)

    def test_warmup_failure_does_not_mark_ready(self):
        mod = self.mod
        mod.STATE = mod.SttState()
        mod.STATE.model_id = "my/model"
        mod.STATE.ready = False
        bad = FakeParakeetModel(fail=True)
        mod.STATE.model = bad
        with self.assertRaises(RuntimeError):
            mod.warmup(bad, "my/model")
        self.assertFalse(mod.STATE.ready)


class TestResultText(unittest.TestCase):
    def setUp(self):
        _uninstall_fake()
        self.mod = _load_stt_parakeet()

    def test_string_result(self):
        self.assertEqual(self.mod._result_text(" hello "), "hello")

    def test_dict_result(self):
        self.assertEqual(self.mod._result_text({"text": " hi "}), "hi")

    def test_object_with_text(self):
        self.assertEqual(self.mod._result_text(SimpleNamespace(text="hey")), "hey")

    def test_none_and_empty(self):
        self.assertEqual(self.mod._result_text(None), "")
        self.assertEqual(self.mod._result_text({}), "")
        self.assertEqual(self.mod._result_text(SimpleNamespace(text=None)), "")


class TestHttpEndpoints(unittest.TestCase):
    def setUp(self):
        _uninstall_fake()
        self.mod = _load_stt_parakeet()
        self.fake_model = FakeParakeetModel(text="transcribed text")
        self.fake = _install_fake(FakeParakeetModule(model=self.fake_model))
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
        _uninstall_fake()

    def test_health_ok_ready(self):
        status, body = _http_get_json(self.port, "/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["ok"], True)
        self.assertEqual(body["ready"], True)
        self.assertEqual(body["model"], "test/model")
        self.assertEqual(body["backend"], "parakeet-mlx")

    def test_health_v1_path(self):
        status, body = _http_get_json(self.port, "/v1/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["ok"], True)

    def test_health_not_ready(self):
        self.mod.STATE.ready = False
        status, body = _http_get_json(self.port, "/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["ready"], False)

    def test_get_404(self):
        status, body = _http_get_json(self.port, "/nope")
        self.assertEqual(status, 404)
        self.assertIn("error", body)

    def test_post_transcription_success(self):
        wav = _loud_wav_bytes(1.0)
        status, body = _post_transcription(self.port, wav, language="en")
        self.assertEqual(status, 200)
        self.assertEqual(body, {"text": "transcribed text"})
        # Model was called once with audio
        self.assertEqual(len(self.fake_model.calls), 1)
        audio = self.fake_model.calls[0]["audio"]
        self.assertIsNotNone(audio)
        self.assertGreater(len(audio), 0)

    def test_post_transcription_uses_resident_model(self):
        # Two requests should reuse the same model object (no reload).
        wav = _loud_wav_bytes(0.5)
        _post_transcription(self.port, wav)
        _post_transcription(self.port, wav)
        self.assertEqual(len(self.fake_model.calls), 2)
        self.assertEqual(self.fake.from_pretrained_calls, [])
        self.assertIs(self.mod.STATE.model, self.fake_model)

    def test_silence_gate_returns_empty(self):
        wav = _silence_wav_bytes(1.0)
        status, body = _post_transcription(self.port, wav)
        self.assertEqual(status, 200)
        self.assertEqual(body, {"text": ""})
        # No transcription call when silence gated.
        self.assertEqual(len(self.fake_model.calls), 0)

    def test_wrong_content_type(self):
        status, body = _http_post(
            self.port,
            "/v1/audio/transcriptions",
            body=b"hello",
            content_type="text/plain",
        )
        self.assertEqual(status, 400)
        self.assertIn("multipart", body.get("error", "").lower())

    def test_missing_file_part(self):
        boundary = "b"
        body = f'--{boundary}\r\nContent-Disposition: form-data; name="notfile"\r\n\r\nx\r\n--{boundary}--\r\n'.encode()
        status, resp = _http_post(
            self.port,
            "/v1/audio/transcriptions",
            body=body,
            content_type=f"multipart/form-data; boundary={boundary}",
        )
        self.assertEqual(status, 400)
        self.assertIn("file", resp.get("error", "").lower())

    def test_empty_body(self):
        status, body = _http_post(
            self.port,
            "/v1/audio/transcriptions",
            body=b"",
            content_type="multipart/form-data; boundary=x",
        )
        # empty body -> 400 (empty body)
        self.assertIn(status, (400, 413))
        self.assertIn("error", body)

    def test_oversize_body(self):
        self.mod.stt_service.set_max_bytes_env(0.0001)  # ~102 bytes
        wav = _loud_wav_bytes(0.2)
        status, body = _post_transcription(self.port, wav)
        self.assertEqual(status, 413)
        self.assertIn("oversize", body.get("error", "").lower())

    def test_bad_wav(self):
        content_type, body = _multipart_body(b"not a wav")
        status, resp = _http_post(
            self.port,
            "/v1/audio/transcriptions",
            body=body,
            content_type=content_type,
        )
        self.assertEqual(status, 400)
        self.assertIn("error", resp)

    def test_transcribe_exception_returns_500_generic(self):
        self.fake_model.fail = True
        wav = _loud_wav_bytes(0.5)
        status, body = _post_transcription(self.port, wav)
        self.assertEqual(status, 500)
        self.assertEqual(body.get("error"), "transcription failed")
        # Must not leak exception details / traceback.
        self.assertNotIn("boom", json.dumps(body))

    def test_model_not_ready_returns_503(self):
        self.mod.STATE.model = None
        wav = _loud_wav_bytes(0.5)
        status, body = _post_transcription(self.port, wav)
        self.assertEqual(status, 503)
        self.assertIn("not ready", body.get("error", "").lower())

    def test_post_unknown_path_404(self):
        wav = _loud_wav_bytes(0.2)
        content_type, body = _multipart_body(wav)
        status, resp = _http_post(
            self.port, "/v1/other", body=body, content_type=content_type
        )
        self.assertEqual(status, 404)

    def test_language_default_accepted(self):
        # No language field -> should still work (defaults handled by shared service).
        wav = _loud_wav_bytes(0.5)
        status, body = _post_transcription(self.port, wav, language=None)
        self.assertEqual(status, 200)
        self.assertIn("text", body)


class TestMainIntegration(unittest.TestCase):
    def setUp(self):
        _uninstall_fake()

    def tearDown(self):
        _uninstall_fake()

    def test_main_no_warmup_starts_server_and_serves_health(self):
        # Exercise main() end-to-end: run in a thread, hit /health and
        # transcription, then shut down the captured server.
        import socket

        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()

        mod = _load_stt_parakeet()
        fake_model = FakeParakeetModel(text="hi")
        _install_fake(FakeParakeetModule(model=fake_model))

        captured = {}
        real_http_server = mod.HTTPServer

        class CapturingServer(real_http_server):
            def __init__(self, *a, **k):
                super().__init__(*a, **k)
                captured["server"] = self

        mod.HTTPServer = CapturingServer
        result = {}

        def run():
            with _EnvGuard(PARAKEET_MODEL=None, STT_MODEL_PATH=None, STT_MODEL=None, STT_ALLOW_REMOTE=None):
                try:
                    result["rc"] = mod.main(
                        ["--host", "127.0.0.1", "--port", str(port), "--model", "fake/model", "--no-warmup"]
                    )
                except Exception as exc:
                    result["exc"] = exc

        t = threading.Thread(target=run, daemon=True)
        t.start()

        deadline = time.time() + 5
        status = body = None
        while time.time() < deadline:
            if "server" in captured:
                try:
                    status, body = _http_get_json(port, "/health")
                    break
                except Exception:
                    pass
            time.sleep(0.05)

        try:
            self.assertEqual(status, 200)
            self.assertTrue(body["ready"])
            self.assertEqual(body["model"], "fake/model")
            self.assertEqual(body["backend"], "parakeet-mlx")
            # No warmup transcription call.
            self.assertEqual(len(fake_model.calls), 0)

            status2, body2 = _post_transcription(port, _loud_wav_bytes(0.3))
            self.assertEqual(status2, 200)
            self.assertEqual(body2["text"], "hi")
            self.assertEqual(len(fake_model.calls), 1)
        finally:
            srv = captured.get("server")
            if srv is not None:
                srv.shutdown()  # main() will close the server in its finally block
            t.join(timeout=2)

        self.assertNotIn("exc", result)

    def test_main_parakeet_model_env_wins_over_stt_model_path(self):
        # Acceptance: main() with PARAKEET_MODEL and STT_MODEL_PATH both set
        # and no --model/--model-path flags loads PARAKEET_MODEL.
        import socket

        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()

        mod = _load_stt_parakeet()
        fake_model = FakeParakeetModel(text="hi")
        fake = _install_fake(FakeParakeetModule(model=fake_model))

        captured = {}
        real_http_server = mod.HTTPServer

        class CapturingServer(real_http_server):
            def __init__(self, *a, **k):
                super().__init__(*a, **k)
                captured["server"] = self

        mod.HTTPServer = CapturingServer
        result = {}

        def run():
            with _EnvGuard(
                PARAKEET_MODEL="env-parakeet-model",
                STT_MODEL_PATH=".models/whisper-base.en-mlx",
                STT_MODEL="env-stt-model",
                STT_ALLOW_REMOTE=None,
            ):
                try:
                    result["rc"] = mod.main(
                        ["--host", "127.0.0.1", "--port", str(port), "--no-warmup"]
                    )
                except Exception as exc:
                    result["exc"] = exc

        t = threading.Thread(target=run, daemon=True)
        t.start()

        deadline = time.time() + 5
        status = body = None
        while time.time() < deadline:
            if "server" in captured:
                try:
                    status, body = _http_get_json(port, "/health")
                    break
                except Exception:
                    pass
            time.sleep(0.05)

        try:
            self.assertEqual(status, 200)
            self.assertTrue(body["ready"])
            self.assertEqual(body["model"], "env-parakeet-model")
            self.assertEqual(fake.from_pretrained_calls, ["env-parakeet-model"])
        finally:
            srv = captured.get("server")
            if srv is not None:
                srv.shutdown()
            t.join(timeout=2)

        self.assertNotIn("exc", result)

    def test_main_warmup_path_marks_ready(self):
        # Test warmup path without serving forever by invoking warmup via main's
        # components. (Full serve loop is covered above with --no-warmup.)
        mod = _load_stt_parakeet()
        fake_model = FakeParakeetModel(text="ok")
        _install_fake(FakeParakeetModule(model=fake_model))
        mod.STATE = mod.SttState()
        mod.STATE.model = fake_model
        mod.STATE.model_id = "fake/model"
        mod.STATE.ready = False
        mod.warmup(fake_model, "fake/model")
        self.assertTrue(mod.STATE.ready)
        self.assertEqual(len(fake_model.calls), 1)  # warmup did one transcription

    def test_single_threaded_http_server_for_mlx_stream_affinity(self):
        # Regression guardrail: MLX binds CPU/GPU streams per-thread and raises
        # under ThreadingHTTPServer worker threads.
        import http.server

        mod = _load_stt_parakeet()
        self.assertIs(mod.HTTPServer, http.server.HTTPServer)
        self.assertFalse(issubclass(mod.HTTPServer, http.server.ThreadingHTTPServer))


if __name__ == "__main__":
    unittest.main()
