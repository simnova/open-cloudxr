#!/usr/bin/env python3
"""Offline tests for motion-mlx.py's loopback-only bind guard.

No model, GPU, or kimodo-mlx: MotionEngine and the HTTP server are
replaced with fakes, so main() exercises only argument validation and
server construction. motion-mlx imports numpy and scipy at the top;
scipy is stubbed when missing (Rotation is never touched by these
tests) and the suite is skipped cleanly when numpy is absent.

Run from the repo root:
    python3 -m unittest discover -s examples/clinical-exam-demo/test -p 'test_motion*.py'
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import socket
import subprocess
import sys
import unittest
from pathlib import Path
from types import ModuleType
from unittest import mock

DEMO_DIR = Path(__file__).resolve().parents[1]
MOTION_PATH = DEMO_DIR / "motion-mlx.py"

try:
    import numpy as _np  # noqa: F401

    _HAS_NUMPY = True
except Exception:  # noqa: BLE001
    _HAS_NUMPY = False

try:
    from scipy.spatial.transform import Rotation as _Rotation_check  # noqa: F401

    _HAS_SCIPY = True
except Exception:  # noqa: BLE001
    _HAS_SCIPY = False
    # Stub scipy.spatial.transform.Rotation: motion-mlx imports it at the
    # top, but the fakes below never call it.
    _scipy_pkg = ModuleType("scipy")
    _spatial = ModuleType("scipy.spatial")
    _transform = ModuleType("scipy.spatial.transform")

    class _RotationStub:
        @classmethod
        def from_matrix(cls, *args, **kwargs):  # noqa: D102
            raise NotImplementedError("scipy stub: Rotation unavailable")

    _transform.Rotation = _RotationStub
    _spatial.transform = _transform
    _scipy_pkg.spatial = _spatial
    sys.modules["scipy"] = _scipy_pkg
    sys.modules["scipy.spatial"] = _spatial
    sys.modules["scipy.spatial.transform"] = _transform


def _load_motion():
    if not _HAS_NUMPY:
        return None
    spec = importlib.util.spec_from_file_location("motion_mlx", str(MOTION_PATH))
    mod = importlib.util.module_from_spec(spec)
    sys.modules["motion_mlx"] = mod
    spec.loader.exec_module(mod)
    return mod


motion = _load_motion()


class FakeEngine:
    instances: list = []

    def __init__(self, models_dir=None, precision="bf16", default_steps=15, cache_max=64, fast=False, **_kw):
        self.models_dir = models_dir
        self.precision = precision
        self.default_steps = default_steps
        self.fast = fast
        self.load_calls = 0
        self.load_warmup = None
        self.ready = False
        FakeEngine.instances.append(self)

    def load(self, warmup=True):
        self.load_calls += 1
        self.load_warmup = warmup
        self.ready = True


class FakeServer:
    # Mirrors the real ThreadingHTTPServer default family.
    address_family = socket.AF_INET
    instances: list = []

    def __init__(self, server_address, handler):
        self.server_address = server_address
        self.handler = handler
        self.served = False
        self.closed = False
        FakeServer.instances.append(self)

    def serve_forever(self):
        self.served = True

    def server_close(self):
        self.closed = True


def _run_main(argv):
    with mock.patch.object(sys, "argv", ["motion-mlx.py", *argv]), mock.patch.object(
        motion, "MotionEngine", FakeEngine
    ), mock.patch.object(motion, "ThreadingHTTPServer", FakeServer):
        motion.main()


BAD_HOSTS = ["0.0.0.0", "::", "", "192.168.1.20", "10.0.0.5", "172.16.0.2", "example.com", "8.8.8.8"]


@unittest.skipIf(motion is None, "numpy is required to import motion-mlx.py")
class MotionLoopbackGuardTests(unittest.TestCase):
    def setUp(self):
        FakeEngine.instances = []
        FakeServer.instances = []

    def test_loopback_helpers(self):
        for host in ("127.0.0.1", "localhost", "::1"):
            with self.subTest(host=host):
                self.assertTrue(motion.is_loopback_host(host))
                self.assertTrue(motion.is_loopback(host))
                self.assertFalse(motion.refuse_non_loopback(host))
        # DNS names are case-insensitive.
        self.assertTrue(motion.is_loopback_host("LOCALHOST"))

        for host in (*BAD_HOSTS, None, 123):
            with self.subTest(host=host):
                self.assertFalse(motion.is_loopback_host(host))
                self.assertTrue(motion.refuse_non_loopback(host))

    def test_non_loopback_hosts_refused_before_load_or_bind(self):
        for host in BAD_HOSTS:
            FakeEngine.instances = []
            FakeServer.instances = []
            with self.subTest(host=host):
                with self.assertRaises(SystemExit) as ctx:
                    _run_main(["--host", host, "--port", "18999"])
                # SystemExit carrying a message exits non-zero (code 1).
                self.assertNotIn(ctx.exception.code, (0, None))
                message = str(ctx.exception)
                self.assertIn("refusing non-loopback host", message)
                self.assertIn(repr(host), message)
                self.assertIn("loopback only", message)
                # Refused before the engine is built/loaded or any socket bound.
                self.assertEqual(FakeEngine.instances, [])
                self.assertEqual(FakeServer.instances, [])

    def test_loopback_hosts_still_start(self):
        cases = [
            ("127.0.0.1", socket.AF_INET),
            ("localhost", socket.AF_INET),
            ("::1", socket.AF_INET6),
        ]
        for host, family in cases:
            FakeEngine.instances = []
            FakeServer.instances = []
            with self.subTest(host=host):
                _run_main(["--host", host, "--port", "18999", "--no-warmup"])
                self.assertEqual(len(FakeEngine.instances), 1)
                self.assertEqual(FakeEngine.instances[0].load_calls, 1)
                self.assertFalse(FakeEngine.instances[0].load_warmup)
                self.assertEqual(len(FakeServer.instances), 1)
                server = FakeServer.instances[0]
                self.assertEqual(server.server_address, (host, 18999))
                self.assertEqual(server.address_family, family)
                self.assertTrue(server.served)
                self.assertTrue(server.closed)

    def test_default_host_unchanged(self):
        _run_main(["--port", "18999"])
        self.assertEqual(len(FakeServer.instances), 1)
        self.assertEqual(FakeServer.instances[0].server_address, ("127.0.0.1", 18999))

    def test_no_remote_opt_in(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), self.assertRaises(SystemExit) as ctx:
            _run_main(["--help"])
        self.assertEqual(ctx.exception.code, 0)
        help_text = buf.getvalue().lower()
        self.assertIn("--host", help_text)
        self.assertNotIn("allow-remote", help_text)
        self.assertNotIn("allow_remote", help_text)

        source = MOTION_PATH.read_text(encoding="utf-8").lower()
        self.assertNotIn("allow_remote", source)
        self.assertNotIn("allow-remote", source)

    @unittest.skipUnless(_HAS_NUMPY and _HAS_SCIPY, "real CLI needs numpy and scipy installed")
    def test_cli_exits_nonzero_for_non_loopback(self):
        proc = subprocess.run(
            [sys.executable, str(MOTION_PATH), "--host", "0.0.0.0"],
            cwd=str(DEMO_DIR),
            capture_output=True,
            text=True,
            timeout=60,
        )
        output = proc.stdout + proc.stderr
        self.assertNotEqual(proc.returncode, 0, output)
        self.assertIn("refusing non-loopback host", output)
        self.assertNotIn("Loading Kimodo", output)


if __name__ == "__main__":
    unittest.main(verbosity=2)
