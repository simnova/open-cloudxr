#!/usr/bin/env python3
"""End-to-end proof for demo/stt-local.py (repeatable, no repo fixtures).

Synthesizes fixed English clinical questions with macOS /usr/bin/say,
POSTs each WAV to the service's OpenAI-compatible endpoint, asserts an
exact transcript, and prints per-line latency.

Usage:
    STT_BASE_URL=http://127.0.0.1:18792 .venv-stt/bin/python \
        examples/clinical-exam-demo/test/stt-local-check.py
    # or: ... stt-local-check.py http://127.0.0.1:18792

Exit status is 0 only when every line transcribes exactly.
"""
import json
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

CASES = [
    "Where is the pain?",
    "What is the blood pressure?",
    "Does the chest pain radiate to your jaw?",
]


def main() -> int:
    base = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:18792").rstrip("/")
    health_req = urllib.request.Request(base + "/health")
    try:
        with urllib.request.urlopen(health_req, timeout=10) as resp:
            health = json.loads(resp.read().decode())
    except Exception as exc:
        print(f"service not reachable at {base}: {exc}")
        return 2
    if not health.get("ready"):
        print(f"service at {base} is not ready: {health}")
        return 2
    print(f"service: {base} model={health.get('model')}")

    failures = 0
    with tempfile.TemporaryDirectory(prefix="stt-check-") as tmp:
        for line in CASES:
            wav = str(Path(tmp) / "utt.wav")
            say = subprocess.run(
                ["/usr/bin/say", "-o", wav, "--data-format=LEI16@16000", line],
                timeout=30,
            )
            if say.returncode != 0 or not Path(wav).exists():
                print(f"FAIL say synthesis: {line!r}")
                failures += 1
                continue
            data = Path(wav).read_bytes()
            boundary = "----stt-check"
            body = (
                f'--{boundary}\r\nContent-Disposition: form-data; '
                f'name="file"; filename="utt.wav"\r\n'
                f"Content-Type: audio/wav\r\n\r\n"
            ).encode() + data + f"\r\n--{boundary}--\r\n".encode()
            t0 = time.monotonic()
            req = urllib.request.Request(
                base + "/v1/audio/transcriptions",
                data=body,
                headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
            )
            try:
                with urllib.request.urlopen(req, timeout=60) as resp:
                    text = json.loads(resp.read().decode()).get("text", "")
            except Exception as exc:
                print(f"FAIL request {line!r}: {exc}")
                failures += 1
                continue
            dt_ms = (time.monotonic() - t0) * 1000.0
            ok = text.strip() == line
            print(f"{'ok' if ok else 'FAIL'} {dt_ms:6.0f}ms expected={line!r} got={text!r}")
            if not ok:
                failures += 1
    print("PASS: all clinical lines transcribed exactly" if not failures else f"FAIL: {failures} mismatch(es)")
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
