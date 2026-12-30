"""espeak-ng cannot open a data folder whose path is 160 bytes or longer."""

import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path

SPEC = importlib.util.spec_from_file_location(
    "kokoro_mlx_paths", Path(__file__).resolve().parent.parent / "kokoro_mlx.py"
)
assert SPEC is not None and SPEC.loader is not None
kokoro = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = kokoro
SPEC.loader.exec_module(kokoro)


class EspeakDataPathTest(unittest.TestCase):
    def data_folder(self, length: int) -> str:
        root = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(kokoro.shutil.rmtree, root, ignore_errors=True)
        path = os.path.join(root, "")
        path += "d" * (length - len(path))
        os.mkdir(path)
        Path(path, "phontab").write_text("sounds")
        self.assertEqual(len(path), length)
        return path

    def test_a_path_that_fits_is_used_as_it_is(self):
        path = self.data_folder(kokoro.ESPEAK_PATH_MAX)
        self.assertEqual(kokoro.short_espeak_data_path(path), path)

    def test_a_longer_path_is_replaced_by_a_short_copy(self):
        path = self.data_folder(kokoro.ESPEAK_PATH_MAX + 1)
        short = os.path.realpath(kokoro.short_espeak_data_path(path))
        self.addCleanup(kokoro.shutil.rmtree, os.path.dirname(short), ignore_errors=True)
        self.assertLessEqual(len(os.fsencode(short)), kokoro.ESPEAK_PATH_MAX)
        self.assertEqual(Path(short, "phontab").read_text(), "sounds")


if __name__ == "__main__":
    unittest.main()
