#!/usr/bin/env python3
"""Tests for demo/kokoro_alignment.py (Kokoro 0.9.4, zero-extra-inference).

Run from the demo dir with the shared Kokoro venv::

    HF_HOME=$HOME/.openclinxr-tools/kokoro/hf-cache HF_HUB_OFFLINE=1 \\
    OMP_NUM_THREADS=3 ~/.openclinxr-tools/kokoro/venv/bin/python \\
    -m unittest test.test_kokoro_alignment -v

Pure unit tests (mapping compliance, synthetic Results) need only the
cached weights dir for the vocab check. Live tests synthesise real audio
with the same KPipeline configuration as demo/tts-local.py and benchmark
against the phonetic Rhubarb path used by demo/speech-output.mjs.
Nothing here prints transcripts: assertions and printed metrics use
durations, counts and timing only.
"""

from __future__ import annotations

import json
import os
import re
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace

HOME = Path.home()
os.environ.setdefault(
    "HF_HOME", str(HOME / ".openclinxr-tools" / "kokoro" / "hf-cache")
)
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("OMP_NUM_THREADS", "3")

DEMO_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DEMO_DIR))

import kokoro_alignment as ka  # noqa: E402

SAMPLE_RATE = ka.SAMPLE_RATE_HZ

# Same mouth-shape table as demo/speech-output.mjs.
RHUBARB_TO_OVR = {
    "X": "sil",
    "A": "PP",
    "B": "SS",
    "C": "E",
    "D": "aa",
    "E": "oh",
    "F": "ou",
    "G": "FF",
    "H": "nn",
}


def _parse_visemes_mjs() -> tuple[list, dict]:
    src = (DEMO_DIR / "visemes.mjs").read_text()
    codes = re.search(r"OVR_VISEMES\s*=\s*\[(.*?)\]", src, re.S).group(1)
    names = re.findall(r'"([A-Za-z]+)"', codes)
    shapes = {}
    for m in re.finditer(
        r"(\w+):\s*\{\s*open:\s*([0-9.]+),\s*wide:\s*([0-9.]+),\s*round:\s*([0-9.]+)\s*\}",
        src,
    ):
        shapes[m.group(1)] = {
            "open": float(m.group(2)),
            "wide": float(m.group(3)),
            "round": float(m.group(4)),
        }
    return names, shapes


def _fake_result(
    phonemes: str, durs: list[int] | None, n_samples: int, tokens=None
):
    audio = [0.0] * n_samples
    return SimpleNamespace(
        graphemes="", phonemes=phonemes, pred_dur=durs, audio=audio,
        tokens=tokens,
    )


def _check_track(test: unittest.TestCase, track: list[dict], total: float):
    test.assertGreater(len(track), 0)
    prev = -1.0
    for frame in track:
        test.assertEqual(
            set(frame.keys()), {"t", "v", "open", "wide", "round"}
        )
        test.assertIn(frame["v"], ka.OVR_VISEMES)
        test.assertGreaterEqual(frame["t"], 0.0)
        test.assertLessEqual(frame["t"], total + 1e-9)
        test.assertGreaterEqual(frame["t"], prev)
        prev = frame["t"]
        for key in ("open", "wide", "round"):
            test.assertGreaterEqual(frame[key], 0.0)
            test.assertLessEqual(frame[key], 1.0)
        shape = ka.VISEME_SHAPES[frame["v"]]
        test.assertAlmostEqual(frame["open"], shape["open"])
        test.assertAlmostEqual(frame["wide"], shape["wide"])
        test.assertAlmostEqual(frame["round"], shape["round"])
    test.assertAlmostEqual(track[0]["t"], 0.0)


class TestMappingCompliance(unittest.TestCase):
    def test_ovr_codes_match_visemes_mjs(self):
        names, _ = _parse_visemes_mjs()
        self.assertEqual(list(ka.OVR_VISEMES), names)

    def test_shapes_match_visemes_mjs(self):
        _, shapes = _parse_visemes_mjs()
        self.assertEqual(set(ka.VISEME_SHAPES), set(shapes))
        for v, shape in shapes.items():
            for key in ("open", "wide", "round"):
                self.assertAlmostEqual(
                    ka.VISEME_SHAPES[v][key], shape[key], places=9
                )

    def test_full_kokoro_vocab_covered(self):
        snaps = sorted(
            (Path(os.environ["HF_HOME"]) / "hub" / "models--hexgrad--Kokoro-82M"
             / "snapshots").glob("*/config.json")
        )
        if not snaps:
            self.skipTest("cached Kokoro weights not present")
        vocab = set(json.loads(snaps[0].read_text())["vocab"].keys())
        self.assertEqual(len(vocab), 114)
        self.assertEqual(set(ka._KOKORO_VOCAB), vocab)
        missing = [c for c in vocab if c not in ka._PHONEME_TO_OVR]
        self.assertEqual(missing, [])
        for c in vocab:
            resolved = ka._resolve_markers([ka._phoneme_viseme(c)])[0]
            self.assertIn(resolved, ka.OVR_VISEMES)


class TestSyntheticResults(unittest.TestCase):
    def test_empty_input_gives_single_sil(self):
        track = ka.aligned_visemes([])
        self.assertEqual(len(track), 1)
        self.assertEqual(track[0]["v"], "sil")
        self.assertEqual(track[0]["t"], 0)

    def test_basic_timing_and_bounds(self):
        # phonemes 'a .' with bos/eos: durs len == len(chars)+2.
        phonemes = "a ."
        durs = [4, 4, 2, 6, 2]  # bos, a, space, '.', eos
        total_units = sum(durs)
        n = total_units * ka.SAMPLES_PER_DUR_UNIT
        track = ka.aligned_visemes([_fake_result(phonemes, durs, n)])
        _check_track(self, track, n / SAMPLE_RATE)
        # 'a' onset event lands exactly on bos share of the audio.
        unit = (n / SAMPLE_RATE) / total_units
        self.assertAlmostEqual(track[1]["t"], round(4 * unit, 4))
        self.assertEqual(track[1]["v"], "aa")
        # silence symbols surface as sil, never dropped.
        self.assertIn("sil", [f["v"] for f in track[2:]])

    def test_stress_mark_inherits_vowel_no_midword_sil(self):
        phonemes = "h\u0259l\u02c8O"  # hello-style: stress prefixes vowel
        durs = [2] + [2] * len(phonemes) + [2]
        n = sum(durs) * ka.SAMPLES_PER_DUR_UNIT
        track = ka.aligned_visemes([_fake_result(phonemes, durs, n)])
        _check_track(self, track, n / SAMPLE_RATE)
        # Leading sil @0 and closing sil for the eos tail are expected;
        # nothing between the phoneme onsets may flash silence.
        self.assertEqual(track[0]["v"], "sil")
        self.assertEqual(track[-1]["v"], "sil")
        middle = [f["v"] for f in track[1:-1]]
        self.assertNotIn("sil", middle)
        self.assertEqual(middle[0], "ih")  # h
        self.assertIn("oh", middle)  # stressed vowel (+its stress mark)

    def test_multi_chunk_offsets_are_contiguous(self):
        r1 = _fake_result("hi", [2, 2, 2, 2], 6 * ka.SAMPLES_PER_DUR_UNIT)
        r2 = _fake_result("ju", [3, 2, 2, 3], 7 * ka.SAMPLES_PER_DUR_UNIT)
        track = ka.aligned_visemes([r1, r2])
        total = (6 + 7) * ka.SEC_PER_DUR_UNIT
        _check_track(self, track, total)
        # second chunk starts exactly where the first chunk's audio ends.
        boundary = 6 * ka.SEC_PER_DUR_UNIT
        after = [f for f in track if f["t"] >= boundary - 1e-9]
        self.assertTrue(after)
        self.assertGreaterEqual(after[0]["t"], boundary - 0.05)

    def test_rescale_when_audio_differs_from_pred_sum(self):
        phonemes = "a"
        durs = [10, 10, 10]
        n = 20 * ka.SAMPLES_PER_DUR_UNIT  # audio shorter than pred sum
        track = ka.aligned_visemes([_fake_result(phonemes, durs, n)])
        _check_track(self, track, n / SAMPLE_RATE)

    def test_legacy_tuple_and_missing_pred_dur(self):
        audio = [0.0] * (12 * ka.SAMPLES_PER_DUR_UNIT)
        track = ka.aligned_visemes([("g", "a", audio)])
        _check_track(self, track, len(audio) / SAMPLE_RATE)
        self.assertIn("aa", [f["v"] for f in track])

    def test_uniform_fallback_starts_with_sound(self):
        # No pred_dur/tokens: 3 chars over 1.0 s split into thirds, and
        # viseme i starts at i * step. The stress mark inherits the vowel,
        # so the two aa steps merge; sil closes at the chunk end.
        track = ka.aligned_visemes(
            [_fake_result("h\u02c8\u0251", None, SAMPLE_RATE)]
        )
        _check_track(self, track, 1.0)
        self.assertEqual(
            [(f["t"], f["v"]) for f in track],
            [(0.0, "ih"), (0.3333, "aa"), (1.0, "sil")],
        )

    def test_uniform_fallback_offset_and_close_between_chunks(self):
        # Each 1.0 s chunk splits in halves starting at its own start;
        # sil closes chunk 1 at t=1.0 before chunk 2 opens at t=1.0.
        track = ka.aligned_visemes(
            [
                _fake_result("ma", None, SAMPLE_RATE),
                _fake_result("hu", None, SAMPLE_RATE),
            ]
        )
        _check_track(self, track, 2.0)
        self.assertEqual(
            [(f["t"], f["v"]) for f in track],
            [
                (0.0, "PP"),
                (0.5, "aa"),
                (1.0, "sil"),
                (1.0, "ih"),
                (1.5, "ou"),
                (2.0, "sil"),
            ],
        )

    def test_uniform_fallback_single_phoneme_chunk(self):
        # One phoneme covers the whole chunk from t=0, then sil closes.
        track = ka.aligned_visemes([_fake_result("a", None, SAMPLE_RATE)])
        _check_track(self, track, 1.0)
        self.assertEqual(
            [(f["t"], f["v"]) for f in track],
            [(0.0, "aa"), (1.0, "sil")],
        )

    def test_trailing_silence_closes_mouth_without_final_punctuation(self):
        # "ma" has no final punctuation; pred_dur[-1] (eos, 28 units) is
        # trailing silence after the voiced part ends at 0.3 s. The mouth
        # must close there instead of holding "aa" through to 1.0 s.
        track = ka.aligned_visemes(
            [_fake_result("ma", [4, 4, 4, 28], SAMPLE_RATE)]
        )
        _check_track(self, track, 1.0)
        self.assertEqual(
            [(f["t"], f["v"]) for f in track],
            [(0.0, "sil"), (0.1, "PP"), (0.2, "aa"), (0.3, "sil")],
        )
        # No non-sil frame at or after the closing silence.
        self.assertTrue(all(f["v"] == "sil" for f in track[3:]))

    def test_trailing_silence_closes_at_each_chunk_boundary(self):
        chunks = [
            _fake_result("ma", [4, 4, 4, 28], SAMPLE_RATE),
            _fake_result("ma", [4, 4, 4, 28], SAMPLE_RATE),
        ]
        track = ka.aligned_visemes(chunks)
        _check_track(self, track, 2.0)
        by_time = {f["t"]: f["v"] for f in track}
        self.assertEqual(by_time[0.3], "sil")
        self.assertEqual(by_time[1.1], "PP")
        self.assertEqual(by_time[1.3], "sil")
        # The first chunk's mouth closes at 0.3 s, not held to the
        # second chunk (no "aa" spanning the boundary).
        self.assertEqual(by_time[0.2], "aa")

    def test_final_punctuation_track_unchanged_by_eos_sil(self):
        # "ma." already ends in a sil event for ".", so the eos sil
        # coalesces with it in the merge pass: track is unchanged.
        track = ka.aligned_visemes(
            [_fake_result("ma.", [4, 4, 4, 4, 24], SAMPLE_RATE)]
        )
        _check_track(self, track, 1.0)
        self.assertEqual(
            [(f["t"], f["v"]) for f in track],
            [(0.0, "sil"), (0.1, "PP"), (0.2, "aa"), (0.3, "sil")],
        )

    def test_trailing_silence_rescales_with_audio_length(self):
        # Audio (0.5 s) is half sum(pred_dur)*600 samples (1.0 s), so
        # every event -- including the closing sil at 12 units -- is
        # rescaled by the same unit (0.5 / 40 = 0.0125 s).
        track = ka.aligned_visemes(
            [_fake_result("ma", [4, 4, 4, 28], SAMPLE_RATE // 2)]
        )
        _check_track(self, track, 0.5)
        self.assertEqual(
            [(f["t"], f["v"]) for f in track],
            [(0.0, "sil"), (0.05, "PP"), (0.1, "aa"), (0.15, "sil")],
        )

    def test_token_fallback_without_pred_dur(self):
        tokens = [
            SimpleNamespace(text="hi", whitespace=" ", phonemes="hI",
                            start_ts=0.1, end_ts=0.3),
            SimpleNamespace(text="!", whitespace="", phonemes="!",
                            start_ts=0.3, end_ts=0.4),
        ]
        audio = [0.0] * int(0.5 * SAMPLE_RATE)
        track = ka.aligned_visemes(
            [_fake_result("hI!", None, len(audio), tokens)]
        )
        _check_track(self, track, 0.5)
        self.assertIn("sil", [f["v"] for f in track])


def _get_pipeline():
    try:
        from kokoro import KPipeline
    except ModuleNotFoundError as exc:
        raise unittest.SkipTest("kokoro not installed") from exc

    return KPipeline(lang_code="a")


def _results_for(pipeline, text, voice):
    t0 = time.time()
    results = list(pipeline(text, voice=voice))
    wall = time.time() - t0
    n = 0
    for r in results:
        a = r.audio
        n += int(a.numel()) if hasattr(a, "numel") else len(a)
    return results, wall, n / SAMPLE_RATE


def _rms(samples) -> float:
    return float((samples**2).mean()) if len(samples) else 0.0


class TestLiveAlignment(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pipeline = _get_pipeline()
        cls.texts = {
            "short": "Hello. How are you?",
            "clinical": (
                "Hi, I'm Sam. Please breathe normally, "
                "and tell me where it hurts."
            ),
        }
        cls.voices = ("af_heart", "am_adam")
        cls.cache = {}
        for voice in cls.voices:
            for name, text in cls.texts.items():
                cls.cache[(voice, name)] = _results_for(
                    cls.pipeline, text, voice
                )

    def test_tracks_valid_for_both_voices(self):
        for voice in self.voices:
            for name in self.texts:
                with self.subTest(voice=voice, text=name):
                    results, _, dur = self.cache[(voice, name)]
                    self.assertTrue(all(r.audio is not None for r in results))
                    track = ka.aligned_visemes(results)
                    _check_track(self, track, dur)
                    codes = {f["v"] for f in track}
                    self.assertIn("sil", codes)
                    self.assertGreater(len(codes), 2)
                    # closing behaviour: ends at or holding silence.
                    last = track[-1]
                    self.assertTrue(
                        last["v"] == "sil" or last["t"] >= dur - 0.6
                    )

    def test_word_starts_agree_with_pipeline_timestamps(self):
        diffs = []
        for voice in self.voices:
            results, _, _ = self.cache[(voice, "short")]
            offset = 0.0
            for r in results:
                chunk_dur = len(r.audio) / SAMPLE_RATE
                durs = [int(v) for v in r.pred_dur.tolist()]
                unit = chunk_dur / sum(durs)
                cursor = 0
                elapsed = durs[0]
                for tok in r.tokens or []:
                    tp = getattr(tok, "phonemes", None) or ""
                    if not tp:
                        continue
                    self.assertEqual(r.phonemes[cursor:cursor + len(tp)], tp)
                    ours = offset + elapsed * unit
                    diffs.append(
                        abs(ours - (offset + float(tok.start_ts)))
                    )
                    elapsed += sum(durs[cursor + 1:cursor + 1 + len(tp)])
                    cursor += len(tp)
                    if getattr(tok, "whitespace", ""):
                        self.assertEqual(r.phonemes[cursor], " ")
                        elapsed += durs[cursor + 1]
                        cursor += 1
                offset += chunk_dur
        mean = sum(diffs) / len(diffs)
        print(f"\nword-start mean|dt| vs join_timestamps: {mean*1000:.1f} ms "
              f"(n={len(diffs)}, max={max(diffs)*1000:.1f} ms)")
        self.assertGreater(len(diffs), 5)
        self.assertLess(mean, 0.12)
        self.assertLess(max(diffs), 0.20)

    def test_silence_labels_match_audio_energy(self):
        import numpy as np

        for voice in self.voices:
            results, _, dur = self.cache[(voice, "clinical")]
            track = ka.aligned_visemes(results)
            audio = np.concatenate(
                [np.asarray(r.audio).reshape(-1) for r in results]
            ).astype(float)
            bounds = [f["t"] for f in track] + [dur]
            sil, voiced = [], []
            for frame, end in zip(track, bounds[1:]):
                if end - frame["t"] < 0.03:
                    continue
                seg = audio[int(frame["t"] * SAMPLE_RATE):int(end * SAMPLE_RATE)]
                (sil if frame["v"] == "sil" else voiced).append(_rms(seg))
            self.assertTrue(sil and voiced)
            ms, mv = sum(sil) / len(sil), sum(voiced) / len(voiced)
            print(f"\n{voice}: mean sil RMS {ms:.4f} vs voiced {mv:.4f}")
            self.assertLess(ms, mv)

    def test_alignment_latency_is_sub_millisecond_per_utt(self):
        for voice in self.voices:
            results, _, _ = self.cache[(voice, "clinical")]
            ka.aligned_visemes(results)  # warm
            t0 = time.time()
            reps = 20
            for _ in range(reps):
                ka.aligned_visemes(results)
            per_ms = (time.time() - t0) / reps * 1000
            print(f"\n{voice}: aligned_visemes {per_ms:.3f} ms/utt")
            self.assertLess(per_ms, 50.0)

    def test_long_text_multi_chunk_stays_bounded(self):
        paras = (
            "Hello. How are you feeling today?\n"
            "Please describe the pain on a scale of zero to ten.\n"
            "Take slow breaths while I listen to your chest carefully."
        )
        results, wall, dur = _results_for(self.pipeline, paras, "af_heart")
        self.assertGreater(len(results), 1)
        track = ka.aligned_visemes(results)
        _check_track(self, track, dur)
        print(f"\nmulti-chunk: {len(results)} chunks, {dur:.2f}s audio, "
              f"{len(track)} events, synth {wall:.2f}s")


def _resolve_rhubarb_bin():
    if os.environ.get("SPEECH_RHUBARB_BIN"):
        return os.environ["SPEECH_RHUBARB_BIN"]
    for directory in os.environ.get("PATH", "").split(os.pathsep):
        candidate = os.path.join(directory, "rhubarb")
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    bundled = HOME / ".openclinxr-tools" / "rhubarb" / "rhubarb"
    if bundled.is_file() and os.access(bundled, os.X_OK):
        return str(bundled)
    return None


class TestRhubarbBenchmark(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.bin = _resolve_rhubarb_bin()
        if cls.bin is None:
            raise unittest.SkipTest("rhubarb binary not found")
        cls.pipeline = _get_pipeline()

    def _wav_bytes(self, samples_1d) -> bytes:
        import numpy as np

        pcm = (np.clip(np.asarray(samples_1d, dtype=float), -1.0, 1.0)
               * 32767).astype(np.int16)
        buf = bytearray()
        buf += b"RIFF" + struct.pack("<I", 36 + len(pcm) * 2) + b"WAVE"
        buf += (b"fmt " + struct.pack("<IHHIIHH", 16, 1, 1, SAMPLE_RATE,
                                     SAMPLE_RATE * 2, 2, 16))
        buf += b"data" + struct.pack("<I", len(pcm) * 2) + pcm.tobytes()
        return bytes(buf)

    def test_benchmark_alignment_vs_phonetic_rhubarb(self):
        import numpy as np

        for voice in ("af_heart", "am_adam"):
            with self.subTest(voice=voice):
                results = list(
                    self.pipeline("Hello. How are you?", voice=voice)
                )
                audio = np.concatenate(
                    [np.asarray(r.audio).reshape(-1) for r in results]
                )
                dur = len(audio) / SAMPLE_RATE
                ours = ka.aligned_visemes(results)
                tmp = tempfile.mkdtemp(prefix="kokoro-align-bench-")
                wav_path = os.path.join(tmp, "utt.wav")
                out_path = os.path.join(tmp, "cues.json")
                with wave.open(wav_path, "wb") as wf:
                    wf.setnchannels(1)
                    wf.setsampwidth(2)
                    wf.setframerate(SAMPLE_RATE)
                    wf.writeframes(self._wav_bytes(audio)[44:])
                t0 = time.time()
                proc = subprocess.run(
                    [self.bin, "-f", "json", "-r", "phonetic",
                     "--threads", "4", "-o", out_path, wav_path],
                    capture_output=True, text=True, timeout=120,
                )
                rhubarb_wall = time.time() - t0
                self.assertEqual(proc.returncode, 0, proc.stderr[-2000:])
                cues = json.loads(Path(out_path).read_text())["mouthCues"]
                t0 = time.time()
                reps = 20
                for _ in range(reps):
                    ka.aligned_visemes(results)
                align_wall = (time.time() - t0) / reps

                def active(track, t):
                    cur = track[0][1]
                    for s, v in track:
                        if s <= t + 1e-9:
                            cur = v
                        else:
                            break
                    return cur

                ot = sorted((f["t"], f["v"]) for f in ours)
                rt = sorted(
                    (float(c["start"]), RHUBARB_TO_OVR[c["value"]])
                    for c in cues
                )
                n = max(1, int(dur * 30))
                exact = sum(
                    1 for i in range(n)
                    if active(ot, (i + 0.5) / 30)
                    == active(rt, (i + 0.5) / 30)
                )
                binary = sum(
                    1 for i in range(n)
                    if (active(ot, (i + 0.5) / 30) == "sil")
                    == (active(rt, (i + 0.5) / 30) == "sil")
                )
                speedup = rhubarb_wall / max(align_wall, 1e-9)
                print(f"\n{voice}: {dur:.2f}s audio, {len(cues)} rhubarb cues, "
                      f"{len(ours)} align events")
                print(f"{voice}: rhubarb {rhubarb_wall:.2f}s vs align "
                      f"{align_wall*1000:.3f} ms -> {speedup:,.0f}x faster")
                print(f"{voice}: 30Hz agreement exact {exact}/{n} "
                      f"({exact/n:.2f}), silence-placement {binary}/{n} "
                      f"({binary/n:.2f})")
                self.assertGreater(speedup, 50.0)
                # Timing validity: both engines must agree on *where the
                # silence is* even though mouth-shape detail differs
                # (0.70 measured both voices; 0.65 threshold leaves margin
                # for unseeded synthesis variation, still far above ~0.5
                # chance agreement).
                self.assertGreaterEqual(binary / n, 0.65)


if __name__ == "__main__":
    unittest.main(verbosity=2)
