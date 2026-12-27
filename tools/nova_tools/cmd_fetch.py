"""Restore pinned repository inputs offline. Never fetch or update source checkouts implicitly."""
from contextlib import ExitStack, contextmanager
import os
import tempfile
import time
from pathlib import Path
import hashlib
import json
import shutil
import zipfile

from .common import EXIT_OK, REPO, log, summary
from .project_inputs import file_digest as _sha256


def _joined_sha256(parts):
    digest = hashlib.sha256()
    for part in parts:
        with open(part, "rb") as handle:
            for chunk in iter(lambda: handle.read(1 << 20), b""):
                digest.update(chunk)
    return digest.hexdigest()


# Only the tools a game project can invoke belong to the developer SDK.
GAME_TOOLS = frozenset(('python', 'git', 'crt', 'analysis', 'node', 'typescript', 'esbuild'))


def main(args):
    from .release import inputs
    for native in (False, True):
        list(inputs(REPO, native))
    installed = restore(REPO) + restore_tools(REPO, ('msvc', 'clang'))
    return summary('fetch', 'ok', EXIT_OK, installed=installed, network=False)


@contextmanager
def staging(parent, prefix=None):
    # A scanner can still own the original after a successful copy. Do not
    # report a failed installation or mask the real error during cleanup.
    temp = tempfile.TemporaryDirectory(dir=parent, prefix=prefix)
    try:
        yield Path(temp.name)
    finally:
        for delay in (0.1, 0.4, 1, None):
            try:
                temp.cleanup()
                break
            except PermissionError as exc:
                if getattr(exc, 'winerror', None) not in (5, 32):
                    raise
                if delay is None:
                    log(f'Windows still holds temporary files. Remove after release: {temp.name}')
                    break
                time.sleep(delay)


def _publish(stage, target, undo, retry):
    # Windows can keep a handle on a descendant after extraction or probing.
    for delay in ((0.05, 0.1, 0.2, 0.4, None) if retry else (None,)):
        if os.path.lexists(target):
            raise FileExistsError(f'refusing to replace {target}')
        try:
            stage.rename(target)
            undo.callback(target.rename, stage)
            return
        except PermissionError as exc:
            if getattr(exc, 'winerror', None) not in (5, 32) or os.path.lexists(target):
                raise
            if delay is None:
                if stage.resolve() != stage:
                    raise
                break
            time.sleep(delay)

    if retry:
        log(f'Windows blocked rename. Publishing separately to {target}')
    if stage.is_dir():
        target.mkdir()
        undo.callback(target.rmdir)
        for entry in list(stage.iterdir()):
            _publish(entry, target / entry.name, undo, False)
    else:
        # The staging owner cleans up the original once Windows releases it.
        with stage.open('rb') as src, target.open('xb') as dst:
            undo.callback(target.unlink)
            shutil.copyfileobj(src, dst)
        if _sha256(stage) != _sha256(target):
            raise ValueError('copy mismatch: ' + str(target))


def publish(stage, target, *, entries=None):
    # Keep the atomic fast path. Roll back only entries created by this call.
    with ExitStack() as undo:
        if entries is None:
            _publish(stage, target, undo, True)
        else:
            for name in entries:
                _publish(stage / name, target / name, undo, True)
        undo.pop_all()


def _extract(bundle, parent, destinations):
    # Materialize into private space first. Never overwrite existing installations.
    parent.mkdir(parents=True, exist_ok=True)
    if parent.resolve() != parent:
        raise ValueError('linked offline destination: ' + str(parent))
    with staging(parent) as tmp:
        stage = tmp / 'contents'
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
    if not parts[0].is_file():
        origin = 'the matching game SDK' if name in GAME_TOOLS else 'the engine Git checkout'
        raise ValueError(f'missing {name} archive. Restore third_party/vendor from {origin}')
    if any(p.resolve() != p for p in parts) or _joined_sha256(parts) != digest:
        raise ValueError('offline SHA256 mismatch: ' + name)
    return parts


def _unpack(third, name, digest, dest):
    parts = verified_parts(third, name, digest)
    deps = third.parent / 'build/dependencies'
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
        dest = third.parent / 'build/dependencies' / name
        if dest.resolve() != dest:
            raise ValueError('linked tool directory: ' + str(dest))
        if not dest.is_dir():
            _unpack(third, name, locks[name]['sha256'], dest)
            installed.append(name)
    if 'clang' in names:
        # The system DLL directory precedes PATH. Use app-local runtimes even on a development machine.
        folder = third.parent / 'build/dependencies/clang/bin'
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
    deps = root / 'build/dependencies'
    names = ['git', 'crt']
    if command in ('accept', 'lint'):
        names.extend(('msvc', 'clang'))
    restore_tools(root, names)
    paths = [deps/'git/cmd', deps/'crt', deps/'kit/bin']
    if not (paths[0] / 'git.exe').is_file():
        raise ValueError('missing bundled Git executable')
    # MinGit's factory config includes the host Git installation. Keep internal calls local.
    os.environ.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='NUL', GIT_ALLOW_PROTOCOL='file')
    os.environ.pop('GIT_EXEC_PATH', None)
    os.environ['PATH'] = os.pathsep.join([*map(str, paths), os.environ.get('PATH', '')])


def restore(root, only=None, *, native=False):
    third = root / 'third_party'
    deps = third.parent / 'build/dependencies'
    installs = []
    sdk = (root / 'SDK.json').is_file()
    if only is None and sdk and not native:
        only = GAME_TOOLS
    for entry in json.loads((third / 'downloads.json').read_bytes())['downloads']:
        name = entry['name']
        if only is not None and name not in only:
            continue
        dest = deps / entry['dest']
        if dest.is_dir():
            continue
        _unpack(third, name, entry['vendor_sha256'], dest)
        installs.append(name)
    installs.extend(restore_tools(root, [n for n in ('kit', 'analysis', 'crt', 'git') if only is None or n in only]))
    if sdk and only == GAME_TOOLS:
        from .release import hydrate
        hydrate(root)
    return installs
