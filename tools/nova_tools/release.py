"""A release is an allow-listed source snapshot plus verified native and portable inputs."""
import json
import os
from pathlib import Path
import shutil
import stat
import tempfile
import zipfile

from .common import WORKSPACE_CONFIGS
from .cmd_fetch import GAME_TOOLS, verified_parts
from .project_inputs import file_digest
from .provenance import ORIGIN, _digest, _git, _read, inspect_build, runtime_dir
from .version import source_version

OMIT = {'README.md', 'AGENTS.md', 'DEVELOPMENT-ROADMAP.md', '.gitattributes', '.githooks/pre-commit'}
GAME_RULES = 'sdk/AGENTS.md'
PAYLOAD = ('runtime/', 'third_party/vendor/')


def checked(root, name):
    parts = name.split('/')
    if any(p in ('', '.', '..') or p.casefold() == '.git' or ':' in p or '\\' in p for p in parts):
        raise ValueError('invalid SDK path: ' + name)
    return root.joinpath(*parts)


def document(data):
    return (json.dumps(data, sort_keys=True, ensure_ascii=False, indent=2) + '\n').encode()


def read_sdk(root):
    data = json.loads((root / 'SDK.json').read_bytes())
    if (data['schema'] != 1 or data['platform'] != 'Windows-x64' or data['version'] != source_version(root)
            or data['snapshot'] != _digest({k: v for k, v in data.items() if k != 'snapshot'})):
        raise ValueError('SDK.json version, platform or checksum mismatch. Extract a clean SDK.')
    return data


def inputs(root, native):
    third = root / 'third_party'
    locks = json.loads((third / 'bootstrap.json').read_bytes())
    entries = {k: v['sha256'] for k, v in locks.items() if k != 'sources'}
    entries.update({v['name']: v['vendor_sha256'] for v in json.loads((third / 'downloads.json').read_bytes())['downloads']})
    for name, digest in sorted(entries.items()):
        if (name not in GAME_TOOLS) == native:
            yield from verified_parts(third, name, digest)


def clean_commit(root):
    state = _git(root)
    if not state['git_head'] or state['git_dirty'] is not False:
        raise ValueError('use a clean committed checkout or an extracted SDK')
    return state['git_head']


def snapshot(root, *, missing_build=None):
    from .cmd_workspace import check_runtime, git
    head = clean_commit(root)
    version = source_version(root)
    builds, files, shared = {}, {}, {}
    for config in WORKSPACE_CONFIGS:
        directory = runtime_dir(root, config)
        result = inspect_build(root, config)
        if not result['complete'] and missing_build and not (directory / ORIGIN).is_file():
            missing_build(config)
            result = inspect_build(root, config)
        if not result['complete'] or any(not tag['git_head'] or tag['git_dirty'] is not False for tag in result['links'].values()):
            reason = ', '.join(result['errors'] + result['rebuild_blockers']) or 'unverified link origin'
            raise ValueError(f'{config}: need clean, verified links ({reason}). Run nova build --config {config}')
        builds[config] = {k: result[k] for k in ('origin_sha256', 'links', 'input_sha256', 'exe_sha256', 'version')}
        files[f'runtime/{config}/{ORIGIN}'] = directory / ORIGIN
        # Store identical runtime DLLs once. Compiler archives, import libraries and headers stay in Git.
        for name, digest in result['artifacts'].items():
            if config == 'shipping' and shared.get(name) == digest:
                continue
            files[f'runtime/{config}/bin/{name}'] = directory / 'bin' / name
            if config == 'dev':
                shared[name] = digest
    contracts = check_runtime(root, version)
    for path in inputs(root, False):
        files[path.relative_to(root).as_posix()] = path
    for row in git(root, 'ls-tree', '-rz', head).split('\0'):
        if not row:
            continue
        spec, rel = row.split('\t', 1)
        if not spec.startswith(('100644 blob ', '100755 blob ')) or rel.startswith('runtime/') or rel == 'SDK.json':
            raise ValueError('unexpected source entry: ' + rel)
        if rel not in OMIT and not rel.startswith(('third_party/vendor/', '.github/')):
            files['AGENTS.md' if rel == GAME_RULES else rel] = checked(root, rel)
    if 'AGENTS.md' not in files:
        raise ValueError('missing tracked game instructions: ' + GAME_RULES)
    manifest = dict(schema=1, platform='Windows-x64', version=version, commit=head, builds=builds,
                    contracts=contracts, dependencies='third_party/components.json', locks='third_party/bootstrap.json',
                    files={name:file_digest(path) for name,path in files.items()})
    manifest['snapshot'] = _digest(manifest)
    if clean_commit(root) != head:
        raise ValueError('checkout changed during SDK creation')
    return manifest, files


def hydrate(root):
    # Reconstitute the second binary directory from the verified first copy.
    sdk = read_sdk(root)
    for config in WORKSPACE_CONFIGS:
        directory = root / 'runtime' / config
        if not (directory / ORIGIN).is_file():
            continue  # inspect_build reports this config; the other one may still work.
        record = _read(directory, config)
        if record['origin_sha256'] != sdk['builds'][config]['origin_sha256']:
            raise ValueError(f'{config}: wrong SDK origin, restore runtime/{config} from the matching SDK')
        if (directory / '.ready').is_file():
            continue
        pairs = {}
        for name, digest in record['artifacts'].items():
            if f'runtime/{config}/bin/{name}' in sdk['files']:
                continue
            source = f'runtime/dev/bin/{name}'
            if config != 'shipping' or sdk['files'].get(source) != digest:
                raise ValueError('missing runtime input: ' + name)
            pairs[name] = source
        pairs['NRD.license.txt'] = 'third_party/src/nrd/LICENSE.txt'
        for name, source in pairs.items():
            dest = directory / 'bin' / name
            if dest.exists():
                continue
            if dest.resolve() != dest:
                raise ValueError('linked SDK destination: ' + str(dest))
            dest.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as handle:
                tmp = Path(handle.name)
            try:
                shutil.copyfile(root / source, tmp)
                if file_digest(tmp) != record['artifacts'].get(name, sdk['files'].get(source)):
                    raise ValueError('runtime copy mismatch: ' + name)
                try:
                    tmp.rename(dest)
                except FileExistsError:
                    pass
            finally:
                tmp.unlink(missing_ok=True)
        (directory / '.ready').touch()


def check_local(path, trusted):
    # Check each directory once per traversal instead of resolving every prefix on Windows.
    if path in trusted:
        return
    if path.parent != path:
        check_local(path.parent, trusted)
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise ValueError('linked file in snapshot: ' + str(path))
    if stat.S_ISDIR(info.st_mode):
        trusted.add(path)


def copy_snapshot(root, output, repair=False, *, missing_build=None):
    if (root / 'SDK.json').is_file():
        manifest = read_sdk(root)
        files = {name:checked(root, name) for name in manifest['files']}
    else:
        manifest, files = snapshot(root, missing_build=missing_build)
    trusted = {root, output}
    for name, path in files.items():
        if repair and not name.startswith(PAYLOAD):
            continue
        dest = checked(output, name)
        check_local(path, trusted)
        if repair:
            check_local(dest, trusted)
        if dest.exists() and repair:
            if file_digest(dest) != manifest['files'][name]:
                raise ValueError('different local runtime file, move it aside before repair: ' + name)
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        with path.open('rb') as src, dest.open('xb') as target:
            shutil.copyfileobj(src, target)
        if file_digest(dest) != manifest['files'][name]:
            raise ValueError('SDK snapshot mismatch: ' + name)
    if not repair:
        (output / 'SDK.json').write_bytes(document(manifest))
    return manifest


def repair(root, workspace):
    from .cmd_fetch import restore
    runtime = workspace / 'nova'
    manifest = read_sdk(root)
    if (runtime.resolve() != runtime or read_sdk(runtime)['snapshot'] != manifest['snapshot'] or
            json.loads((workspace / 'workspace.json').read_bytes())['snapshot'] != manifest['snapshot']):
        raise ValueError('restore requires the original matching SDK and workspace')
    copy_snapshot(root, runtime, repair=True)
    for config in WORKSPACE_CONFIGS:
        (runtime / 'runtime' / config / '.ready').unlink(missing_ok=True)
    restore(runtime)
    return manifest['snapshot']


def write_zip(target, files, manifest=None):
    with zipfile.ZipFile(target, 'x', zipfile.ZIP_DEFLATED, compresslevel=3) as archive:
        for name, path in sorted(files.items()):
            archive.write(path, name, compress_type=zipfile.ZIP_STORED if '.zip' in name else zipfile.ZIP_DEFLATED)
        if manifest:
            archive.writestr('SDK.json', document(manifest))


def package_sdk(root):
    manifest, files = snapshot(root)
    dist = root / 'dist'
    dist.mkdir(exist_ok=True)
    prefix = 'Nova-' + manifest['version'] + '-Windows-x64-'
    with tempfile.TemporaryDirectory(dir=dist) as scratch:
        sdk = Path(scratch) / (prefix + 'SDK.zip')
        write_zip(sdk, files, manifest)
        sums = {sdk.name:file_digest(sdk)}
        receipt = Path(scratch) / 'SHA256SUMS'
        receipt.write_text(''.join(f'{h}  {name}\n' for name,h in sums.items()), encoding='ascii', newline='\n')
        if clean_commit(root) != manifest['commit']:
            raise ValueError('checkout changed while packaging')
        for path in (sdk, receipt):
            path.replace(dist / path.name)
    return dict(commit=manifest['commit'], snapshot=manifest['snapshot'], sha256=sums, directory=str(dist))


def export_workspace(root, target):
    if target.is_relative_to(root) or target.suffix.lower() != '.zip' or target.exists():
        raise ValueError('choose a new ZIP outside this workspace')
    files = {}
    sdk = read_sdk(root / 'nova')
    for name, digest in sdk['files'].items():
        if name.startswith(PAYLOAD) and file_digest(checked(root / 'nova', name)) != digest:
            raise ValueError('repair the original SDK payload before exporting: ' + name)
    for folder, dirs, names in os.walk(root):
        parent = Path(folder)
        rel = parent.relative_to(root).as_posix()
        if rel == 'nova':
            dirs[:] = [d for d in dirs if d not in ('dist', 'build')]
        if rel == 'nova/third_party' and 'build/dependencies' in dirs:
            dirs.remove('build/dependencies')
        for name in [*dirs, *names]:
            path = parent / name
            if path.is_symlink() or getattr(path.lstat(), 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                raise ValueError('linked workspace input: ' + str(path))
        for name in names:
            path = parent / name
            key = path.relative_to(root).as_posix()
            relpath = key.removeprefix('nova/')
            if key.startswith('nova/') and relpath.startswith(PAYLOAD) and relpath not in sdk['files']:
                continue
            files[key] = path
    for config in WORKSPACE_CONFIGS:
        runtime = root / 'nova'
        result = inspect_build(runtime, config)
        if not result['ok']:
            raise ValueError(f'{config}: {result["errors"]}')
        if result['runtime'] == 'local':
            directory = runtime_dir(runtime, config)
            for name in result['artifacts']:
                files[f'nova/build/native/{config}/bin/{name}'] = directory / 'bin' / name
            files[f'nova/build/native/{config}/{ORIGIN}'] = directory / ORIGIN
            files[f'nova/build/native/{config}/bin/NRD.license.txt'] = runtime / 'third_party/src/nrd/LICENSE.txt'
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        staged = Path(tmp) / target.name
        write_zip(staged, files)
        staged.rename(target)
    return dict(archive=str(target), files=len(files), sha256=file_digest(target), private=True)
