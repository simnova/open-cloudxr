#!/usr/bin/env python3
"""Tests for bake_scene.read_accessor and SceneBaker.add_gltf material handling.

Small glTF documents are built in a temp directory; no downloaded assets.
Skipped cleanly when numpy / pillow are unavailable (bake_scene needs both).
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

try:
    import numpy as np
    import bake_scene
except ImportError:  # numpy or pillow missing
    np = None
    bake_scene = None

skip_unless_deps = unittest.skipUnless(
    np is not None and bake_scene is not None,
    "numpy and pillow are required to run bake_scene tests",
)

DEFAULT_MATERIAL = ([0.8, 0.8, 0.8, 1.0], 0.0, 0.7, 0.0, 0.0, -1, -1, -1, 0)


def _gltf_with(accessors, buffer_views):
    return {"accessors": accessors, "bufferViews": buffer_views}


@skip_unless_deps
class ReadAccessorTest(unittest.TestCase):
    def test_interleaved_position_normal_tight_buffer(self):
        positions = np.array(
            [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]], dtype=np.float32
        )
        normals = np.array([[0.0, 0.0, 1.0]] * 3, dtype=np.float32)
        interleaved = np.hstack([positions, normals])
        # Tight buffer: exactly count * stride bytes, no trailing padding.
        buf = interleaved.tobytes()
        self.assertEqual(len(buf), 3 * 24)
        gltf = _gltf_with(
            accessors=[
                {
                    "bufferView": 0,
                    "byteOffset": 0,
                    "componentType": 5126,
                    "count": 3,
                    "type": "VEC3",
                },
                {
                    "bufferView": 0,
                    "byteOffset": 12,
                    "componentType": 5126,
                    "count": 3,
                    "type": "VEC3",
                },
            ],
            buffer_views=[{"buffer": 0, "byteLength": len(buf), "byteStride": 24}],
        )
        pos = bake_scene.read_accessor(gltf, [buf], 0)
        nrm = bake_scene.read_accessor(gltf, [buf], 1)
        np.testing.assert_allclose(pos, positions)
        np.testing.assert_allclose(nrm, normals)

    def test_normalized_unsigned_byte_uvs(self):
        values = np.array([[0, 255], [255, 0], [128, 64]], dtype=np.uint8)
        gltf = _gltf_with(
            accessors=[
                {
                    "bufferView": 0,
                    "componentType": 5121,
                    "count": 3,
                    "type": "VEC2",
                    "normalized": True,
                }
            ],
            buffer_views=[{"buffer": 0, "byteLength": values.nbytes}],
        )
        uv = bake_scene.read_accessor(gltf, [values.tobytes()], 0)
        self.assertEqual(uv.dtype, np.float32)
        np.testing.assert_allclose(
            uv, np.array([[0.0, 1.0], [1.0, 0.0], [128 / 255, 64 / 255]], dtype=np.float32)
        )

    def test_normalized_unsigned_short_uvs(self):
        values = np.array([[0, 65535], [65535, 32768], [16384, 0]], dtype=np.uint16)
        gltf = _gltf_with(
            accessors=[
                {
                    "bufferView": 0,
                    "componentType": 5123,
                    "count": 3,
                    "type": "VEC2",
                    "normalized": True,
                }
            ],
            buffer_views=[{"buffer": 0, "byteLength": values.nbytes}],
        )
        uv = bake_scene.read_accessor(gltf, [values.tobytes()], 0)
        self.assertEqual(uv.dtype, np.float32)
        np.testing.assert_allclose(
            uv,
            np.array(
                [[0.0, 1.0], [1.0, 32768 / 65535], [16384 / 65535, 0.0]],
                dtype=np.float32,
            ),
        )

    def test_normalized_signed_clamped_at_minus_one(self):
        cases = [
            (
                5120,
                np.int8,
                [[-128, 127], [0, -64]],
                [[-1.0, 1.0], [0.0, -64 / 127]],
            ),
            (
                5122,
                np.int16,
                [[-32768, 32767], [0, -16384]],
                [[-1.0, 1.0], [0.0, -16384 / 32767]],
            ),
        ]
        for component_type, dtype, raw, expected in cases:
            with self.subTest(componentType=component_type):
                values = np.array(raw, dtype=dtype)
                gltf = _gltf_with(
                    accessors=[
                        {
                            "bufferView": 0,
                            "componentType": component_type,
                            "count": 2,
                            "type": "VEC2",
                            "normalized": True,
                        }
                    ],
                    buffer_views=[{"buffer": 0, "byteLength": values.nbytes}],
                )
                result = bake_scene.read_accessor(gltf, [values.tobytes()], 0)
                self.assertEqual(result.dtype, np.float32)
                np.testing.assert_allclose(result, np.array(expected, dtype=np.float32))

    def test_uint16_indices_unchanged(self):
        values = np.array([0, 1, 2, 65535], dtype=np.uint16)
        gltf = _gltf_with(
            accessors=[
                {
                    "bufferView": 0,
                    "componentType": 5123,
                    "count": 4,
                    "type": "SCALAR",
                }
            ],
            buffer_views=[{"buffer": 0, "byteLength": values.nbytes}],
        )
        indices = bake_scene.read_accessor(gltf, [values.tobytes()], 0)
        self.assertEqual(indices.dtype, np.uint16)
        np.testing.assert_array_equal(indices, values)


@skip_unless_deps
class BakeGltfTest(unittest.TestCase):
    def _write_triangle_gltf(self, directory, primitives, materials=None):
        positions = np.array(
            [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]], dtype=np.float32
        )
        normals = np.array([[0.0, 0.0, 1.0]] * 3, dtype=np.float32)
        uvs = np.array([[0.0, 0.0], [1.0, 0.0], [0.0, 1.0]], dtype=np.float32)
        indices = np.array([0, 1, 2], dtype=np.uint16)
        chunks = [positions.tobytes(), normals.tobytes(), uvs.tobytes(), indices.tobytes()]
        offsets = []
        offset = 0
        for chunk in chunks:
            offsets.append(offset)
            offset += len(chunk)
        buffer = b"".join(chunks)
        gltf = {
            "asset": {"version": "2.0"},
            "scene": 0,
            "scenes": [{"nodes": [0]}],
            "nodes": [{"mesh": 0}],
            "meshes": [{"primitives": primitives}],
            "buffers": [{"uri": "buffer.bin", "byteLength": len(buffer)}],
            "bufferViews": [{"buffer": 0, "byteLength": len(buffer)}],
            "accessors": [
                {
                    "bufferView": 0,
                    "byteOffset": offsets[0],
                    "componentType": 5126,
                    "count": 3,
                    "type": "VEC3",
                },
                {
                    "bufferView": 0,
                    "byteOffset": offsets[1],
                    "componentType": 5126,
                    "count": 3,
                    "type": "VEC3",
                },
                {
                    "bufferView": 0,
                    "byteOffset": offsets[2],
                    "componentType": 5126,
                    "count": 3,
                    "type": "VEC2",
                },
                {
                    "bufferView": 0,
                    "byteOffset": offsets[3],
                    "componentType": 5123,
                    "count": 3,
                    "type": "SCALAR",
                },
            ],
        }
        if materials is not None:
            gltf["materials"] = materials
        root = Path(directory)
        (root / "buffer.bin").write_bytes(buffer)
        path = root / "model.gltf"
        path.write_text(json.dumps(gltf), encoding="utf-8")
        return str(path)

    def _triangle_attrs(self):
        return {"POSITION": 0, "NORMAL": 1, "TEXCOORD_0": 2}

    def test_mixed_primitive_with_and_without_material(self):
        primitives = [
            {"attributes": self._triangle_attrs(), "indices": 3, "material": 0},
            {"attributes": self._triangle_attrs(), "indices": 3},
        ]
        materials = [
            {
                "pbrMetallicRoughness": {
                    "baseColorFactor": [0.25, 0.5, 0.75, 1.0],
                    "metallicFactor": 0.1,
                    "roughnessFactor": 0.2,
                }
            }
        ]
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write_triangle_gltf(tmp, primitives, materials)
            baker = bake_scene.SceneBaker()
            baker.add_gltf(path, np.eye(4, dtype=np.float64))

        self.assertEqual(len(baker.materials), 2)
        self.assertEqual(baker.materials[0][0], [0.25, 0.5, 0.75, 1.0])
        self.assertEqual(baker.materials[1], DEFAULT_MATERIAL)
        self.assertEqual(len(baker.draws), 2)
        # draws entries are (first_index, count, mat_idx, flags, bmin, bmax)
        self.assertEqual(baker.draws[0][2], 0)
        self.assertEqual(baker.draws[1][2], 1)

    def test_no_default_material_when_all_primitives_have_material(self):
        primitives = [
            {"attributes": self._triangle_attrs(), "indices": 3, "material": 0},
            {"attributes": self._triangle_attrs(), "indices": 3, "material": 0},
        ]
        materials = [{"pbrMetallicRoughness": {"baseColorFactor": [1.0, 0.0, 0.0, 1.0]}}]
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write_triangle_gltf(tmp, primitives, materials)
            baker = bake_scene.SceneBaker()
            baker.add_gltf(path, np.eye(4, dtype=np.float64))

        self.assertEqual(len(baker.materials), 1)
        self.assertEqual([draw[2] for draw in baker.draws], [0, 0])

    def test_file_without_materials_uses_default_for_materialless_primitive(self):
        primitives = [{"attributes": self._triangle_attrs(), "indices": 3}]
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write_triangle_gltf(tmp, primitives, materials=None)
            baker = bake_scene.SceneBaker()
            baker.add_gltf(path, np.eye(4, dtype=np.float64))

        self.assertEqual(baker.materials, [DEFAULT_MATERIAL])
        self.assertEqual(baker.draws[0][2], 0)

    def test_interleaved_and_normalized_end_to_end(self):
        positions = np.array(
            [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]], dtype=np.float32
        )
        normals = np.array([[0.0, 0.0, 1.0]] * 3, dtype=np.float32)
        interleaved = np.hstack([positions, normals]).tobytes()
        uvs = np.array([[0, 0], [65535, 0], [0, 32768]], dtype=np.uint16).tobytes()
        indices = np.array([0, 1, 2], dtype=np.uint16).tobytes()
        buffer = interleaved + uvs + indices
        gltf = {
            "asset": {"version": "2.0"},
            "scene": 0,
            "scenes": [{"nodes": [0]}],
            "nodes": [{"mesh": 0}],
            "meshes": [
                {
                    "primitives": [
                        {
                            "attributes": {"POSITION": 0, "NORMAL": 1, "TEXCOORD_0": 2},
                            "indices": 3,
                            "material": 0,
                        }
                    ]
                }
            ],
            "materials": [{}],
            "buffers": [{"uri": "buffer.bin", "byteLength": len(buffer)}],
            "bufferViews": [
                {"buffer": 0, "byteOffset": 0, "byteLength": len(interleaved), "byteStride": 24},
                {"buffer": 0, "byteOffset": len(interleaved), "byteLength": len(uvs)},
                {
                    "buffer": 0,
                    "byteOffset": len(interleaved) + len(uvs),
                    "byteLength": len(indices),
                },
            ],
            "accessors": [
                {
                    "bufferView": 0,
                    "byteOffset": 0,
                    "componentType": 5126,
                    "count": 3,
                    "type": "VEC3",
                },
                {
                    "bufferView": 0,
                    "byteOffset": 12,
                    "componentType": 5126,
                    "count": 3,
                    "type": "VEC3",
                },
                {
                    "bufferView": 1,
                    "componentType": 5123,
                    "count": 3,
                    "type": "VEC2",
                    "normalized": True,
                },
                {
                    "bufferView": 2,
                    "componentType": 5123,
                    "count": 3,
                    "type": "SCALAR",
                },
            ],
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "buffer.bin").write_bytes(buffer)
            path = root / "model.gltf"
            path.write_text(json.dumps(gltf), encoding="utf-8")
            baker = bake_scene.SceneBaker()
            baker.add_gltf(str(path), np.eye(4, dtype=np.float64))

        verts = baker.verts[0]
        np.testing.assert_allclose(verts[:, 0:3], positions)
        np.testing.assert_allclose(verts[:, 3:6], normals)
        np.testing.assert_allclose(
            verts[:, 6:8],
            np.array([[0.0, 0.0], [1.0, 0.0], [0.0, 32768 / 65535]], dtype=np.float32),
        )
        np.testing.assert_array_equal(baker.indices[0], np.array([0, 1, 2], dtype=np.uint32))


if __name__ == "__main__":
    unittest.main()
