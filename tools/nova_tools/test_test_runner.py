import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from .cmd_test import parse, run_ts_tests
from .engine_run import exe_path


class TypeScriptRunnerFailures(unittest.TestCase):
    def run_case(self, engine, timeout=1000, **options):
        with tempfile.TemporaryDirectory() as td:
            project = Path(td)
            (project / "tests").mkdir()
            (project / "tests/unit.test.ts").write_text("export {};\n", encoding="utf8")
            with patch("nova_tools.cmd_test.run_engine", side_effect=engine) as run:
                result = run_ts_tests(project, timeout=timeout, **options)
                run.assert_called_once()
                self.assertEqual(run.call_args.kwargs["timeout"], timeout)
                self.assertFalse(list((project / '.nova').glob('test-*')))
                return result

    def fake(self, stderr="", exit_code=0, report=None, final=None, progress=None):
        def run(project, flags, root, config, timeout):
            folder = (project / flags[0].split('=', 1)[1]).parent
            if report is not None:
                (folder / 'report.json').write_text(json.dumps(report), encoding='utf8')
            if progress is not None:
                (folder / 'progress.json').write_text(json.dumps(progress), encoding='utf8')
            return exit_code, final or {"exit": exit_code}, stderr
        return run

    def test_startup_failure_retains_structured_engine_error_and_source(self):
        summary = {"result": "script-error", "error": "NV-SCRIPT-0001", "message": "Unexpected token", "exit": 1}
        result = self.run_case(self.fake("tests/unit.test.ts:2:3", 1, final=summary))
        self.assertEqual(result["phase"], "startup")
        self.assertEqual(result["engine_exit"], 1)
        self.assertEqual(result["engine"], summary)
        self.assertIn("tests/unit.test.ts:2:3", result["error"])
        self.assertIn("Unexpected token", result["error"])

    def test_other_startup_exceptions_remain_errors(self):
        result = self.run_case(OSError("process unavailable"))
        self.assertEqual(result["phase"], "startup")
        self.assertIn("process unavailable", result["error"])

    def test_completed_report_with_failed_shutdown_is_not_success(self):
        report = {"done": True, "passed": 1, "failed": 0, "skipped": 0, "tests": []}
        engine = self.fake(exit_code=1, report=report)
        result = self.run_case(engine)
        self.assertEqual(result["phase"], "shutdown")
        self.assertEqual(result["engine_exit"], 1)
        self.assertEqual(result["engine"], {"exit": 1})
        self.assertEqual(result["test_report"], report)
        self.assertIn("exit 1", result["error"])

    def test_expected_runtime_diagnostics_do_not_override_completed_tests(self):
        report = {"done": True, "passed": 2, "failed": 0, "skipped": 0, "tests": []}
        engine = self.fake('[error] NV-SCRIPT-0003 script: eval failed during a negative test\n', report=report)
        self.assertEqual(self.run_case(engine), report)

    def test_failure_report_with_clean_shutdown_is_retained(self):
        report = {"done": True, "passed": 0, "failed": 1, "skipped": 0, "tests": []}
        self.assertEqual(self.run_case(self.fake(report=report)), report)

    def test_passing_report_with_clean_shutdown_is_retained(self):
        report = {"done": True, "passed": 1, "failed": 0, "skipped": 0, "tests": []}
        self.assertEqual(self.run_case(self.fake(report=report)), report)

    def test_log_markers_are_not_used_as_a_failure_protocol(self):
        report = {"done": True, "passed": 1, "failed": 0, "skipped": 0, "tests": []}
        engine = self.fake('[error] NV-SCRIPT-0001 script: bundling failed during an expected fixture\n', report=report)
        self.assertEqual(self.run_case(engine), report)

    def test_early_exit_includes_failure_context(self):
        engine = self.fake('runtime failed', exit_code=7)
        result = self.run_case(engine)
        self.assertIn("exit 7", result["error"])
        self.assertIn("runtime failed", result["error"])

    def test_partial_or_invalid_receipts_cannot_be_passes(self):
        for bad in ({"done": False}, [], {"done": True, "passed": True, "tests": []}):
            self.assertEqual(self.run_case(self.fake(report=bad))["phase"], "report")

    def test_timeout_is_preserved_for_tests_that_really_need_time(self):
        result = self.run_case(self.fake(exit_code=124), timeout=1234)
        self.assertIn("did not finish", result["error"])
        self.assertEqual(result['timeout_seconds'], 1234)

    def test_empty_filter_result_and_all_skipped_are_not_passes(self):
        for skip in (0, 1):
            report = {"done": True, "passed": 0, "failed": 0, "skipped": skip, "tests": []}
            result = self.run_case(self.fake(report=report), text_filter="typo")
            self.assertEqual(result["phase"], "selection")
            self.assertEqual(result["test_report"], report)
        with tempfile.TemporaryDirectory() as td:
            self.assertEqual(run_ts_tests(td)["phase"], "discovery")

    def test_headless_override_is_explicit_and_checked(self):
        report = {"done": True, "passed": 1, "failed": 0, "skipped": 0, "tests": [], "startupUpscaler": "off"}
        result = self.run_case(self.fake(report=report), upscaler="taa")
        self.assertEqual(result["phase"], "configuration")
        self.assertEqual(self.run_case(self.fake(report=report), upscaler="off"), report)
        self.assertIsNone(parse(["project"])["upscaler"])
        self.assertEqual(parse(["project", "--test-upscaler", "taa"])["upscaler"], "taa")
        for args in (["project", "--golden"], ["project", "--update-golden"], [], ["project", "--test-upscaler", "taa"]):
            with self.assertRaises(ValueError):
                parse([*args, "--test-upscaler", "off"])

    def test_execution_budget_is_explicit_and_validated(self):
        self.assertEqual(parse(["project", "--timeout", "600"])["timeout"], 600)
        self.assertIsNone(parse(["project"])["timeout"])
        for value in ("0", "-1", "nan", "inf", "no"):
            with self.assertRaises(ValueError):
                parse(["project", "--timeout", value])

    def test_timeout_retains_partial_progress(self):
        progress = {"passed": 3, "failed": 1, "current": "pending"}
        result = self.run_case(self.fake(exit_code=124, progress=progress), timeout=10)
        self.assertEqual(result["phase"], "timeout")
        self.assertEqual(result["progress"], progress)
        self.assertEqual(result["timeout_seconds"], 10)
        self.assertEqual(result["timeout_scope"], "process")
        with self.assertRaises(ValueError):
            parse(["project", "--golden", "--timeout=5"])

    def test_default_budget_watches_only_valid_receipts(self):
        def run(project, flags, root, config, **kwargs):
            self.assertEqual(kwargs['timeout'], 180)
            folder = (project / flags[0].split('=', 1)[1]).parent
            self.assertEqual(kwargs['capture_log'].parent, folder)
            count = kwargs['test_progress']
            self.assertEqual(count(), -1)
            for text in ('{', '[]', '{"passed":true,"failed":0,"skipped":0}'):
                (folder / 'progress.json').write_text(text)
                self.assertEqual(count(), -1)
            (folder / 'progress.json').write_text('{"passed":2,"failed":1,"skipped":1,"current":"pending"}')
            self.assertEqual(count(), 4)
            return 124, None, 'timed out'
        with tempfile.TemporaryDirectory() as td, patch('nova_tools.cmd_test.run_engine', side_effect=run):
            project = Path(td)
            (project / 'tests').mkdir()
            (project / 'tests/unit.test.ts').write_text('export {};')
            result = run_ts_tests(project)
            self.assertEqual(result['phase'], 'timeout')
            self.assertEqual(result['timeout_scope'], 'progress')
            self.assertEqual(result['progress']['current'], 'pending')

    @unittest.skipUnless(exe_path().exists(), "build Dev first")
    def test_real_async_result_and_early_quit_do_not_reuse_the_previous_receipt(self):
        with tempfile.TemporaryDirectory() as td:
            project = Path(td)
            (project / "nova.json").write_text('{"name":"receipt","entry":"main.ts"}')
            (project / "main.ts").write_text("export {};")
            (project / "tests").mkdir()
            entry = project / "tests/unit.test.ts"
            entry.write_text('import {it,nextFrame} from "nova/test"; it("async",async()=>{await nextFrame();});')
            report = run_ts_tests(project, timeout=15)
            self.assertEqual(report.get('passed'), 1, report)
            entry.write_text('import {it} from "nova/test"; import {quit} from "nova/app"; '
                             'it("quit",async()=>{quit();await new Promise(()=>{});});')
            result = run_ts_tests(project, timeout=15)
            self.assertEqual(result['phase'], 'execution', result)
            self.assertEqual(result['progress']['current'], 'quit')


class BuildScope(unittest.TestCase):
    def test_shipping_build_skips_only_native_tests_unless_explicit(self):
        from .cmd_build import build
        with patch('nova_tools.cmd_build.msvc_env', return_value={}), patch('nova_tools.cmd_build.run', return_value=(0, '')) as run:
            for config, target, expected in [('shipping', None, ['nova', 'nova_flip', 'nova_mp4', 'nova_gpu_probe']),
                                             ('shipping', 'all', ['all']), ('dev', None, ['all']),
                                             ('shipping', 'nova_tests', ['nova_tests'])]:
                code, details = build(config, target, quiet=True)
                self.assertEqual(code, 0)
                self.assertEqual(details['targets'], expected)
                self.assertEqual(run.call_args.args[0][3:], ['--target', *expected])

    def test_missing_shipping_tests_require_explicit_build(self):
        from .cmd_test import main
        from argparse import Namespace
        with tempfile.TemporaryDirectory() as folder, patch('nova_tools.cmd_test.REPO', Path(folder)), \
                patch('nova_tools.cmd_build.build') as build, patch('nova_tools.cmd_test.subprocess.run') as execute, \
                patch('nova_tools.cmd_test.summary') as summary:
            exe = exe_path(Path(folder), 'shipping')
            exe.parent.mkdir(parents=True)
            exe.touch()
            main(Namespace(rest=['--config', 'shipping']))
        build.assert_not_called()
        execute.assert_not_called()
        self.assertEqual(summary.call_args.args[1], 'not-built')
        self.assertIn('--target nova_tests', summary.call_args.kwargs['message'])
