import json
import io
from contextlib import redirect_stdout
from types import SimpleNamespace
from unittest.mock import patch
from pathlib import Path
import tempfile
import unittest
from copy import deepcopy

from .cmd_trial import UsageError, coverage, digest, history, replay_frames, describe_history, diagnostics, main


class ReplayEvidence(unittest.TestCase):
    def setUp(self):
        self.plan = {"version": 1, "events": [{"frame": 2, "type": "key"}], "checks": [
            {"frame": 20, "eval": "hit", "equals": True}, {"frame": 20, "eval": "score", "equals": 1}]}
        self.result = {"replay": {"checks": 2, "failed": 0, "results": [
            {"frame": 20, "eval": "hit", "expected": True, "actual": True, "ok": True},
            {"frame": 20, "eval": "score", "expected": 1, "actual": 1, "ok": True}]}}

    def test_early_clean_exit_cannot_certify_assertions(self):
        self.assertFalse(coverage(self.plan, {"replay": {"checks": 0, "failed": 0, "results": []}}))
        self.assertTrue(coverage(self.plan, self.result))
        for key, value in (("frame", 19), ("eval", "different"), ("expected", 1), ("ok", False)):
            result = deepcopy(self.result)
            result["replay"]["results"][0][key] = value
            self.assertFalse(coverage(self.plan, result))

    def test_no_unobserved_tail_or_empty_input(self):
        self.assertEqual(replay_frames(self.plan), 20)
        for events in ([], [{"frame": 21}], [{"frame": 3}, {"frame": 2}]):
            with self.assertRaises(UsageError):
                replay_frames({**self.plan, "events": events})

    def test_pending_and_changed_history(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / "pending-aborted").mkdir()
            self.assertEqual(history(root, "request", "1.4.0"), [])
            folder = root / "000001"
            (folder / "source").mkdir(parents=True)
            row = {"request_sha256": "request", "replay_sha256": "replay", "attempt": 1,
                   "version": "1.4.0", "runnable": True, "source": {"main.ts": digest(b"src")},
                   "capture_sha256": digest(b"pixels")}
            (folder / "report.json").write_bytes(json.dumps(row).encode())
            (folder / "source/main.ts").write_bytes(b"src")
            (folder / "capture.png").write_bytes(b"pixels")
            self.assertEqual(history(root, "request", "1.4.0"), [row])
            view = describe_history(root, [row, {**row, "attempt": 2, "replay_sha256": "other"}])
            self.assertEqual(view["first_runnable"], 1)
            self.assertEqual(len(view["replay_revisions"]), 2)
            self.assertEqual(view["replay_revisions"][1]["first_runnable"], 2)
            (folder / "source/main.ts").write_bytes(b"changed")
            with self.assertRaises(UsageError):
                history(root, "request", "1.4.0")


    def test_empty_history_is_read_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "missing"
            self.assertEqual(history(missing, "request", "1.4.0"), [])
            self.assertIsNone(describe_history(missing, [])["latest"])
            self.assertFalse(missing.exists())

    def test_status_separates_replays_and_preserves_first_candidate(self):
        rows = [{"attempt": 1, "runnable": True, "passed": False, "delivery": False, "replay_sha256": "original"},
                {"attempt": 2, "runnable": True, "passed": True, "delivery": True, "replay_sha256": "revised",
                 "binary_sha256": "binary", "findings": []},
                {"attempt": 3, "runnable": False, "passed": False, "delivery": False, "replay_sha256": "original"}]
        view = describe_history(Path("root"), rows, "revised")
        self.assertEqual(view["attempts"], 3)
        self.assertEqual(view["selected_attempts"], 1)
        self.assertEqual(view["first_runnable"], 1)
        self.assertEqual(view["latest"]["attempt"], 2)
        self.assertEqual(view["replay_revisions"][0]["deliveries"], [2])
        self.assertEqual(view["replay_revisions"][0]["binary_sha256"], ["binary"])
        self.assertTrue(view["observation_only"])
        self.assertFalse(view["independent_evaluation"])
        legacy = describe_history(Path("root"), rows, "original")
        self.assertIsNone(legacy["latest"]["findings"])
        self.assertFalse(legacy["latest"]["diagnostics_available"])

    def test_diagnostics_lists_missing_and_failed_checks(self):
        result = deepcopy(self.result)
        result.update(frames=20, script={"faulted": False}, result="ok", exit=0,
                      deterministic=True, validation={"errors": 0})
        result["replay"].update(protocol=1, complete=True, events_planned=1, events_queued=1, events_frame_ack=1, checks_planned=2)
        self.assertEqual(diagnostics(self.plan, result, 0, 20, True, True), [])
        result["replay"]["results"][0].update(ok=False, actual=False)
        result["replay"]["results"].pop()
        issues = diagnostics(self.plan, result, 2, 20, False, False)
        checks = [item for item in issues if item["kind"] == "replay_check"]
        self.assertEqual(len(checks), 2)
        self.assertFalse(checks[0]["observed"]["actual"])
        self.assertIsNone(checks[1]["observed"])
        self.assertIn("inputs_changed", [item["kind"] for item in issues])
        self.assertIn("capture_missing", [item["kind"] for item in issues])

    def test_failed_attempt_sources_are_still_verified(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            folder = root / "000001"
            (folder / "source").mkdir(parents=True)
            (folder / "source/input.json").write_bytes(b"original")
            row = {"schema": 2, "request_sha256": "request", "replay_sha256": digest(b"original"),
                   "replay_path": "input.json", "attempt": 1, "version": "1.4.0", "runnable": False,
                   "source": {"input.json": digest(b"original")}}
            (folder / "report.json").write_text(json.dumps(row), encoding="utf8")
            self.assertEqual(history(root, "request", "1.4.0"), [row])
            (folder / "source/input.json").write_bytes(b"changed")
            with self.assertRaises(UsageError):
                history(root, "request", "1.4.0")


    def test_status_never_needs_a_built_engine(self):
        from .task_brief import compile_task
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "brief.json").write_text(json.dumps(compile_task("test request")), encoding="utf8")
            output = io.StringIO()
            with patch("nova_tools.cmd_trial.exe_path", side_effect=AssertionError("status attempted engine access")):
                with redirect_stdout(output):
                    code = main(SimpleNamespace(rest=[str(root), "--status"]))
            view = json.loads(output.getvalue())
            self.assertEqual(code, 0)
            self.assertEqual(view["result"], "empty")
            self.assertTrue(view["observation_only"])
            self.assertFalse((root / ".nova").exists())

    def test_status_rejects_delivery_option(self):
        with redirect_stdout(io.StringIO()):
            self.assertEqual(main(SimpleNamespace(rest=["unused", "--status", "--final"])), 5)
            self.assertEqual(main(SimpleNamespace(rest=["unused"])), 5)
