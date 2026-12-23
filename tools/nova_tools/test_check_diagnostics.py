from pathlib import Path
from tempfile import TemporaryDirectory
import json
import subprocess
import sys
import unittest

from .common import REPO
from . import cmd_check


class CheckDiagnostics(unittest.TestCase):
    def test_raw_compiler_output_keeps_global_and_located_errors_separate(self):
        root = Path.cwd().resolve()
        raw = ("error TS1234: Global problem.\r\n"
               "src/main.ts(4,8): error TS2769: No overload matches this call.\r\n"
               "  Overload 1 of 2, '(value: number): void', gave the following error.\r\n"
               "    Type 'boolean' is not assignable to type 'number'.\r\n"
               "src/main.ts(9,5): error TS2554: Expected 2 arguments, but got 1.\r\n"
               "error TS5678: Another global problem.\r\n")
        found = cmd_check.parse_tsc_output(raw, root, root / 'tsconfig.json')
        self.assertEqual([d['code'] for d in found], ['TS1234', 'TS2769', 'TS2554', 'TS5678'])
        self.assertEqual(found[0]['scope'], 'compiler')
        self.assertEqual(found[1]['message'], '\n'.join(raw.splitlines()[1:4]).split('TS2769: ')[1])
        self.assertEqual((found[1]['line'], found[1]['column']), (4, 8))
        self.assertEqual(found[2]['message'], 'Expected 2 arguments, but got 1.')
        self.assertEqual(found[3]['message'], 'Another global problem.')

    @unittest.skipUnless(cmd_check.node_exe() and cmd_check.tsc_js(), 'fetch portable TypeScript first')
    def test_real_check_preserves_overloads_nested_errors_and_local_symbols(self):
        with TemporaryDirectory(prefix='nova-check-') as directory:
            project = Path(directory).resolve()
            (project / 'src').mkdir()
            (project / 'nova.json').write_text('{"name":"diagnostics","entry":"src/main.ts"}', encoding='utf-8')
            (project / 'tsconfig.json').write_text(json.dumps({
                'extends': (REPO / 'lib/tsconfig.base.json').as_posix(), 'include': ['src']}), encoding='utf-8')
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
            self.assertEqual(found[9]['code'], 'TS2345')
            self.assertNotIn('distanceMeters', found[9]['message'])
            self.assertNotIn('Renderer', found[9]['message'])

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
            tsconfig.write_text(json.dumps({'extends': (REPO / 'lib/tsconfig.base.json').as_posix(),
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
