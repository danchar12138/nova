import json
from pathlib import Path
import tempfile
import unittest
from copy import deepcopy

from .cmd_trial import UsageError, coverage, digest, history, replay_frames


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
            self.assertEqual(history(root, "request", "replay", "1.4.0"), [])
            folder = root / "000001"
            (folder / "source").mkdir(parents=True)
            row = {"request_sha256": "request", "replay_sha256": "replay", "attempt": 1,
                   "version": "1.4.0", "runnable": True, "source": {"main.ts": digest(b"src")},
                   "capture_sha256": digest(b"pixels")}
            (folder / "report.json").write_bytes(json.dumps(row).encode())
            (folder / "source/main.ts").write_bytes(b"src")
            (folder / "capture.png").write_bytes(b"pixels")
            self.assertEqual(history(root, "request", "replay", "1.4.0"), [row])
            with self.assertRaises(UsageError):
                history(root, "request", "other", "1.4.0")
            (folder / "source/main.ts").write_bytes(b"changed")
            with self.assertRaises(UsageError):
                history(root, "request", "replay", "1.4.0")
