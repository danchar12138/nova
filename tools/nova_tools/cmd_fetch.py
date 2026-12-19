"""nova fetch: initialise source submodules and download prebuilt dependencies (PLAN sections 8.1 and 10).

Prebuilt downloads are described in third_party/downloads.json (name, url, sha256, dest, phase) and go to
third_party/_downloads/, which is not tracked by git. Every entry is also vendored in the repository as third_party/vendor/<name>.zip (split into
.partNNN files of at most 90 MB; "vendor_sha256" in the manifest is the hash of the joined zip): `nova fetch` extracts the vendored archive first and only
goes to the network when it is missing, so a clone builds offline and the entries without a public download (Streamline) are not lost.
`nova fetch --vendor` (re)writes the vendored archives from what is in third_party/_downloads. Entries with "files" are sets of single files; "manual": true marks a set that
cannot be downloaded and is only verified. Archives (zip, nupkg, tgz) are extracted into their dest folder.
"""
import hashlib
import json
import shutil
import tarfile
import urllib.request
import zipfile

from .common import EXIT_ERROR, EXIT_OK, REPO, log, run, summary

MANIFEST = REPO / "third_party" / "downloads.json"
DEST_ROOT = REPO / "third_party" / "_downloads"
VENDOR_ROOT = REPO / "third_party" / "vendor"
PART_BYTES = 90 * 1000 * 1000
MARKER = ".nova-fetched"


def _vendor_parts(entry):
    single = VENDOR_ROOT / f"{entry['name']}.zip"
    if single.exists():
        return [single]
    return sorted(VENDOR_ROOT.glob(f"{entry['name']}.zip.part*"))


def _joined_sha256(parts):
    digest = hashlib.sha256()
    for part in parts:
        with open(part, "rb") as handle:
            for chunk in iter(lambda: handle.read(1 << 20), b""):
                digest.update(chunk)
    return digest.hexdigest()


def _extract_vendor(entry, dest):
    """Extracts the vendored archive of `entry` into `dest`. Returns False when there is none or its hash differs."""
    parts = _vendor_parts(entry)
    want = entry.get("vendor_sha256")
    if not parts or not want or _joined_sha256(parts) != want:
        return False
    import io
    import tempfile
    dest.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryFile() as joined:
        for part in parts:
            with open(part, "rb") as handle:
                shutil.copyfileobj(handle, joined)
        joined.seek(0)
        with zipfile.ZipFile(joined) as bundle:
            bundle.extractall(dest)
    return True


def _entry_files(entry):
    """The files of an entry under its dest folder (relative, sorted): the listed ones, or everything the archive extracted."""
    dest = DEST_ROOT / entry["dest"]
    if "files" in entry:
        return sorted(item["path"] for item in entry["files"] if (dest / item["path"]).exists())
    return sorted(p.relative_to(dest).as_posix() for p in dest.rglob("*") if p.is_file() and p.name != MARKER)


def vendor_all(entries):
    """Writes third_party/vendor/<name>.zip (deterministic: sorted names, fixed timestamps) for every entry and records vendor_sha256 in the manifest."""
    VENDOR_ROOT.mkdir(parents=True, exist_ok=True)
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    by_name = {e["name"]: e for e in manifest["downloads"]}
    written = []
    for entry in entries:
        dest = DEST_ROOT / entry["dest"]
        files = _entry_files(entry)
        if not files:
            log(f"! {entry['name']}: nothing in {dest}, run `nova fetch` first")
            continue
        for old in _vendor_parts(entry):
            old.unlink()
        target = VENDOR_ROOT / f"{entry['name']}.zip"
        with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as bundle:
            for rel in files:
                info = zipfile.ZipInfo(rel, (1980, 1, 1, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o644 << 16
                bundle.writestr(info, (dest / rel).read_bytes(), compresslevel=6)
        digest = _joined_sha256([target])
        if target.stat().st_size > PART_BYTES:
            blob = target.read_bytes()
            target.unlink()
            for i in range(0, len(blob), PART_BYTES):
                (VENDOR_ROOT / f"{entry['name']}.zip.part{i // PART_BYTES:03d}").write_bytes(blob[i:i + PART_BYTES])
        by_name[entry["name"]]["vendor_sha256"] = digest
        written.append(entry["name"])
        log(f"> vendored {entry['name']}: {len(files)} files")
    MANIFEST.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + chr(10), encoding="utf-8", newline=chr(10))
    return written


def _sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main(args):
    if getattr(args, "test_data", None):
        from .test_data import restore
        if getattr(args, "vendor", False) or getattr(args, "bench", False):
            from .common import EXIT_USAGE
            return summary("fetch", "usage-error", EXIT_USAGE, message="--test-data is an independent local operation; omit --vendor and --bench")
        try:
            report = restore(REPO, args.test_data)
            return summary("fetch", "ok", EXIT_OK, **report)
        except (OSError, ValueError, RuntimeError) as exc:
            return summary("fetch", "failed", EXIT_ERROR, error=str(exc))
    fetched, up_to_date, manual_missing = [], [], []

    if (REPO / ".gitmodules").exists():
        log("> git submodule update --init --depth 1")
        rc, out = run(["git", "submodule", "update", "--init", "--depth", "1"], cwd=REPO)
        if rc != 0:
            log(out)
            return summary("fetch", "failed", EXIT_ERROR, error="submodule update failed", log_tail=out[-2000:])

    entries = json.loads(MANIFEST.read_text(encoding="utf-8"))["downloads"] if MANIFEST.exists() else []
    if getattr(args, "vendor", False):
        written = vendor_all(entries)
        return summary("fetch", "ok", EXIT_OK, vendored=written)
    for entry in entries:
        if entry.get("bench") and not args.bench:
            continue
        dest = DEST_ROOT / entry["dest"]
        if "files" in entry:
            have = [(dest / item["path"]).exists() and _sha256(dest / item["path"]) == item["sha256"] for item in entry["files"]]
            if not all(have) and _extract_vendor(entry, dest):
                log(f"> {entry['name']}: extracted from third_party/vendor")
        elif not entry.get("manual"):
            marker = dest / MARKER
            current = marker.exists() and marker.read_text(encoding="utf-8").strip() == entry["sha256"]
            if not current and _extract_vendor(entry, dest):
                marker.write_text(entry["sha256"], encoding="utf-8")
                log(f"> {entry['name']}: extracted from third_party/vendor")
        if entry.get("manual"):
            # Not downloadable (no public release): verified by sha256 only.
            bad = [item["path"] for item in entry["files"] if not (dest / item["path"]).exists() or _sha256(dest / item["path"]) != item["sha256"]]
            if bad:
                log(f"! {entry['name']}: {len(bad)} file(s) missing or different (first: {bad[0]}). {entry.get('note', '')}")
                manual_missing.append(entry["name"])
            else:
                up_to_date.append(entry["name"])
            continue
        if "files" in entry:
            # A set of individual files (benchmark scenes): each is verified by sha256 and skipped when already present.
            missing = 0
            for item in entry["files"]:
                target = dest / item["path"]
                if target.exists() and _sha256(target) == item["sha256"]:
                    continue
                missing += 1
                target.parent.mkdir(parents=True, exist_ok=True)
                log(f"> download {entry['name']}/{item['path']}")
                try:
                    urllib.request.urlretrieve(item["url"], target)
                except OSError as exc:
                    return summary("fetch", "failed", EXIT_ERROR, error=f"download failed for {entry['name']}/{item['path']}: {exc}")
                if _sha256(target) != item["sha256"]:
                    target.unlink()
                    return summary("fetch", "failed", EXIT_ERROR, error=f"sha256 mismatch for {entry['name']}/{item['path']}")
            (fetched if missing else up_to_date).append(entry["name"])
            continue
        marker = dest / ".nova-fetched"
        if marker.exists() and marker.read_text(encoding="utf-8").strip() == entry["sha256"]:
            up_to_date.append(entry["name"])
            continue
        archive = DEST_ROOT / (entry["name"] + ".download")
        archive.parent.mkdir(parents=True, exist_ok=True)
        log(f"> download {entry['name']} from {entry['url']}")
        try:
            urllib.request.urlretrieve(entry["url"], archive)
        except OSError as exc:
            return summary("fetch", "failed", EXIT_ERROR, error=f"download failed for {entry['name']}: {exc}")
        if _sha256(archive) != entry["sha256"]:
            archive.unlink()
            return summary("fetch", "failed", EXIT_ERROR, error=f"sha256 mismatch for {entry['name']}")
        dest.mkdir(parents=True, exist_ok=True)
        if zipfile.is_zipfile(archive):
            with zipfile.ZipFile(archive) as bundle:
                bundle.extractall(dest)
            archive.unlink()
        elif tarfile.is_tarfile(archive):
            with tarfile.open(archive) as bundle:
                bundle.extractall(dest, filter="data")
            archive.unlink()
        else:
            archive.replace(dest / entry.get("filename", entry["name"]))
        marker.write_text(entry["sha256"], encoding="utf-8")
        fetched.append(entry["name"])

    if not entries:
        log("no prebuilt dependencies are listed")
    return summary("fetch", "ok", EXIT_OK, fetched=fetched, up_to_date=up_to_date, manual_missing=manual_missing)
