#!/usr/bin/env python3
"""Offline stdlib tests for demo/demo-models.py.

Uses a tiny synthetic model in a temporary root only: no network (``urlopen``
is mocked, and most tests fail if it is called at all), no real ``.models``
directory, and no real Hugging Face cache.

Run from the demo dir:
    python3 test/test_demo_models.py
"""

from __future__ import annotations

import hashlib
import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

DEMO_DIR = Path(__file__).resolve().parents[1]
SCRIPT = DEMO_DIR / "demo-models.py"

CONTENT = b"tiny-synthetic-model\n"
DIGEST = hashlib.sha256(CONTENT).hexdigest()
WRONG = b"X" * len(CONTENT)  # same size as CONTENT, different digest
BAD_DOWNLOAD = b"Y" * len(CONTENT)  # same size as CONTENT, different digest
REL = ".models/tiny/model.bin"


def _load_demo_models():
    spec = importlib.util.spec_from_file_location("demo_models_under_test", SCRIPT)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load {SCRIPT}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


demo_models = _load_demo_models()


class FakeResponse:
    """Context-manager stand-in for an HTTP response; serves queued chunks."""

    def __init__(self, chunks):
        self._chunks = list(chunks)

    def read(self, size=-1):
        if self._chunks:
            return self._chunks.pop(0)
        return b""

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, traceback):
        return False


class TestDemoModels(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="demo-models-test-")
        self.addCleanup(self._tmp.cleanup)
        self.tmp_root = Path(self._tmp.name)
        self.models_root = self.tmp_root / ".models"
        self.hub_cache = self.tmp_root / "hf-hub"
        self.manifest_path = self.tmp_root / "demo-models.json"
        self.dest = self.models_root / "tiny" / "model.bin"

        patchers = [
            mock.patch.object(demo_models, "MODELS_ROOT", self.models_root),
            mock.patch.dict(os.environ, {"HF_HUB_CACHE": str(self.hub_cache)}),
        ]
        self.mock_urlopen = mock.Mock(side_effect=self._offline_urlopen)
        patchers.append(
            mock.patch.object(
                demo_models.urllib.request, "urlopen", self.mock_urlopen
            )
        )
        for patcher in patchers:
            patcher.start()
            self.addCleanup(patcher.stop)

    # -- helpers ----------------------------------------------------------

    def _offline_urlopen(self, *args, **kwargs):
        raise AssertionError("offline test attempted network access")

    def _serve_once(self, chunks):
        requests = []

        def fake_urlopen(request, timeout=None):
            requests.append(request)
            return FakeResponse(chunks)

        self.mock_urlopen.side_effect = fake_urlopen
        return requests

    def _entry(self, **overrides):
        entry = {
            "path": "tiny/model.bin",
            "repo": "owner/tiny-model",
            "revision": "abc123",
            "file": "model.bin",
            "sha256": DIGEST,
            "size": len(CONTENT),
        }
        entry.update(overrides)
        return entry

    def _write_manifest(self, entries):
        self.manifest_path.write_text(json.dumps(entries), encoding="utf-8")
        return self.manifest_path

    def _write_valid_manifest(self, **overrides):
        return self._write_manifest([self._entry(**overrides)])

    def _write_file(self, path, data):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def _write_cache(self):
        cached = (
            self.hub_cache
            / "models--owner--tiny-model"
            / "snapshots"
            / "abc123"
            / "model.bin"
        )
        return self._write_file(cached, CONTENT)

    def _run_main(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = demo_models.main(list(args))
        return code, out.getvalue(), err.getvalue()

    def _partials(self):
        if not self.models_root.exists():
            return []
        return sorted(self.models_root.rglob(".tmp-*"))

    def _installed_files(self):
        if not self.models_root.exists():
            return []
        return sorted(p for p in self.models_root.rglob("*") if p.is_file())

    # -- success ----------------------------------------------------------

    def test_download_success_installs_tiny_model_and_check_ok(self):
        manifest = self._write_valid_manifest()
        requests = self._serve_once([CONTENT[:7], CONTENT[7:]])

        code, out, err = self._run_main("--manifest", str(manifest))

        self.assertEqual(code, 0, err)
        self.assertIn(f"DOWNLOAD {REL}", out)
        self.assertIn(f"OK {REL}", out)
        self.assertEqual(self.dest.read_bytes(), CONTENT)
        self.assertEqual(self._partials(), [])
        self.assertEqual(len(requests), 1)
        self.assertEqual(
            requests[0].full_url,
            "https://huggingface.co/owner/tiny-model/resolve/abc123/model.bin",
        )

        # A second run finds the valid file already installed: no download.
        self.mock_urlopen.side_effect = self._offline_urlopen
        code, out, err = self._run_main("--manifest", str(manifest))
        self.assertEqual(code, 0, err)
        self.assertIn(f"OK {REL}", out)
        self.assertNotIn("DOWNLOAD", out)
        self.assertEqual(self.mock_urlopen.call_count, 1)

        code, out, err = self._run_main("--check", "--manifest", str(manifest))
        self.assertEqual(code, 0, err)
        self.assertIn(f"OK {REL}", out)

    # -- mismatch preservation --------------------------------------------

    def test_existing_mismatch_is_preserved_and_refused(self):
        manifest = self._write_valid_manifest()
        self._write_file(self.dest, WRONG)

        code, out, err = self._run_main("--manifest", str(manifest))

        self.assertEqual(code, 1)
        self.assertIn("existing file does not match manifest", err)
        self.assertIn("refusing to overwrite", err)
        self.assertEqual(self.dest.read_bytes(), WRONG)
        self.assertEqual(self.mock_urlopen.call_count, 0)
        self.assertEqual(self._partials(), [])

    # -- bad digest cleanup -----------------------------------------------

    def test_bad_digest_download_leaves_no_destination_or_partial(self):
        manifest = self._write_valid_manifest()
        requests = self._serve_once([BAD_DOWNLOAD])

        code, out, err = self._run_main("--manifest", str(manifest))

        self.assertEqual(code, 1)
        self.assertIn(f"DOWNLOAD {REL}", out)
        self.assertIn("failed sha256/size verification", err)
        self.assertIn("partial data discarded", err)
        self.assertEqual(len(requests), 1)
        self.assertFalse(self.dest.exists())
        self.assertEqual(self._partials(), [])
        self.assertEqual(self._installed_files(), [])

        code, out, err = self._run_main("--check", "--manifest", str(manifest))
        self.assertEqual(code, 1)
        self.assertIn(f"MISSING {REL}", out)

    # -- cached load --------------------------------------------------------

    def test_cached_model_loads_without_network(self):
        manifest = self._write_valid_manifest()
        cached = self._write_cache()

        code, out, err = self._run_main("--manifest", str(manifest))

        self.assertEqual(code, 0, err)
        self.assertIn(f"CACHE {REL}", out)
        self.assertIn(f"OK {REL}", out)
        self.assertEqual(self.dest.read_bytes(), CONTENT)
        self.assertEqual(cached.read_bytes(), CONTENT)
        self.assertEqual(self.mock_urlopen.call_count, 0)
        self.assertEqual(self._partials(), [])

    # -- --check ------------------------------------------------------------

    def test_check_missing_does_not_use_cache_or_download(self):
        manifest = self._write_valid_manifest()
        cached = self._write_cache()

        code, out, err = self._run_main("--check", "--manifest", str(manifest))

        self.assertEqual(code, 1)
        self.assertIn(f"MISSING {REL}", out)
        self.assertFalse(self.dest.exists())
        self.assertEqual(cached.read_bytes(), CONTENT)
        self.assertEqual(self.mock_urlopen.call_count, 0)

    def test_check_mismatch_preserves_file_and_ok_passes(self):
        manifest = self._write_valid_manifest()
        self._write_file(self.dest, WRONG)

        code, out, err = self._run_main("--check", "--manifest", str(manifest))

        self.assertEqual(code, 1)
        self.assertIn(f"MISMATCH {REL}", out)
        self.assertEqual(self.dest.read_bytes(), WRONG)

        self._write_file(self.dest, CONTENT)
        code, out, err = self._run_main("--check", "--manifest", str(manifest))

        self.assertEqual(code, 0, err)
        self.assertIn(f"OK {REL}", out)
        self.assertEqual(self.mock_urlopen.call_count, 0)

    # -- traversal rejection --------------------------------------------------

    def test_rejects_traversal_in_manifest(self):
        cases = [
            ("parent path", {"path": "../evil.bin"}),
            ("nested parent path", {"path": "tiny/../../evil.bin"}),
            ("absolute path", {"path": "/evil.bin"}),
            ("windows drive path", {"path": "C:/evil.bin"}),
            ("backslash path", {"path": "tiny\\..\\evil.bin"}),
            ("parent file", {"file": "../evil.bin"}),
            ("absolute file", {"file": "/evil.bin"}),
            ("traversal repo", {"repo": "../evil"}),
            ("traversal revision", {"revision": "release/../../evil"}),
        ]
        for label, overrides in cases:
            with self.subTest(label=label):
                manifest = self._write_manifest([self._entry(**overrides)])

                with self.assertRaises(demo_models.ProvisionError) as ctx:
                    demo_models.load_manifest(manifest)
                self.assertIn("unsafe", str(ctx.exception))

                code, out, err = self._run_main("--manifest", str(manifest))
                self.assertEqual(code, 1)
                self.assertIn("unsafe", err)
                self.assertFalse((self.tmp_root / "evil.bin").exists())
                self.assertEqual(self._installed_files(), [])
                self.assertEqual(self._partials(), [])
                self.assertEqual(self.mock_urlopen.call_count, 0)

        # Control: an ordinary nested path still loads.
        entries = demo_models.load_manifest(self._write_valid_manifest())
        self.assertEqual(str(entries[0]["path"]), "tiny/model.bin")

    def test_rejects_symlink_escape_from_models_root(self):
        outside = self.tmp_root / "outside"
        sentinel = self._write_file(outside / "keep.txt", b"keep")
        self.models_root.mkdir(parents=True, exist_ok=True)
        try:
            (self.models_root / "link").symlink_to(
                outside, target_is_directory=True
            )
        except (OSError, NotImplementedError):
            self.skipTest("symlinks unavailable in this environment")

        manifest = self._write_valid_manifest(path="link/model.bin")
        code, out, err = self._run_main("--manifest", str(manifest))

        self.assertEqual(code, 1)
        self.assertIn("unsafe path escapes .models", err)
        self.assertFalse((outside / "model.bin").exists())
        self.assertEqual(sentinel.read_bytes(), b"keep")
        self.assertEqual(self.mock_urlopen.call_count, 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
