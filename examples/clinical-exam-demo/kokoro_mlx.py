#!/usr/bin/env python3
"""Apple-Silicon MLX Kokoro speech backend for the clinical-exam demo.

Production option selected with ``SPEECH_TTS_DEVICE=mlx`` (or
``tts-local.py --device mlx``). One persistent mlx-audio Kokoro model plus a
``KokoroPipeline(lang_code='a')`` for real English G2P stays in memory, so
novel text is phonemized live (misaki + espeak-ng fallback, same stack as
the torch ``KPipeline``) and synthesized with per-chunk ``pred_dur`` that
feeds the unchanged ``kokoro_alignment.aligned_visemes`` path.

Model dir (env ``KOKORO_MLX_DIR``, default ``.models/kokoro-8bit`` relative
to this file's demo dir; a relative value is resolved against the demo
dir)::

    config.json + kokoro-v1_0.safetensors + voices/{af_heart,am_adam}.safetensors

Provenance: ``mlx-community/Kokoro-82M-8bit`` (Apache-2.0 weights, local
copy only -- no downloads at runtime). Offline once provisioned:
``HF_HUB_OFFLINE=1`` is honored, voices resolve from the local model dir
first, and espeak-ng is a local binary. Imports of mlx/misaki happen exactly
once per process (first ``ensure_loaded()`` call under a lock); per-request
work is G2P + forward only.
"""

from __future__ import annotations

import atexit
import os
import random
import shutil
import tempfile
import threading
from pathlib import Path

SAMPLE_RATE_HZ = 24000
ENGINE = "mlx"
MODEL_REPO = "mlx-community/Kokoro-82M-8bit"
G2P_DESC = "misaki-en (trf=False) + espeak-ng fallback, lang_code='a'"
DEMO_DIR = Path(__file__).resolve().parent
DEFAULT_MODEL_DIR = DEMO_DIR / ".models" / "kokoro-8bit"

_lock = threading.Lock()
_backend = None  # (model, pipeline) once loaded
_backend_dir: str | None = None


_CLAUSE_BOUNDARY = frozenset(".!?;,")
_TITLE_WORDS = frozenset({"dr", "mr", "mrs", "ms"})


def _is_title_dot(cleaned: str, i: int) -> bool:
    """True if the ``.`` at *i* follows a whole-word title (Dr/Mr/Mrs/Ms)."""
    if i + 1 < len(cleaned) and cleaned[i + 1] == ".":
        return False  # Ellipsis run ("Dr..."), handled by the normal path.
    start = i
    while start > 0 and cleaned[start - 1].isalpha():
        start -= 1
    if start == i or cleaned[start:i].lower() not in _TITLE_WORDS:
        return False
    # Whole word: a letter before the title would have been consumed above
    # (so "sudr." is not "dr."); a glued digit ("3dr.") is not a whole word.
    return start == 0 or not cleaned[start - 1].isalnum()


def _is_internal_dotted_dot(cleaned: str, i: int) -> bool:
    """True if the ``.`` at *i* sits between two single-letter segments.

    Covers the inside dots of dotted abbreviations such as ``a.m.``,
    ``p.m.`` and ``b.i.d.`` (and the same shape without a trailing dot,
    e.g. ``a.m``): the letter before the dot starts its segment and the
    letter after it is a one-letter segment.
    """
    return (
        i > 0
        and cleaned[i - 1].isalpha()
        and (i - 2 < 0 or not cleaned[i - 2].isalpha())
        and i + 1 < len(cleaned)
        and cleaned[i + 1].isalpha()
        and (i + 2 >= len(cleaned) or not cleaned[i + 2].isalpha())
    )


def _ends_dotted_abbreviation(cleaned: str, i: int) -> bool:
    """True if the ``.`` at *i* is the final dot of a dotted abbreviation."""
    return (
        i >= 3
        and cleaned[i - 1].isalpha()
        and cleaned[i - 2] == "."
        and cleaned[i - 3].isalpha()
        and (i - 4 < 0 or not cleaned[i - 4].isalpha())
    )


def _dotted_final_dot_ends_sentence(cleaned: str, i: int) -> bool:
    """Rule for the final dot of a dotted abbreviation (``a.m.`` etc.).

    It ends a clause only at a sentence end: end of text, or (after any
    closing quotes/brackets) a space followed by an uppercase letter.
    Followed by a lowercase word (``3 a.m. and ...``) it is not a
    boundary, so the abbreviation stays whole in the clause it belongs to.
    """
    j = i + 1
    while j < len(cleaned) and cleaned[j] in "\"')]":
        j += 1
    if j >= len(cleaned):
        return True
    if cleaned[j] != " ":
        return False
    while j < len(cleaned) and cleaned[j] == " ":
        j += 1
    if j < len(cleaned) and cleaned[j] in "\"'([{":
        j += 1
    return j < len(cleaned) and cleaned[j].isupper()


def split_clauses(text: str, min_chars: int = 24) -> list[str]:
    """Split *text* into speakable clauses at sentence/clause boundaries.

    Pure helper (no model/I/O): used by the ``/synthesize-clauses`` fast
    path so the first clause can be synthesized and played while the rest
    follow. Boundaries are ``. ! ? ; ,``; a ``.``/``,`` between digits
    (``98.6``, ``1,000``) is not a boundary, and trailing closers
    (``"`` ``'`` ``)`` ``]``) stay with the clause they close. A period
    after a whole-word title (``Dr``/``Mr``/``Mrs``/``Ms``, any case) is
    not a boundary, so ``Dr. Patel`` stays together. Dotted abbreviations
    (``a.m.``, ``p.m.``, ``b.i.d.``) are never split inside; their final
    dot ends a clause only at a sentence end -- end of text, or a space
    plus a capitalized word after optional closers -- so ``3 a.m. and``
    stays together while ``... 3 a.m. The pain ...`` may split there.
    Fragments are merged forward until the accumulated clause reaches
    *min_chars* (default 24), so every emitted clause except a possible
    short final tail is at least *min_chars* long and per-call synthesis
    overhead is not spent on one-word fragments. Empty/whitespace input
    returns ``[]``; whitespace (including newlines) is normalized to
    single spaces. ``min_chars`` below 1 is treated as 1.
    """
    cleaned = " ".join(str(text or "").split())
    if not cleaned:
        return []
    try:
        min_len = max(1, int(min_chars))
    except (TypeError, ValueError):
        min_len = 24

    fragments: list[str] = []
    start = 0
    i = 0
    n = len(cleaned)
    while i < n:
        ch = cleaned[i]
        if ch not in _CLAUSE_BOUNDARY:
            i += 1
            continue
        # Decimal / thousands separators inside a number are not pauses.
        if (
            ch in ".,"
            and 0 < i < n - 1
            and cleaned[i - 1].isdigit()
            and cleaned[i + 1].isdigit()
        ):
            i += 1
            continue
        if ch == ".":
            # Titles ("Dr. Patel") and the inside/final dots of dotted
            # abbreviations ("a.m.", "b.i.d.") are not clause boundaries
            # (see _dotted_final_dot_ends_sentence for the final-dot rule);
            # splitting there would also join back with an inserted space.
            if _is_title_dot(cleaned, i) or _is_internal_dotted_dot(cleaned, i):
                i += 1
                continue
            if _ends_dotted_abbreviation(cleaned, i) and not (
                _dotted_final_dot_ends_sentence(cleaned, i)
            ):
                i += 1
                continue
        end = i + 1
        # Keep runs of terminal punctuation ("...", "?!") together and
        # let closing quotes/brackets belong to the clause they close.
        while ch in ".!?" and end < n and cleaned[end] in ".!?":
            end += 1
        while end < n and cleaned[end] in "\"')]":
            end += 1
        fragment = cleaned[start:end].strip()
        if fragment:
            fragments.append(fragment)
        start = end
        i = end
    tail = cleaned[start:].strip()
    if tail:
        fragments.append(tail)

    clauses: list[str] = []
    current = ""
    for fragment in fragments:
        current = f"{current} {fragment}".strip() if current else fragment
        if len(current) >= min_len:
            clauses.append(current)
            current = ""
    if current:
        clauses.append(current)
    return clauses


def resolve_model_dir(explicit: str | None = None) -> Path:
    raw = explicit if explicit is not None else os.environ.get("KOKORO_MLX_DIR", "")
    raw = (raw or "").strip()
    if not raw:
        return DEFAULT_MODEL_DIR
    p = Path(raw)
    if not p.is_absolute():
        p = DEMO_DIR / p
    return p


def model_ready(model_dir: Path | None = None) -> tuple[bool, str]:
    d = Path(model_dir) if model_dir is not None else resolve_model_dir()
    weights = d / "kokoro-v1_0.safetensors"
    if not weights.is_file():
        return False, f"missing weights {weights}"
    missing = [
        v for v in ("af_heart", "am_adam")
        if not (d / "voices" / f"{v}.safetensors").is_file()
    ]
    if missing:
        return False, f"missing voices {missing} in {d / 'voices'}"
    return True, "ok"


def resolve_voices(model_dir: Path | None = None) -> list[str]:
    d = Path(model_dir) if model_dir is not None else resolve_model_dir()
    vdir = d / "voices"
    try:
        found = sorted(p.stem for p in vdir.glob("*.safetensors"))
    except OSError:
        found = []
    return found or ["af_heart", "am_adam"]


# espeak-ng copies its data path into a 160-byte buffer. A longer path is ignored
# and the library exits the process, looking for the folder it was built in.
ESPEAK_PATH_MAX = 159


def short_espeak_data_path(path: str) -> str:
    """Return *path*, or a temporary copy of it when espeak-ng cannot open it.

    A link would not help: phonemizer resolves it back to the long path.
    """
    if len(os.fsencode(os.path.realpath(path))) <= ESPEAK_PATH_MAX:
        return path
    folder = tempfile.mkdtemp(prefix="ocx-espeak-")
    atexit.register(shutil.rmtree, folder, ignore_errors=True)
    return shutil.copytree(path, os.path.join(folder, "data"))


def _shorten_espeak_data_path() -> None:
    import espeakng_loader
    import misaki.espeak  # noqa: F401  sets the packaged path when imported
    from phonemizer.backend.espeak.wrapper import EspeakWrapper

    EspeakWrapper.set_data_path(short_espeak_data_path(espeakng_loader.get_data_path()))


def _load_once(model_dir: Path):
    global _backend, _backend_dir
    if _backend is not None and _backend_dir == str(model_dir):
        return _backend
    # Imports happen once per process, under the backend lock: no repeated
    # imports on the serving path.
    from mlx_audio.tts.models.kokoro.pipeline import KokoroPipeline
    from mlx_audio.tts.utils import load_model

    _shorten_espeak_data_path()
    model = load_model(str(model_dir))
    pipeline = KokoroPipeline(
        lang_code="a",
        model=model,
        repo_id=MODEL_REPO,
        model_path=str(model_dir),
    )
    _backend = (model, pipeline)
    _backend_dir = str(model_dir)
    return _backend


def ensure_loaded(model_dir: Path | None = None):
    d = Path(model_dir) if model_dir is not None else resolve_model_dir()
    ok, reason = model_ready(d)
    if not ok:
        raise RuntimeError(f"MLX Kokoro model not ready: {reason}")
    with _lock:
        return _load_once(d)


def is_loaded(model_dir: Path | None = None) -> bool:
    d = Path(model_dir) if model_dir is not None else resolve_model_dir()
    return _backend is not None and _backend_dir == str(d)


def synth_text(
    text: str,
    voice: str,
    seed: int | None = None,
    model_dir: Path | None = None,
) -> tuple[list, list]:
    """Synthesize novel text -> (pipeline Results, [float32 mono chunks]).

    Results carry ``graphemes``/``phonemes``/``tokens``/``pred_dur`` and are
    passed unchanged to ``kokoro_alignment.aligned_visemes``. Audio is
    eagerly evaluated (``mx.eval``) and converted to numpy here so callers
    never touch lazy MLX buffers.
    """
    import numpy as np

    cleaned = (text or "").strip()
    if not cleaned:
        raise ValueError("text is required")
    _, pipeline = ensure_loaded(model_dir)
    if voice not in resolve_voices(model_dir):
        raise ValueError(f"unknown voice {voice!r}")
    with _lock:
        # Seed only while holding the inference lock, immediately before
        # pipeline(): random/np/mx seeds are process-global, so seeding
        # outside the lock lets overlapping nurse/patient lines steal each
        # other's seed.
        if seed is not None:
            random.seed(seed)
            np.random.seed(seed)
            try:
                import mlx.core as mx

                mx.random.seed(seed)
            except Exception:
                pass
        results = list(pipeline(cleaned, voice=voice))
        import mlx.core as mx

        chunks = []
        for r in results:
            audio = r.output.audio if r.output is not None else None
            pred_dur = r.output.pred_dur if r.output is not None else None
            if audio is None:
                continue
            mx.eval(audio) if pred_dur is None else mx.eval(audio, pred_dur)
            if pred_dur is not None:
                # Materialize host durations while locked so later
                # alignment never touches lazy MLX memory.
                try:
                    [int(round(float(v))) for v in pred_dur.tolist()]
                except Exception:
                    pass
            chunks.append(
                np.array(audio, dtype=np.float32, copy=True).reshape(-1)
            )
    if not chunks:
        raise RuntimeError("mlx kokoro produced no audio chunks")
    return results, chunks


def warm(voices: list[str] | None = None, text: str = "Hello.") -> dict[str, float]:
    """Pre-compile one short line per voice; returns {voice: seconds}."""
    import time

    done: dict[str, float] = {}
    for voice in voices or ["af_heart", "am_adam"]:
        t0 = time.perf_counter()
        synth_text(text, voice, seed=0)
        done[voice] = time.perf_counter() - t0
    return done
