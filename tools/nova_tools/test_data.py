"""Restore optional historical images, without network access or bundled content."""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import re
import subprocess
import tempfile

MANIFEST = "tests/data/manifest.json"
GROUPS = {"golden", "reference", "evidence", "assets"}
SUFFIXES = {".png", ".jpg", ".jpeg", ".bmp", ".gif", ".webp", ".avif", ".exr", ".hdr", ".tga", ".ktx", ".ktx2", ".dds", ".svg", ".ico"}


def target_path(root, relative):
    """Reject nonportable paths, links and escapes before any filesystem write."""
    if not isinstance(relative, str) or not relative or "\\" in relative or ":" in relative or "\x00" in relative:
        raise ValueError("test data needs a portable relative path")
    parts = PurePosixPath(relative)
    if parts.is_absolute() or any(p in ("", ".", "..") or p.endswith((" ", ".")) or PureWindowsPath(p).is_reserved() for p in relative.split("/")):
        raise ValueError(f"invalid test-data path {relative!r}")
    if parts.parts[0] not in ("bench", "examples", "demos", "docs") or parts.suffix.lower() not in SUFFIXES:
        raise ValueError(f"test data outside optional content locations: {relative}")
    root = root.resolve()
    target = root.joinpath(*parts.parts)
    for item in [target, *target.parents]:
        if item == root:
            break
        if item.is_symlink() or (item.exists() and item.resolve() != item.absolute()):
            raise ValueError(f"test-data target contains a filesystem link: {relative}")
    if not target.resolve().is_relative_to(root):
        raise ValueError(f"test-data target escapes repository: {relative}")
    if target.exists() and not target.is_file():
        raise ValueError(f"test-data target is not a regular file: {relative}")
    return target


def load_manifest(root):
    data = json.loads((root / MANIFEST).read_text(encoding="utf-8"))
    if not isinstance(data, dict) or type(data.get("version")) is not int or data["version"] != 1:
        raise ValueError("expected version 1 optional test-data manifest")
    revision, rows = data.get("source_revision"), data.get("files")
    if not isinstance(revision, str) or not re.fullmatch(r"[0-9a-f]{40}", revision) or not isinstance(rows, list) or not rows:
        raise ValueError("manifest needs a pinned Git revision and file list")
    seen = set()
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("path"), str):
            raise ValueError("test-data entries need path, group, byte size and SHA-256")
        target_path(root, row["path"])
        key = row["path"].casefold()
        if key in seen:
            raise ValueError(f"duplicate test-data path {row['path']}")
        seen.add(key)
        if not isinstance(row.get("group"), str) or row["group"] not in GROUPS or type(row.get("bytes")) is not int or not 0 < row["bytes"] <= 256 * 1024 * 1024:
            raise ValueError(f"invalid group or byte size for {row['path']}")
        if not isinstance(row.get("sha256"), str) or not re.fullmatch(r"[0-9a-f]{64}", row["sha256"]):
            raise ValueError(f"invalid integrity digest for {row['path']}")
    return data


def matches(blob, row):
    return len(blob) == row["bytes"] and hashlib.sha256(blob).hexdigest() == row["sha256"]


def restore(root, group="all"):
    """Rehydrate byte-identical fixtures only when explicitly requested. Never overwrite edits."""
    root = Path(root).resolve()
    if not isinstance(group, str) or group not in GROUPS | {"all"}:
        raise ValueError(f"unknown optional test-data group {group}")
    data = load_manifest(root)
    rows = [row for row in data["files"] if group == "all" or row["group"] == group]
    pending, existing = [], []
    for row in rows:
        target = target_path(root, row["path"])
        if target.exists():
            if not matches(target.read_bytes(), row):
                raise ValueError(f"local test data differs; preserving {row['path']}")
            existing.append(row["path"])
        else:
            pending.append(row)
    # Validate every blob in a temporary staging directory before installing any files.
    with tempfile.TemporaryDirectory(prefix="nova-test-data-") as temp:
        staged = []
        for i, row in enumerate(pending):
            try:
                proc = subprocess.run(["git", "cat-file", "blob", f"{data['source_revision']}:{row['path']}"], cwd=root,
                                      env={**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_ALLOW_PROTOCOL": ""},
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
            except subprocess.TimeoutExpired as exc:
                raise RuntimeError(f"timed out reading optional data {row['path']}; no network operation was attempted") from exc
            if proc.returncode:
                raise RuntimeError(f"pinned history is unavailable for {row['path']}; supply full repository history before restoring test data; no network operation was attempted")
            if not matches(proc.stdout, row):
                raise ValueError(f"historical data integrity mismatch for {row['path']}")
            staging = Path(temp) / str(i)
            staging.write_bytes(proc.stdout)
            staged.append((row, staging))
        restored = []
        for row, staging in staged:
            target = target_path(root, row["path"])
            target.parent.mkdir(parents=True, exist_ok=True)
            # Exclusive creation also protects a file that appeared after preflight.
            with target.open("xb") as handle:
                handle.write(staging.read_bytes())
            restored.append(row["path"])
    return {"test_data": group, "source_revision": data["source_revision"], "restored": restored, "up_to_date": existing}
