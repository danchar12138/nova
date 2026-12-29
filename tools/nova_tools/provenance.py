"""Local, unsigned evidence for the native runtime. Inspection needs neither Git nor CMake."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile

from .common import ALL_CONFIGS
from .project_inputs import file_digest
from .version import source_version

ORIGIN = 'nova-origin.json'
TARGETS = ('nova', 'nova_flip', 'nova_mp4', 'nova_gpu_probe')
TOOLS = dict(zip(('flip', 'mp4', 'probe'), TARGETS[1:]))
ROOT_FILES = ('VERSION', 'CMakeLists.txt', 'CMakePresets.json', 'native/modules.json',
              'tools/bindgen/bindgen.py', 'third_party/CMakeLists.txt',
              'third_party/components.json', 'third_party/downloads.json')
# Include new translation units, include files, generator templates and NRD's embedded shaders.
# Project TS/Slang, test cases, archives, CMake scratch files and generated NRDConfig are outside the runtime.
NATIVE = ('.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx', '.inl', '.ipp', '.inc', '.tpp',
          '.def', '.rc', '.manifest', '.cmake', '.in', '.hlsl', '.hlsli', '.cfg', '.asm', '.ixx', '.natvis', '.gliffy')
SDK = 'build/dependencies/'
HEADERS = ('agility/build/native/include', 'directstorage/native/include', 'dxc/inc', 'v8/include',
           'slang/include', 'streamline/include')
LIBS = ('v8/lib/Release/v8.dll.lib', 'v8/lib/Release/v8_libbase.dll.lib',
        'v8/lib/Release/v8_libplatform.dll.lib', 'slang/lib/slang.lib', 'dxc/bin/x64/dxc.exe')
SLANG = 'slang-standard-module-2026.23.1'
# Match the post-build copies in third_party and native/app. Never export arbitrary bin/ contents.
COPIES = {
    'crt': 'msvcp140.dll msvcp140_atomic_wait.dll vcruntime140.dll vcruntime140_1.dll',
    'v8-redist/lib/Release': 'v8.dll v8_libbase.dll v8_libplatform.dll icuuc.dll third_party_icu_icui18n.dll '
                             'third_party_abseil-cpp_absl.dll third_party_zlib.dll icudtl.dat',
    'slang/bin': 'slang-compiler.dll slang-rt.dll slang.dll slang-glsl-module.dll slang-glslang.dll',
    'dxc/bin/x64': 'dxcompiler.dll dxil.dll',
    'directstorage/native/bin/x64': 'dstorage.dll dstoragecore.dll',
    'fidelityfx/bin': 'amd_fidelityfx_loader_dx12.dll amd_fidelityfx_upscaler_dx12.dll',
}
STREAMLINE = ('sl.common.dll sl.dlss.dll sl.dlss_d.dll sl.dlss_g.dll sl.interposer.dll sl.pcl.dll '
              'sl.reflex.dll nvngx_dlss.license.txt reflex.license.txt')


def _walk(root, prefix, roots=None):
    if prefix == 'third_party' and roots is None:
        bootstrap = root / 'third_party/bootstrap.json'
        sources = json.loads(bootstrap.read_text(encoding='utf-8'))['sources'] if bootstrap.exists() else {}
        roots = sources.get('roots', {}) if isinstance(sources, dict) else None
        if not isinstance(roots, dict) or any(not isinstance(dirs, list) for dirs in roots.values()):
            raise ValueError('invalid third_party/bootstrap.json sources.roots')
    selected = roots.get(prefix.split('/')[2]) if roots and prefix.startswith('third_party/src/') and prefix.count('/') == 2 else None
    with os.scandir(root / prefix) as entries:
        for entry in entries:
            if entry.name in ('.git', '__pycache__', '.nova', 'CMakeFiles', 'node_modules'):
                continue
            if selected is not None and entry.is_dir() and entry.name not in selected:
                continue
            name = prefix + '/' + entry.name
            if name in ('third_party/vendor', 'third_party/models/potion',
                        'third_party/src/nrd/Shaders/NRDConfig.hlsli'):
                continue
            attributes = getattr(entry.stat(follow_symlinks=False), 'st_file_attributes', 0)
            if entry.is_symlink() or attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                raise ValueError('linked native input: ' + name)
            if entry.is_dir():
                yield from _walk(root, name, roots)
            elif entry.is_file():
                yield name


def _copies(root, config):
    groups = dict(COPIES)
    groups['streamline/bin/' + ('production' if config == 'shipping' else 'development')] = STREAMLINE
    pairs = {name: SDK + folder + '/' + name for folder, names in groups.items() for name in names.split()}
    # Development also uses the production NGX DLLs, replacing the watermarked copies.
    for name in ('nvngx_dlss.dll', 'nvngx_dlssg.dll', 'nvngx_dlssd.dll'):
        pairs[name] = SDK + 'streamline/bin/production/' + name
    for name in ['D3D12Core.dll'] + ([] if config == 'shipping' else ['d3d12SDKLayers.dll']):
        pairs['D3D12/' + name] = SDK + 'agility/build/native/bin/x64/' + name
    for path in _walk(root, SDK + 'slang/bin/' + SLANG):
        if path.endswith(('.slang', '.slang-module')):
            pairs[path.removeprefix(SDK + 'slang/bin/')] = path
    if not any(name.endswith('.slang-module') for name in pairs):
        raise ValueError('missing Slang standard modules: ' + SLANG)
    return pairs


def _text_digest(path):
    # Normalize text inputs across Git checkouts.
    with open(path, 'rb') as stream:
        return hashlib.sha256(stream.read().replace(b'\r\n', b'\n')).hexdigest()


def _inputs(root, copies, *, source_only=False):
    files = set(ROOT_FILES)
    for prefix in ('native', 'tools/native/flip', 'tools/native/mp4', 'tools/native/probe', 'third_party'):
        for path in _walk(root, prefix):
            if path.lower().endswith(NATIVE) or path.endswith(('/CMakeLists.txt', '/configure.raw', '/REVISION.txt')):
                files.add(path)
    binary = {'native/app/nova.ico'} if (root / 'native/app/nova.ico').is_file() else set()
    if not source_only:
        for folder in HEADERS:
            files.update(name for name in _walk(root, SDK + folder) if name.lower().endswith(NATIVE))
        # FidelityFX is fetched file by file. Local SDK extras are absent in a clean export.
        downloads = json.loads((root / 'third_party/downloads.json').read_text(encoding='utf-8'))
        sdk = [entry for entry in downloads['downloads'] if entry['name'] == 'fidelityfx']
        if len(sdk) != 1:
            raise ValueError('expected one fidelityfx entry in third_party/downloads.json')
        for item in sdk[0]['files']:
            name = item['path']
            if name.endswith('.h'):
                if not name.startswith('Kits/FidelityFX/') or '..' in Path(name).parts or '\\' in name:
                    raise ValueError('invalid FidelityFX header path: ' + name)
                files.add(SDK + 'fidelityfx/' + name)
        binary |= set(copies.values()) | {SDK + path for path in LIBS}
        if (root / SDK / 'kit').exists():
            binary.add(SDK + 'kit/bin/cmcldeps.exe')
    with ThreadPoolExecutor(max_workers=4) as pool:
        jobs = {name: pool.submit(file_digest, root / name) for name in binary}
        prefix = str(root) + os.sep
        hashes = {name: _text_digest(prefix + name) for name in sorted(files)}
        hashes.update({name: job.result() for name, job in jobs.items()})
    bootstrap = root / 'third_party/bootstrap.json'
    if bootstrap.exists():
        # Deployment metadata can reference this very build. Only hash native source and kit locks.
        locks = json.loads(bootstrap.read_text(encoding='utf-8'))
        hashes['third_party/bootstrap.json'] = _digest({key: locks[key] for key in ('sources', 'kit', 'msvc', 'crt') if key in locks})
    return hashes


def _outputs(directory, config, copies):
    names = [target + '.exe' for target in TARGETS] + list(copies)
    if config == 'shipping':
        names.append('nova.pdb')
    if config == 'asan':
        names.append('clang_rt.asan_dynamic-x86_64.dll')
    with ThreadPoolExecutor(max_workers=4) as pool:
        return dict(zip(names, pool.map(file_digest, (directory / 'bin' / name for name in names))))


def _digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def _changed(old, new):
    return sorted(name for name in old.keys() | new.keys() if old.get(name) != new.get(name))


def _affected(changes):
    modules, targets = set(), set()
    for name in changes:
        parts = name.split('/')
        module = parts[2] if parts[:2] == ['tools', 'native'] and len(parts) > 3 else parts[1] if len(parts) > 2 else name
        modules.add(module)
        # VERSION feeds nova_core/src/version.cpp and the app resource. The standalone
        # GPU probe links neither. SDK refresh still requires every target at the current commit.
        if name == 'VERSION' or (parts[0] == 'native' and module == 'core'):
            targets.update(TARGETS[:3])
        elif parts[0] == 'native' and len(parts) > 2:
            targets.add('nova')
        elif parts[0] == 'tools' and module in TOOLS:
            targets.add(TOOLS[module])
        else:
            targets.update(TARGETS)
    return sorted(modules), [t for t in TARGETS if t in targets]


def _input_id(record):
    return _digest({key: record[key] for key in ('schema', 'version', 'config', 'toolchain', 'inputs')})


def _read(directory, config):
    record = json.loads((directory / ORIGIN).read_text(encoding='utf-8'))
    if not isinstance(record, dict) or record.get('schema') != 1 or record.get('config') != config:
        raise ValueError('invalid nova-origin.json schema or build configuration')
    if record.get('origin_sha256') != _digest({k: v for k, v in record.items() if k != 'origin_sha256'}):
        raise ValueError('nova-origin.json checksum mismatch')
    if record['input_sha256'] != _input_id(record) or not isinstance(record['inputs'], dict):
        raise ValueError('invalid native input digest')
    if (not isinstance(record['links'], dict) or set(record['links']) != set(TARGETS) or
            not isinstance(record['artifacts'], dict) or record['toolchain']['platform'] != 'Windows-x64'):
        raise ValueError('invalid artifacts or target platform')
    return record


_INVALID = (OSError, ValueError, TypeError, KeyError, RecursionError)


def runtime_dir(root, config):
    # Only a successful explicit local link overrides the distributed runtime.
    root = Path(root)
    local = root / 'build/native' / config
    if (local / ORIGIN).is_file() or not (root / 'SDK.json').is_file():
        return local
    return root / 'runtime' / config


def inspect_build(root, config):
    """Check local evidence against a complete source export. No Git, build tree cache or installed SDK needed."""
    root = Path(root).resolve()
    errors = []
    result = dict(ok=False, config=config, errors=errors, rebuild_args=['build', '--config', config],
                  complete=False, missing_inputs=[], rebuild_blockers=[],
                  changed_inputs=[], modules=[], targets=list(TARGETS), git_head=None, git_dirty=None,
                  input_sha256=None, exe_sha256=None, artifacts={}, trust='local-unsigned')
    try:
        if config not in ALL_CONFIGS:
            raise ValueError('unknown build configuration')
        directory = runtime_dir(root, config)
        distributed = directory.parent.name == 'runtime'
        result['executable'] = (directory / 'bin/nova.exe').relative_to(root).as_posix()
        result['runtime'] = 'sdk' if distributed else 'local'
        if distributed:
            result['recovery'] = 'Restore the matching game SDK or rebuild using the engine Git checkout.'
        record = _read(directory, config)
        if distributed:
            sdk = json.loads((root / 'SDK.json').read_bytes())
            result['source_commit'] = sdk['commit']
            if sdk['builds'][config]['origin_sha256'] != record['origin_sha256']:
                raise ValueError('base differs from SDK.json: ' + config)
        result.update(version=record['version'], git_head=record['git_head'], git_dirty=record['git_dirty'],
                      input_sha256=record['input_sha256'], exe_sha256=record['artifacts']['nova.exe'],
                      git_status=record['git_status'], links=record['links'],
                      origin_sha256=record['origin_sha256'], toolchain=record['toolchain'])
        expected = record['inputs']
        if distributed:
            # Validate every editable source and every shipped binary. No compiler installation is required.
            expected = {k:v for k,v in expected.items() if not k.startswith(SDK)}
            copies = {k:None for k in record['artifacts'] if not k.endswith(('.exe', '.pdb'))}
            if any(Path(k).is_absolute() or '..' in Path(k).parts for k in copies):
                raise ValueError('invalid artifact path')
        else:
            _check_kit(root, record['toolchain'])
            copies = _copies(root, config)
        with ThreadPoolExecutor(max_workers=1) as pool:
            outputs = pool.submit(_outputs, directory, config, copies)
            inputs = _inputs(root, copies, source_only=distributed)
        result['missing_inputs'] = sorted(expected.keys() - inputs.keys())
        if result['missing_inputs']:
            result['rebuild_blockers'].append('missing native inputs: ' + ', '.join(result['missing_inputs'][:8]))
        changes = _changed(expected, inputs)
        modules, targets = _affected(changes)
        result.update(changed_inputs=changes, modules=modules)
        if changes:
            errors.append('native inputs changed: ' + ', '.join(changes[:8]))
        if record['version'] != source_version(root):
            errors.append('engine VERSION differs from build')
        artifacts = outputs.result()
        mismatches = _changed(record['artifacts'], artifacts)
        if mismatches:
            errors.append('artifact SHA-256 mismatch: ' + ', '.join(mismatches[:8]))
        else:
            result.update(artifacts=artifacts, targets=targets)
            if len(targets) == 1:
                result['rebuild_args'].extend(['--target', targets[0]])
    except _INVALID as exc:
        errors.append(str(exc))
    result['ok'] = not errors
    result['complete'] = not errors and not result['missing_inputs']
    return result


def _git(root):
    """Snapshot repository-wide staged, unstaged and untracked state before the build."""
    def git(*args):
        return subprocess.check_output(['git', '--no-optional-locks', *args], cwd=root,
                                       stderr=subprocess.DEVNULL, timeout=30)

    head = None
    try:
        head = git('rev-parse', '--verify', 'HEAD').decode('ascii').strip()
        rows = git('status', '--porcelain=v1', '-z', '--untracked-files=normal')
        entries = iter(rows.split(b'\0'))
        statuses = []
        for entry in entries:
            if entry:
                statuses.append(entry[:2].decode('ascii'))
                if entry[:1] in (b'R', b'C'):
                    next(entries, None)
        return dict(git_head=head, git_dirty=bool(statuses), git_status=dict(
            staged=sum(s[0] not in ' ?' for s in statuses), unstaged=sum(s[1] not in ' ?' for s in statuses),
            untracked=sum(s == '??' for s in statuses)))
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return dict(git_head=head, git_dirty=None, git_status=None)


def _cache(directory):
    file = directory / 'CMakeCache.txt'
    if not file.is_file():
        return {}
    return dict(re.findall(r'^([A-Za-z0-9_]+):\w+=(.*)$', file.read_text(encoding='utf-8'), re.M))


def prepare_directory(root, config):
    """Never let a moved Ninja tree address the original checkout, including during clean."""
    if config not in ALL_CONFIGS:
        raise ValueError('unknown build configuration')
    directory = root / 'build/native' / config
    if directory.resolve() != directory or (directory / 'bin').resolve() != directory / 'bin':
        raise ValueError('linked build directory: ' + str(directory))
    if not (root / 'third_party/src/nrd/CMakeLists.txt').is_file():
        raise ValueError('missing NRD source, restore third_party/src/nrd from Git')
    cache = _cache(directory)
    # Reapplying the preset can leave "cl" in the cache. The compiler file records the resolved path.
    compiler = cache.get('CMAKE_CXX_COMPILER')
    if compiler and not Path(compiler).is_absolute():
        version = '.'.join(cache.get('CMAKE_CACHE_' + key + '_VERSION', '') for key in ('MAJOR', 'MINOR', 'PATCH'))
        info = directory / 'CMakeFiles' / version / 'CMakeCXXCompiler.cmake'
        if info.is_file():
            match = re.search(r'^set\(CMAKE_CXX_COMPILER "([^"]+)"\)', info.read_text(encoding='utf8'), re.M)
            if match:
                compiler = match[1]
    if (cache and (not compiler or Path(compiler).resolve().is_relative_to(root / SDK / 'msvc')) and
            Path(cache.get('CMAKE_HOME_DIRECTORY', '')) == root and
            Path(cache.get('CMAKE_CACHEFILE_DIR', '')) == directory):
        return None
    state = [directory / name for name in ('CMakeCache.txt', 'CMakeFiles', 'build.ninja', '.ninja_log', '.ninja_deps')]
    if not any(path.exists() for path in state):
        return None
    backup = Path(tempfile.mkdtemp(prefix=config + '-moved-', dir=directory.parent))
    for path in state:
        if path.exists():
            path.rename(backup / path.name)
    return str(backup)


KIT = {'COMMAND': 'cmake.exe', 'MAKE_PROGRAM': 'ninja.exe'}


def _check_kit(root, toolchain):
    for key in toolchain.get('bundled', []):
        path = root / SDK / 'kit/bin' / KIT[key]
        if file_digest(path) != toolchain['tools'][key]['sha256']:
            raise ValueError('bundled build tool SHA-256 mismatch: ' + path.name)


def _toolchain(directory, config, env):
    cache = _cache(directory)
    version = '.'.join(cache['CMAKE_CACHE_' + key + '_VERSION'] for key in ('MAJOR', 'MINOR', 'PATCH'))
    info = directory / 'CMakeFiles' / version / 'CMakeCXXCompiler.cmake'
    compiler = dict(re.findall(r'^set\(CMAKE_CXX_(\w+) "(.*?)"\)', info.read_text(encoding='utf-8'), re.M))
    if (cache['CMAKE_BUILD_TYPE'].lower() != config or cache['CMAKE_GENERATOR'] != 'Ninja' or
            compiler['COMPILER_ID'] != 'MSVC' or compiler['PLATFORM_ID'] != 'Windows' or
            compiler['COMPILER_ARCHITECTURE_ID'] != 'x64'):
        raise ValueError('unexpected native configuration, generator or target platform')
    tools = {key: cache['CMAKE_' + key] for key in ('COMMAND', 'MAKE_PROGRAM', 'LINKER', 'AR', 'RC_COMPILER', 'MT')}
    tools['CXX_COMPILER'] = compiler['COMPILER']
    kit = directory.parents[2] / SDK / 'kit/bin'
    bundled = [key for key, exe in KIT.items() if Path(tools[key]).resolve() == kit / exe]
    if len(bundled) != len(KIT) or any(not Path(exe).resolve().is_relative_to(directory.parents[2] / SDK / 'msvc')
                                      for key, exe in tools.items() if key not in KIT):
        raise ValueError('native build selected tools outside the bundled kit')
    flags = {key: val for key, val in cache.items() if re.fullmatch(r'CMAKE_\w+_FLAGS(?:_' + config.upper() + ')?', key)}
    options = {key.upper(): val for key, val in env.items() if key.upper() in ('CL', '_CL_', 'LINK', '_LINK_')}
    return dict(platform='Windows-x64', generator='Ninja', cmake=version, msvc=compiler['COMPILER_VERSION'],
                bundled=bundled, flags_sha256=_digest([flags, options]),
                tools={key: dict(name=Path(path).name, sha256=file_digest(path)) for key, path in tools.items()})


def _links(directory):
    log = directory / '.ninja_log'
    stamps = {}
    if log.is_file():
        for row in log.read_bytes().splitlines():
            fields = row.split(b'\t')
            if len(fields) == 5 and fields[3].endswith(b'.exe'):
                target = fields[3].replace(b'\\', b'/').removeprefix(b'bin/').decode('utf-8').removesuffix('.exe')
                if target in TARGETS:
                    stamps[target] = fields[2]
    return stamps


def _save(directory, record):
    record['input_sha256'] = _input_id(record)
    record['origin_sha256'] = _digest(record)
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as stream:
        temporary = Path(stream.name)
    try:
        temporary.write_text(json.dumps(record, sort_keys=True, indent=2) + '\n', encoding='utf-8', newline='\n')
        temporary.replace(directory / ORIGIN)
    finally:
        temporary.unlink(missing_ok=True)


class BuildOrigin:
    """Only certify links observed during this build, including a verified LNK1168 continuation."""

    def __init__(self, root, config, target, refresh_stale=False):
        self.root, self.config = root, config
        self.refresh_stale = refresh_stale
        self.directory = root / 'build/native' / config
        self.full = target in (None, 'all')
        self.target = target
        self.pending = self.directory / 'nova-pending-link.json'
        self.resumed = False
        self.before = _links(self.directory)
        self.git = _git(root)
        self.copies = _copies(root, config)
        self.inputs = _inputs(root, self.copies)
        try:
            self.old = _read(self.directory, config)
        except _INVALID:
            self.old = None
        changes = _changed(self.old['inputs'], self.inputs) if self.old else []
        self.required = set(_affected(changes)[1]) if self.old else set(TARGETS)

    def _link_state(self, before):
        # Ninja can finish other links before a locked executable stops the build.
        # Bind their original stamps to the exact inputs and surviving outputs.
        names = [name + '.exe' for name in TARGETS]
        if self.config == 'shipping':
            names.append('nova.pdb')
        outputs = {name: file_digest(path) for name in names if (path := self.directory / 'bin' / name).is_file()}
        return _digest([str(self.directory), self.target, self.refresh_stale, self.git, self.toolchain, self.inputs,
                        self.old and self.old['origin_sha256'], before, file_digest(self.directory / '.ninja_log'), outputs])

    def save_link_retry(self):
        # Never publish an origin on failure. Target-only builds already skip cleaning.
        if not self.full:
            return False
        before = {key: stamp.hex() for key, stamp in self.before.items()}
        try:
            state = dict(before=before, signature=self._link_state(before))
            with self.pending.open('x', encoding='utf8') as stream:
                json.dump(state, stream)
        except OSError:
            return False
        return True

    def _resume_link(self):
        if not self.full or not self.pending.is_file():
            return False
        try:
            payload = self.pending.read_bytes()
            self.pending.unlink()
            state = json.loads(payload)
            before = state['before']
            if isinstance(before, dict) and state['signature'] == self._link_state(before):
                self.before = {key: bytes.fromhex(value) for key, value in before.items()}
                return True
        except _INVALID:
            pass
        return False

    def configure(self, env):
        self.toolchain = _toolchain(self.directory, self.config, env)
        if self.old and self.old['toolchain'] != self.toolchain:
            self.required = set(TARGETS)
        if self.refresh_stale and self.old and any(tag != self.git for tag in self.old['links'].values()):
            # A source move or commit can leave only one target freshly linked.
            # A release must never combine that target with stale binaries from
            # an older checkout, so refresh the complete native target set.
            self.required = set(TARGETS)
        self.resumed = self._resume_link()
        if self.resumed:
            return False
        if self.full and self.before:
            # A missing receipt, changed SDK or corrupt bin cannot be repaired by a no-op build.
            if self.required == set(TARGETS):
                return True
            try:
                if _outputs(self.directory, self.config, self.copies) != self.old['artifacts']:
                    return True
            except OSError:
                return True
        return False

    def finish(self):
        after = _links(self.directory)
        linked = {t for t, stamp in after.items() if stamp != self.before.get(t)}
        if not self.required <= linked:
            if not self.full:
                return {'status': 'partial', 'pending_targets': sorted(self.required - linked)}
            raise ValueError('missing fresh Ninja links for ' + ', '.join(sorted(self.required - linked)))
        _check_kit(self.root, self.toolchain)
        copies = _copies(self.root, self.config)
        if self.inputs != _inputs(self.root, copies):
            raise ValueError('native inputs changed during build; retry')
        outputs = _outputs(self.directory, self.config, copies)
        for name, src in copies.items():
            if outputs[name] != self.inputs[src]:
                raise ValueError('runtime copy differs from SDK: ' + name)
        origins = {} if not self.old else self.old['links'].copy()
        for target in TARGETS:
            if target in linked:
                origins[target] = self.git
            elif self.old['artifacts'][target + '.exe'] != outputs[target + '.exe']:
                raise ValueError('changed executable without Ninja link: ' + target)
        if 'nova' not in linked and outputs.get('nova.pdb') != self.old['artifacts'].get('nova.pdb'):
            raise ValueError('changed shipping symbols without Ninja link')
        if linked:
            record = dict(schema=1, trust='local-unsigned', config=self.config, version=source_version(self.root),
                          inputs=self.inputs, artifacts=outputs, toolchain=self.toolchain, links=origins, **origins['nova'])
            _save(self.directory, record)
        else:
            record = self.old
        return dict(status='recorded' if linked else 'unchanged', linked=sorted(linked),
                    git_head=record['git_head'], git_dirty=record['git_dirty'], input_sha256=record['input_sha256'],
                    exe_sha256=outputs['nova.exe'], trust=record['trust'])
