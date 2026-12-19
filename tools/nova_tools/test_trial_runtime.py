import io
import json
from contextlib import redirect_stdout
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from .cmd_trial import main, runtime_identity
from .task_brief import compile_task


class TrialRuntime(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.project = self.root / "project"
        (self.project / "src").mkdir(parents=True)
        (self.project / "nova.json").write_bytes(b'{"entry":"src/main.ts"}')
        (self.project / "src/main.ts").write_bytes(b"project source")
        (self.project / "brief.json").write_bytes(json.dumps(compile_task("Authored runtime regression")).encode("utf8"))
        self.plan = {"version": 1, "events": [{"frame": 1, "type": "key"}],
                     "checks": [{"frame": 2, "eval": "ready", "equals": True}]}
        (self.project / "input.json").write_bytes(json.dumps(self.plan).encode("utf8"))
        self.repo = self.root / "repo"
        (self.repo / "lib/shaders").mkdir(parents=True)
        self.library = self.repo / "lib/shaders/probe.slang"
        self.library.write_bytes(b"original shader")
        self.exe = self.repo / "nova.exe"
        self.exe.write_bytes(b"original binary")
        self.mutate = lambda: None
        for patcher in [patch("nova_tools.cmd_trial.REPO", self.repo),
                        patch("nova_tools.cmd_trial.source_version", return_value="test"),
                        patch("nova_tools.cmd_trial.exe_path", return_value=self.exe),
                        patch("nova_tools.cmd_trial.subprocess.check_output", return_value=b'{"version":"test"}'),
                        patch("nova_tools.cmd_trial.run_engine", side_effect=self.engine)]:
            patcher.start(); self.addCleanup(patcher.stop)

    def engine(self, project, flags, timeout):
        shot = project / ".nova/shots/frame.png"
        shot.parent.mkdir(parents=True, exist_ok=True)
        shot.write_bytes(b"mock pixels")
        self.mutate()
        check = {"frame": 2, "eval": "ready", "expected": True, "actual": True, "ok": True}
        return 0, {"frames": 2, "shots": [str(shot)], "script": {"faulted": False}, "exit": 0, "result": "ok",
                   "deterministic": True, "validation": {"errors": 0},
                   "replay": {"checks": 1, "failed": 0, "results": [check]}}, "unit engine log"

    def invoke(self, *flags):
        output = io.StringIO()
        with redirect_stdout(output):
            code = main(SimpleNamespace(rest=[str(self.project), *(flags or ["--replay", "input.json"])]))
        return code, json.loads(output.getvalue())

    def test_public_library_is_retained_and_identity_observed(self):
        code, value = self.invoke()
        self.assertEqual(code, 0)
        report = Path(value["report"])
        row = json.loads(report.read_bytes())
        self.assertEqual(row["schema"], 3)
        self.assertEqual(row["runtime_sha256"], runtime_identity(row["runtime"]))
        self.assertEqual((report.parent / "runtime/library/shaders/probe.slang").read_bytes(), b"original shader")
        self.assertTrue(row["stable_runtime_inputs"])
        self.assertTrue(row["stable_project_inputs"])

    def test_changed_shader_during_run_is_not_a_candidate(self):
        self.mutate = lambda: self.library.write_bytes(b"changed shader")
        code, value = self.invoke()
        self.assertEqual(code, 2)
        row = json.loads(Path(value["report"]).read_bytes())
        self.assertFalse(row["runnable"])
        self.assertTrue(row["stable_project_inputs"])
        self.assertFalse(row["stable_runtime_inputs"])
        self.assertIn("runtime_inputs_changed", [item["kind"] for item in value["findings"]])

    def test_changed_binary_during_run_is_retained_as_failure(self):
        self.mutate = lambda: self.exe.write_bytes(b"changed executable")
        code, value = self.invoke()
        self.assertEqual(code, 2)
        self.assertIsNone(value["first_runnable"])
        self.assertTrue(Path(value["report"]).is_file())

    def test_missing_executable_after_run_is_a_recorded_failure(self):
        self.mutate = self.exe.unlink
        code, value = self.invoke()
        self.assertEqual(code, 2)
        self.assertFalse(value["stable_runtime_inputs"])
        self.assertTrue(Path(value["report"]).is_file())

    def test_between_run_changes_have_separate_status_groups(self):
        self.assertEqual(self.invoke()[0], 0)
        self.library.write_bytes(b"new authored implementation")
        code, value = self.invoke("--replay", "input.json", "--final")
        self.assertEqual(code, 0)
        row = json.loads(Path(value["report"]).read_bytes())
        self.assertFalse(row["runtime_matches_first_in_plan"])
        self.assertEqual(row["first_runnable_in_plan"], 1)
        code, status = self.invoke("--status")
        self.assertEqual(code, 0)
        revisions = status["replay_revisions"][0]["runtime_revisions"]
        self.assertEqual(len(revisions), 2)
        self.assertEqual([item["attempts"] for item in revisions], [[1], [2]])
        self.assertEqual(revisions[1]["deliveries"], [2])

    def test_changed_archived_library_rejects_history(self):
        code, value = self.invoke()
        saved = Path(value["report"]).parent / "runtime/library/shaders/probe.slang"
        saved.write_bytes(b"changed saved source")
        self.assertEqual(self.invoke("--status")[0], 5)

    def test_changed_recorded_runtime_identity_rejects_history(self):
        code, value = self.invoke()
        report = Path(value["report"])
        row = json.loads(report.read_bytes())
        row["runtime"]["binary_sha256"] = "unknown"
        report.write_bytes(json.dumps(row).encode("utf8"))
        self.assertEqual(self.invoke("--status")[0], 5)

    def test_status_uses_only_retained_files(self):
        self.assertEqual(self.invoke()[0], 0)
        with patch("nova_tools.cmd_trial.exe_path", side_effect=AssertionError("engine accessed")), \
             patch("nova_tools.cmd_trial.runtime_snapshot", side_effect=AssertionError("current library accessed")):
            self.assertEqual(self.invoke("--status")[0], 0)

    def test_extra_file_in_retained_library_rejects_history(self):
        code, value = self.invoke()
        (Path(value["report"]).parent / "runtime/library/extra.ts").write_bytes(b"unexpected source")
        self.assertEqual(self.invoke("--status")[0], 5)

    def test_legacy_runtime_is_explicitly_unknown(self):
        code, value = self.invoke()
        report = Path(value["report"])
        row = json.loads(report.read_bytes())
        row["schema"] = 2
        for name in list(row):
            if name.startswith("runtime") or name in ("stable_project_inputs", "stable_runtime_inputs"):
                del row[name]
        report.write_bytes(json.dumps(row).encode("utf8"))
        code, status = self.invoke("--status")
        self.assertEqual(code, 0)
        revision = status["replay_revisions"][0]["runtime_revisions"][0]
        self.assertIsNone(revision["runtime_sha256"])
        self.assertFalse(revision["coverage_known"])
