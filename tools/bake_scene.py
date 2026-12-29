#!/usr/bin/env python3
"""bake_scene.py — Bakes Khronos Sponza + ABeautifulGame glTF 2.0 PBR assets
into a single fast-loading binary .cxrscene shared identically by BOTH the
Apple Silicon Metal renderer and the native Quest 3 OpenXR GLES3 APK benchmark.
"""
import argparse
import json
import math
import os
import struct
from pathlib import Path
import numpy as np
from PIL import Image

COMP_DTYPE = {
    5120: np.int8,
    5121: np.uint8,
    5122: np.int16,
    5123: np.uint16,
    5125: np.uint32,
    5126: np.float32,
}
TYPE_COUNT = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


def _resolve_asset_path(base_dir, uri):
    """Resolve a relative glTF asset URI and reject paths escaping base_dir."""
    if not isinstance(uri, str) or not uri or "\x00" in uri:
        raise ValueError(f"invalid glTF asset URI: {uri!r}")
    if Path(uri).is_absolute():
        raise ValueError(f"glTF asset URI must be relative: {uri!r}")
    base = Path(base_dir).resolve()
    resolved = (base / uri).resolve()
    base_prefix = str(base) + os.sep
    if not resolved.is_relative_to(base) or not str(resolved).startswith(base_prefix):
        raise ValueError(f"glTF asset URI escapes base directory: {uri!r}")
    return str(resolved)


def quat_to_mat4(q):
    x, y, z, w = q
    return np.array([
        [1 - 2*(y*y + z*z), 2*(x*y - z*w),     2*(x*z + y*w),     0.0],
        [2*(x*y + z*w),     1 - 2*(x*x + z*z), 2*(y*z - x*w),     0.0],
        [2*(x*z - y*w),     2*(y*z + x*w),     1 - 2*(x*x + y*y), 0.0],
        [0.0,               0.0,               0.0,               1.0],
    ], dtype=np.float64)


def node_local_mat(node):
    if "matrix" in node:
        return np.array(node["matrix"], dtype=np.float64).reshape(4, 4).T
    t = node.get("translation", [0.0, 0.0, 0.0])
    r = node.get("rotation", [0.0, 0.0, 0.0, 1.0])
    s = node.get("scale", [1.0, 1.0, 1.0])
    T = np.eye(4, dtype=np.float64)
    T[0, 3], T[1, 3], T[2, 3] = t
    R = quat_to_mat4(r)
    S = np.diag([s[0], s[1], s[2], 1.0])
    return T @ R @ S


def read_accessor(gltf, bufs, idx):
    acc = gltf["accessors"][idx]
    bv = gltf["bufferViews"][acc["bufferView"]]
    buf = bufs[bv["buffer"]]
    dtype = COMP_DTYPE[acc["componentType"]]
    ncomp = TYPE_COUNT[acc["type"]]
    count = acc["count"]
    offset = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
    stride = bv.get("byteStride", 0)
    elem_bytes = np.dtype(dtype).itemsize * ncomp
    if stride == 0 or stride == elem_bytes:
        arr = np.frombuffer(buf, dtype=dtype, count=count * ncomp, offset=offset)
        arr = arr.reshape((count, ncomp)) if ncomp > 1 else arr.copy()
    else:
        # The last strided element needs only elem_bytes, not a full stride.
        needed = (count - 1) * stride + elem_bytes if count else 0
        raw_bytes = np.frombuffer(buf, dtype=np.uint8, count=needed, offset=offset)
        if needed < count * stride:
            padded = np.zeros(count * stride, dtype=np.uint8)
            padded[:needed] = raw_bytes
            raw = padded.reshape((count, stride))
        else:
            raw = raw_bytes.reshape((count, stride))
        arr = np.ascontiguousarray(raw[:, :elem_bytes]).view(dtype)
        arr = arr.reshape((count, ncomp)) if ncomp > 1 else arr.reshape((count,))
    if acc.get("normalized", False):
        kind = np.dtype(dtype).kind
        if kind in "iu":
            max_val = float(np.iinfo(dtype).max)
            arr = (arr.astype(np.float64) / max_val).astype(np.float32)
            if kind == "i":
                np.clip(arr, -1.0, None, out=arr)
    return arr


def rot_y(deg):
    rad = math.radians(deg)
    c, s = math.cos(rad), math.sin(rad)
    return np.array([
        [c, 0, s, 0],
        [0, 1, 0, 0],
        [-s, 0, c, 0],
        [0, 0, 0, 1],
    ], dtype=np.float64)


def trans_scale(tx, ty, tz, sc):
    M = np.diag([sc, sc, sc, 1.0])
    M[0, 3], M[1, 3], M[2, 3] = tx, ty, tz
    return M


def compute_tangents(pos, norm, uv, indices):
    n = pos.shape[0]
    tan1 = np.zeros((n, 3), dtype=np.float32)
    tan2 = np.zeros((n, 3), dtype=np.float32)
    i0 = indices[0::3]
    i1 = indices[1::3]
    i2 = indices[2::3]
    p0, p1, p2 = pos[i0], pos[i1], pos[i2]
    u0, u1, u2 = uv[i0], uv[i1], uv[i2]
    e1 = p1 - p0
    e2 = p2 - p0
    du1 = u1[:, 0] - u0[:, 0]
    dv1 = u1[:, 1] - u0[:, 1]
    du2 = u2[:, 0] - u0[:, 0]
    dv2 = u2[:, 1] - u0[:, 1]
    det = du1 * dv2 - du2 * dv1
    r = np.where(np.abs(det) > 1e-8, 1.0 / np.where(np.abs(det) > 1e-8, det, 1.0), 0.0).astype(np.float32)
    tdir = (e1 * dv2[:, None] - e2 * dv1[:, None]) * r[:, None]
    bdir = (e2 * du1[:, None] - e1 * du2[:, None]) * r[:, None]
    np.add.at(tan1, i0, tdir)
    np.add.at(tan1, i1, tdir)
    np.add.at(tan1, i2, tdir)
    np.add.at(tan2, i0, bdir)
    np.add.at(tan2, i1, bdir)
    np.add.at(tan2, i2, bdir)
    # Gram-Schmidt orthogonalize against normal
    dot = np.sum(norm * tan1, axis=1, keepdims=True)
    t = tan1 - norm * dot
    tlen = np.linalg.norm(t, axis=1, keepdims=True)
    # Fallback tangent when UV degenerate
    fallback = np.where(np.abs(norm[:, 1:2]) < 0.9, np.array([[0.0, 1.0, 0.0]], dtype=np.float32), np.array([[1.0, 0.0, 0.0]], dtype=np.float32))
    fb = np.cross(norm, fallback)
    fb_len = np.maximum(np.linalg.norm(fb, axis=1, keepdims=True), 1e-6)
    t = np.where(tlen > 1e-5, t / np.maximum(tlen, 1e-5), fb / fb_len)
    out = np.ones((n, 4), dtype=np.float32)
    out[:, :3] = t
    # Handedness: renderers build B = cross(N, T) * w. glTF V points down
    # the image while the normal-map green channel points image-up, so an
    # ordinary unmirrored face (dP/dv opposite cross(N, T)) keeps w = +1 and
    # mirrored faces get w = -1. Degenerate UVs accumulate tan2 = 0 -> +1.
    handed = np.sum(np.cross(norm, t) * tan2, axis=1)
    out[:, 3] = np.where(handed > 0, -1.0, 1.0).astype(np.float32)
    return out


def marble_normal_map(hmap):
    """RGBA tangent-space normal map derived from a marble height map.

    The green (dy) channel sign is flipped relative to the naive encoding:
    add_box() UVs run V upward, so its new tangents carry w = -1 and the
    renderer-reconstructed bitangent flips too; flipping green keeps the
    world-space bump direction on the box pedestals unchanged.
    """
    dx = (np.roll(hmap, -1, axis=1) - np.roll(hmap, 1, axis=1)) * 3.0
    dy = (np.roll(hmap, -1, axis=0) - np.roll(hmap, 1, axis=0)) * 3.0
    nz = np.ones_like(dx)
    nl = np.sqrt(dx * dx + dy * dy + nz * nz)
    nrgba = np.stack([(-dx / nl * 0.5 + 0.5) * 255, (dy / nl * 0.5 + 0.5) * 255,
                      (nz / nl * 0.5 + 0.5) * 255, np.full_like(dx, 255)], axis=-1).astype(np.uint8)
    return nrgba


class SceneBaker:
    def __init__(self, max_albedo=1024, max_aux=512):
        self.max_albedo = max_albedo
        self.max_aux = max_aux
        self.verts = []
        self.indices = []
        self.draws = []
        self.materials = []
        self.textures = []  # list of (w, h, srgb, rgba_bytes)
        self.tex_cache = {}
        self.vert_count = 0
        self.idx_count = 0

    def add_texture(self, img_path, srgb):
        key = (os.path.realpath(img_path), int(srgb))
        if key in self.tex_cache:
            return self.tex_cache[key]
        with Image.open(key[0]) as src:
            im = src.convert("RGBA")
        lim = self.max_albedo if srgb else self.max_aux
        w, h = im.size
        if max(w, h) > lim:
            scale = lim / float(max(w, h))
            nw = max(4, int(round(w * scale)))
            nh = max(4, int(round(h * scale)))
            # Snap to multiple of 4
            nw = max(4, (nw + 3) & ~3)
            nh = max(4, (nh + 3) & ~3)
            im = im.resize((nw, nh), Image.Resampling.LANCZOS)
            w, h = nw, nh
        idx = len(self.textures)
        self.textures.append((w, h, 1 if srgb else 0, im.tobytes()))
        self.tex_cache[key] = idx
        return idx

    def add_box(self, cx, cy, cz, hx, hy, hz, mat_idx):
        # 6 faces * 4 verts = 24 verts, 36 indices
        faces = [
            ((0, 0, 1),  [(-hx,-hy, hz),( hx,-hy, hz),( hx, hy, hz),(-hx, hy, hz)]),
            ((0, 0,-1),  [( hx,-hy,-hz),(-hx,-hy,-hz),(-hx, hy,-hz),( hx, hy,-hz)]),
            ((1, 0, 0),  [( hx,-hy, hz),( hx,-hy,-hz),( hx, hy,-hz),( hx, hy, hz)]),
            ((-1,0, 0),  [(-hx,-hy,-hz),(-hx,-hy, hz),(-hx, hy, hz),(-hx, hy,-hz)]),
            ((0, 1, 0),  [(-hx, hy, hz),( hx, hy, hz),( hx, hy,-hz),(-hx, hy,-hz)]),
            ((0,-1, 0),  [(-hx,-hy,-hz),( hx,-hy,-hz),( hx,-hy, hz),(-hx,-hy, hz)]),
        ]
        uvs = [(0,0),(1,0),(1,1),(0,1)]
        pos, nrm, uv = [], [], []
        idx = []
        base = 0
        for n, pts in faces:
            for j, p in enumerate(pts):
                pos.append([cx + p[0], cy + p[1], cz + p[2]])
                nrm.append(list(n))
                uv.append(list(uvs[j]))
            idx.extend([base, base+1, base+2, base, base+2, base+3])
            base += 4
        pos = np.array(pos, dtype=np.float32)
        nrm = np.array(nrm, dtype=np.float32)
        uv = np.array(uv, dtype=np.float32)
        idx = np.array(idx, dtype=np.uint32)
        tan = compute_tangents(pos, nrm, uv, idx)
        self._append_mesh(pos, nrm, uv, tan, idx, mat_idx, 0)

    def _append_mesh(self, pos, nrm, uv, tan, idx, mat_idx, flags):
        n = pos.shape[0]
        packed = np.empty((n, 12), dtype=np.float32)
        packed[:, 0:3] = pos
        packed[:, 3:6] = nrm
        packed[:, 6:8] = uv
        packed[:, 8:12] = tan
        vbase = self.vert_count
        ibase = self.idx_count
        self.verts.append(packed)
        self.indices.append(idx.astype(np.uint32) + np.uint32(vbase))
        bmin = pos.min(axis=0).tolist()
        bmax = pos.max(axis=0).tolist()
        self.draws.append((ibase, int(idx.size), mat_idx, flags, bmin, bmax))
        self.vert_count += n
        self.idx_count += int(idx.size)

    def add_gltf(self, gltf_path, root_xform, base_dir=None):
        if base_dir is None:
            base_dir = Path(gltf_path).resolve().parent
        base = Path(base_dir).resolve()
        resolved_gltf = Path(gltf_path).resolve()
        if not resolved_gltf.is_relative_to(base) or not str(resolved_gltf).startswith(str(base) + os.sep):
            raise ValueError(f"glTF path escapes base directory: {gltf_path!r}")
        gltf_path = str(resolved_gltf)
        with open(gltf_path, encoding="utf-8") as f:
            gltf = json.load(f)
        base_dir = os.path.dirname(gltf_path)
        bufs = []
        for b in gltf["buffers"]:
            with open(_resolve_asset_path(base_dir, b["uri"]), "rb") as bf:
                bufs.append(bf.read())

        # Map glTF materials into global material table
        mat_map = []
        textures_def = gltf.get("textures", [])
        images_def = gltf.get("images", [])

        def load_tex(tex_info, srgb):
            if not tex_info:
                return -1
            tidx = tex_info["index"]
            src = textures_def[tidx]["source"]
            uri = images_def[src]["uri"]
            return self.add_texture(_resolve_asset_path(base_dir, uri), srgb)

        for m in gltf.get("materials", []):
            pbr = m.get("pbrMetallicRoughness", {})
            bc = pbr.get("baseColorFactor", [1.0, 1.0, 1.0, 1.0])
            met = float(pbr.get("metallicFactor", 1.0))
            rough = float(pbr.get("roughnessFactor", 1.0))
            alpha_mode = m.get("alphaMode", "OPAQUE")
            alpha_cut = float(m.get("alphaCutoff", 0.5)) if alpha_mode == "MASK" else 0.0
            flags = 0
            if alpha_mode == "MASK":
                flags |= 1
            if m.get("doubleSided", False):
                flags |= 2
            ext = m.get("extensions", {})
            if "KHR_materials_transmission" in ext or alpha_mode == "BLEND":
                flags |= 4
            em = m.get("emissiveFactor", [0.0, 0.0, 0.0])
            em_val = float(max(em))
            bc_tex = load_tex(pbr.get("baseColorTexture"), True)
            n_tex = load_tex(m.get("normalTexture"), False)
            mr_tex = load_tex(pbr.get("metallicRoughnessTexture"), False)
            mat_idx = len(self.materials)
            self.materials.append((bc, met, rough, alpha_cut, em_val, bc_tex, n_tex, mr_tex, flags))
            mat_map.append(mat_idx)

        # glTF default material for primitives without one, created lazily
        # (values match the former no-materials-in-file fallback).
        default_mat_idx = None

        def default_material():
            nonlocal default_mat_idx
            if default_mat_idx is None:
                default_mat_idx = len(self.materials)
                self.materials.append(([0.8, 0.8, 0.8, 1.0], 0.0, 0.7, 0.0, 0.0, -1, -1, -1, 0))
            return default_mat_idx

        nodes = gltf.get("nodes", [])
        scene_idx = gltf.get("scene", 0)
        roots = gltf["scenes"][scene_idx]["nodes"] if "scenes" in gltf else list(range(len(nodes)))

        # Pre-parse primitives once per mesh so instanced copies are fast
        mesh_cache = {}
        def get_mesh_prims(midx):
            if midx in mesh_cache:
                return mesh_cache[midx]
            out = []
            for p in gltf["meshes"][midx]["primitives"]:
                if p.get("mode", 4) != 4:
                    continue
                attrs = p["attributes"]
                pos = read_accessor(gltf, bufs, attrs["POSITION"]).astype(np.float32)
                if "NORMAL" in attrs:
                    nrm = read_accessor(gltf, bufs, attrs["NORMAL"]).astype(np.float32)
                else:
                    nrm = np.tile(np.array([0.0, 1.0, 0.0], dtype=np.float32), (pos.shape[0], 1))
                if "TEXCOORD_0" in attrs:
                    uv = read_accessor(gltf, bufs, attrs["TEXCOORD_0"]).astype(np.float32)
                else:
                    uv = np.zeros((pos.shape[0], 2), dtype=np.float32)
                if "indices" in p:
                    idx = read_accessor(gltf, bufs, p["indices"]).astype(np.uint32).reshape(-1)
                else:
                    idx = np.arange(pos.shape[0], dtype=np.uint32)
                if "material" in p:
                    mat_i = mat_map[p["material"]]
                else:
                    mat_i = default_material()
                flags = self.materials[mat_i][8]
                out.append((pos, nrm, uv, idx, mat_i, flags))
            mesh_cache[midx] = out
            return out

        def walk(nidx, parent_m):
            node = nodes[nidx]
            world_m = parent_m @ node_local_mat(node)
            if "mesh" in node:
                M3 = world_m[:3, :3]
                t3 = world_m[:3, 3]
                # Normal matrix = inverse transpose of upper 3x3
                nM3 = np.linalg.inv(M3).T
                det_neg = np.linalg.det(M3) < 0
                for pos, nrm, uv, idx, mat_i, flags in get_mesh_prims(node["mesh"]):
                    wpos = (pos @ M3.T + t3).astype(np.float32)
                    wnrm = (nrm @ nM3.T).astype(np.float32)
                    nlen = np.maximum(np.linalg.norm(wnrm, axis=1, keepdims=True), 1e-6)
                    wnrm /= nlen
                    widx = idx.copy()
                    if det_neg:
                        widx = widx.reshape(-1, 3)[:, [0, 2, 1]].reshape(-1)
                    wtan = compute_tangents(wpos, wnrm, uv, widx)
                    self._append_mesh(wpos, wnrm, uv, wtan, widx, mat_i, flags)
            for ch in node.get("children", []):
                walk(ch, world_m)

        for r in roots:
            walk(r, root_xform)

    def write(self, out_path):
        resolved_out = str(Path(out_path).resolve())
        if Path(resolved_out).is_dir():
            raise ValueError(f"output path must be a file, got directory: {out_path!r}")
        all_v = np.ascontiguousarray(np.vstack(self.verts), dtype=np.float32)
        all_i = np.ascontiguousarray(np.concatenate(self.indices), dtype=np.uint32)
        with open(resolved_out, "wb") as f:
            f.write(struct.pack("<4s7I", b"CXRS", 1, self.vert_count, self.idx_count,
                                len(self.draws), len(self.materials), len(self.textures), 0))
            f.write(all_v.tobytes())
            f.write(all_i.tobytes())
            for first, cnt, mat_i, flags, bmin, bmax in self.draws:
                f.write(struct.pack("<2IiI6f", first, cnt, mat_i, flags,
                                    bmin[0], bmin[1], bmin[2], bmax[0], bmax[1], bmax[2]))
            for bc, met, rough, cut, em, bt, nt, mt, flags in self.materials:
                f.write(struct.pack("<8f4i", bc[0], bc[1], bc[2], bc[3],
                                    met, rough, cut, em, bt, nt, mt, flags))
            for w, h, srgb, data in self.textures:
                f.write(struct.pack("<4I", w, h, srgb, len(data)))
                f.write(data)
        sz_mb = os.path.getsize(resolved_out) / (1024 * 1024)
        print(f"Baked {out_path}: {self.vert_count:,} verts, {self.idx_count//3:,} tris, "
              f"{len(self.draws)} draws, {len(self.materials)} mats, {len(self.textures)} textures ({sz_mb:.1f} MB)")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--assets", default="/Users/patrick/.gemini/antigravity/scratch/opencloudxr-assets/gltf-assets/Models")
    ap.add_argument("--out", default="/Users/patrick/.gemini/antigravity/scratch/opencloudxr-assets/sponza_chess.cxrscene")
    ap.add_argument("--max-albedo", type=int, default=1024)
    ap.add_argument("--max-aux", type=int, default=512)
    ap.add_argument("--chess-copies", type=int, default=3)
    args = ap.parse_args()

    assets_dir = Path(args.assets).resolve()
    out_path = Path(args.out).resolve()
    if out_path.is_dir():
        raise ValueError(f"--out must be a file path, got directory: {args.out!r}")

    baker = SceneBaker(max_albedo=args.max_albedo, max_aux=args.max_aux)

    # 1. Khronos Sponza Atrium rotated 90 deg around Y so the grand 30m colonnade
    #    runs straight down -Z in front of the viewer at (0, 1.6, 0).
    sponza_xform = trans_scale(0.0, 0.0, -1.5, 1.0) @ rot_y(90.0)
    sponza_path = _resolve_asset_path(assets_dir, "Sponza/glTF/Sponza.gltf")
    baker.add_gltf(sponza_path, sponza_xform, base_dir=assets_dir)

    # 2. Sculpted museum-grade seamless veined dark Nero Marquina marble + brushed
    #    antique gold pedestals supporting 3 ornate ABeautifulGame chessboards (4.76M tris!).
    chess_dir = "ABeautifulGame/glTF"
    # Generate seamless tileable 512x512 dark veined marble albedo + normal map
    N = 512
    yy, xx = np.mgrid[0:N, 0:N].astype(np.float32) * (2.0 * np.pi / N)
    turb = (0.50 * np.sin(xx * 2 + yy * 1 + 0.7) +
            0.25 * np.sin(xx * 5 - yy * 3 + 1.9) +
            0.14 * np.sin(xx * 9 + yy * 7 + 0.4) +
            0.08 * np.sin(xx * 17 - yy * 13 + 2.3))
    vein = np.exp(-((np.sin(xx * 2.0 + yy * 1.0 + turb * 3.1)) ** 2) * 34.0)
    fine = np.exp(-((np.sin(xx * 3.0 - yy * 2.0 + turb * 4.5 + 1.1)) ** 2) * 60.0)
    r = np.clip(0.085 + 0.025 * turb + 0.52 * vein + 0.34 * fine, 0.04, 0.95)
    g = np.clip(0.092 + 0.024 * turb + 0.49 * vein + 0.28 * fine, 0.04, 0.92)
    b = np.clip(0.105 + 0.026 * turb + 0.44 * vein + 0.20 * fine, 0.05, 0.88)
    rgba = np.stack([r * 255, g * 255, b * 255, np.full_like(r, 255)], axis=-1).astype(np.uint8)
    marble_bc = len(baker.textures)
    baker.textures.append((N, N, 1, rgba.tobytes()))
    # Derive subtle tangent-space normal map from vein + stone relief
    hmap = 0.08 * turb + 0.16 * vein
    nrgba = marble_normal_map(hmap)
    marble_nm = len(baker.textures)
    baker.textures.append((N, N, 0, nrgba.tobytes()))

    ped_marble = len(baker.materials)
    baker.materials.append(([1.0, 1.0, 1.0, 1.0], 0.06, 0.18, 0.0, 0.0, marble_bc, marble_nm, -1, 0))
    ped_gold = len(baker.materials)
    baker.materials.append(([0.88, 0.72, 0.38, 1.0], 0.94, 0.22, 0.0, 0.0, -1, marble_nm, -1, 0))

    placements = [
        (0.0, 0.90, -2.0, 1.65),
        (-2.3, 0.90, -5.2, 1.50),
        (2.3, 0.90, -5.2, 1.50),
    ][:args.chess_copies]

    chess_path = _resolve_asset_path(assets_dir, f"{chess_dir}/ABeautifulGame.gltf")
    for px, py, pz, sc in placements:
        hw = 0.42 * sc
        # 5-tier stepped museum plinth: wide floor base, gold trim, recessed veined
        # marble column shaft, upper gold collar, and beveled tabletop slab.
        baker.add_box(px, 0.055, pz, hw * 0.92, 0.055, hw * 0.92, ped_marble)
        baker.add_box(px, 0.125, pz, hw * 0.80, 0.015, hw * 0.80, ped_gold)
        baker.add_box(px, 0.470, pz, hw * 0.62, 0.330, hw * 0.62, ped_marble)
        baker.add_box(px, 0.815, pz, hw * 0.96, 0.018, hw * 0.96, ped_gold)
        baker.add_box(px, 0.866, pz, hw * 1.04, 0.034, hw * 1.04, ped_marble)
        baker.add_gltf(chess_path, trans_scale(px, py, pz, sc), base_dir=assets_dir)

    baker.write(str(out_path))


if __name__ == "__main__":
    main()
