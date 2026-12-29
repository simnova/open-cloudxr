#!/usr/bin/env python3
"""Offline isolated tests for stt_service.py + entry-point consolidation.

No model, no microphone, no external network: WAV fixtures are
synthesized in memory and HTTP is exercised against an ephemeral
loopback server with a stub transcriber.

Run from the demo dir:
    python3 test/test_stt_service.py
Run from the repo root:
    python3 examples/clinical-exam-demo/test/test_stt_service.py
"""

import io
import json
import os
import struct
import sys
import threading
import unittest
import urllib.request
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
DEMO_DIR = os.path.dirname(HERE)
for path in (DEMO_DIR, HERE):
    if path not in sys.path:
        sys.path.insert(0, path)

import numpy as np

import stt_service
from stt_service import SttHttpError


def make_wav_bytes(samples_16k_mono, rate=16000, n_channels=1, sampwidth=2):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(n_channels)
        wf.setsampwidth(sampwidth)
        wf.setframerate(rate)
        if sampwidth == 1:
            raw = bytes(max(0, min(255, s // 256 + 128)) for s in samples_16k_mono)
            if n_channels > 1:
                raw = b"".join(bytes([b]) * n_channels for b in raw)
        elif sampwidth == 2:
            frame = b"".join(struct.pack("<h", s) for s in samples_16k_mono)
            if n_channels > 1:
                frame = b"".join(
                    struct.pack("<h", s) * n_channels for s in samples_16k_mono
                )
            raw = frame
        else:
            raise AssertionError("test helper supports 8/16-bit only")
        wf.writeframes(raw)
    return buf.getvalue()


def sine_samples(n, freq=220, rate=16000, amp=10000):
    import math

    return [int(round(math.sin(2 * math.pi * freq * i / rate) * amp)) for i in range(n)]


def multipart_body(wav_bytes, language=None, field="file"):
    boundary = "test-boundary-1234"
    body = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="{field}"; '
        f'filename="utt.wav"\r\nContent-Type: audio/wav\r\n\r\n'
    ).encode() + wav_bytes + b"\r\n"
    if language is not None:
        body += (
            f'--{boundary}\r\nContent-Disposition: form-data; name="language"'
            f"\r\n\r\n{language}\r\n"
        ).encode()
    body += f"--{boundary}--\r\n".encode()
    return f"multipart/form-data; boundary={boundary}".encode().decode(), body


class StubHandler(BaseHTTPRequestHandler):
    """Minimal contract server wired only to stt_service helpers."""

    server_version = "stt-test/1.0"

    def _send_json(self, code, obj):
        stt_service.send_json(self, code, obj)

    def do_GET(self):  # noqa: N802
        path = self.path.split("?", 1)[0]
        if path in stt_service.HEALTH_PATHS:
            self._send_json(
                200, stt_service.health_payload(True, "test-model", backend="stub")
            )
            return
        self._send_json(404, {"error": "not found"})

    def do_POST(self):  # noqa: N802
        path = self.path.split("?", 1)[0]
        if path != stt_service.TRANSCRIPTION_PATH:
            stt_service.read_bounded_body(
                self.rfile,
                self.headers.get("Content-Length"),
                stt_service.max_bytes_from_env(),
            )
            self._send_json(404, {"error": "not found"})
            return
        body, too_large = stt_service.read_bounded_body(
            self.rfile,
            self.headers.get("Content-Length"),
            stt_service.max_bytes_from_env(),
        )
        if body is None:
            self._send_json(
                413 if too_large else 400,
                {"error": "oversize body" if too_large else "empty body"},
            )
            return
        try:
            audio, _language = stt_service.prepare_audio_for_transcription(
                self.headers.get("Content-Type") or "", body, 60
            )
        except SttHttpError as exc:
            self._send_json(exc.code, {"error": exc.message})
            return
        if stt_service.is_silence(audio):
            self._send_json(200, {"text": ""})
            return
        self._send_json(200, {"text": "stub transcript"})

    def log_message(self, *args, **kwargs):
        pass


class PcmTests(unittest.TestCase):
    def test_raw_pcm_widths(self):
        mono16 = stt_service.raw_pcm_to_float_mono(struct.pack("<h", 32767), 1, 2)
        self.assertAlmostEqual(float(mono16[0]), 1.0, places=3)
        mono8 = stt_service.raw_pcm_to_float_mono(bytes([255]), 1, 1)
        self.assertGreater(float(mono8[0]), 0.9)
        mono24 = stt_service.raw_pcm_to_float_mono(b"\xff\xff\x7f", 1, 3)
        self.assertAlmostEqual(float(mono24[0]), 1.0, places=3)
        mono32 = stt_service.raw_pcm_to_float_mono(struct.pack("<i", 2147483647), 1, 4)
        self.assertAlmostEqual(float(mono32[0]), 1.0, places=3)
        with self.assertRaises(ValueError):
            stt_service.raw_pcm_to_float_mono(b"\x00", 1, 5)

    def test_stereo_averages_to_mono(self):
        raw = struct.pack("<hh", 32767, -32768)
        mono = stt_service.raw_pcm_to_float_mono(raw, 2, 2)
        self.assertEqual(mono.shape, (1,))
        self.assertAlmostEqual(float(mono[0]), 0.0, places=3)

    def test_decode_valid_mono16k(self):
        wav = make_wav_bytes(sine_samples(1600))
        audio = stt_service.decode_wav_mono16k(wav, 60)
        self.assertEqual(audio.shape, (1600,))

    def test_decode_resamples(self):
        wav = make_wav_bytes(sine_samples(8000, rate=8000), rate=8000)
        audio = stt_service.decode_wav_mono16k(wav, 60)
        self.assertEqual(audio.shape, (16000,))

    def test_decode_rejects(self):
        with self.assertRaises(ValueError):
            stt_service.decode_wav_mono16k(b"not-a-wav", 60)
        with self.assertRaises(ValueError):
            stt_service.decode_wav_mono16k(make_wav_bytes([]), 60)
        long_wav = make_wav_bytes(sine_samples(16000 * 61))
        with self.assertRaisesRegex(ValueError, "too long"):
            stt_service.decode_wav_mono16k(long_wav, 60)


class MultipartTests(unittest.TestCase):
    def test_round_trip_file_and_language(self):
        wav = make_wav_bytes(sine_samples(160))
        ctype, body = multipart_body(wav, language="en")
        files, fields = stt_service.parse_multipart(body, b"test-boundary-1234")
        self.assertIn("file", files)
        self.assertEqual(fields.get("language"), "en")

    def test_missing_boundary(self):
        with self.assertRaises(ValueError):
            stt_service.parse_multipart(b"--x\r\n\r\n", b"")
        with self.assertRaises(SttHttpError) as ctx:
            stt_service.parse_boundary("multipart/form-data")
        self.assertEqual(ctx.exception.code, 400)

    def test_normalize_language_default(self):
        self.assertEqual(stt_service.normalize_language({}), "en")
        self.assertEqual(stt_service.normalize_language({"language": "  "}), "en")
        self.assertEqual(stt_service.normalize_language({"language": "fr"}), "fr")

    def test_pick_audio_alias_and_errors(self):
        wav = b"fake-wav"
        self.assertEqual(
            stt_service.pick_audio_bytes({"audio": ("u.wav", wav)}), wav
        )
        with self.assertRaises(SttHttpError) as ctx:
            stt_service.pick_audio_bytes({})
        self.assertEqual(ctx.exception.code, 400)
        with self.assertRaises(SttHttpError):
            stt_service.pick_audio_bytes({"file": ("u.wav", b"")})

    def test_validate_request_errors(self):
        with self.assertRaises(SttHttpError) as ctx:
            stt_service.validate_transcription_request("text/plain", b"hi")
        self.assertEqual(ctx.exception.code, 400)
        ctype, body = multipart_body(b"", field="file")
        with self.assertRaises(SttHttpError) as ctx:
            stt_service.validate_transcription_request(ctype, body)
        self.assertEqual(ctx.exception.code, 400)


class RequestPipelineTests(unittest.TestCase):
    def test_prepare_audio_ok(self):
        wav = make_wav_bytes(sine_samples(1600))
        ctype, body = multipart_body(wav, language="en")
        audio, language = stt_service.prepare_audio_for_transcription(ctype, body, 60)
        self.assertEqual(language, "en")
        self.assertEqual(audio.shape, (1600,))

    def test_prepare_audio_rejects_bad_wav(self):
        ctype, body = multipart_body(b"nope", language="en")
        with self.assertRaises(SttHttpError) as ctx:
            stt_service.prepare_audio_for_transcription(ctype, body, 60)
        self.assertEqual(ctx.exception.code, 400)

    def test_read_bounded_body(self):
        body, too_large = stt_service.read_bounded_body(
            io.BytesIO(b"hello"), "5", 100
        )
        self.assertEqual((body, too_large), (b"hello", False))
        body, too_large = stt_service.read_bounded_body(io.BytesIO(b""), "0", 100)
        self.assertEqual((body, too_large), (None, False))
        body, too_large = stt_service.read_bounded_body(
            io.BytesIO(b"x" * 10), "10", 5
        )
        self.assertEqual((body, too_large), (None, True))
        body, too_large = stt_service.read_bounded_body(
            io.BytesIO(b"abc"), "5", 100
        )
        self.assertEqual((body, too_large), (None, False))

    def test_silence_gate(self):
        zeros = make_wav_bytes([0] * 16000)
        audio = stt_service.decode_wav_mono16k(zeros, 60)
        self.assertTrue(stt_service.is_silence(audio))
        loud = stt_service.decode_wav_mono16k(
            make_wav_bytes(sine_samples(16000)), 60
        )
        self.assertFalse(stt_service.is_silence(loud))

    def test_loopback_guard(self):
        self.assertTrue(stt_service.is_loopback("127.0.0.1"))
        self.assertFalse(stt_service.is_loopback("192.168.1.2"))
        saved = os.environ.get("STT_ALLOW_REMOTE")
        try:
            os.environ.pop("STT_ALLOW_REMOTE", None)
            self.assertTrue(stt_service.refuse_non_loopback("10.0.0.1"))
            os.environ["STT_ALLOW_REMOTE"] = "1"
            self.assertFalse(stt_service.refuse_non_loopback("10.0.0.1"))
        finally:
            if saved is None:
                os.environ.pop("STT_ALLOW_REMOTE", None)
            else:
                os.environ["STT_ALLOW_REMOTE"] = saved

    def test_health_payload(self):
        plain = stt_service.health_payload(True, "m")
        self.assertEqual(plain, {"ok": True, "ready": True, "model": "m"})
        with_backend = stt_service.health_payload(False, "m", backend="mlx-whisper")
        self.assertEqual(with_backend["backend"], "mlx-whisper")

    def test_entry_points_share_module(self):
        for name in ("stt-local.py", "stt-mlx.py"):
            src = open(os.path.join(DEMO_DIR, name), encoding="utf-8").read()
            self.assertIn("import stt_service", src, name)
            self.assertNotIn("def parse_multipart", src, name)
            self.assertNotIn("def decode_wav_mono16k", src, name)
            self.assertNotIn("def raw_pcm_to_float_mono", src, name)


class SilenceGateTests(unittest.TestCase):
    """is_silence: short-window gating, not whole-clip RMS."""

    RATE = 16000

    def _tone(self, n, rms, freq=200):
        # 200 Hz completes whole cycles in every 20 ms (320-sample) window,
        # so each full window sits exactly at the requested RMS.
        t = np.arange(n, dtype=np.float64) / self.RATE
        return (rms * np.sqrt(2.0) * np.sin(2 * np.pi * freq * t)).astype(np.float32)

    def _burst_pattern(self):
        # Five 80 ms bursts at RMS 0.022 separated by 360 ms pauses, with
        # 160 ms of leading silence: a 2000 ms utterance whose whole-clip
        # RMS (~0.0099) falls under the old 0.01 gate.
        burst = self._tone(int(0.080 * self.RATE), 0.022)
        pause = np.zeros(int(0.360 * self.RATE), dtype=np.float32)
        preroll = np.zeros(int(0.160 * self.RATE), dtype=np.float32)
        parts = [preroll]
        for i in range(5):
            parts.append(burst)
            if i < 4:
                parts.append(pause)
        return np.concatenate(parts)

    def test_quiet_bursts_with_pauses_are_not_silence(self):
        audio = self._burst_pattern()
        self.assertEqual(audio.size, int(2.0 * self.RATE))
        # The old whole-clip gate would have discarded this utterance.
        self.assertLess(stt_service.rms_energy(audio), 0.01)
        self.assertFalse(stt_service.is_silence(audio))

    def test_digital_zeros_and_low_noise_are_silence(self):
        self.assertTrue(stt_service.is_silence(np.zeros(16000, dtype=np.float32)))
        rng = np.random.default_rng(0)
        noise = rng.normal(0.0, 0.003, size=16000).astype(np.float32)
        self.assertAlmostEqual(stt_service.rms_energy(noise), 0.003, places=3)
        self.assertTrue(stt_service.is_silence(noise))

    def test_single_click_in_silence_is_silence(self):
        audio = np.zeros(16000, dtype=np.float32)
        # 10 ms click inside a single 20 ms window, loud in that window.
        audio[8000:8160] = 0.9
        self.assertTrue(stt_service.is_silence(audio))

    def test_steady_audio_still_passes(self):
        self.assertFalse(stt_service.is_silence(self._tone(16000, 0.02)))
        # Steady audio above today's 0.01 gate keeps passing.
        self.assertFalse(stt_service.is_silence(self._tone(16000, 0.015)))

    def test_empty_and_shorter_than_one_window_do_not_raise(self):
        self.assertTrue(stt_service.is_silence(np.array([], dtype=np.float32)))
        self.assertTrue(stt_service.is_silence(np.zeros(10, dtype=np.float32)))
        self.assertFalse(stt_service.is_silence(np.full(100, 0.5, dtype=np.float32)))

    def test_threshold_argument_still_applies_per_window(self):
        audio = self._burst_pattern()
        self.assertTrue(stt_service.is_silence(audio, threshold=0.03))
        self.assertFalse(stt_service.is_silence(audio, threshold=0.01))


class HttpContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        stt_service.set_max_bytes_env(8)
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), StubHandler)
        cls.server.daemon_threads = True
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        host, port = cls.server.server_address
        cls.base = f"http://{host}:{port}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def post(self, ctype, body):
        req = urllib.request.Request(
            self.base + "/v1/audio/transcriptions",
            data=body,
            headers={"Content-Type": ctype},
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, json.loads(resp.read().decode())
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read().decode())

    def test_health(self):
        with urllib.request.urlopen(self.base + "/health", timeout=10) as resp:
            payload = json.loads(resp.read().decode())
        self.assertEqual(payload["ok"], True)
        self.assertIn("model", payload)

    def test_transcribe_ok(self):
        wav = make_wav_bytes(sine_samples(1600))
        ctype, body = multipart_body(wav)
        code, payload = self.post(ctype, body)
        self.assertEqual(code, 200)
        self.assertEqual(payload, {"text": "stub transcript"})

    def test_silence_short_circuits(self):
        wav = make_wav_bytes([0] * 1600)
        ctype, body = multipart_body(wav)
        code, payload = self.post(ctype, body)
        self.assertEqual((code, payload), (200, {"text": ""}))

    def test_missing_file_is_400(self):
        boundary = "no-file"
        body = (
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"language\""
            "\r\n\r\nen\r\n" + f"--{boundary}--\r\n"
        ).encode()
        code, payload = self.post(
            f"multipart/form-data; boundary={boundary}", body
        )
        self.assertEqual(code, 400)
        self.assertIn("error", payload)

    def test_oversize_is_413(self):
        stt_service.set_max_bytes_env(0.0001)  # ~100 bytes
        try:
            wav = make_wav_bytes(sine_samples(1600))
            ctype, body = multipart_body(wav)
            code, _ = self.post(ctype, body)
            self.assertEqual(code, 413)
        finally:
            stt_service.set_max_bytes_env(8)

    def test_unknown_path_is_404(self):
        req = urllib.request.Request(
            self.base + "/nope",
            data=b"x",
            headers={"Content-Type": "multipart/form-data; boundary=b"},
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                code = resp.status
        except urllib.error.HTTPError as exc:
            code = exc.code
        self.assertEqual(code, 404)


if __name__ == "__main__":
    unittest.main(verbosity=2)
