from pathlib import Path
from tempfile import TemporaryDirectory
import json
import subprocess
import sys
import unittest

from .common import REPO
from . import cmd_check


class CheckDiagnostics(unittest.TestCase):
    @unittest.skipUnless(cmd_check.node_exe() and cmd_check.tsc_js(), 'fetch portable TypeScript first')
    def test_related_uses_resolved_calls_and_shared_shader_owners_without_warnings(self):
        with TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            config = root / 'tsconfig.json'
            config.write_text(json.dumps({'extends': (REPO / 'engine/tsconfig.base.json').as_posix(),
                                          'files': ['main.ts', 'other.test.ts']}), encoding='utf-8')
            (root / 'other.test.ts').write_text('import { Bloom } from "nova"; new Bloom();', encoding='utf-8')

            def check(source):
                (root / 'main.ts').write_text(source, encoding='utf-8')
                context = {}
                self.assertEqual(cmd_check.run_tsc(config, root, inspect=True, context=context), [])
                return context.get('related')

            source = ('import { input as keys, createComputePipeline as make, Bloom, viewRelative, Vector3, '
                      'present, BufferGeometry, type GpuTexture } from "nova";\n'
                      'keys.isDown("W"); keys.isDown("S");\n'
                      'make({file:"nova/post_bloom.slang",entry:"down"});\n')
            related = check(source)
            self.assertEqual(related['lookup_args'], ['api', 'batch', 'Bloom', 'viewRelative'])
            self.assertEqual([c['at'] for c in related['candidates']], ['main.ts:3', 'main.ts:2'])
            self.assertIn('nova/post_bloom.slang', related['candidates'][0]['relation'])
            self.assertIsNone(check(source + 'new Bloom(); viewRelative(new Vector3(0,0,1),1,0);'))
            many = check(source + 'declare const t: GpuTexture; present(t); new BufferGeometry().setIndex(null);')
            self.assertEqual(len(many['candidates']), 3)
            self.assertEqual(many['omitted'], 2)
            self.assertIsNone(check('const input = {isDown(){}}; input.isDown(); // present(texture)\n'
                                    'function make(x: unknown){} make({file:"nova/post_bloom.slang"});'))

    @unittest.skipUnless(cmd_check.node_exe() and cmd_check.tsc_js(), 'fetch portable TypeScript first')
    def test_gpu_depth_hint_requires_the_generated_type_and_a_matching_literal(self):
        with TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            config = root / 'tsconfig.json'
            config.write_text(json.dumps({'extends': (REPO / 'engine/tsconfig.base.json').as_posix(),
                                          'files': ['main.ts']}), encoding='utf-8')
            (root / 'main.ts').write_text(
                'import { type TextureDesc as Desc, type GpuTextureFormat as Format, createTexture as make } from "nova";\n'
                'import { native } from "nova-native";\n'
                'const bad: Desc = { width: 1, height: 1, format: "d32float" };\n'
                'make({ width: 1, height: 1, format: "d32float" });\n'
                'native.gpuCreateTexture({ format: "d32float" });\n'
                'const value: Format = "d32float";\n'
                'bad.format = "d32float";\n'
                'const other: Format = "d16";\n'
                'const valid: Format = "depth32float";\n'
                'type GpuTextureFormat = "r32float" | "depth32float";\n'
                'const local: {format: GpuTextureFormat} = {format: "d32float"};\n'
                'const typo: Format = "rgba8unor";\n'
                'const unknown: Format = "d99float";\n'
                'declare function createTexture(x: {format: GpuTextureFormat}): void;\n'
                'declare function createTexture(x: number): void;\n'
                'createTexture({format: "d32float"});\n'
                'const wrong: number = "d32float";\n'
                'const depth: import("nova").GpuDepthFormat = "d32float";\n'
                'const color: import("nova").GpuColorFormat = "d32float";\n', encoding='utf-8')
            raw = {d['line']: d for d in cmd_check.run_tsc(config, root)}
            found = {d['line']: d for d in cmd_check.run_tsc(config, root, inspect=True)}
            self.assertEqual(raw.keys(), found.keys())
            self.assertNotIn(9, found)
            self.assertEqual(found[3]['code'], 'TS2820')
            self.assertEqual(found[4]['code'], 'TS2769')
            self.assertIn('Overload 1 of 2', found[4]['message'])
            for line in range(3, 9):
                with self.subTest(line=line):
                    row = found[line]
                    self.assertEqual((row['code'], row['column']), (raw[line]['code'], raw[line]['column']))
                    self.assertIn('depth16' if line == 8 else 'depth32float', row['message'])
                    self.assertNotIn('r32float', row['message'])
                    self.assertEqual(row['api']['lookup_args'], ['api', 'GpuTextureFormat'])
                    self.assertEqual(row['api']['file'], 'engine/bindings/generated/gpu-contract.ts')
            self.assertEqual(found[18]['api']['lookup_args'], ['api', 'GpuDepthFormat'])
            self.assertIn('depth32float', found[18]['message'])
            hint = found[3]['api']
            text = (REPO / hint['file']).read_text(encoding='utf-8').splitlines()[hint['line'] - 1]
            self.assertTrue(text[hint['column'] - 1:].startswith('"depth32float"'))
            for line in (11, 12, 13, 16, 17, 19):
                self.assertEqual(found[line], raw[line])

    @unittest.skipUnless(cmd_check.node_exe() and cmd_check.tsc_js(), 'fetch portable TypeScript first')
    def test_compiler_reports_global_and_located_errors_even_when_config_disables_checking(self):
        with TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            config = root / 'tsconfig.json'
            config.write_text(json.dumps({'compilerOptions': {'types': ['nova-test-missing-type'], 'noCheck': True},
                                          'files': ['main.ts']}), encoding='utf-8')
            (root / 'main.ts').write_text('const n: number = "bad";', encoding='utf-8')
            found = {d['code']: d for d in cmd_check.run_tsc(config, root)}
            self.assertEqual(found['TS2688']['scope'], 'compiler')
            self.assertIn('nova-test-missing-type', found['TS2688']['message'])
            self.assertEqual(found['TS2322']['file'], (root / 'main.ts').as_posix())
            self.assertEqual(found['TS2322']['column'], 7)

    @unittest.skipUnless(cmd_check.node_exe() and cmd_check.tsc_js(), 'fetch portable TypeScript first')
    def test_real_check_preserves_overloads_nested_errors_and_local_symbols(self):
        with TemporaryDirectory(prefix='nova-check-') as directory:
            project = Path(directory).resolve()
            (project / 'src').mkdir()
            (project / 'nova.json').write_text('{"name":"diagnostics","entry":"src/main.ts"}', encoding='utf-8')
            (project / 'tsconfig.json').write_text(json.dumps({
                'extends': (REPO / 'engine/tsconfig.base.json').as_posix(), 'include': ['src']}), encoding='utf-8')
            (project / 'src/main.ts').write_text(
                'import { Renderer as View } from "nova";\n'
                'declare const x: View;\n'
                'x.resize(16);\n'
                'x.reszie(16,16);\n'
                'declare function resize(distanceMeters: number): number;\n'
                'declare function resize(label: string): string;\n'
                'resize(false);\n'
                'const local = {resize(n: string) {return n;}};\n'
                'local.resize(16);\n', encoding='utf-8')
            result = subprocess.run([sys.executable, str(REPO / 'tools/nova.py'), 'check', str(project)],
                                    text=True, encoding='utf-8', capture_output=True, timeout=60)
            self.assertEqual(result.returncode, 1, result.stderr[-900:])
            report = json.loads(result.stdout)
            found = {d['line']: d for d in report['diagnostics']}
            self.assertEqual(report['errors'], 4, report)
            self.assertEqual(found[7]['code'], 'TS2769')
            self.assertIn('distanceMeters: number', found[7]['message'])
            self.assertIn('label: string', found[7]['message'])
            self.assertIn('not assignable', found[7]['message'])
            self.assertIn('distanceMeters: number', result.stderr)
            self.assertIn('resize', found[4]['message'])
            self.assertEqual(found[3]['code'], 'TS2554')
            api = found[3]['api']
            self.assertEqual(api['name'], 'Renderer.resize')
            self.assertIn('height: number', api['signature'])
            source = (REPO / api['file']).read_text(encoding='utf-8').splitlines()[api['line'] - 1]
            self.assertTrue(source[api['column'] - 1:].startswith('resize('))
            self.assertTrue(found[4]['api']['candidate'])
            self.assertNotIn('signature', found[4]['api'])
            self.assertEqual(result.stderr.count('height: number'), 1)
            self.assertNotIn('api', found[7])
            self.assertNotIn('api', found[9])
            self.assertEqual(found[9]['code'], 'TS2345')
            self.assertNotIn('distanceMeters', found[9]['message'])
            self.assertNotIn('Renderer', found[9]['message'])

    @unittest.skipUnless(cmd_check.node_exe() and cmd_check.tsc_js(), 'fetch portable TypeScript first')
    def test_units_and_verified_candidates_only_for_actual_engine_symbols(self):
        with TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            config = root / 'tsconfig.json'
            config.write_text(json.dumps({'extends': (REPO / 'engine/tsconfig.base.json').as_posix(),
                                          'files': ['main.ts']}), encoding='utf-8')
            (root / 'main.ts').write_text(
                'import { Renderer as R, PerspectiveCamera as Lens, onFrame as tick } from "nova";\n'
                'declare const view: R; view.reszie(1,2);\n'
                'new Lens("bad");\ntick(4);\nview.notARealMethod();\n'
                'const local = { resize(w: number) {} }; local.reszie(1);\n'
                'tick(new Lens());\nlocal.resize(new Lens());\n', encoding='utf-8')
            found = {d['line']: d for d in cmd_check.run_tsc(config, root, inspect=True)}
            self.assertTrue(found[2]['api']['candidate'])
            self.assertIn('width: number', found[2]['api']['signature'])
            self.assertIn('degrees', found[3]['api']['note'])
            self.assertIn('meters', found[3]['api']['note'])
            self.assertIn('seconds', found[4]['api']['note'])
            self.assertNotIn('api', found[5])
            self.assertNotIn('api', found[6])
            self.assertEqual(found[7]['api']['name'], 'onFrame')
            self.assertNotIn('api', found[8])


class CheckProjectContext(unittest.TestCase):
    @unittest.skipUnless(cmd_check.node_exe() and cmd_check.tsc_js(), 'fetch portable TypeScript first')
    def test_recover_project_from_unrelated_directory_without_launch(self):
        with TemporaryDirectory(prefix='nova-context-') as directory:
            cwd = Path(directory).resolve()
            project = cwd / 'new project'
            src = project / 'src'
            src.mkdir(parents=True)
            (src / 'main.ts').write_text('export {};', encoding='utf-8')
            custom = src / 'other.ts'
            custom.write_text('export {};', encoding='utf-8')
            config = project / 'nova.json'
            tsconfig = project / 'tsconfig.json'
            tsconfig.write_text(json.dumps({'extends': (REPO / 'engine/tsconfig.base.json').as_posix(),
                                            'include': ['src']}), encoding='utf-8')

            def invoke(expected):
                result = subprocess.run([sys.executable, str(REPO / 'tools/nova.py'), 'check', project.name],
                                        cwd=cwd, text=True, encoding='utf-8', capture_output=True, timeout=60)
                self.assertEqual(result.returncode, expected, result.stderr[-700:])
                report = json.loads(result.stdout)
                context = report['context']
                self.assertEqual(context['engine_root'], REPO.resolve().as_posix())
                self.assertEqual(context['project_root'], project.as_posix())
                self.assertEqual(context['version'], (REPO / 'VERSION').read_text().strip())
                self.assertEqual(context['scope'], 'static-check')
                self.assertFalse((project / '.nova').exists())
                return report, context

            config.write_text('{"name":"minimal"}', encoding='utf-8')
            _, context = invoke(0)
            self.assertEqual(context['entry'], 'src/main.ts')
            self.assertEqual(context['entry_source'], 'default')
            self.assertTrue(context['entry_is_file'])
            self.assertEqual(context['config'], 'nova.json')
            self.assertEqual(context['tsconfig'], 'tsconfig.json')
            self.assertTrue((REPO / context['cli']).is_file())
            config.write_text('{"name":"minimal","entry":"src/other.ts"}', encoding='utf-8')
            custom.write_text('const n: number = "wrong";', encoding='utf-8')
            report, context = invoke(1)
            self.assertEqual(context['entry'], 'src/other.ts')
            self.assertEqual(context['entry_source'], 'nova.json')
            self.assertEqual(report['diagnostics'][0]['code'], 'TS2322')
            self.assertNotIn('run_args', context)
            custom.write_text('export {};', encoding='utf-8')
            config.write_text('{"name":"minimal","entry":"src"}', encoding='utf-8')
            report, context = invoke(1)
            self.assertFalse(context['entry_is_file'])
            self.assertIn('file', report['diagnostics'][0]['message'])
            self.assertEqual(report['diagnostics'][0]['code'], 'NOVA-JSON')
            (project / 'ignored.ts').write_text('const n: number = false;', encoding='utf-8')
            config.write_text('{"name":"minimal","entry":"ignored.ts"}', encoding='utf-8')
            report, context = invoke(1)
            self.assertTrue(context['entry_is_file'])
            self.assertIn('NOVA-ENTRY-UNCHECKED', {d['code'] for d in report['diagnostics']})
            config.write_text('{', encoding='utf-8')
            tsconfig.unlink()
            report, context = invoke(1)
            self.assertIsNone(context['entry'])
            self.assertIsNone(context['entry_source'])
            self.assertIsNone(context['tsconfig'])
            self.assertEqual(report['errors'], 2)
            config.unlink()
            _, context = invoke(1)
            self.assertIsNone(context['config'])
            self.assertIsNone(context['entry'])

    def test_invalid_entry_is_a_config_diagnostic_not_a_traceback(self):
        with TemporaryDirectory(prefix='nova-invalid-entry-') as directory:
            project = Path(directory).resolve()
            for entry in ('', 'bad' + chr(0) + 'entry', 5, 'missing.ts'):
                with self.subTest(entry=entry):
                    (project / 'nova.json').write_text(json.dumps({'entry': entry}), encoding='utf-8')
                    found = cmd_check.check_nova_json(project)
                    self.assertEqual(found[0]['code'], 'NOVA-JSON')
