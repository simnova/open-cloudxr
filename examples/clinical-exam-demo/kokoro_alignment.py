#!/usr/bin/env python3
"""Zero-extra-inference viseme alignment for local Kokoro 0.9.4 speech.

Derives OVR lip-sync keyframes directly from the prosody the Kokoro
``KPipeline`` already predicted during synthesis -- no Rhubarb subprocess,
no second acoustic pass. The single entry point is::

    from kokoro_alignment import aligned_visemes
    results = list(pipeline(text, voice=voice))  # KPipeline.Result objects
    visemes = aligned_visemes(results)
    # -> [{t: seconds, v: OVR code, open, wide, round}, ...]

Timing model (see ``kokoro/pipeline.py`` ``join_timestamps`` and
``kokoro/model.py`` ``KModel.forward``):

* ``Result.pred_dur`` holds one frame count per input id, i.e.
  ``[bos, *chars, eos]`` where ``chars`` is ``Result.phonemes`` filtered
  through the model vocab (``model.py`` drops chars with no vocab entry).
  Each frame renders ``600`` audio samples at the fixed ``24000`` Hz rate,
  so one ``pred_dur`` unit is ``600 / 24000 = 25`` ms.
* ``pred_dur[0]`` / ``pred_dur[-1]`` are the leading/trailing boundary
  silences; blanks and punctuation inside ``phonemes`` are inter-word gaps.
  All of them surface as ``sil`` events, so silence is explicit, not
  interpolated.
* The decoder output length can differ from ``sum(pred_dur) * 600`` by a few
  frames, so each chunk's event times are linearly rescaled to the chunk's
  measured audio duration. Times stay strictly inside ``[0, total]`` and
  monotonic; multi-chunk inputs (long-text ``en_tokenize`` splits, ``\\n``
  segments) are offset by cumulative audio duration, so chunk audio that is
  concatenated sample-for-sample stays lip-locked across boundaries.

Phoneme -> OVR mapping covers the full 114-symbol Kokoro vocab (American
English ``KPipeline(lang_code='a')`` emits the ``US_VOCAB`` subset plus
punctuation/space). Diphthong symbols map to their onset mouth shape
(``A``=eI->E, ``I``=aI->aa, ``O``=oU->oh, ``W``=aU->aa, ``Y``=OI->oh).
Stress/coarticulation marks carry no mouth shape of their own: ``'``/``,``
inherit the *following* phoneme (they prefix the stressed vowel, e.g.
``h@l'O``), while length/nasalisation/aspiration releases
(``:``, combining tilde, superscripts) inherit the *preceding* one. This
avoids flashing ``sil`` in the middle of a word, which a naive per-symbol
map would do (a primary-stress mark alone can span ~100 ms).

Output shape complies with ``demo/visemes.mjs``: every keyframe is
``{t, v, open, wide, round}`` with ``v`` in ``OVR_VISEMES`` and shapes from
the same ``VISEME_SHAPES`` table, so the track passes verbatim through
``normalizeExternalVisemes()``.

Deliberately dependency-free (stdlib only; torch/numpy tensors are read
through duck-typing) and silent: nothing here logs transcripts, phonemes,
or audio.
"""

from __future__ import annotations

from typing import Any, Iterable

SAMPLE_RATE_HZ = 24000
SAMPLES_PER_DUR_UNIT = 600
SEC_PER_DUR_UNIT = SAMPLES_PER_DUR_UNIT / SAMPLE_RATE_HZ  # 0.025

OVR_VISEMES = (
    "sil",
    "PP",
    "FF",
    "TH",
    "DD",
    "kk",
    "CH",
    "SS",
    "nn",
    "RR",
    "aa",
    "E",
    "ih",
    "oh",
    "ou",
)

# Mirrors VISEME_SHAPES in demo/visemes.mjs exactly.
VISEME_SHAPES = {
    "sil": {"open": 0, "wide": 0, "round": 0},
    "PP": {"open": 0.05, "wide": 0.25, "round": 0.1},
    "FF": {"open": 0.18, "wide": 0.6, "round": 0},
    "TH": {"open": 0.32, "wide": 0.45, "round": 0},
    "DD": {"open": 0.28, "wide": 0.35, "round": 0},
    "kk": {"open": 0.42, "wide": 0.32, "round": 0.12},
    "CH": {"open": 0.38, "wide": 0.35, "round": 0.55},
    "SS": {"open": 0.22, "wide": 0.72, "round": 0},
    "nn": {"open": 0.36, "wide": 0.42, "round": 0},
    "RR": {"open": 0.32, "wide": 0.38, "round": 0.5},
    "aa": {"open": 1, "wide": 0.42, "round": 0.08},
    "E": {"open": 0.58, "wide": 0.88, "round": 0},
    "ih": {"open": 0.36, "wide": 0.92, "round": 0},
    "oh": {"open": 0.68, "wide": 0.3, "round": 0.82},
    "ou": {"open": 0.32, "wide": 0.2, "round": 1},
}

# Markers with no mouth shape of their own. _NEXT inherits the following
# phoneme (stress marks prefix the stressed vowel); _PREV inherits the
# preceding one (length/nasalisation/aspiration suffix the segment).
_NEXT = ">"
_PREV = "<"

# Kokoro phoneme symbol -> OVR viseme. Covers the whole KModel vocab so any
# lang_code='a' (or espeak-fallback) symbol resolves; unknown symbols fall
# back to 'sil' in _phoneme_viseme().
_PHONEME_TO_OVR = {
    # Silence / punctuation / boundary prosody marks.
    " ": "sil",
    ";": "sil",
    ":": "sil",
    ",": "sil",
    ".": "sil",
    "!": "sil",
    "?": "sil",
    "\u2014": "sil",  # em dash
    "\u2026": "sil",  # ellipsis
    '"': "sil",
    "(": "sil",
    ")": "sil",
    "\u201c": "sil",
    "\u201d": "sil",
    "\u0294": "sil",  # glottal stop: brief closure
    "\u2193": "sil",
    "\u2192": "sil",
    "\u2197": "sil",
    "\u2198": "sil",
    # Stress / coarticulation: resolved from neighbours.
    "\u02c8": _NEXT,  # primary stress, prefixes the vowel
    "\u02cc": _NEXT,  # secondary stress, prefixes the vowel
    "\u02d0": _PREV,  # length mark, suffixes the vowel
    "\u0303": _PREV,  # nasalisation
    "\u02b0": _PREV,  # aspiration release
    "\u02b2": _PREV,  # palatalisation release
    # Consonants by place/manner -> OVR mouth shape.
    "p": "PP",
    "b": "PP",
    "m": "PP",
    "\u0278": "PP",  # bilabial fricative
    "\u03b2": "PP",  # voiced bilabial fricative
    "\u1d5d": "PP",  # bilabial release
    "f": "FF",
    "v": "FF",
    "\u028b": "FF",  # labiodental approximant
    "\u03b8": "TH",
    "\u00f0": "TH",
    "t": "DD",
    "d": "DD",
    "\u0288": "DD",
    "\u0256": "DD",
    "\u027e": "DD",  # alveolar flap (US "butter")
    "\u027d": "DD",
    "T": "DD",  # flap alias used by some G2P paths
    "k": "kk",
    "\u0261": "kk",
    "\u025f": "kk",
    "c": "kk",
    "q": "kk",
    "x": "kk",
    "\u0263": "kk",
    "\u03c7": "kk",
    "ꭧ": "kk",  # U+AB67 chi: voiceless uvular fricative  # chi: voiceless uvular fricative
    "\u0283": "CH",
    "\u0292": "CH",
    "\u02a7": "CH",
    "\u02a4": "CH",
    "\u02a8": "CH",
    "\u02a5": "CH",
    "\u0255": "CH",
    "\u00e7": "CH",
    "\u029d": "CH",
    "s": "SS",
    "z": "SS",
    "\u0282": "SS",
    "\u02a6": "SS",  # alveolar affricate ts
    "\u02a3": "SS",  # alveolar affricate dz
    "S": "SS",  # non-English fallback symbol, sibilant family
    "n": "nn",
    "l": "nn",
    "\u014b": "nn",
    "\u0273": "nn",
    "\u0272": "nn",
    "\u0274": "nn",
    "\u028e": "nn",  # palatal lateral
    "\u0270": "nn",  # velar approximant, unrounded
    "r": "RR",
    "\u0279": "RR",
    "\u027b": "RR",
    "\u0281": "RR",
    "\u025a": "RR",  # r-coloured schwa
    # Vowels. Diphthong symbols use the onset shape.
    "a": "aa",
    "\u0251": "aa",
    "\u0250": "aa",
    "\u0252": "aa",
    "\u00e6": "aa",
    "\u028c": "aa",
    "I": "aa",  # aI: onset open
    "W": "aa",  # aU: onset open
    "Q": "aa",  # GB lot vowel
    "e": "E",
    "\u025b": "E",
    "\u025c": "E",
    "\u0259": "E",  # schwa: mid-central
    "\u1d4a": "E",  # reduced schwa
    "\u0264": "E",  # close-mid back unrounded, neutral lips
    "A": "E",  # eI: onset mid-spread
    "i": "ih",
    "\u026a": "ih",
    "\u0268": "ih",
    "\u026f": "ih",
    "j": "ih",  # palatal glide (yod)
    "y": "ih",
    "\u1d7b": "ih",  # reduced close-central vowel
    "h": "ih",  # glottal: neutral, demo convention matches visemes.mjs
    "o": "oh",
    "\u0254": "oh",
    "\u00f8": "oh",
    "\u0153": "oh",
    "O": "oh",  # oU: onset rounded-mid
    "Y": "oh",  # OI: onset rounded-mid-open
    "u": "ou",
    "\u028a": "ou",
    "w": "ou",
    "\u0265": "ou",  # labial-palatal approximant, rounded
}

# Exact Kokoro-82M config vocab symbol set (114 symbols). Used only to
# replicate model.py's ``vocab.get(p)`` filtering when ``len(pred_dur)``
# does not line up 1:1 with ``len(phonemes)``.
_KOKORO_VOCAB = frozenset(
    " !\"(),.:;?AIOQSTWYabcdefhijklmnopqrstuvwxyz"
    "\u00e6\u00e7\u00f0\u00f8\u014b\u0153\u0250\u0251\u0252\u0254"
    "\u0255\u0256\u0259\u025a\u025b\u025c\u025f\u0261\u0263\u0264"
    "\u0265\u0268\u026a\u026f\u0270\u0272\u0273\u0274\u0278\u0279"
    "\u027b\u027d\u027e\u0281\u0282\u0283\u0288\u028a\u028b\u028c"
    "\u028e\u0292\u0294\u029d\u02a3\u02a4\u02a5\u02a6\u02a7\u02a8"
    "\u02b0\u02b2\u02c8\u02cc\u02d0\u0303\u03b2\u03b8\u03c7"
    "\u1d4a\u1d5d\u1d7b\u2014\u201c\u201d\u2026"
    "\u2192\u2193\u2197\u2198\uab67"
)

__all__ = [
    "SAMPLE_RATE_HZ",
    "OVR_VISEMES",
    "VISEME_SHAPES",
    "aligned_visemes",
]


def _shape(v: str) -> dict:
    s = VISEME_SHAPES.get(v, VISEME_SHAPES["sil"])
    return {"open": s["open"], "wide": s["wide"], "round": s["round"]}


def _phoneme_viseme(symbol: str) -> str | None:
    """Base OVR code for one phoneme symbol (markers -> _NEXT/_PREV/None)."""
    mapped = _PHONEME_TO_OVR.get(symbol)
    if mapped in (_NEXT, _PREV):
        return mapped
    if mapped in VISEME_SHAPES:
        return mapped
    return None


def _resolve_markers(base: list[str | None]) -> list[str]:
    """Replace _NEXT/_PREV markers with neighbouring mouth shapes."""
    n = len(base)
    out: list[str | None] = list(base)
    # Markers that inherit forward: scan right-to-left so chains resolve.
    nxt: str | None = None
    for i in range(n - 1, -1, -1):
        if out[i] == _NEXT:
            out[i] = nxt
        elif out[i] is not None and out[i] not in (_PREV,):
            nxt = out[i]
    # Markers that inherit backward: scan left-to-right.
    prev: str | None = None
    for i in range(n):
        if out[i] == _PREV or out[i] is None:
            out[i] = prev
        else:
            prev = out[i]
    return [v if v in VISEME_SHAPES else "sil" for v in out]


def _as_int_list(values: Any) -> list[int] | None:
    try:
        if values is None:
            return None
        if hasattr(values, "tolist"):
            values = values.tolist()
        return [int(v) for v in list(values)]
    except (TypeError, ValueError):
        return None


def _audio_seconds(audio: Any) -> float | None:
    """Measured chunk duration in seconds (Kokoro emits mono 24 kHz)."""
    try:
        if audio is None:
            return None
        if hasattr(audio, "numel"):  # torch tensor
            n = int(audio.numel())
        elif hasattr(audio, "size") and not isinstance(audio, (bytes, bytearray)):
            size = audio.size
            n = int(size if isinstance(size, int) else audio.size)
        else:
            n = len(audio)
        if n <= 0:
            return None
        return n / SAMPLE_RATE_HZ
    except TypeError:
        return None


def _split_result(result: Any) -> tuple[str | None, Any, Any, Any]:
    """Pull (phonemes, pred_dur, audio, tokens) off a Result or legacy tuple."""
    if isinstance(result, (tuple, list)) and not hasattr(result, "phonemes"):
        parts = list(result)
        phonemes = parts[1] if len(parts) > 1 else None
        audio = parts[2] if len(parts) > 2 else None
        return (phonemes, None, audio, None)
    return (
        getattr(result, "phonemes", None),
        getattr(result, "pred_dur", None),
        getattr(result, "audio", None),
        getattr(result, "tokens", None),
    )


def _token_fallback_events(
    tokens: Any, chunk_start: float, chunk_dur: float
) -> list[tuple[float, str]]:
    """Word-level events from join_timestamps spans (no pred_dur path)."""
    events: list[tuple[float, str]] = [(chunk_start, "sil")]
    try:
        items = list(tokens)
    except TypeError:
        return events
    for tok in items:
        start = getattr(tok, "start_ts", None)
        phonemes = getattr(tok, "phonemes", None)
        try:
            t = float(start)
        except (TypeError, ValueError):
            continue
        if not (t >= 0):
            continue
        t = min(chunk_start + t, chunk_start + chunk_dur)
        if isinstance(phonemes, str) and phonemes:
            v = "sil"
            for c in phonemes:
                b = _phoneme_viseme(c)
                if b in VISEME_SHAPES:
                    v = b
                    break
        else:
            v = "sil"
        events.append((t, v))
    return events


def _chunk_events(
    phonemes: str,
    pred_dur: list[int],
    chunk_start: float,
    chunk_dur: float,
) -> list[tuple[float, str]]:
    """Per-symbol events for one Result chunk, rescaled to measured audio."""
    chars = list(phonemes)
    durs = list(pred_dur)
    if len(durs) != len(chars) + 2:
        # Replicate model.py vocab filtering for symbols the network never
        # saw (e.g. espeak-fallback extras); retry the length check.
        kept = [c for c in chars if c in _KOKORO_VOCAB]
        if len(durs) == len(kept) + 2:
            chars = kept
        else:
            return []
    body = durs[1:-1]
    total_units = sum(durs)
    if total_units <= 0 or chunk_dur <= 0:
        return []
    unit = chunk_dur / total_units
    visemes = _resolve_markers([_phoneme_viseme(c) for c in chars])
    events: list[tuple[float, str]] = [(chunk_start, "sil")]
    elapsed = durs[0]
    for v, _d in zip(visemes, body):
        events.append((chunk_start + elapsed * unit, v))
        elapsed += _d
    # Trailing eos silence: without this the last phoneme's shape holds
    # through the chunk's trailing silence (and each chunk boundary).
    # The merge pass coalesces it when the body already ended in sil.
    if durs[-1] > 0:
        events.append((chunk_start + elapsed * unit, "sil"))
    return events


def aligned_visemes(results: Iterable[Any]) -> list[dict]:
    """Align viseme events to synthesised Kokoro chunks.

    Args:
        results: iterable of ``KPipeline.Result`` (or legacy
            ``(graphemes, phonemes, audio)`` tuples) with audio attached.

    Returns:
        ``[{t, v, open, wide, round}, ...]`` complying with
        ``demo/visemes.mjs``: ``t`` in seconds, monotonic, bounded by the
        total audio duration; ``v`` an OVR code; shapes in 0..1. Always
        non-empty (silent single frame at ``t=0`` when nothing usable is
        given). Pure function of the finished ``Result`` objects -- zero
        extra model inference, zero subprocesses, zero logging.
    """
    try:
        items = list(results)
    except TypeError:
        return [{"t": 0, **_shape("sil"), "v": "sil"}]

    chunks: list[tuple[float, str]] = []
    total = 0.0
    for result in items:
        phonemes, pred_dur_raw, audio, tokens = _split_result(result)
        dur = _audio_seconds(audio)
        if dur is None or dur <= 0:
            continue
        chunk_start = total
        total += dur
        durs = _as_int_list(pred_dur_raw)
        events: list[tuple[float, str]] = []
        if (
            isinstance(phonemes, str)
            and phonemes
            and durs is not None
            and len(durs) >= 2
        ):
            events = _chunk_events(phonemes, durs, chunk_start, dur)
        if not events and tokens is not None and dur > 0:
            events = _token_fallback_events(tokens, chunk_start, dur)
        if not events and isinstance(phonemes, str) and phonemes:
            # Last resort: uniform split (still zero extra inference).
            # Viseme i starts its sound: at chunk_start + i * step, so the
            # last shape is held for its step instead of landing on the
            # chunk end. Close with sil at the chunk end (between chunks
            # it precedes the next chunk's first shape at the same time).
            chars = [c for c in phonemes if c in _KOKORO_VOCAB] or list(phonemes)
            if chars:
                visemes = _resolve_markers([_phoneme_viseme(c) for c in chars])
                step = dur / len(chars)
                events = [
                    (chunk_start + i * step, v) for i, v in enumerate(visemes)
                ] + [(chunk_start + dur, "sil")]
        chunks.extend(events)

    if total <= 0 or not chunks:
        return [{"t": 0, "v": "sil", **_shape("sil")}]

    # Merge pass: sort (stable), clamp to [0, total], coalesce same-v runs.
    chunks.sort(key=lambda e: e[0])
    merged: list[list] = []
    for t, v in chunks:
        if v not in VISEME_SHAPES:
            v = "sil"
        t = min(max(float(t), 0.0), total)
        if merged and v == merged[-1][1]:
            continue
        merged.append([t, v])
    # Closing silence like rhubarbCuesToVisemes (skip if already silent).
    if merged[-1][0] < total - 0.005 and merged[-1][1] != "sil":
        merged.append([total, "sil"])

    out = []
    for t, v in merged:
        frame = {"t": round(float(t), 4), "v": v}
        frame.update(_shape(v))
        out.append(frame)
    # Keep t strictly non-decreasing after rounding.
    for i in range(1, len(out)):
        if out[i]["t"] < out[i - 1]["t"]:
            out[i]["t"] = out[i - 1]["t"]
    return out
