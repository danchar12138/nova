"""Diagnostic success cannot become a claim about a game's quality."""
import contextlib
import io
import json
import re
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from . import cli, cmd_package, cmd_review
from .assessment import run_coverage, technical_assessment
from .common import summary
from .cmd_new import instantiate


class AssessmentTests(unittest.TestCase):
    def test_diagnostic_commands_declare_scope_on_success_and_failure(self):
        for command in ("check", "test", "review", "record", "trial", "package", "accept", "look", "asset", "asset doctor", "asset validate", "asset gen", "asset inspect", "inspect", "run", "cook"):
            for result, code in (("ok", 0), ("failed", 2), ("usage-error", 5)):
                with self.subTest(command=command, result=result), contextlib.redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(summary(command, result, code, assessment={"product_quality_assessed": True}), code)
                    payload = json.loads(out.getvalue())
                    self.assertEqual(payload["assessment"], technical_assessment())
                    self.assertEqual(payload["result"], result)
                    self.assertEqual(payload["exit"], code)

    def test_assessment_is_fresh_and_version_is_not_a_diagnostic(self):
        first = technical_assessment()
        first["product_quality_assessed"] = True
        self.assertFalse(technical_assessment()["product_quality_assessed"])
        with contextlib.redirect_stdout(io.StringIO()) as out:
            summary("version", "ok", 0)
        self.assertNotIn("assessment", json.loads(out.getvalue()))

    def test_unknown_coverage_is_distinct_from_zero(self):
        self.assertIsNone(run_coverage({})["replay_events_queued"])
        self.assertIsNone(run_coverage({})["audio_usage"])
        coverage = run_coverage(dict(frames=30, replay=dict(events_queued=0, checks=0), audio_usage=dict(plays=0)))
        self.assertEqual(coverage["replay_events_queued"], 0)
        self.assertEqual(coverage["assertions_executed"], 0)
        self.assertEqual(coverage["audio_usage"]["plays"], 0)

    def test_review_replay_honors_explicit_length_and_detects_truncation(self):
        result = dict(result="ok", exit=0, frames=30, sim_frames=30, replay=dict(complete=True, failed=0, checks=2))
        with patch.object(cmd_review, "exe_path", return_value=Path(__file__)), \
                patch.object(cmd_review, "run_engine", return_value=(0, result, "")) as run:
            for frames in (30, None):
                report = cmd_review.Review()
                self.assertTrue(cmd_review.dynamic_review(Path.cwd(), report, {}, frames, ["input=events.json"]))
                self.assertEqual("frames=30" in run.call_args.args[1], frames is not None)
                self.assertEqual(report.metrics["coverage"]["assertions_executed"], 2)
                self.assertFalse(report.metrics["live_snapshot"])
            result["replay"]["complete"] = False
            self.assertFalse(cmd_review.dynamic_review(Path.cwd(), report, {}, 30, ["input=events.json"]))

    def test_command_help_never_launches_or_packages_a_project(self):
        for command in cli.PASSTHROUGH:
            forms = [[command, flag] for flag in ('-h', '--help')]
            if command in cli.PROJECT:
                forms.extend([[command, 'project', flag] for flag in ('-h', '--help')])
            for arguments in forms:
                with self.subTest(arguments=arguments), contextlib.redirect_stdout(io.StringIO()) as out:
                    with patch.object(cli, "dispatch", side_effect=AssertionError("help must not execute a command")):
                        with self.assertRaises(SystemExit) as stopped:
                            cli.main(arguments)
                    self.assertEqual(stopped.exception.code, 0)
                    self.assertIn("technical and engineering diagnostics", " ".join(out.getvalue().split()))
                    self.assertIn("working model", " ".join(out.getvalue().split()))

    def test_runtime_contract_matches_native_parser_and_cli(self):
        source = (cli.REPO / "native/app/src/options.cpp").read_text(encoding="utf-8")
        native = re.findall(r'case Option::(\w+):', source)
        bindings = (cli.REPO / 'native/app/src/run_options.def').read_text(encoding='utf-8')
        self.assertCountEqual(native, re.findall(r'NOVA_RUN_OPTION\((\w+),', bindings))
        self.assertEqual(len(native), len(cli.runtime_options('run')))
        self.assertEqual(cli.normalize("run", ["--frames", "4", "--autoshot=2", "res=64x64"]),
                         ["frames=4", "autoshot=2", "res=64x64"])
        for args in (["--frames"], ["frames=4", "--frames=3"], ["--width", "8"], ["--bad=1"]):
            with self.assertRaises(ValueError):
                cli.normalize("run", args)
        with contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(cli.main(["record", "--help", "--json"]), 0)
        options = json.loads(output.getvalue())["options"]
        self.assertIn("audio", options)
        self.assertNotIn("autoshot", options)

    def test_implicit_project_and_background_command_share_one_route(self):
        with tempfile.TemporaryDirectory() as temp:
            project = Path(temp) / "a=b"
            instantiate("blank", project)
            with patch.object(Path, "cwd", return_value=project), patch("nova_tools.cmd_job.main", return_value=0) as job:
                for prefix in ([], [str(project)]):
                    self.assertEqual(cli.main(["record", *prefix, "--frames", "3", "--async"]), 0)
                    root, key, *args = job.call_args.args[0].rest
                    self.assertEqual(root, str(project))
                    self.assertRegex(key, "^[0-9a-f]{12}$")
                    self.assertEqual(args, ["record", "frames=3"])
            self.assertFalse((project / ".nova").exists())

    def test_error_lookups_do_not_diagnose_bad_parameters_as_gpu_failures(self):
        for code, expected in (("0001", "input"), ("0006", "GPU")):
            with contextlib.redirect_stdout(io.StringIO()) as output:
                self.assertEqual(cli.main(["api", "NV-RENDER-" + code]), 0)
            report = json.loads(output.getvalue())
            self.assertEqual(report["nova"], "api")
            self.assertIn(expected, report["message"])

    def test_empty_invocation_is_the_current_tool_directory(self):
        with contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(cli.main([]), 0)
        info = json.loads(output.getvalue())
        self.assertEqual(info['map_args'], ['api'])
        self.assertEqual(set(info['commands']), set(cli.children(cli.build_parser())))
        self.assertEqual(set(info['commands']), set(info['help_args']))

    def test_new_workspace_is_only_the_executable_starter(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / "project"
            instantiate("blank", root)
            self.assertTrue((root / "AGENTS.md").is_file())
            self.assertEqual(len([p for p in root.rglob("*") if p.is_file()]), 5)
            self.assertTrue((root / "ENGINE-GUIDE.md").is_file())

    def test_package_verification_report_keeps_its_technical_scope(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            package = root / "package"
            package.mkdir()
            report = {"out": str(package), "name": "sample", "project": str(root)}
            with patch.object(cmd_package, "verify_run", return_value={"ok": True}):
                checked = cmd_package.verify(report, {}, ())
            self.assertTrue(checked["ok"])
            self.assertEqual(checked["assessment"], technical_assessment())
            self.assertEqual(checked["verification_scope"]["project_replays"], 0)
            retained = json.loads((Path(checked["evidence_dir"]) / "report.json").read_bytes())
            self.assertEqual(retained, checked)
