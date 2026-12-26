"""Restore pinned repository inputs offline. Never fetch or update source checkouts implicitly."""
import os
import tempfile
import time
from pathlib import Path
import hashlib
import json
import shutil
import zipfile

from .common import EXIT_OK, REPO, log, summary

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
    entries = json.loads(MANIFEST.read_bytes())["downloads"]
    if getattr(args, 'seal', False):
        return summary('fetch', 'ok', EXIT_OK, sealed=seal(REPO))
    if args.vendor:
        return summary('fetch', 'ok', EXIT_OK, vendored=vendor_all(entries))
    installed = restore_tools(REPO, ('msvc', 'clang')) + restore(REPO)
    return summary('fetch', 'ok', EXIT_OK, installed=installed, network=False, git=str(DEST_ROOT / 'git/cmd/git.exe'))


def publish(stage, target):
    # Windows can briefly retain a handle after extracting or probing executables.
    for delay in (0.05, 0.1, 0.2, 0.4, None):
        try:
            stage.rename(target)
            return
        except PermissionError as exc:
            if delay is None or getattr(exc, 'winerror', None) not in (5, 32) or target.exists():
                raise
            time.sleep(delay)


def _extract(bundle, parent, destinations):
    # Materialize into private space first. An existing source directory belongs to its editor.
    parent.mkdir(parents=True, exist_ok=True)
    if parent.resolve() != parent:
        raise ValueError('linked offline destination: ' + str(parent))
    with tempfile.TemporaryDirectory(dir=parent) as tmp:
        stage = Path(tmp) / 'contents'
        with zipfile.ZipFile(bundle) as archive:
            archive.extractall(stage)
        for name, destination in destinations.items():
            source = stage / name
            if not source.is_dir():
                raise ValueError('incomplete offline input: ' + name)
            if destination.exists():
                if destination.resolve() != destination or not destination.is_dir() or any(destination.iterdir()):
                    raise ValueError('refusing to replace ' + str(destination))
                destination.rmdir()
            publish(source, destination)


def _archive(third, locks, name):
    archive = third / 'vendor' / (name + '.zip')
    if archive.resolve() != archive or _sha256(archive) != locks[name]['sha256']:
        raise ValueError('offline SHA256 mismatch: ' + str(archive))
    return archive


def verified_parts(third, name, digest):
    vendor = third / 'vendor'
    parts = sorted(vendor.glob(name + '.zip.part*')) or [vendor / (name + '.zip')]
    if any(p.resolve() != p for p in parts) or _joined_sha256(parts) != digest:
        raise ValueError('offline SHA256 mismatch: ' + name)
    return parts


def _unpack(third, name, digest, dest):
    parts = verified_parts(third, name, digest)
    deps = third / '_downloads'
    if deps.resolve() != deps or dest.parent != deps:
        raise ValueError('invalid download destination: ' + str(dest))
    if len(parts) == 1:
        return _extract(parts[0], deps, {'.': dest})
    with tempfile.TemporaryFile() as joined:
        for part in parts:
            with part.open('rb') as f:
                shutil.copyfileobj(f, joined)
        joined.seek(0)
        _extract(joined, deps, {'.': dest})


def restore_tools(root, names):
    third = root / 'third_party'
    locks = json.loads((third / 'bootstrap.json').read_bytes())
    installed = []
    for name in names:
        dest = third / '_downloads' / name
        if dest.resolve() != dest:
            raise ValueError('linked tool directory: ' + str(dest))
        if not dest.is_dir():
            _unpack(third, name, locks[name]['sha256'], dest)
            installed.append(name)
    if 'clang' in names:
        # The system DLL directory precedes PATH. Use app-local runtimes even on a development machine.
        folder = third / '_downloads/clang/bin'
        if folder.resolve() != folder:
            raise ValueError('linked Clang directory')
        with zipfile.ZipFile(_archive(third, locks, 'crt')) as crt:
            for dll in ('msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'):
                path = folder / dll
                if path.resolve() != path:
                    raise ValueError('linked Clang runtime: ' + dll)
                expected = crt.read(dll)
                if not path.exists():
                    with path.open('xb') as handle:
                        handle.write(expected)
                elif path.read_bytes() != expected:
                    raise ValueError('Clang runtime mismatch: ' + dll)
    return installed


def activate(root, command):
    # Prepend before CreateProcess resolves bare executable names, including in child test runners.
    deps = root / 'third_party/_downloads'
    names = ['git', 'crt']
    if command in ('accept', 'doctor', 'lint'):
        names.append('msvc')
    if command in ('accept', 'lint'):
        names.append('clang')
    restore_tools(root, names)
    paths = [deps/'git/cmd', deps/'crt', deps/'kit/bin']
    if not (paths[0] / 'git.exe').is_file():
        raise ValueError('missing bundled Git executable')
    # MinGit's factory config includes the host Git installation. Keep internal calls local.
    os.environ.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='NUL', GIT_ALLOW_PROTOCOL='file')
    os.environ.pop('GIT_EXEC_PATH', None)
    os.environ['PATH'] = os.pathsep.join([*map(str, paths), os.environ.get('PATH', '')])


def restore(root, *, binaries=True):
    """Restore missing trees offline without replacing local edits."""
    third = root / 'third_party'
    locks = json.loads((third / 'bootstrap.json').read_bytes())
    deps = third / '_downloads'
    installs = []
    missing = {name: third / name for name in locks['sources']['pins']
               if not (third / name).exists() or not any((third / name).iterdir())}
    if missing:
        _extract(_archive(third, locks, 'sources'), third, missing)
        installs.extend(missing)
    for entry in json.loads((third / 'downloads.json').read_bytes())['downloads']:
        name = entry['name']
        dest = deps / entry['dest']
        if dest.is_dir():
            continue
        _unpack(third, name, entry['vendor_sha256'], dest)
        installs.append(name)
    installs.extend(restore_tools(root, ('kit', 'analysis', 'crt', 'git')))
    if binaries:
        installs.extend(restore_release(root, locks))
    return installs


def restore_release(root, locks):
    from .provenance import _copies, _read
    from .common import WORKSPACE_CONFIGS
    build = root / 'build'
    build.mkdir(exist_ok=True)
    if build.resolve() != build:
        raise ValueError('linked build destination')
    needed = [c for c in WORKSPACE_CONFIGS if not (build / c).exists()]
    if not needed:
        return []
    archive = _archive(root / 'third_party', locks, 'windows-x64')
    with tempfile.TemporaryDirectory(dir=build) as tmp:
        stage = Path(tmp)
        with zipfile.ZipFile(archive) as bundle:
            bundle.extractall(stage)
        for config in needed:
            directory = stage / config
            record = _read(directory, config)
            for name, source in _copies(root, config).items():
                target = directory / 'bin' / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(root / source, target)
            for name, digest in record['artifacts'].items():
                if _sha256(directory / 'bin' / name) != digest:
                    raise ValueError('release hash mismatch: ' + name)
            shutil.copyfile(stage/'NRD.license.txt',directory/'bin/NRD.license.txt')
            (directory / '.release').write_text(locks['windows-x64']['sha256'], encoding='ascii')
            publish(directory, build / config)
    return needed


def verify_sources(third, locks):
    # Expanded source is editable and ignored in the engine checkout. Git status alone cannot attest to it.
    expected = set()
    with zipfile.ZipFile(_archive(third, locks, 'sources')) as bundle:
        for item in bundle.infolist():
            if item.is_dir():
                continue
            path = third / item.filename
            if path.resolve() != path or not path.is_file() or path.read_bytes() != bundle.read(item):
                raise ValueError('local dependency differs from sources.zip: ' + item.filename)
            expected.add(path)
    for name in locks['sources']['pins']:
        for path in (third / name).rglob('*'):
            if path.is_file() and path not in expected and path != third / 'nrd/Shaders/NRDConfig.hlsli':
                raise ValueError('unarchived source input: ' + str(path))


def seal(root):
    """Only package verified executable outputs. DLLs are restored from separate SDK locks."""
    from .common import WORKSPACE_CONFIGS
    from .provenance import inspect_build, _git, ORIGIN
    third = root / 'third_party'
    meta = third / 'bootstrap.json'
    locks = json.loads(meta.read_bytes())
    name = 'windows-x64'
    target = _archive(third, locks, name) if name in locks else third / 'vendor/windows-x64.zip'
    state = _git(root)
    if not state['git_head'] or state['git_dirty'] is not False:
        raise ValueError('sealing requires a clean committed checkout')
    verify_sources(third, locks)
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        staged = Path(tmp) / target.name
        with zipfile.ZipFile(staged, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as out:
            for config in WORKSPACE_CONFIGS:
                result = inspect_build(root, config)
                if not result['complete']:
                    raise ValueError(f'{config}: ' + ', '.join(result['errors'] + result['rebuild_blockers']))
                if any(link != state for link in result['links'].values()):
                    raise ValueError(f'{config}: all targets must have been linked on the clean current commit')
                directory = root / 'build' / config
                out.write(directory / ORIGIN, config + '/' + ORIGIN)
                for filename, digest in result['artifacts'].items():
                    if filename.endswith(('.exe', '.pdb')):
                        file = directory / 'bin' / filename
                        if _sha256(file) != digest:
                            raise ValueError('changed during seal: ' + filename)
                        out.write(file, config + '/bin/' + filename)
            out.write(third / 'nrd/LICENSE.txt', 'NRD.license.txt')
        locks[name] = dict(bytes=staged.stat().st_size, sha256=_sha256(staged))
        lock = Path(tmp) / meta.name
        lock.write_text(json.dumps(locks, indent=2) + '\n', encoding='utf8', newline='\n')
        backup = Path(tmp) / 'previous.zip'
        if target.exists():
            target.replace(backup)
        try:
            staged.replace(target)
            lock.replace(meta)
        except OSError:
            if backup.exists():
                backup.replace(target)
            raise
    return dict(commit=state['git_head'], **locks[name])
