"""One relocatable project and an editable engine from a single pinned Git snapshot."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import zipfile

from .contracts import CONTROL, PROJECT_FIELDS, REPLAY, native_fields, native_options
from .cmd_new import instantiate
from .common import EXIT_ERROR, REPO, WORKSPACE_CONFIGS, log, summary
from .version import source_version
from .cmd_fetch import restore
from .provenance import inspect_build, nrd_missing


OWNED = ('runtime', 'project', 'workspace.json', 'nova.cmd', 'AGENTS.md', '.git', '.gitignore', '.gitattributes')
LAUNCHER = '@"%~dp0runtime\\nova.cmd" %*\n'


def git_env():
    return {k: v for k, v in os.environ.items() if not k.startswith(('GIT_DIR', 'GIT_INDEX_', 'GIT_WORK_TREE', 'GIT_OBJECT_', 'GIT_ALTERNATE_'))}


def git(root, *args):
    proc = subprocess.run(['git', '--no-optional-locks', *args], cwd=root, env=git_env(), capture_output=True, timeout=180)
    if proc.returncode:
        detail = (proc.stderr or proc.stdout).decode('utf8', 'replace')[-600:]
        raise ValueError(f'git {args[0]} failed: {detail}')
    return proc.stdout.decode('utf8').strip()


def export(root, head, output, exclude=()):
    # Git reads blobs, never the index or the working files. No .git directories or borrowed objects.
    with tempfile.TemporaryDirectory(dir=output.parent) as scratch:
        bundle = Path(scratch) / 'snapshot.zip'
        git(root, 'archive', '--format=zip', '-0', '-o', str(bundle), head)
        with zipfile.ZipFile(bundle) as archive:
            for item in archive.infolist():
                if item.is_dir() or item.filename in exclude:
                    continue
                if item.external_attr >> 28 == 10:
                    raise ValueError('linked source: ' + item.filename)
                archive.extract(item, output)


def export_source(root, head, tools):
    export(root, head, tools, {'AGENTS.md', 'DEVELOPMENT-ROADMAP.md', '.gitmodules', '.gitattributes', '.githooks/pre-commit'})
    locks = json.loads((tools / 'third_party/bootstrap.json').read_bytes())
    links = {name: sha for mode, kind, sha, name in (line.split(None, 3) for line in
             git(root, 'ls-tree', head + ':third_party').splitlines()) if kind == 'commit'}
    if {k:v for k,v in links.items() if k != 'nrd'} != locks['sources']['pins']:
        raise ValueError('Git dependency IDs differ from third_party/bootstrap.json')
    # Restricted SDK stays local to a licensed installation. Never bundle it into the release archive.
    nrd = root / 'third_party/nrd'
    if 'nrd' in links and (nrd / '.git').exists():
        export(nrd, links['nrd'], tools / 'third_party/nrd')
    log('Restore pinned dependencies and binaries offline.')
    restore(tools)
    return links


def destination(name):
    path = Path(os.path.abspath(name))
    target = Path(name).resolve()
    if target != path or target.is_relative_to(REPO) or REPO.is_relative_to(target):
        raise ValueError('use an unlinked directory outside the engine checkout')
    if target.exists():
        if not target.is_dir():
            raise ValueError('workspace destination is a file')
        conflicts = [n for n in OWNED if os.path.lexists(target / n)]
        if conflicts:
            raise ValueError('workspace conflicts: ' + ', '.join(conflicts))
    return target


def check_runtime(root, version):
    for config in WORKSPACE_CONFIGS:
        exe = root / "build" / config / "bin/nova.exe"
        try:
            data = json.loads(subprocess.check_output([str(exe), "version", "--contracts"], cwd=root, timeout=30))
            if data.get("version") == version and data.get("config") == config:
                expected = dict(project=native_fields(PROJECT_FIELDS, root), options=native_options(root), methods=native_fields(CONTROL, root), replay=native_fields(REPLAY, root))
                stale = [key for key in expected if data.get(key) != expected[key]]
                if not stale:
                    continue
                raise ValueError('binary differs from source contracts: ' + ', '.join(stale))
            reason = f"found {data.get('config')} {data.get('version')}"
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            reason = str(exc)
        raise ValueError(f"expected {config} {version}, {reason}; run nova build --config {config}")


def publish(stage, target):
    # Windows can briefly retain a handle after probing the staged executables.
    for delay in (0.05, 0.1, 0.2, 0.4, None):
        try:
            stage.rename(target)
            return
        except PermissionError as exc:
            if delay is None or getattr(exc, 'winerror', None) not in (5, 32) or target.exists():
                raise
            time.sleep(delay)


def publish_into(stage, target):
    if not target.exists():
        publish(stage, target)
        return
    # Existing requirements and unrelated files never move, even during rollback.
    destination(target)
    done = []
    try:
        for name in OWNED:
            if os.path.lexists(target / name):
                raise ValueError('workspace conflict: ' + name)
            publish(stage / name, target / name)
            done.append(name)
    except BaseException:
        for name in reversed(done):
            (target / name).rename(stage / name)
        raise


def baseline(stage):
    git(stage, 'init', '-q', '--initial-branch=main')
    git(stage, 'config', 'core.autocrlf', 'false')
    git(stage, 'config', 'core.longpaths', 'true')
    # Stream the staged files directly into a self-contained pack. No alternate object
    # store, thousands of loose objects, inherited ignore rules or clean filters.
    with tempfile.TemporaryFile() as errors, subprocess.Popen(
            ['git', '-c', 'core.compression=1', 'fast-import', '--quiet', '--done', '--depth=0'], cwd=stage,
            env=git_env(), stdin=subprocess.PIPE, stderr=errors) as proc:
        with proc.stdin as stream:
            stream.write(b'commit refs/heads/main\ncommitter Nova <nova@users.noreply.github.com> ' +
                         str(int(time.time())).encode() + b' +0000\ndata <<END\nEditable engine and empty project\nEND\n')
            for folder, dirs, files in os.walk(stage):
                directory = Path(folder)
                rel = directory.relative_to(stage).as_posix()
                skip = {'.git', '__pycache__', '.nova'}
                if rel == 'runtime':
                    skip.add('build')
                if rel == 'runtime/third_party':
                    skip.update(('_downloads', 'nrd'))
                dirs[:] = sorted(set(dirs) - skip)
                for filename in sorted(files):
                    file = directory / filename
                    path = file.relative_to(stage).as_posix()
                    if '\n' in path or '\r' in path or path.startswith('"'):
                        raise ValueError('invalid baseline path')
                    stream.write(f'M 100644 inline {path}\ndata {file.stat().st_size}\n'.encode('utf8'))
                    with file.open('rb') as src:
                        shutil.copyfileobj(src, stream)
                    stream.write(b'\n')
            stream.write(b'\ndone\n')
        if proc.wait():
            errors.seek(0)
            raise ValueError(errors.read().decode('utf8','replace')[-800:])
    git(stage, 'read-tree', 'HEAD')
    git(stage, 'update-index', '--refresh')
    return git(stage, 'rev-parse', 'HEAD')


def migration(source, target, revision):
    """Only reapply provable edits. The source workspace is the untouched backup."""
    source = Path(source).resolve()
    if source == target or source.is_relative_to(target) or target.is_relative_to(source):
        raise ValueError('migration needs a separate destination')
    project, runtime = source / 'project', source / 'runtime'
    if not (project / 'nova.json').is_file() or not (runtime / 'VERSION').is_file():
        raise ValueError('expected project/nova.json and runtime/VERSION')
    manifest = source / 'workspace.json'
    if not revision and manifest.is_file():
        revision = json.loads(manifest.read_bytes()).get('source_commit')
    if not revision or not isinstance(revision, str):
        raise ValueError('legacy copy lacks a source commit. Supply --from-commit with its known original revision')
    base = git(REPO, 'rev-parse','--verify','--end-of-options',revision+'^{commit}')
    if git(REPO, 'show', base+':VERSION') != (runtime / 'VERSION').read_text(encoding='utf8').strip():
        raise ValueError('original revision and runtime VERSION differ')
    return source, base


def port(source, base, stage):
    import hashlib
    def digest(path):
        if path.resolve() != path:
            raise ValueError('migration does not follow links: ' + str(path))
        return hashlib.sha1(b'blob ' + str(path.stat().st_size).encode() + b'\0' + path.read_bytes()).hexdigest()
    # Legacy workspaces only shipped a selection. Absence cannot prove a local deletion.
    old = source / 'runtime'
    changes, conflicts = [], []
    tree = git(REPO, 'ls-tree', '-rz', base)
    ids = {name:desc.split()[-1] for row in tree.split('\0') if row for desc,name in [row.split('\t',1)]}
    for category in ('lib','tools','engine','types','shaders','schemas','tests'):
        for file in (old / category).rglob('*'):
            if not file.is_file() or any(x in ('.nova','__pycache__','.git') for x in file.parts):
                continue
            rel = file.relative_to(old).as_posix()
            current = digest(file)
            dest = stage / 'runtime' / rel
            if current == ids.get(rel):
                continue
            if (not dest.exists() and rel in ids) or (dest.exists() and digest(dest) not in (current,ids.get(rel))):
                conflicts.append(rel)
                continue
            changes.append(rel)
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(file,dest)
    if conflicts:
        raise ValueError('local edits overlap engine changes, no files published: ' + ', '.join(conflicts))
    for file in (source / 'project').rglob('*'):
        rel = file.relative_to(source / 'project')
        if any(n in ('.nova','.git') for n in rel.parts) or not file.is_file():
            continue
        if file.resolve() != file:
            raise ValueError('linked project file: ' + str(rel))
        if rel.as_posix() == 'ENGINE-GUIDE.md' and digest(file) == ids.get('ENGINE-GUIDE.md'):
            continue
        dest = stage / 'project' / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(file,dest)
    return dict(backup=str(source), original=base, runtime_edits=changes,
                scope='project files except .git/.nova, present lib/tools/engine/types/shaders/schemas/tests files. Review deletions, root and third-party edits separately.')


def prepare(target, name, *, previous=None, revision=None, preview=False):
    from .onboarding import introduction, native_summary, guide_entry
    started = time.monotonic()
    target = destination(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    previous = migration(previous, target, revision) if previous else None
    head = git(REPO, 'rev-parse', '--verify', 'HEAD')
    dirty = bool(git(REPO, 'status', '--porcelain', '--untracked-files=normal'))
    if shutil.disk_usage(target.parent).free < 3 * 1024**3:
        raise ValueError('insufficient staging space, need at least 3 GiB')
    with tempfile.TemporaryDirectory(dir=target.parent, prefix='.nova-work-') as tmp:
        stage = Path(tmp) / 'workspace'
        stage.mkdir()
        tools = stage / 'runtime'
        log(f'Export {head[:12]} from Git. Local edits excluded.')
        links = export_source(REPO, head, tools)
        exported = time.monotonic()
        version = source_version(tools)
        log('Verify native inputs, binaries and public contracts.')
        builds = {}
        for config in WORKSPACE_CONFIGS:
            checked = inspect_build(tools, config)
            if not checked['ok']:
                raise ValueError(f'{config}: ' + ', '.join(checked['errors']) + '. Refresh the pinned release for this source.')
            builds[config] = native_summary(checked)
        check_runtime(tools, version)
        info = dict(version=version, source_commit=head, local_use_only=True, filesystem_isolation=False, builds=builds,
                    dependencies=links, local_edits_excluded=dirty, restricted=['third_party/nrd'],
                    native_rebuild_requires=['MSVC x64', 'Windows SDK', 'licensed NRD checkout'],
                    rebuild_source_complete=not nrd_missing(tools))
        (tools / 'local-tools.json').write_text('{}\n', encoding='utf8', newline='\n')
        (stage / 'workspace.json').write_text(json.dumps(info, indent=2)+'\n', encoding='utf8', newline='\n')
        instantiate('blank', stage / 'project', name, engine=Path('../runtime'))
        (stage / 'nova.cmd').write_text(LAUNCHER, encoding='utf8', newline='\r\n')
        (stage / 'AGENTS.md').write_text(guide_entry(stage), encoding='utf8', newline='\n')
        (stage / '.gitignore').write_text('.nova/\n/runtime/third_party/nrd/\n', encoding='utf8', newline='\n')
        (stage / '.gitattributes').write_text('* -text\n', encoding='utf8', newline='\n')
        verified = time.monotonic()
        log('Prepare independent working tree.')
        base = baseline(stage) if not preview else None
        if previous:
            info['migration'] = port(*previous, stage)
        if preview:
            return {**info, 'preview':True, 'destination':str(target)}
        publish_into(stage, target)
    duration = dict(export_restore=round(exported-started, 2), verify=round(verified-exported, 2),
                    publish=round(time.monotonic()-verified, 2))
    return {**info, 'seconds': duration, 'baseline': base, 'project': str(target / 'project'), 'launcher': str(target / 'nova.cmd'),
            'guide': str(target / 'project/ENGINE-GUIDE.md'), 'discover': ['api','map'],
            'start': introduction(target), 'next': {'check':['check'], 'run':['run','headless=1','frames=1']}}


def main(args):
    try:
        options = {}
        if args.from_workspace or args.preview or args.from_commit:
            if args.from_commit and not args.from_workspace:
                raise ValueError('--from-commit requires --from-workspace')
            options = dict(previous=args.from_workspace, revision=args.from_commit, preview=args.preview)
        return summary("workspace", "ok", 0, **prepare(args.directory, args.name, **options))
    except (ValueError, OSError, KeyError, zipfile.BadZipFile, subprocess.SubprocessError) as exc:
        return summary("workspace", "error", EXIT_ERROR, message=str(exc))
