"""nova fetch: initialise source submodules and download prebuilt dependencies (PLAN sections 8.1 and 10).

Prebuilt downloads are described in third_party/downloads.json (name, url, sha256, dest, phase) and go to
third_party/_downloads/, which is not tracked by git. Entries with "files" are sets of single files; "manual": true marks a set that
cannot be downloaded and is only verified. Archives (zip, nupkg, tgz) are extracted into their dest folder.
"""
import hashlib
import json
import tarfile
import urllib.request
import zipfile

from .common import EXIT_ERROR, EXIT_OK, REPO, log, run, summary

MANIFEST = REPO / "third_party" / "downloads.json"
DEST_ROOT = REPO / "third_party" / "_downloads"


def _sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main(args):
    fetched, up_to_date, manual_missing = [], [], []

    if (REPO / ".gitmodules").exists():
        log("> git submodule update --init --depth 1")
        rc, out = run(["git", "submodule", "update", "--init", "--depth", "1"], cwd=REPO)
        if rc != 0:
            log(out)
            return summary("fetch", "failed", EXIT_ERROR, error="submodule update failed", log_tail=out[-2000:])

    entries = json.loads(MANIFEST.read_text(encoding="utf-8"))["downloads"] if MANIFEST.exists() else []
    for entry in entries:
        if entry.get("bench") and not args.bench:
            continue
        dest = DEST_ROOT / entry["dest"]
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
