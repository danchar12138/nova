"""Inventory project-owned files without bundling runtime output or installed dependencies."""
import hashlib
import os
from pathlib import Path
import shutil

from .contracts import UsageError

# Runtime output and installed packages remain outside the inventory coverage.
EXCLUDED_ROOTS = (".git", ".nova", "node_modules", "saves")


def file_digest(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def inventory(root, *, exclude=(), destination=None, excluded_roots=EXCLUDED_ROOTS):
    """Hash files in a local tree, optionally copying them. Linked inputs require an explicit import."""
    root = Path(root).resolve()
    if not root.is_dir():
        raise UsageError("project evidence root does not exist: " + str(root))
    exclude = tuple(Path(path).resolve() for path in exclude)
    found = {}
    def omitted(path):
        relative = path.relative_to(root)
        return (relative.parts[0].casefold() in excluded_roots or
                any(path == other or path.is_relative_to(other) for other in exclude))
    def failed_walk(error):
        raise UsageError("cannot inventory a project input directory: " + str(error)) from error
    for current, directories, names in os.walk(root, followlinks=False, onerror=failed_walk):
        parent = Path(current)
        directories[:] = sorted(name for name in directories if not omitted(parent / name))
        for name in [*directories, *names]:
            path = parent / name
            if omitted(path):
                continue
            if path.is_symlink() or path.resolve() != path:
                raise UsageError("project evidence cannot follow a linked input: " + str(path))
        for name in sorted(names):
            path = parent / name
            if omitted(path):
                continue
            if not path.is_file():
                raise UsageError("project evidence needs regular files: " + str(path))
            relative = path.relative_to(root).as_posix()
            before = file_digest(path)
            if destination is not None:
                target = Path(destination) / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(path, target)
                if file_digest(target) != before:
                    raise UsageError("project input changed while copying: " + relative)
            found[relative] = before
    return found
