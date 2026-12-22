import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from .cmd_test import parse, run_ts_tests
from .engine_run import EngineStartError


class TypeScriptRunnerFailures(unittest.TestCase):
    def run_case(self, engine, timeout=1000, startup=None, **options):
        with tempfile.TemporaryDirectory() as td:
            project = Path(td)
            (project / "tests").mkdir()
            (project / "tests/unit.test.ts").write_text("export {};\n", encoding="utf8")
            if startup:
                (project / ".nova").mkdir()
                (project / ".nova/run.stderr.txt").write_text("Original compiler location tests/unit.test.ts:2:3", encoding="utf8")
            with patch("nova_tools.cmd_test.RunningEngine", return_value=engine, side_effect=startup):
                return run_ts_tests(project, timeout=timeout, **options)

    def fake(self, stderr="", exit_code=0, report=None):
        engine = Mock()
        engine.alive.return_value = True
        engine.stderr_text.return_value = stderr
        engine.finish.return_value = (exit_code, {"exit": exit_code})
        engine.ctl.call.side_effect = lambda method, params: report if params["code"] == "globalThis.__novaTests" else ({"done": True} if report else None)
        return engine

    def test_startup_failure_retains_structured_engine_error_and_source(self):
        summary = {"result": "script-error", "error": "NV-SCRIPT-0001", "message": "Unexpected token", "exit": 1}
        result = self.run_case(None, startup=EngineStartError(1, summary))
        self.assertEqual(result["phase"], "startup")
        self.assertEqual(result["engine_exit"], 1)
        self.assertEqual(result["engine"], summary)
        self.assertIn("tests/unit.test.ts:2:3", result["error"])
        self.assertIn("Unexpected token", result["error"])

    def test_other_startup_exceptions_remain_errors(self):
        result = self.run_case(None, startup=RuntimeError("pipe unavailable"))
        self.assertEqual(result["phase"], "startup")
        self.assertIn("pipe unavailable", result["error"])

    def test_completed_report_with_failed_shutdown_is_not_success(self):
        report = {"done": True, "passed": 1, "failed": 0, "skipped": 0, "tests": []}
        engine = self.fake(exit_code=1, report=report)
        result = self.run_case(engine)
        self.assertEqual(result["phase"], "shutdown")
        self.assertEqual(result["engine_exit"], 1)
        self.assertEqual(result["engine"], {"exit": 1})
        self.assertEqual(result["test_report"], report)
        self.assertIn("exit 1", result["error"])
        engine.finish.assert_called_once()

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
        engine.alive.return_value = False
        result = self.run_case(engine)
        self.assertIn("exit 7", result["error"])
        self.assertIn("runtime failed", result["error"])
        engine.finish.assert_called_once()

    def test_report_read_failure_still_finishes_and_keeps_the_original_error(self):
        engine = self.fake()
        engine.ctl.call.side_effect = [{"done": True}, RuntimeError("report pipe closed")]
        result = self.run_case(engine)
        self.assertEqual(result["phase"], "report")
        self.assertIn("report pipe closed", result["error"])
        engine.finish.assert_called_once()

    def test_timeout_is_preserved_for_tests_that_really_need_time(self):
        engine = self.fake()
        with patch("nova_tools.cmd_test.wait_for", return_value=None) as wait:
            result = self.run_case(engine, timeout=1234)
        self.assertIn("did not finish", result["error"])
        self.assertEqual(wait.call_args.kwargs["timeout"], 1234)
        engine.finish.assert_called_once()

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
        self.assertEqual(parse(["project"])["timeout"], 180)
        for value in ("0", "-1", "nan", "inf", "no"):
            with self.assertRaises(ValueError):
                parse(["project", "--timeout", value])

    def test_timeout_retains_partial_progress(self):
        engine = self.fake()
        progress = {"done": False, "passed": 3, "failed": 1, "current": "pending"}
        engine.ctl.call.return_value = progress
        engine.ctl.call.side_effect = None
        with patch("nova_tools.cmd_test.wait_for", side_effect=lambda predicate, **kw: predicate()):
            result = self.run_case(engine, timeout=10)
        self.assertEqual(result["phase"], "timeout")
        self.assertEqual(result["progress"], progress)
        self.assertEqual(result["timeout_seconds"], 10)
