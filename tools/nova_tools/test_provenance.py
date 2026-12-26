"""Independent source-export and stale-build counterexamples. No checkout build required."""
import hashlib
import json
import zipfile
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch

from . import cmd_build, provenance as p


class BuildProvenance(unittest.TestCase):
    def put(self, name, data=b'x'):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='nova origin ')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve() / 'source'
        for name in (*p.ROOT_FILES, 'engine/app/app.cpp', 'engine/core/a.h', 'engine/script/src/prelude.js',
                     'tools/flip/main.cpp', 'tools/mp4/main.cpp', 'tools/probe/main.cpp',
                     'third_party/nrd/CMakeLists.txt', 'third_party/nrd/Shaders/Shaders.cfg',
                     'third_party/sdl/src/lib.c', 'third_party/sdl/root.h', 'third_party/glue/extra.h'):
            self.put(name)
        self.put('third_party/bootstrap.json', b'{"sources":{"roots":{"sdl":["src"]}}}')
        self.put('VERSION', b'1.2.3\n')
        self.ffx = ['Kits/FidelityFX/api/include/ffx_api.h', 'Kits/FidelityFX/upscalers/include/ffx_upscale.h']
        manifest = {'downloads': [{'name': 'fidelityfx', 'files': [{'path': name} for name in self.ffx]}]}
        self.put('third_party/downloads.json', json.dumps(manifest).encode())
        for name in self.ffx:
            self.put(p.SDK + 'fidelityfx/' + name)
        self.put('third_party/jolt/Jolt/shape.gliffy')
        for folder in p.HEADERS:
            self.put(p.SDK + folder + '/sdk.h')
        for name in p.LIBS:
            self.put(p.SDK + name)
        self.put(p.SDK + 'slang/bin/' + p.SLANG + '/module.slang-module')
        for config in ('dev', 'shipping'):
            for name, source in p._copies(self.root, config).items():
                self.put(source, name.encode())
                self.put(f'build/{config}/bin/' + name, name.encode())
        self.put('build/shipping/bin/nova.pdb')
        self.git = dict(git_head='a' * 40, git_dirty=True, git_status={'staged': 1, 'unstaged': 0, 'untracked': 0})
        self.counter = 0
        self.run_build()

    def run_build(self, config='dev', target=None, linked=p.TARGETS, during=None, expected=0):
        directory = self.root / 'build' / config
        self.counter += 1

        def cmake(step, **kwargs):
            self.assertEqual(kwargs['cwd'], self.root)
            if step[1] == '--preset':
                self.put(directory / 'CMakeCache.txt', (f'CMAKE_HOME_DIRECTORY:INTERNAL={self.root}\n'
                         f'CMAKE_CACHEFILE_DIR:INTERNAL={directory}\n').encode())
                self.put('third_party/nrd/Shaders/NRDConfig.hlsli', str(self.counter).encode())
                return 0, '-- Build files have been written to: ' + str(directory)
            if during:
                during()
            with (directory / '.ninja_log').open('ab') as log:
                for name in linked:
                    log.write(f'1\t2\t{self.counter}\tbin/{name}.exe\tabc\n'.encode())
                    self.put(directory / 'bin' / (name + '.exe'), str(self.counter).encode())
            return 0, ''

        with patch.object(cmd_build, 'msvc_env', return_value={}), patch.object(cmd_build, 'run', side_effect=cmake), \
                patch.object(p, '_git', return_value=self.git), patch.object(p, '_toolchain', return_value={'platform': 'Windows-x64'}):
            code, details = cmd_build.build(config, target, root=self.root, quiet=True)
        self.assertEqual(code, expected, details)
        return details

    def inspect(self, ok=True, config='dev'):
        with patch.object(p.subprocess, 'check_output', side_effect=AssertionError('inspection ran Git')):
            result = p.inspect_build(self.root, config)
        json.dumps(result)
        self.assertEqual(result['ok'], ok, result)
        return result

    def test_relocated_export_and_fast_paths(self):
        original = self.inspect()
        self.assertTrue(original['git_dirty'])
        self.assertEqual(original['git_head'], self.git['git_head'])
        self.assertNotIn('nova.pdb', original['artifacts'])
        self.root = self.root.rename(self.root.with_name('relocated'))
        for name in ('lib/nova/index.ts', 'lib/shaders/example.slang', 'engine/app/extra.slang',
                     'third_party/sdl/examples/new.cpp', 'third_party/nrd/Shaders/NRDConfig.hlsli',
                     'third_party/sdl/CMakeFiles/probe.cpp', 'build/dev/CMakeFiles/temp.cpp'):
            self.put(name)
        self.assertEqual(self.inspect(), original)
        for name in ('third_party/sdl/root.h', 'third_party/glue/extra.h', 'third_party/sdl/src/lib.c',
                     'engine/script/src/prelude.js', 'CMakePresets.json', 'VERSION'):
            path = self.root / name
            data = path.read_bytes()
            path.write_bytes(b'y')
            self.assertIn(name, self.inspect(False)['changed_inputs'])
            path.write_bytes(data)

    def test_fidelityfx_manifest_and_jolt_inputs(self):
        before = self.inspect()
        prefix = p.SDK + 'fidelityfx/'
        for extra in ('ffx_api.hpp', 'dx12/ffx_api_dx12.hpp', 'unused.h'):
            self.put(prefix + 'Kits/FidelityFX/api/include/' + extra)
        self.assertEqual(before, self.inspect())
        for name in [prefix + path for path in self.ffx] + ['third_party/jolt/Jolt/shape.gliffy']:
            self.put(name, b'y')
            self.assertEqual(self.inspect(False)['changed_inputs'], [name])
            self.put(name)
        (self.root / (prefix + self.ffx[1])).unlink()
        self.assertIn('ffx_upscale.h', str(self.inspect(False)['errors']))

    def test_bootstrap_has_no_release_self_reference(self):
        path = self.root / 'third_party/bootstrap.json'
        old = self.inspect()['input_sha256']
        data = json.loads(path.read_text())
        data.update({'windows-x64': {'build': old}, 'python': {'version': '3.13'}})
        path.write_text(json.dumps(data, indent=4, sort_keys=True))
        self.assertEqual(self.inspect()['input_sha256'], old)
        data['kit'] = {'sha256': 'a' * 64}
        path.write_text(json.dumps(data))
        self.assertIn('third_party/bootstrap.json', self.inspect(False)['changed_inputs'])

    def test_missing_nrd_is_disclosed_and_partial_nrd_fails(self):
        nrd = self.root / 'third_party/nrd'
        held = nrd.rename(self.root / 'held')
        self.assertTrue(self.inspect(False)['rebuild_blockers'])
        nrd.mkdir()
        info = self.inspect(False)
        self.assertFalse(info['complete'])
        self.assertEqual(len(info['missing_inputs']), 2)
        with self.assertRaisesRegex(ValueError, 'NRD'):
            p.prepare_directory(self.root, 'dev')
        self.put('engine/app/app.cpp', b'y')
        self.inspect(False)
        self.put('engine/app/app.cpp')
        shutil.copyfile(held / 'CMakeLists.txt', nrd / 'CMakeLists.txt')
        self.assertIn('third_party/nrd/Shaders/Shaders.cfg', self.inspect(False)['changed_inputs'])

    def test_missing_tampered_and_wrong_configuration(self):
        self.run_build('shipping')
        self.assertIn('nova.pdb', self.inspect(config='shipping')['artifacts'])
        for name in ('nova.exe', 'nova_flip.exe', 'nova.pdb', 'D3D12/D3D12Core.dll', 'v8.dll',
                     p.SLANG + '/module.slang-module'):
            path = self.root / 'build/shipping/bin' / name
            data, stamp = path.read_bytes(), path.stat().st_mtime_ns
            path.write_bytes(b'z' * len(data))
            os.utime(path, ns=(stamp, stamp))
            self.assertIn(name, str(self.inspect(False, 'shipping')['errors']))
            path.unlink()
            self.inspect(False, 'shipping')
            path.write_bytes(data)
        receipt = self.root / 'build/dev' / p.ORIGIN
        receipt.write_bytes((self.root / 'build/shipping' / p.ORIGIN).read_bytes())
        self.inspect(False)
        receipt.write_text('{}')
        self.inspect(False)
        receipt.unlink()
        self.inspect(False)

    def test_library_and_no_op_cannot_certify_old_runtime(self):
        previous = self.inspect()
        self.git = dict(self.git, git_head='b' * 40, git_dirty=False)
        self.run_build(linked=[])
        self.assertEqual(self.inspect(), previous)
        self.put('engine/app/app.cpp', b'y')
        self.run_build(target='nova_app_lib', linked=[])
        stale = self.inspect(False)
        self.assertEqual(stale['modules'], ['app'])
        self.assertEqual(stale['rebuild_args'], ['build', '--config', 'dev', '--target', 'nova'])
        self.run_build(target='nova', linked=[])
        self.inspect(False)
        self.run_build(linked=[], expected=1)
        self.inspect(False)
        self.run_build(target='nova', linked=['nova'])
        self.assertEqual(self.inspect()['git_head'], self.git['git_head'])
        links = json.loads((self.root / 'build/dev' / p.ORIGIN).read_text())['links']
        self.assertEqual(links['nova_mp4']['git_head'], previous['git_head'])
        self.put('engine/core/a.h', b'z')
        self.run_build(target='nova', linked=['nova'])
        self.assertIn('nova_mp4', self.inspect(False)['targets'])

    def test_race_and_unlinked_exe(self):
        self.run_build(during=lambda: self.put('engine/app/app.cpp', b'y'), expected=1)
        self.inspect(False)
        self.run_build(linked=['nova'], expected=1)
        self.inspect(False)

    def test_git_state_and_bundled_tool(self):
        head = b'b' * 40
        with patch.object(p.subprocess, 'check_output', side_effect=[head, b'M  a\0 M b\0?? c\0']):
            state = p._git(self.root)
        self.assertEqual(state['git_head'], head.decode())
        self.assertTrue(state['git_dirty'])
        self.assertEqual(state['git_status'], dict(staged=1, unstaged=1, untracked=1))
        with patch.object(p.subprocess, 'check_output', side_effect=FileNotFoundError):
            self.assertIsNone(p._git(self.root)['git_head'])
        ninja = self.put(p.SDK + 'kit/bin/ninja.exe')
        toolchain = dict(bundled=['MAKE_PROGRAM'], tools={'MAKE_PROGRAM': {'sha256': p.file_digest(ninja)}})
        p._check_kit(self.root, toolchain)
        ninja.write_bytes(b'y')
        with self.assertRaisesRegex(ValueError, 'ninja.exe'):
            p._check_kit(self.root, toolchain)

    def test_preset_short_name_preserves_only_resolved_bundled_cache(self):
        directory = self.root / 'build/dev'
        with (directory / 'CMakeCache.txt').open('a', encoding='utf8') as cache:
            cache.write('CMAKE_CXX_COMPILER:UNINITIALIZED=cl\n')
            for key, value in zip(('MAJOR', 'MINOR', 'PATCH'), '445'):
                cache.write(f'CMAKE_CACHE_{key}_VERSION:INTERNAL={value}\n')
        path = directory / 'CMakeFiles/4.4.5/CMakeCXXCompiler.cmake'
        bundled = self.root / p.SDK / 'msvc/bin/cl.exe'
        self.put(path, f'set(CMAKE_CXX_COMPILER "{bundled}")\n'.encode())
        self.assertIsNone(p.prepare_directory(self.root, 'dev'))
        self.put(path, b'set(CMAKE_CXX_COMPILER "C:/host/cl.exe")\n')
        self.assertTrue(p.prepare_directory(self.root, 'dev'))

    def test_old_cache_is_retained_and_user_files_stay_put(self):
        self.root = self.root.rename(self.root.with_name('new'))
        user = self.put('build/dev/user.txt')
        self.put('build/dev/CMakeFiles/keep.txt')
        backup = Path(p.prepare_directory(self.root, 'dev'))
        self.assertTrue((backup / 'CMakeCache.txt').exists())
        self.assertTrue((backup / 'CMakeFiles/keep.txt').exists())
        self.assertFalse((self.root / 'build/dev/CMakeCache.txt').exists())
        self.assertEqual(user.read_bytes(), b'x')
        self.inspect()

    def test_offline_sources_and_split_archive_are_verified_before_use(self):
        from .cmd_fetch import _unpack, verify_sources
        third = self.root / 'third_party'
        archive = self.put('third_party/vendor/sources.zip')
        with zipfile.ZipFile(archive, 'w') as bundle:
            bundle.writestr('nrd/CMakeLists.txt', b'x')
            bundle.writestr('nrd/Shaders/Shaders.cfg', b'x')
        raw = archive.read_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        locks = {'sources': {'sha256': digest, 'pins': {'nrd': 'id'}}}
        verify_sources(third, locks)
        extra = self.put('third_party/nrd/local.h')
        with self.assertRaisesRegex(ValueError, 'unarchived'):
            verify_sources(third, locks)
        self.assertTrue(extra.exists())
        self.put('third_party/nrd/CMakeLists.txt', b'local')
        with self.assertRaisesRegex(ValueError, 'differs'):
            verify_sources(third, locks)
        self.put('third_party/vendor/sdk.zip.part000', raw[:32])
        last = self.put('third_party/vendor/sdk.zip.part001', raw[32:] + b'x')
        dest = third / '_downloads/sdk'
        with self.assertRaisesRegex(ValueError, 'SHA256'):
            _unpack(third, 'sdk', digest, dest)
        self.assertFalse(dest.exists())
        last.write_bytes(raw[32:])
        _unpack(third, 'sdk', digest, dest)
        self.assertEqual((dest / 'nrd/Shaders/Shaders.cfg').read_bytes(), b'x')

    def test_seal_rejects_mixed_origins_and_excludes_local_files(self):
        from .cmd_fetch import seal, restore_release
        self.put('third_party/vendor/.keep')
        self.put('third_party/nrd/LICENSE.txt', b'notice')
        self.put('build/dev/bin/private.exe')
        with patch.object(p, '_git', side_effect=lambda root: self.git), patch('nova_tools.cmd_fetch.verify_sources'):
            with self.assertRaisesRegex(ValueError, 'clean committed'):
                seal(self.root)
            self.git = dict(git_head='b' * 40, git_dirty=False, git_status={})
            self.run_build('shipping')
            with self.assertRaisesRegex(ValueError, 'all targets'):
                seal(self.root)
            self.run_build('dev')
            self.assertEqual(seal(self.root)['commit'], self.git['git_head'])
        (self.root / 'build').rename(self.root / 'prior')
        restore_release(self.root, json.loads((self.root / 'third_party/bootstrap.json').read_bytes()))
        self.assertFalse((self.root / 'build/dev/bin/private.exe').exists())
        self.inspect()
        self.inspect(config='shipping')
