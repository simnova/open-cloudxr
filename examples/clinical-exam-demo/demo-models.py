#!/usr/bin/env python3
"""Provision demo models from demo-models.json (stdlib only, unauthenticated)."""

import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path, PurePosixPath

CHUNK = 1024 * 1024
SCRIPT_DIR = Path(__file__).resolve().parent
MODELS_ROOT = SCRIPT_DIR / ".models"
SHA256_RE = re.compile(r"^[0-9a-fA-F]{64}$")
REPO_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*(/[A-Za-z0-9][A-Za-z0-9._-]*)*$")
REVISION_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]*$")
COMMIT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
FIELDS = {"path", "repo", "revision", "file", "sha256", "size"}


class ProvisionError(Exception):
    pass


def safe_relative(value, label, index):
    if not isinstance(value, str) or not value:
        raise ProvisionError(f"manifest entry {index}: {label} must be a non-empty string")
    if "\x00" in value or "\\" in value or value.startswith("/") or re.match(r"^[A-Za-z]:", value):
        raise ProvisionError(f"manifest entry {index}: unsafe {label}: {value!r}")
    rel = PurePosixPath(value)
    if rel.is_absolute() or any(part in ("", ".", "..") for part in rel.parts):
        raise ProvisionError(f"manifest entry {index}: unsafe {label}: {value!r}")
    return rel


def load_manifest(manifest_path):
    try:
        raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise ProvisionError(f"manifest not found: {manifest_path.name}") from None
    except (OSError, UnicodeDecodeError):
        raise ProvisionError(f"cannot read manifest: {manifest_path.name}") from None
    except json.JSONDecodeError:
        raise ProvisionError(f"malformed manifest JSON: {manifest_path.name}") from None
    if not isinstance(raw, list):
        raise ProvisionError("manifest must be a JSON array")

    entries, seen = [], set()
    for i, item in enumerate(raw):
        if not isinstance(item, dict) or set(item) != FIELDS:
            raise ProvisionError(f"manifest entry {i}: must have exactly {sorted(FIELDS)}")
        rel_path = safe_relative(item["path"], "path", i)
        rel_file = safe_relative(item["file"], "file", i)
        repo, revision = item["repo"], item["revision"]
        sha256, size = item["sha256"], item["size"]
        if not isinstance(repo, str) or not REPO_RE.match(repo) or ".." in repo.split("/"):
            raise ProvisionError(f"manifest entry {i}: unsafe repo: {repo!r}")
        if (
            not isinstance(revision, str)
            or not REVISION_RE.match(revision)
            or ".." in revision.split("/")
            or revision.endswith("/")
            or "//" in revision
        ):
            raise ProvisionError(f"manifest entry {i}: unsafe revision: {revision!r}")
        if not isinstance(sha256, str) or not SHA256_RE.match(sha256):
            raise ProvisionError(f"manifest entry {i}: sha256 must be 64 hex characters")
        if isinstance(size, bool) or not isinstance(size, int) or size < 0:
            raise ProvisionError(f"manifest entry {i}: size must be a non-negative integer")
        if rel_path in seen:
            raise ProvisionError(f"manifest entry {i}: duplicate path: {rel_path}")
        seen.add(rel_path)
        entries.append(
            {
                "path": rel_path,
                "repo": repo,
                "revision": revision,
                "file": rel_file,
                "sha256": sha256.lower(),
                "size": size,
            }
        )
    paths = [e["path"] for e in entries]
    for a in paths:
        for b in paths:
            if a != b and b.is_relative_to(a):
                raise ProvisionError(f"manifest paths conflict (file is a parent of another): {a} / {b}")
    return entries


def hash_file(path):
    digest, total = hashlib.sha256(), 0
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(CHUNK), b""):
            digest.update(chunk)
            total += len(chunk)
    return total, digest.hexdigest()


def is_valid(path, entry):
    try:
        if not path.is_file() or path.stat().st_size != entry["size"]:
            return False
        return hash_file(path)[1] == entry["sha256"]
    except OSError:
        return False


def destination(entry):
    dest = MODELS_ROOT.joinpath(*entry["path"].parts)
    root = MODELS_ROOT.resolve()
    # Reject escaping symlinks in existing ancestors / the destination itself.
    probe = dest
    while not os.path.lexists(probe) and probe != MODELS_ROOT:
        probe = probe.parent
    if os.path.lexists(probe):
        try:
            resolved = probe.resolve()
        except OSError:
            raise ProvisionError(f"unsafe path (unresolvable): .models/{entry['path']}") from None
        if resolved != root and not resolved.is_relative_to(root):
            raise ProvisionError(
                f"unsafe path escapes .models/: .models/{entry['path']}; "
                "remove the offending link and re-run"
            )
    return dest


def hub_cache_root():
    value = os.environ.get("HF_HUB_CACHE")
    if value:
        return Path(value).expanduser()
    value = os.environ.get("HF_HOME")
    if value:
        return Path(value).expanduser() / "hub"
    return Path.home() / ".cache" / "huggingface" / "hub"


def cache_candidates(entry):
    repo_dir = hub_cache_root() / ("models--" + entry["repo"].replace("/", "--"))
    snapshots = repo_dir / "snapshots"
    candidates, seen = [], set()

    def add(candidate):
        try:
            key = str(candidate.resolve())
        except OSError:
            return
        if key not in seen:
            seen.add(key)
            candidates.append(candidate)

    add(snapshots.joinpath(entry["revision"], *entry["file"].parts))
    ref = repo_dir / "refs" / entry["revision"]
    try:
        commit = ref.read_text(encoding="utf-8").strip()
    except (OSError, UnicodeDecodeError):
        commit = ""
    if COMMIT_RE.match(commit) and commit not in (".", ".."):
        add(snapshots.joinpath(commit, *entry["file"].parts))
    add(repo_dir / "blobs" / entry["sha256"])
    if snapshots.is_dir():
        for snap in sorted(snapshots.iterdir()):
            add(snap.joinpath(*entry["file"].parts))
    blobs = repo_dir / "blobs"
    if blobs.is_dir():
        for blob in sorted(blobs.iterdir()):
            try:
                if blob.is_file() and blob.stat().st_size == entry["size"]:
                    add(blob)
            except OSError:
                continue
    return candidates


def find_cache(entry):
    for candidate in cache_candidates(entry):
        if is_valid(candidate, entry):
            return candidate
    return None


def file_chunks(path):
    with path.open("rb") as fh:
        yield from iter(lambda: fh.read(CHUNK), b"")


def fsync_dir(path):
    try:
        fd = os.open(path, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def stream_install(chunks, dest, entry, source_label):
    parent = dest.parent
    try:
        parent.mkdir(parents=True, exist_ok=True)
    except OSError:
        raise ProvisionError(f"cannot create directory for .models/{entry['path']}") from None
    root = MODELS_ROOT.resolve()
    if parent.resolve() != root and not parent.resolve().is_relative_to(root):
        raise ProvisionError(f"unsafe path escapes .models/: .models/{entry['path']}")
    tmp = None
    try:
        fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", suffix=".part", dir=parent)
        tmp = Path(tmp_name)
        digest, total = hashlib.sha256(), 0
        with os.fdopen(fd, "wb") as out:
            for chunk in chunks:
                if not chunk:
                    continue
                out.write(chunk)
                digest.update(chunk)
                total += len(chunk)
                if total > entry["size"]:
                    raise ProvisionError(
                        f"{source_label} for .models/{entry['path']} exceeds manifest size; "
                        "discarding partial data, then re-run"
                    )
            out.flush()
            os.fsync(out.fileno())
        if total != entry["size"] or digest.hexdigest() != entry["sha256"]:
            raise ProvisionError(
                f"{source_label} for .models/{entry['path']} failed sha256/size verification; "
                "partial data discarded, then re-run"
            )
        try:
            os.link(tmp, dest)  # atomic, refuses to overwrite
        except FileExistsError:
            raise ProvisionError(
                f"destination appeared while installing .models/{entry['path']}; "
                "remove or move the existing file aside and re-run (refusing to overwrite)"
            ) from None
        tmp.unlink()
        tmp = None
        fsync_dir(parent)
    except ProvisionError:
        raise
    except OSError:
        raise ProvisionError(f"failed installing .models/{entry['path']} from {source_label}") from None
    finally:
        if tmp is not None:
            tmp.unlink(missing_ok=True)


def download_url(entry):
    repo = urllib.parse.quote(entry["repo"], safe="/")
    revision = urllib.parse.quote(entry["revision"], safe="/-._~")
    file_part = "/".join(urllib.parse.quote(part, safe="") for part in entry["file"].parts)
    return f"https://huggingface.co/{repo}/resolve/{revision}/{file_part}"


def provision(entry):
    dest = destination(entry)
    rel = f".models/{entry['path']}"
    if os.path.lexists(dest):
        if is_valid(dest, entry) and not dest.is_dir():
            print(f"OK {rel}")
            return
        raise ProvisionError(
            f"existing file does not match manifest: {rel} "
            f"(expected size {entry['size']}, sha256 {entry['sha256']}); "
            "remove or move the existing file aside and re-run (refusing to overwrite)"
        )
    cached = find_cache(entry)
    if cached is not None:
        print(f"CACHE {rel}")
        stream_install(file_chunks(cached), dest, entry, "cached data")
        print(f"OK {rel}")
        return
    print(f"DOWNLOAD {rel}")
    request = urllib.request.Request(
        download_url(entry), headers={"User-Agent": "demo-models/1.0"}, method="GET"
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            stream_install(
                iter(lambda: response.read(CHUNK), b""), dest, entry, "downloaded data"
            )
    except urllib.error.HTTPError as exc:
        raise ProvisionError(f"download failed for {rel}: HTTP {exc.code}") from None
    except (urllib.error.URLError, TimeoutError, OSError):
        raise ProvisionError(f"download failed for {rel}; check connectivity and re-run") from None
    print(f"OK {rel}")


def check(entry):
    dest = destination(entry)
    rel = f".models/{entry['path']}"
    if not os.path.lexists(dest):
        return f"MISSING {rel}"
    if dest.is_dir() or not is_valid(dest, entry):
        return f"MISMATCH {rel}"
    return f"OK {rel}"


def main(argv=None):
    parser = argparse.ArgumentParser(description="Provision demo models from demo-models.json")
    parser.add_argument("--check", action="store_true", help="verify installed models only (no download/copy)")
    parser.add_argument("--manifest", type=Path, default=SCRIPT_DIR / "demo-models.json", help="manifest path (default: demo-models.json beside this script)")
    args = parser.parse_args(argv)
    try:
        entries = load_manifest(args.manifest)
    except ProvisionError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    if args.check:
        failed = False
        for entry in entries:
            try:
                status = check(entry)
            except ProvisionError as exc:
                print(f"error: {exc}", file=sys.stderr)
                return 1
            print(status)
            failed = failed or not status.startswith("OK ")
        return 1 if failed else 0

    failed = False
    for entry in entries:
        try:
            provision(entry)
        except ProvisionError as exc:
            print(f"error: {exc}", file=sys.stderr)
            failed = True
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
