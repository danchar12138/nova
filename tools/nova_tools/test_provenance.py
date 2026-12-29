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
        for name in (*p.ROOT_FILES, 'native/app/app.cpp', 'native/core/a.h', 'engine/prelude.js',
                     'tools/native/flip/main.cpp', 'tools/native/mp4/main.cpp', 'tools/native/probe/main.cpp',
                     'third_party/src/nrd/CMakeLists.txt', 'third_party/src/nrd/Shaders/Shaders.cfg',
                     'third_party/src/sdl/src/lib.c', 'third_party/src/sdl/root.h', 'third_party/src/glue/extra.h'):
            self.put(name)
        self.put('third_party/bootstrap.json', b'{"sources":{"roots":{"sdl":["src"]}}}')
        self.put('VERSION', b'1.2.3\n')
        self.ffx = ['Kits/FidelityFX/api/include/ffx_api.h', 'Kits/FidelityFX/upscalers/include/ffx_upscale.h']
        manifest = {'downloads': [{'name': 'fidelityfx', 'files': [{'path': name} for name in self.ffx]}]}
        self.put('third_party/downloads.json', json.dumps(manifest).encode())
        for name in self.ffx:
            self.put(p.SDK + 'fidelityfx/' + name)
        self.put('third_party/src/jolt/Jolt/shape.gliffy')
        for folder in p.HEADERS:
            self.put(p.SDK + folder + '/sdk.h')
        for name in p.LIBS:
            self.put(p.SDK + name)
        self.put(p.SDK + 'slang/bin/' + p.SLANG + '/module.slang-module')
        for config in ('dev', 'shipping'):
            for name, source in p._copies(self.root, config).items():
                self.put(source, name.encode())
                self.put(f'build/native/{config}/bin/' + name, name.encode())
        self.put('build/native/shipping/bin/nova.pdb')
        self.git = dict(git_head='a' * 40, git_dirty=True, git_status={'staged': 1, 'unstaged': 0, 'untracked': 0})
        self.counter = 0
        self.run_build()

    def run_build(self, config='dev', target=None, linked=p.TARGETS, during=None, expected=0, failure=None):
        directory = self.root / 'build/native' / config
        self.counter += 1
        self.steps = []

        def cmake(step, **kwargs):
            self.assertEqual(kwargs['cwd'], self.root)
            if step[1] == '--preset':
                self.put(directory / 'CMakeCache.txt', (f'CMAKE_HOME_DIRECTORY:INTERNAL={self.root}\n'
                         f'CMAKE_CACHEFILE_DIR:INTERNAL={directory}\n').encode())
                self.put('third_party/src/nrd/Shaders/NRDConfig.hlsli', str(self.counter).encode())
                return 0, '-- Build files have been written to: ' + str(directory)
            self.steps.append(step)
            if during:
                during()
            with (directory / '.ninja_log').open('ab') as log:
                for name in linked:
                    log.write(f'1\t2\t{self.counter}\tbin/{name}.exe\tabc\n'.encode())
                    self.put(directory / 'bin' / (name + '.exe'), str(self.counter).encode())
            if failure and len(self.steps) == 1:
                return 1, failure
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
        for name in ('engine/prelude.js', 'engine/index.ts', 'shaders/example.slang', 'native/app/extra.slang',
                     'third_party/src/sdl/examples/new.cpp', 'third_party/src/nrd/Shaders/NRDConfig.hlsli',
                     'third_party/src/sdl/CMakeFiles/probe.cpp', 'build/native/dev/CMakeFiles/temp.cpp'):
            self.put(name)
        self.assertEqual(self.inspect(), original)
        for name in ('third_party/src/sdl/root.h', 'third_party/src/glue/extra.h', 'third_party/src/sdl/src/lib.c',
                     'CMakePresets.json', 'VERSION'):
            path = self.root / name
            data = path.read_bytes()
            path.write_bytes(b'y')
            self.assertIn(name, self.inspect(False)['changed_inputs'])
            path.write_bytes(data)

    def test_version_relinks_core_consumers_without_cleaning_or_relabeling_probe(self):
        previous = self.git['git_head']
        self.git['git_head'] = 'b' * 40
        self.put('VERSION', b'1.2.4\n')
        consumers = ['nova', 'nova_flip', 'nova_mp4']
        self.assertEqual(self.inspect(False)['targets'], consumers)
        self.run_build(linked=consumers)
        self.assertNotIn('--clean-first', self.steps[0])
        self.assertEqual(self.inspect()['git_head'], self.git['git_head'])
        links = json.loads((self.root / 'build/native/dev' / p.ORIGIN).read_text())['links']
        self.assertEqual(links['nova_gpu_probe']['git_head'], previous)
        self.put('VERSION', b'1.2.5\n')
        self.put('tools/native/probe/main.cpp', b'changed')
        self.assertEqual(self.inspect(False)['targets'], list(p.TARGETS))

    def test_icon_tracks_binary_edits_without_text_normalization(self):
        icon = 'native/app/nova.ico'
        self.put(icon, b'a\r\nb')
        self.run_build()
        self.put(icon, b'a\nb')
        self.assertIn(icon, self.inspect(False)['changed_inputs'])

    def test_fidelityfx_manifest_and_jolt_inputs(self):
        before = self.inspect()
        prefix = p.SDK + 'fidelityfx/'
        for extra in ('ffx_api.hpp', 'dx12/ffx_api_dx12.hpp', 'unused.h'):
            self.put(prefix + 'Kits/FidelityFX/api/include/' + extra)
        self.assertEqual(before, self.inspect())
        for name in [prefix + path for path in self.ffx] + ['third_party/src/jolt/Jolt/shape.gliffy']:
            self.put(name, b'y')
            self.assertEqual(self.inspect(False)['changed_inputs'], [name])
            self.put(name)
        (self.root / (prefix + self.ffx[1])).unlink()
        self.assertIn('ffx_upscale.h', str(self.inspect(False)['errors']))

    def test_bootstrap_has_no_release_self_reference(self):
        path = self.root / 'third_party/bootstrap.json'
        old = self.inspect()['input_sha256']
        data = json.loads(path.read_text())
        data.update({'python': {'version': '3.13'}})
        path.write_text(json.dumps(data, indent=4, sort_keys=True))
        self.assertEqual(self.inspect()['input_sha256'], old)
        data['kit'] = {'sha256': 'a' * 64}
        path.write_text(json.dumps(data))
        self.assertIn('third_party/bootstrap.json', self.inspect(False)['changed_inputs'])

    def test_missing_nrd_is_disclosed_and_partial_nrd_fails(self):
        nrd = self.root / 'third_party/src/nrd'
        held = nrd.rename(self.root / 'held')
        self.assertTrue(self.inspect(False)['rebuild_blockers'])
        nrd.mkdir()
        info = self.inspect(False)
        self.assertFalse(info['complete'])
        self.assertEqual(len(info['missing_inputs']), 2)
        with self.assertRaisesRegex(ValueError, 'NRD'):
            p.prepare_directory(self.root, 'dev')
        self.put('native/app/app.cpp', b'y')
        self.inspect(False)
        self.put('native/app/app.cpp')
        shutil.copyfile(held / 'CMakeLists.txt', nrd / 'CMakeLists.txt')
        self.assertIn('third_party/src/nrd/Shaders/Shaders.cfg', self.inspect(False)['changed_inputs'])

    def test_missing_tampered_and_wrong_configuration(self):
        self.run_build('shipping')
        self.assertIn('nova.pdb', self.inspect(config='shipping')['artifacts'])
        for name in ('nova.exe', 'nova_flip.exe', 'nova.pdb', 'D3D12/D3D12Core.dll', 'v8.dll',
                     p.SLANG + '/module.slang-module'):
            path = self.root / 'build/native/shipping/bin' / name
            data, stamp = path.read_bytes(), path.stat().st_mtime_ns
            path.write_bytes(b'z' * len(data))
            os.utime(path, ns=(stamp, stamp))
            self.assertIn(name, str(self.inspect(False, 'shipping')['errors']))
            path.unlink()
            self.inspect(False, 'shipping')
            path.write_bytes(data)
        receipt = self.root / 'build/native/dev' / p.ORIGIN
        receipt.write_bytes((self.root / 'build/native/shipping' / p.ORIGIN).read_bytes())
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
        self.put('native/app/app.cpp', b'y')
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
        links = json.loads((self.root / 'build/native/dev' / p.ORIGIN).read_text())['links']
        self.assertEqual(links['nova_mp4']['git_head'], previous['git_head'])
        self.put('native/core/a.h', b'z')
        self.run_build(target='nova', linked=['nova'])
        self.assertIn('nova_mp4', self.inspect(False)['targets'])

    def test_locked_link_preserves_progress_without_certifying_a_failed_build(self):
        receipt = self.root / 'build/native/dev' / p.ORIGIN
        original = receipt.read_bytes()
        self.put('CMakeLists.txt', b'changed')
        failure = 'LINK : fatal error LNK1168: cannot open bin/nova.exe for writing'
        failed = self.run_build(linked=p.TARGETS[1:], failure=failure, expected=1)
        self.assertEqual(len(self.steps), 1)
        self.assertIn('--clean-first', self.steps[0])
        self.assertEqual(failed['retry_args'], ['build', '--config', 'dev'])
        self.assertIn('running tests or processes', failed['message'])
        self.assertIn(failure, failed['message'])
        self.assertTrue(failed['link_retry_saved'])
        self.assertEqual(receipt.read_bytes(), original)
        self.inspect(False)
        again = self.run_build(linked=[], failure=failure, expected=1)
        self.assertTrue(again['resumed_link'])
        self.assertNotIn('--clean-first', self.steps[0])
        resumed = self.run_build(linked=['nova'])
        self.assertNotIn('--clean-first', self.steps[0])
        self.assertEqual(set(resumed['origin']['linked']), set(p.TARGETS))
        self.assertFalse((receipt.parent / 'nova-pending-link.json').exists())
        self.inspect()

    def test_link_retry_rejects_changed_inputs_outputs_or_log(self):
        for name in ('native/app/app.cpp', 'build/native/dev/bin/nova_mp4.exe', 'build/native/dev/.ninja_log'):
            self.put('CMakeLists.txt', name.encode())
            self.run_build(linked=p.TARGETS[1:], failure='fatal error LNK1168: bin/nova.exe', expected=1)
            if name.endswith('.ninja_log'):
                with (self.root / name).open('ab') as stream:
                    stream.write(b'other log entry\n')
            else:
                self.put(name, b'changed')
            result = self.run_build()
            self.assertNotIn('resumed_link', result)
            self.assertIn('--clean-first', self.steps[0])

    def test_missing_fresh_link_after_unlock_still_fails(self):
        self.put('CMakeLists.txt', b'changed')
        self.run_build(linked=p.TARGETS[1:], failure='fatal error LNK1168: bin/nova.exe', expected=1)
        result = self.run_build(linked=[], expected=1)
        self.assertNotIn('--clean-first', self.steps[0])
        self.assertIn('missing fresh Ninja links for nova', result['error'])
        self.inspect(False)

    def test_incremental_link_retry_does_not_repeat_clean_or_change_target(self):
        self.put('CMakeLists.txt', b'changed')
        self.run_build(failure='fatal error LNK1235: invalid symbol table')
        self.assertIn('--clean-first', self.steps[0])
        self.assertEqual(self.steps[1], [arg for arg in self.steps[0] if arg != '--clean-first'])
        result = self.run_build(target='nova_tests', linked=[], failure='fatal error LNK1168: nova_tests.exe', expected=1)
        self.assertEqual(result['retry_args'], ['build', '--config', 'dev', '--target', 'nova_tests'])
        self.assertEqual(len(self.steps), 1)

    def test_race_and_unlinked_exe(self):
        self.run_build(during=lambda: self.put('native/app/app.cpp', b'y'), expected=1)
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
        directory = self.root / 'build/native/dev'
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
        user = self.put('build/native/dev/user.txt')
        self.put('build/native/dev/CMakeFiles/keep.txt')
        backup = Path(p.prepare_directory(self.root, 'dev'))
        self.assertTrue((backup / 'CMakeCache.txt').exists())
        self.assertTrue((backup / 'CMakeFiles/keep.txt').exists())
        self.assertFalse((self.root / 'build/native/dev/CMakeCache.txt').exists())
        self.assertEqual(user.read_bytes(), b'x')
        self.inspect()

    def test_split_archives_are_verified_before_use(self):
        from .cmd_fetch import _unpack
        third = self.root / 'third_party'
        archive = self.put('data.zip')
        with zipfile.ZipFile(archive, 'w') as bundle:
            bundle.writestr('nrd/CMakeLists.txt', b'x')
            bundle.writestr('nrd/Shaders/Shaders.cfg', b'x')
        raw = archive.read_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        self.put('third_party/vendor/sdk.zip.part000', raw[:32])
        last = self.put('third_party/vendor/sdk.zip.part001', raw[32:] + b'x')
        dest = third.parent / 'build/dependencies/sdk'
        with self.assertRaisesRegex(ValueError, 'SHA256'):
            _unpack(third, 'sdk', digest, dest)
        self.assertFalse(dest.exists())
        last.write_bytes(raw[32:])
        _unpack(third, 'sdk', digest, dest)
        self.assertEqual((dest / 'nrd/Shaders/Shaders.cfg').read_bytes(), b'x')

    def test_sdk_survives_clean_build_tree_and_rejects_wrong_origin(self):
        base = self.root / 'runtime'
        (self.root / 'build/native').rename(base)
        record = p._read(base / 'dev', 'dev')
        manifest = {'commit':'a' * 40, 'builds': {'dev': {'origin_sha256':record['origin_sha256']}}}
        self.put('SDK.json', json.dumps(manifest).encode())
        (self.root / p.SDK).rename(self.root / 'build-only-inputs')
        self.assertEqual(self.inspect()['executable'], 'runtime/dev/bin/nova.exe')
        self.put('native/app/app.cpp', b'changed')
        self.assertIn('native/app/app.cpp', self.inspect(False)['changed_inputs'])
        self.put('native/app/app.cpp')
        self.put('runtime/dev/bin/v8.dll', b'changed')
        self.assertIn('v8.dll', str(self.inspect(False)['errors']))
        self.put('runtime/dev/bin/v8.dll', b'v8.dll')
        self.put('SDK.json', json.dumps({'builds':{'dev':{'origin_sha256':'bad'}}}).encode())
        self.assertFalse(p.inspect_build(self.root, 'dev')['ok'])
