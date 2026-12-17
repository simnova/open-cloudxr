#!/usr/bin/env python3
"""Bounded retry for MLX Whisper hint echoes (mocked transcribe only).

No model, no microphone, no network beyond loopback.

Covers: exact "Clinical interview.", verbatim clinical-vocabulary lists,
and the fixed garble "What are the latest titles in PAL?" each trigger
exactly ONE same-audio retry WITHOUT initial_prompt. A good retry is
returned; a still-suspect, blank, or narrow-filler ("You", "Thank you.")
retry preserves the FIRST rejected string (no fabricated/empty
replacement) for the downstream voice guard. A hint prefix with genuine
trailing content is stripped and preserved. Short legitimate questions
never trigger a retry. Silence gate, lock use, HTTP contract, and
no-transcript-logging are preserved.

Run from the demo dir:
    python3 test/test_stt_retry.py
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


def _load_stt_mlx():
    spec = importlib.util.spec_from_file_location(
        "stt_mlx", os.path.join(DEMO_DIR, "stt-mlx.py")
    )
    mod = importlib.util.module_from_spec(spec)
    sys.modules["stt_mlx"] = mod
    spec.loader.exec_module(mod)
    return mod


stt_mlx = _load_stt_mlx()

VOCAB_PROMPT = (
    "Clinical interview. Vital signs, vitals, pulse, blood pressure, "
    "oxygen saturation, temperature, symptoms, allergies, medications."
)


class ScriptedWhisper(ModuleType):
    """Mock mlx_whisper with scripted texts; records kwargs per call."""

    def __init__(self, texts, fail_on_call=None):
        super().__init__("mlx_whisper")
        self.texts = list(texts)
        self.calls = []
        self.fail_on_call = fail_on_call

    def transcribe(self, audio, **kwargs):
        idx = len(self.calls)
        self.calls.append({"audio": audio, "kwargs": dict(kwargs)})
        if self.fail_on_call is not None and idx == self.fail_on_call:
            raise RuntimeError("mock backend failure")
        if idx < len(self.texts):
            return {"text": self.texts[idx]}
        return {"text": self.texts[-1]}


def _install(fake):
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
    boundary = "retry-test-boundary"
    body = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
        'filename="utt.wav"\r\nContent-Type: audio/wav\r\n\r\n'
    ).encode() + wav_bytes + b"\r\n" + f"--{boundary}--\r\n".encode()
    return f"multipart/form-data; boundary={boundary}", body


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


class TestIsSuspectHintEcho(unittest.TestCase):
    def test_exact_clinical_interview(self):
        self.assertTrue(stt_mlx.is_suspect_hint_echo("Clinical interview."))

    def test_exact_pal_garble(self):
        self.assertTrue(
            stt_mlx.is_suspect_hint_echo("What are the latest titles in PAL?")
        )

    def test_verbatim_vocab_prompt(self):
        self.assertTrue(stt_mlx.is_suspect_hint_echo(VOCAB_PROMPT))

    def test_verbatim_vocab_fragment(self):
        self.assertTrue(
            stt_mlx.is_suspect_hint_echo(
                VOCAB_PROMPT + " Extra trailing words."
            )
        )

    def test_legitimate_short_questions_not_suspect(self):
        for q in (
            "Where does it hurt?",
            "What is your name?",
            "What medications do you take?",
            "Do you have a fever?",
            "stub transcript",
            "",
            "   ",
        ):
            with self.subTest(q=q):
                self.assertFalse(stt_mlx.is_suspect_hint_echo(q))

    def test_single_vocab_word_not_suspect(self):
        # A real symptom mention must not be treated as a list echo.
        self.assertFalse(
            stt_mlx.is_suspect_hint_echo("My blood pressure is high.")
        )


class TestBlankOrFiller(unittest.TestCase):
    def test_blank(self):
        for q in ("", "   ", "\n\t "):
            with self.subTest(q=q):
                self.assertTrue(stt_mlx.is_blank_or_filler(q))

    def test_narrow_filler(self):
        for q in ("You", "You.", "Thank you.", "Thank you", "you", "You!", "Thanks for watching!"):
            with self.subTest(q=q):
                self.assertTrue(stt_mlx.is_blank_or_filler(q))

    def test_legitimate_shorts_not_filler(self):
        for q in (
            "Yes",
            "No",
            "Pain",
            "You have pain?",
            "Where does it hurt?",
            "Thank you so much for seeing me today.",
            "You should check my blood pressure.",
        ):
            with self.subTest(q=q):
                self.assertFalse(stt_mlx.is_blank_or_filler(q))


class TestStripHintPrefix(unittest.TestCase):
    def test_short_prefix_with_question(self):
        self.assertEqual(
            stt_mlx.strip_hint_prefix("Clinical interview. Where does it hurt?"),
            "Where does it hurt?",
        )

    def test_full_prompt_with_question(self):
        self.assertEqual(
            stt_mlx.strip_hint_prefix(VOCAB_PROMPT + " Where does it hurt?"),
            "Where does it hurt?",
        )

    def test_exact_prefix_no_strip(self):
        self.assertIsNone(stt_mlx.strip_hint_prefix("Clinical interview."))
        self.assertIsNone(stt_mlx.strip_hint_prefix(VOCAB_PROMPT))

    def test_filler_remainder_no_strip(self):
        self.assertIsNone(stt_mlx.strip_hint_prefix("Clinical interview. You"))
        self.assertIsNone(
            stt_mlx.strip_hint_prefix("Clinical interview. Thank you.")
        )
        self.assertIsNone(stt_mlx.strip_hint_prefix("Clinical interview. "))

    def test_short_remainder_no_strip(self):
        self.assertIsNone(stt_mlx.strip_hint_prefix("Clinical interview. Hi"))

    def test_no_prefix_no_strip(self):
        for q in (
            "Where does it hurt?",
            "What medications do you take?",
            "You",
            "",
        ):
            with self.subTest(q=q):
                self.assertIsNone(stt_mlx.strip_hint_prefix(q))


class TestTranscribeRetry(unittest.TestCase):
    def setUp(self):
        os.environ["STT_CLINICAL_VOCAB"] = "1"
        import numpy as np

        self.audio = np.zeros(1600, dtype=np.float32)

    def tearDown(self):
        os.environ.pop("STT_CLINICAL_VOCAB", None)

    def test_echo_recovers_on_retry_without_prompt(self):
        fake = _install(ScriptedWhisper(["Clinical interview.", "Chest pain."]))
        out = stt_mlx.transcribe_audio_with_retry(
            self.audio, "en", "fake-model"
        )
        self.assertEqual(out, "Chest pain.")
        self.assertEqual(len(fake.calls), 2)
        self.assertIn("initial_prompt", fake.calls[0]["kwargs"])
        self.assertNotIn("initial_prompt", fake.calls[1]["kwargs"])
        # Same audio object retried.
        self.assertIs(fake.calls[0]["audio"], fake.calls[1]["audio"])

    def test_vocab_list_recovers(self):
        fake = _install(ScriptedWhisper([VOCAB_PROMPT, "I feel dizzy."]))
        out = stt_mlx.transcribe_audio_with_retry(
            self.audio, "en", "fake-model"
        )
        self.assertEqual(out, "I feel dizzy.")
        self.assertEqual(len(fake.calls), 2)
        self.assertNotIn("initial_prompt", fake.calls[1]["kwargs"])

    def test_missing_verb_retries_clean_audio_once(self):
        for garble in ("Where does it hurt now that is the pressure right now?",
                       "Where does it hurt and how does the pressure right now?"):
            fake = _install(ScriptedWhisper([garble, "Where is the pain?"]))
            self.assertEqual(stt_mlx.transcribe_audio_with_retry(self.audio, "en", "fake-model"), "Where is the pain?")
            self.assertEqual(len(fake.calls), 2)
            self.assertNotIn("initial_prompt", fake.calls[1]["kwargs"])

    def test_pal_garble_recovers(self):
        fake = _install(
            ScriptedWhisper(
                ["What are the latest titles in PAL?", "My head hurts."]
            )
        )
        out = stt_mlx.transcribe_audio_with_retry(
            self.audio, "en", "fake-model"
        )
        self.assertEqual(out, "My head hurts.")
        self.assertEqual(len(fake.calls), 2)

    def test_persistent_echo_preserves_first(self):
        fake = _install(
            ScriptedWhisper(["Clinical interview.", "Clinical interview."])
        )
        out = stt_mlx.transcribe_audio_with_retry(
            self.audio, "en", "fake-model"
        )
        self.assertEqual(out, "Clinical interview.")
        self.assertEqual(len(fake.calls), 2)
        self.assertNotIn("initial_prompt", fake.calls[1]["kwargs"])

    def test_retry_failure_preserves_first(self):
        fake = _install(
            ScriptedWhisper(["Clinical interview."], fail_on_call=1)
        )
        out = stt_mlx.transcribe_audio_with_retry(
            self.audio, "en", "fake-model"
        )
        self.assertEqual(out, "Clinical interview.")
        self.assertEqual(len(fake.calls), 2)

    def test_legitimate_text_no_retry(self):
        fake = _install(ScriptedWhisper(["Where does it hurt?"]))
        out = stt_mlx.transcribe_audio_with_retry(
            self.audio, "en", "fake-model"
        )
        self.assertEqual(out, "Where does it hurt?")
        self.assertEqual(len(fake.calls), 1)

    def test_no_retry_when_prompt_disabled(self):
        os.environ.pop("STT_CLINICAL_VOCAB", None)
        fake = _install(ScriptedWhisper(["Clinical interview."]))
        out = stt_mlx.transcribe_audio_with_retry(
            self.audio, "en", "fake-model"
        )
        # No hint was used, so no identical retry; first string preserved.
        self.assertEqual(out, "Clinical interview.")
        self.assertEqual(len(fake.calls), 1)

    def test_bounded_to_single_retry(self):
        fake = _install(
            ScriptedWhisper(
                ["Clinical interview.", "Clinical interview.", "Recovered"]
            )
        )
        out = stt_mlx.transcribe_audio_with_retry(
            self.audio, "en", "fake-model"
        )
        self.assertEqual(out, "Clinical interview.")
        self.assertEqual(len(fake.calls), 2)

    def test_retry_empty_preserves_first(self):
        fake = _install(ScriptedWhisper(["Clinical interview.", ""]))
        out = stt_mlx.transcribe_audio_with_retry(
            self.audio, "en", "fake-model"
        )
        self.assertEqual(out, "Clinical interview.")
        self.assertEqual(len(fake.calls), 2)
        self.assertNotIn("initial_prompt", fake.calls[1]["kwargs"])

    def test_retry_whitespace_preserves_first(self):
        fake = _install(ScriptedWhisper(["Clinical interview.", "   "]))
        out = stt_mlx.transcribe_audio_with_retry(
            self.audio, "en", "fake-model"
        )
        self.assertEqual(out, "Clinical interview.")
        self.assertEqual(len(fake.calls), 2)

    def test_retry_filler_preserves_first(self):
        for filler in ("You", "You.", "Thank you.", "Thank you", "you", "You!", "Thanks for watching!"):
            with self.subTest(filler=filler):
                fake = _install(
                    ScriptedWhisper(["Clinical interview.", filler])
                )
                out = stt_mlx.transcribe_audio_with_retry(
                    self.audio, "en", "fake-model"
                )
                self.assertEqual(out, "Clinical interview.")
                self.assertEqual(len(fake.calls), 2)
                self.assertNotIn("initial_prompt", fake.calls[1]["kwargs"])

    def test_first_prefix_with_question_strips_without_retry(self):
        fake = _install(
            ScriptedWhisper(["Clinical interview. Where does it hurt?"])
        )
        out = stt_mlx.transcribe_audio_with_retry(
            self.audio, "en", "fake-model"
        )
        self.assertEqual(out, "Where does it hurt?")
        self.assertEqual(len(fake.calls), 1)

    def test_first_full_prompt_with_question_strips_without_retry(self):
        fake = _install(
            ScriptedWhisper([VOCAB_PROMPT + " Where does it hurt?"])
        )
        out = stt_mlx.transcribe_audio_with_retry(
            self.audio, "en", "fake-model"
        )
        self.assertEqual(out, "Where does it hurt?")
        self.assertEqual(len(fake.calls), 1)

    def test_retry_prefix_with_question_strips(self):
        fake = _install(
            ScriptedWhisper(
                ["Clinical interview.", "Clinical interview. Chest pain."]
            )
        )
        out = stt_mlx.transcribe_audio_with_retry(
            self.audio, "en", "fake-model"
        )
        self.assertEqual(out, "Chest pain.")
        self.assertEqual(len(fake.calls), 2)

    def test_legitimate_gratitude_no_retry(self):
        fake = _install(
            ScriptedWhisper(["Thank you so much for seeing me today."])
        )
        out = stt_mlx.transcribe_audio_with_retry(
            self.audio, "en", "fake-model"
        )
        self.assertEqual(out, "Thank you so much for seeing me today.")
        self.assertEqual(len(fake.calls), 1)

    def test_no_transcript_text_logged(self):
        fake = _install(ScriptedWhisper(["Clinical interview.", "All better."]))
        seen = []
        orig_log = stt_mlx.log
        stt_mlx.log = lambda *a: seen.append(" ".join(str(x) for x in a))
        try:
            stt_mlx.transcribe_audio_with_retry(self.audio, "en", "fake-model")
        finally:
            stt_mlx.log = orig_log
        blob = "\n".join(seen)
        self.assertNotIn("Clinical interview.", blob)
        self.assertNotIn("All better.", blob)


class TestRetryHttpContract(unittest.TestCase):
    def tearDown(self):
        os.environ.pop("STT_CLINICAL_VOCAB", None)

    def _run_request(self, fake):
        _install(fake)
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
        return status, payload

    def test_http_recovers_and_keeps_contract(self):
        os.environ["STT_CLINICAL_VOCAB"] = "1"
        fake = ScriptedWhisper(["Clinical interview.", "Chest pain."])
        status, payload = self._run_request(fake)
        self.assertEqual(status, 200)
        self.assertEqual(payload, {"text": "Chest pain."})
        self.assertEqual(len(fake.calls), 2)
        self.assertIn("initial_prompt", fake.calls[0]["kwargs"])
        self.assertNotIn("initial_prompt", fake.calls[1]["kwargs"])

    def test_http_persistent_echo_returns_first(self):
        os.environ["STT_CLINICAL_VOCAB"] = "1"
        fake = ScriptedWhisper(
            ["What are the latest titles in PAL?"] * 2
        )
        status, payload = self._run_request(fake)
        self.assertEqual(status, 200)
        self.assertEqual(
            payload, {"text": "What are the latest titles in PAL?"}
        )
        self.assertEqual(len(fake.calls), 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
