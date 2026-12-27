"""One relocatable project and an editable engine from a verified SDK or clean author checkout."""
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
from .common import EXIT_CHECK_FAILED, EXIT_ERROR, REPO, WORKSPACE_CONFIGS, log, summary
from .version import source_version
from .cmd_fetch import publish, restore, staging
from .provenance import inspect_build, runtime_dir


OWNED = ('nova', 'project', 'workspace.json', 'nova.cmd', 'AGENTS.md', '.git', '.gitignore', '.gitattributes')
LAUNCHER = '@"%~dp0nova\\nova.cmd" %*\n'


def git_env():
    return {k: v for k, v in os.environ.items() if not k.startswith(('GIT_DIR', 'GIT_INDEX_', 'GIT_WORK_TREE', 'GIT_OBJECT_', 'GIT_ALTERNATE_'))}


def git(root, *args):
    proc = subprocess.run(['git', '--no-optional-locks', *args], cwd=root, env=git_env(), capture_output=True, timeout=180)
    if proc.returncode:
        detail = (proc.stderr or proc.stdout).decode('utf8', 'replace')[-600:]
        raise ValueError(f'git {args[0]} failed: {detail}')
    return proc.stdout.decode('utf8').strip()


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
    from .provenance import _digest
    contracts = {}
    for config in WORKSPACE_CONFIGS:
        exe = runtime_dir(root, config) / 'bin/nova.exe'
        try:
            data = json.loads(subprocess.check_output([str(exe), "version", "--contracts"], cwd=root, timeout=30))
            if data.get("version") == version and data.get("config") == config:
                expected = dict(project=native_fields(PROJECT_FIELDS, root), options=native_options(root), methods=native_fields(CONTROL, root), replay=native_fields(REPLAY, root))
                stale = [key for key in expected if data.get(key) != expected[key]]
                if not stale:
                    contracts[config] = _digest(expected)
                    continue
                raise ValueError('binary differs from source contracts: ' + ', '.join(stale))
            reason = f"found {data.get('config')} {data.get('version')}"
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            reason = str(exc)
        raise ValueError(f"expected {config} {version}, {reason}; run nova build --config {config}")

    return contracts


def publish_into(stage, target):
    if not target.exists():
        publish(stage, target)
        return
    # Existing requirements and unrelated files never move, even during rollback.
    destination(target)
    publish(stage, target, entries=OWNED)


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
                if rel == 'nova':
                    skip.update(('build', 'runtime', 'dist'))
                if rel == 'nova/third_party':
                    skip.update(('build/dependencies', 'vendor'))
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


def migration(source, target):
    source = Path(source).resolve()
    if source == target or source.is_relative_to(target) or target.is_relative_to(source):
        raise ValueError('migration needs a separate destination')
    if not (source / 'project/nova.json').is_file() or not (source / '.git').is_dir():
        raise ValueError('expected an independent workspace with its original Git baseline')
    roots = git(source, 'rev-list', '--max-parents=0', 'HEAD').splitlines()
    if len(roots) != 1 or git(source, 'rev-parse', '--is-shallow-repository') != 'false':
        raise ValueError('migration requires a single complete workspace baseline')
    base = roots[0]
    data = json.loads(git(source, 'show', base + ':workspace.json'))
    if not data.get('source_commit'):
        raise ValueError('missing original source identity')
    return source, base


def port(source, base, stage):
    import hashlib
    from .release import check_local
    trusted = {source, stage}
    def digest(path):
        check_local(path, trusted)
        if not path.exists():
            return None
        return hashlib.sha1(b'blob ' + str(path.stat().st_size).encode() + b'\0' + path.read_bytes()).hexdigest()

    # The first independent commit, not the author's history, is the merge base.
    changes, conflicts = [], []
    tree = git(source, 'ls-tree', '-rz', base)
    ids = {name:desc.split()[-1] for row in tree.split('\0') if row for desc,name in [row.split('\t',1)]}
    names = set(git(source, 'ls-files', '-z', '-co', '--exclude-standard').split('\0')) | ids.keys()
    for name in sorted(names):
        if not name or name == 'workspace.json' or name.startswith(('nova/runtime/', 'nova/build/',
                'nova/third_party/vendor/', 'nova/build/dependencies/')):
            continue
        if name.split('/')[0] not in OWNED or '.git' in Path(name).parts:
            continue
        src, dest = source / name, stage / name
        original = ids.get(name)
        current = digest(src)
        if current == original:
            continue
        incoming = digest(dest)
        if current == incoming:
            continue
        if name == 'nova/SDK.json' or ((not name.startswith('project/') or name == 'project/ENGINE-GUIDE.md') and incoming != original):
            conflicts.append(name)
            continue
        changes.append(name)
        if current is None:
            dest.unlink(missing_ok=True)
        else:
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dest)
    return dict(backup=str(source), original=base, changes=changes, conflicts=conflicts,
                scope='project, runtime source and workspace entry files. Untracked ignored files and external paths stay in the original.')


class MissingBuild(ValueError):
    def __init__(self, config, message, code=EXIT_ERROR, **details):
        self.code = code
        self.details = dict(build_args=['build', '--config', config], **details)
        super().__init__(f'{config}: {message}. Run nova build --config {config}')


def prepare(target, name, *, previous=None, preview=False, auto_build=True):
    from .onboarding import introduction, native_summary
    started = time.monotonic()
    target = destination(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    from .release import copy_snapshot
    previous = migration(previous, target) if previous else None
    built = []

    def missing_build(config):
        # Source snapshots check the clean commit and Dev links before Shipping.
        if config != 'shipping':
            raise MissingBuild(config, 'a verified Dev build is required before creating a workspace')
        if not auto_build or preview:
            flag = '--preview' if preview else '--no-build'
            raise MissingBuild(config, f'missing build, automatic compilation disabled by {flag}')
        from .cmd_build import build
        log('Missing Shipping runtime. Running nova build --config shipping (use --no-build to skip).')
        code, details = build(config, root=REPO)
        if code or details.get('warnings'):
            reason = 'automatic build failed' if code else 'automatic build produced warnings'
            raise MissingBuild(config, reason, code or EXIT_CHECK_FAILED, build=details)
        built.append(details)

    with staging(target.parent, prefix='.nova-work-') as tmp:
        stage = tmp / 'workspace'
        stage.mkdir()
        tools = stage / 'nova'
        log('Copy verified SDK files and prepare offline runtime.')
        manifest = copy_snapshot(REPO, tools, missing_build=missing_build)
        restore(tools)
        exported = time.monotonic()
        version = source_version(tools)
        log('Verify native inputs, binaries and public contracts.')
        builds = {}
        for config in WORKSPACE_CONFIGS:
            checked = inspect_build(tools, config)
            if not checked['ok']:
                raise ValueError(f'{config}: ' + ', '.join(checked['errors']) + '. Refresh the pinned release for this source.')
            builds[config] = native_summary(checked)
        if check_runtime(tools, version) != manifest['contracts']:
            raise ValueError('SDK contract digest mismatch')
        info = dict(version=version, source_commit=manifest['commit'], snapshot=manifest['snapshot'],
                    local_use_only=True, filesystem_isolation=False, builds=builds,
                    native_rebuild_requires=['engine Git checkout or matching third_party/vendor'], offline_export=['new', '--export', 'WORKSPACE.zip'])
        (tools / 'local-tools.json').write_text('{}\n', encoding='utf8', newline='\n')
        (stage / 'workspace.json').write_text(json.dumps(info, indent=2)+'\n', encoding='utf8', newline='\n')
        instantiate('blank', stage / 'project', name, paired=True, engine=Path('../nova'))
        (stage / 'nova.cmd').write_text(LAUNCHER, encoding='utf8', newline='\r\n')
        (tools / 'AGENTS.md').rename(stage / 'AGENTS.md')
        (tools / 'ENGINE-GUIDE.md').unlink()  # instantiate copied the verified guide to project/
        (stage / '.gitignore').write_text('.nova/\n/nova/third_party/vendor/\n/nova/third_party/src/nrd/Shaders/NRDConfig.hlsli\n', encoding='utf8', newline='\n')
        (stage / '.gitattributes').write_text('* -text\n', encoding='utf8', newline='\n')
        verified = time.monotonic()
        log('Prepare independent working tree.')
        base = baseline(stage) if not preview else None
        if previous:
            info['migration'] = port(*previous, stage)
        if previous and info['migration']['conflicts'] and not preview:
            raise ValueError('conflicts, no files published: ' + ', '.join(info['migration']['conflicts']))
        info['auto_builds'] = built
        if preview:
            return {**info, 'preview':True, 'destination':str(target)}
        publish_into(stage, target)
    duration = dict(export_restore=round(exported-started, 2), verify=round(verified-exported, 2),
                    publish=round(time.monotonic()-verified, 2))
    return {**info, 'seconds': duration, 'baseline': base, 'project': str(target / 'project'), 'launcher': str(target / 'nova.cmd'),
            'guide': str(target / 'project/ENGINE-GUIDE.md'), 'discover': ['api'],
            'start': introduction(target), 'next': {'check':['check'], 'run':['run','headless=1','frames=1']}}


def main(args):
    try:
        options = {}
        if args.from_workspace or args.preview:
            options = dict(previous=args.from_workspace, preview=args.preview)
        if getattr(args, 'no_build', False):
            options['auto_build'] = False
        return summary("workspace", "ok", 0, **prepare(args.directory, args.name, **options))
    except MissingBuild as exc:
        return summary('workspace', 'error', exc.code, message=str(exc), **exc.details)
    except (ValueError, OSError, KeyError, zipfile.BadZipFile, subprocess.SubprocessError) as exc:
        return summary("workspace", "error", EXIT_ERROR, message=str(exc))
