"""Exercise the actual incremental Clang workflow outside the working checkout."""
import json
import shutil
import tempfile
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
            with self.assertRaises(SystemExit):
                parser.parse_args(['accept', phase])

    def test_empty_or_skipped_is_not_green(self):
        for result in [{'passed': 0, 'failed': 0, 'skipped': 0}, {'passed': 2, 'failed': 0, 'skipped': 1}]:
            with patch.object(accept_engineering, 'run_ts_tests', return_value=result):
                self.assertFalse(accept_engineering.ts('dummy')[0])
        with patch.object(accept_engineering, 'run', return_value=(0, 'no tests')):
            self.assertFalse(accept_engineering.counted([], r'Ran (\d+)')[0])

    def test_real_incremental_clang_and_safe_staging(self):
        with tempfile.TemporaryDirectory(prefix='nova clang ') as directory:
            root = Path(directory).resolve()
            git = lambda *args: clang_checks.git(root, *args)
            git('init', '-q')
            git('config', 'core.autocrlf', 'false')
            for name in ('.clang-tidy', '.clang-format'):
                shutil.copyfile(REPO / name, root / name)
            src = root / 'engine/sample file.cpp'
            src.parent.mkdir()
            old = 'int   old   =1;\n\n'
            src.write_text(old + 'int value = 2;\n', newline='\n')
            git('add', '.')
            git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
                '-c', 'commit.gpgsign=false', 'commit', '-qm', 'baseline')
            db = root / 'build/dev/compile_commands.json'
            db.parent.mkdir(parents=True)
            db.write_text(json.dumps([{'directory': str(root), 'file': str(src),
                                       'arguments': ['clang++', '-std=c++20', '-c', str(src)]}]))
            generated = root / 'engine/script/generated/bindings.cpp'
            generated.parent.mkdir(parents=True)
            generated.write_text('ignored')
            header = root / 'engine/new.h'
            header.write_text('')
            src.write_text(old + 'int  value= 3;\n', newline='\n')
            self.assertEqual(clang_checks.changes(root), {'engine/sample file.cpp': [(3, 3)], 'engine/new.h': None})
            failures = clang_checks.check_cpp(root, {})
            self.assertEqual([rule for rule, _ in failures], ['clang-format'], failures)
            git('add', 'engine/sample file.cpp')
            staged = git('show', ':engine/sample file.cpp')
            report = {}
            self.assertTrue(clang_checks.check_cpp(root, report, staged=True, fix=True))
            self.assertEqual(report['formattedFiles'], 1)
            self.assertEqual(src.read_text(), old + 'int value = 3;\n')
            self.assertEqual(git('show', ':engine/sample file.cpp'), staged)
            with self.assertRaisesRegex(ValueError, 'partially staged'):
                clang_checks.changes(root, staged=True)
            self.assertEqual(clang_checks.check_cpp(root, {}), [])
            src.write_text(old + 'void bad(int n) { while (n > 0) {} }\n', newline='\n')
            findings = clang_checks.check_cpp(root, {}, fix=True)
            self.assertIn('bugprone-infinite-loop', str(findings))
