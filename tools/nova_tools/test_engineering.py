"""Exercise the actual incremental Clang workflow outside the working checkout."""
from contextlib import redirect_stdout
from io import StringIO
import json
import os
import shutil
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from . import accept_engineering, clang_checks, cli
from .common import REPO


class EngineeringTests(unittest.TestCase):
    def test_engineering_only(self):
        parser = cli.build_parser()
        self.assertEqual(parser.parse_args(['accept']).phase, 'engineering')
        for phase in ['P7', 'V9']:
            with redirect_stdout(StringIO()) as out:
                self.assertEqual(cli.main(['accept', phase]), 5)
            self.assertEqual(json.loads(out.getvalue())['result'], 'usage-error')

    def test_incremental_link_failure_retries_once_and_retains_evidence(self):
        from . import cmd_build
        failed = (1, 'app.lib : fatal error LNK1235: corrupt or invalid COFF symbol table')
        for final in [(0, 'linked'), failed]:
            with patch.object(cmd_build, 'msvc_env', return_value={}), \
                    patch.object(cmd_build, 'run', side_effect=[(0, ''), failed, final]) as run:
                code, details = cmd_build.build(quiet=True)
                self.assertEqual(code, final[0])
                self.assertEqual(details['link_retry'], failed[1])
                self.assertEqual(run.call_args_list[1], run.call_args_list[2])
        with patch.object(cmd_build, 'msvc_env', return_value={}), \
                patch.object(cmd_build, 'run', side_effect=[(0, ''), (1, 'error C1234: failure')]):
            self.assertEqual(cmd_build.build(quiet=True)[0], 1)

    def test_empty_or_skipped_is_not_green(self):
        for result in [{'passed': 0, 'failed': 0, 'skipped': 0}, {'passed': 2, 'failed': 0, 'skipped': 1}]:
            with patch.object(accept_engineering, 'run_ts_tests', return_value=result):
                self.assertFalse(accept_engineering.ts('dummy')[0])
        with patch.object(accept_engineering, 'run', return_value=(0, 'no tests')):
            self.assertFalse(accept_engineering.counted([], r'Ran (\d+)')[0])

    def test_parallel_acceptance_waits_for_both_results_and_never_runs_stale_binaries(self):
        gate = threading.Event()
        started = threading.Event()

        def tools():
            started.set()
            self.assertTrue(gate.wait(5))
            return False, {'error': 'late failure'}

        def contracts(base):
            self.assertTrue(started.wait(5))
            gate.set()
            return True, {}

        with (tempfile.TemporaryDirectory() as directory,
              patch.object(accept_engineering, 'REPO', Path(directory)),
              patch.object(accept_engineering, 'snapshot', return_value='a' * 40),
              patch.object(accept_engineering, 'dev', return_value=(False, {})) as dev,
              patch.object(accept_engineering, 'contracts', side_effect=contracts) as lint,
              patch.object(accept_engineering, 'tool_tests', side_effect=tools) as worker,
              patch.object(accept_engineering, 'counted', return_value=(True, {})),
              patch.object(accept_engineering, 'ts', return_value=(True, {})),
              patch.object(accept_engineering, 'log'), patch.object(accept_engineering, 'summary') as report):
            accept_engineering.main()
            worker.assert_not_called()
            lint.assert_not_called()
            dev.return_value = True, {}
            accept_engineering.main()
            checks = report.call_args.kwargs['checks']
            self.assertEqual(checks['lint']['status'], 'passed')
            self.assertEqual(checks['tools']['error'], 'late failure')
            self.assertFalse(report.call_args.kwargs['passed'])
            self.assertFalse((Path(directory) / 'build/accept/last-pass.txt').exists())

    def test_tool_discovery_rejects_skips_and_empty_or_failed_runs(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(accept_engineering, 'REPO', Path(directory)):
            for count, tail, code in [(0, 'OK', 0), (2, 'OK (skipped=1)', 0), (2, 'OK', 1), (2, 'OK', 0)]:
                def invoke(command, **options):
                    self.assertIn('discover', command)
                    options['stdout'].write(f'Ran {count} tests in 2s\n\n{tail}\n'.encode())
                    return accept_engineering.subprocess.CompletedProcess(command, code)
                with patch.object(accept_engineering.subprocess, 'run', side_effect=invoke):
                    self.assertEqual(accept_engineering.tool_tests()[0], count == 2 and tail == 'OK' and not code)

    def test_parallel_discovery_covers_each_module_once_and_rejects_partial_success(self):
        with (tempfile.TemporaryDirectory() as directory,
              patch.object(accept_engineering, 'REPO', Path(directory)),
              patch.object(accept_engineering.os, 'cpu_count', return_value=8) as cores):
            root = Path(directory) / 'tools/nova_tools'
            root.mkdir(parents=True)
            (root / '__init__.py').touch()
            sample = 'import unittest\nclass T(unittest.TestCase):\n    def test_run(self): pass\n'
            names = ['api', 'frame', 'record', '9_new', '_extra']
            for name in names:
                (root / f'test_{name}.py').write_text(sample, encoding='utf-8')
            ok, report = accept_engineering.tool_tests()
            self.assertTrue(ok, report)
            self.assertEqual(len(report['groups']), 3)
            self.assertEqual(report['count'], 5)
            output = Path(report['log']).read_text(encoding='utf-8')
            for name in names:
                self.assertEqual(output.count(f'(nova_tools.test_{name}.T.test_run)'), 1)
            (root / 'test_frame.py').write_text(sample.replace('pass', 'self.skipTest("missing")'), encoding='utf-8')
            ok, report = accept_engineering.tool_tests()
            self.assertFalse(ok)
            self.assertEqual(sum(g['status'] == 'failed' for g in report['groups'].values()), 1)
            self.assertIn('skipped=1', Path(report['log']).read_text(encoding='utf-8'))
            with patch.object(accept_engineering.subprocess, 'run',
                              side_effect=accept_engineering.subprocess.TimeoutExpired('unittest', 600)):
                ok, report = accept_engineering.tool_tests()
            self.assertFalse(ok)
            self.assertTrue(report['exit'])
            self.assertEqual(report['count'], 0)
            self.assertTrue(all('timed out' in g['error'] for g in report['groups'].values()))
            cores.return_value = 2
            self.assertEqual(accept_engineering.tool_patterns(), ('test_*.py',))
            cores.return_value = 8
            (root / 'test_.py').touch()
            self.assertEqual(accept_engineering.tool_patterns(), ('test_*.py',))
            (root / 'test_.py').unlink()
            (root / 'nested').mkdir()
            (root / 'nested/__init__.py').touch()
            self.assertEqual(accept_engineering.tool_patterns(), ('test_*.py',))

    def test_formatting_preserves_jolt_initialization_and_wrapped_binding_fields(self):
        from bindgen.bindgen import parse_structs
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'sample.h'
            path.write_text('#include <Jolt/Core/Factory.h>\n#include <Jolt/Jolt.h>\n'
                            '// @struct\nstruct Options {\n    std::string shape =\n        "box"; // shape in metres\n};\n', encoding='utf-8')
            fields = [('std::string', 'shape', 'shape in metres')]
            self.assertEqual(parse_structs(path)[0].fields, fields)
            code, output = clang_checks.run([clang_checks.locate('clang-format'), '-i',
                                             '--style=file:' + str(REPO / '.clang-format'), str(path)], cwd=REPO)
            self.assertEqual(code, 0, output)
            self.assertEqual(path.read_text(encoding='utf-8').splitlines()[0], '#include <Jolt/Jolt.h>')
            self.assertEqual(parse_structs(path)[0].fields, fields)

    def test_header_scope_uses_transitive_includes_or_keeps_all_units(self):
        with tempfile.TemporaryDirectory(prefix='nova deps ') as directory:
            root = Path(directory).resolve()
            db = root / 'build/native/dev'
            db.mkdir(parents=True)
            (db / '.ninja_deps').touch()
            (root / 'native').mkdir()
            outputs = {'native/' + name + '.cpp': db / (name + '.obj') for name in ['a', 'b b', 'c']}
            for path in [*(root / unit for unit in outputs), root / 'native/local.h', root / 'native/base.h']:
                path.touch()
                os.utime(path, (100, 100))
            for path in outputs.values():
                path.touch()
                os.utime(path, (200, 200))
            records = ['a.obj: #deps 2, deps mtime 1 (VALID)\n    ../../../native/base.h\n    ../../../native/local.h',
                       'b b.obj: #deps 1, deps mtime 1 (VALID)\n    ../../../native/base.h',
                       'c.obj: #deps 1, deps mtime 1 (VALID)\n    ../../../native/base.h']
            valid = '\n\n'.join(records)
            def selected(text=valid, header='native/local.h'):
                with patch.object(clang_checks.shutil, 'which', return_value='ninja'), \
                        patch.object(clang_checks, 'run', return_value=(0, text)):
                    return clang_checks.header_consumers(root, db, outputs, {header}, {})
            self.assertEqual(selected(), {'native/a.cpp'})
            self.assertEqual(selected(header='native/base.h'), set(outputs))
            self.assertEqual(selected(header='native/unbuilt.h'), set(outputs))
            self.assertEqual(selected(valid.replace('VALID', 'STALE')), set(outputs))
            self.assertEqual(selected(valid.replace('#deps 2', '#deps 1')), set(outputs))
            self.assertEqual(selected('\n\n'.join(records[:2])), set(outputs))
            os.utime(root / 'native/b b.cpp', (300, 300))
            self.assertEqual(selected(), {'native/a.cpp', 'native/b b.cpp'})
            (db / 'compile_commands.json').write_text(json.dumps([
                dict(directory=str(root), file=unit, output=str(obj)) for unit, obj in outputs.items()]))
            with patch.object(clang_checks, 'header_consumers', return_value={'native/a.cpp'}) as consumers, \
                    patch.object(clang_checks, 'msvc_env', return_value={'PATH': '.'}), \
                    patch.object(clang_checks, 'run', return_value=(0, '')):
                files = {'native/local.h': [], 'native/c.cpp': []}
                for full, count in [(False, 2), (True, 3)]:
                    report = {}
                    self.assertEqual(clang_checks.analyze(root, 'tidy', files, full, report), [])
                    self.assertEqual((report['translationUnits'], report['availableUnits']), (count, 3))
                consumers.assert_called_once()
            (db / 'c.obj').unlink()
            self.assertEqual(selected(), set(outputs))

    def test_real_incremental_clang_and_safe_staging(self):
        with tempfile.TemporaryDirectory(prefix='nova clang ') as directory:
            root = Path(directory).resolve()
            git = lambda *args: clang_checks.git(root, *args)
            git('init', '-q')
            git('config', 'core.autocrlf', 'false')
            for name in ('.clang-tidy', '.clang-format'):
                shutil.copyfile(REPO / name, root / name)
            src = root / 'native/sample file.cpp'
            src.parent.mkdir()
            old = 'int   old   =1;\n\n'
            src.write_text(old + 'int value = 2;\n', newline='\n')
            git('add', '.')
            git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
                '-c', 'commit.gpgsign=false', 'commit', '-qm', 'baseline')
            db = root / 'build/native/dev/compile_commands.json'
            db.parent.mkdir(parents=True)
            db.write_text(json.dumps([{'directory': str(root), 'file': str(src),
                                       'arguments': ['clang++', '-std=c++20', '-c', str(src)]}]))
            generated = root / 'native/script/generated/bindings.cpp'
            generated.parent.mkdir(parents=True)
            generated.write_text('ignored')
            header = root / 'native/new.h'
            header.write_text('')
            src.write_text(old + 'int  value= 3;\n', newline='\n')
            self.assertEqual(clang_checks.changes(root), {'native/sample file.cpp': [(3, 3)], 'native/new.h': None})
            failures = clang_checks.check_cpp(root, {})
            self.assertEqual([rule for rule, _ in failures], ['clang-format'], failures)
            git('add', 'native/sample file.cpp')
            staged = git('show', ':native/sample file.cpp')
            report = {}
            self.assertTrue(clang_checks.check_cpp(root, report, staged=True, fix=True))
            self.assertEqual(report['formattedFiles'], 1)
            self.assertEqual(src.read_text(), old + 'int value = 3;\n')
            self.assertEqual(git('show', ':native/sample file.cpp'), staged)
            with self.assertRaisesRegex(ValueError, 'partially staged'):
                clang_checks.changes(root, staged=True)
            self.assertEqual(clang_checks.check_cpp(root, {}), [])
            src.write_text(old + 'void bad(int n) { while (n > 0) {} }\n', newline='\n')
            findings = clang_checks.check_cpp(root, {}, fix=True)
            self.assertIn('bugprone-infinite-loop', str(findings))
