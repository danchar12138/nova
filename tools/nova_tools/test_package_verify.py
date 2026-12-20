"""Verify the release gates without a GPU; project replays use the trial protocol."""
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from . import cmd_package as pkg


class PackageVerificationTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.project = Path(work.name).resolve()
        out = self.project / "game"
        out.mkdir()
        self.report = dict(out=str(out), exe=str(out / "game.exe"), name="game", project=str(self.project))
        self.plan = dict(version=1, events=[dict(frame=1, type="key", key="w", down=True)],
                         checks=[dict(frame=4, eval="ready", equals=True)])
        self.path = self.project / "tests" / "press.json"
        self.path.parent.mkdir()
        self.path.write_bytes(json.dumps(self.plan).encode())
        self.cmd = [str(self.project), "--verify-replay", "tests/press.json"]
        self.receipt = dict(protocol=1, complete=True, events_planned=1, events_queued=1, checks_planned=1,
                            checks=1, failed=0, results=[dict(frame=4, eval="ready", expected=True, actual=True, ok=True)])

    def test_repeated_probes_imply_verification_and_snapshot_before_build(self):
        opts = pkg.parse(self.cmd + ["--verify-replay", "tests/press.json"])
        self.assertTrue(opts["verify"])
        probes = pkg.verification_inputs(opts["project"], opts["replays"])
        raw = self.path.read_bytes()
        self.path.write_bytes(b"{}")
        self.assertEqual(probes, [(raw, self.plan, 4)] * 2)
        self.assertNotIn("tests/press.json", pkg.project_files(self.project, []))
        for args in [self.cmd[:-1], self.cmd + ["--soak", "10"], self.cmd[:-1] + ["--verify"]]:
            with self.assertRaises(ValueError):
                pkg.parse(args)

    def test_no_implicit_probe_or_external_project_read(self):
        self.assertEqual(pkg.verification_inputs(self.project, []), [])
        for path in ["../input.json", str(self.path), ".nova/replay.json", "input.txt"]:
            with self.assertRaises(ValueError):
                pkg.verification_inputs(self.project, [path])
        self.plan["events"][0]["frame"] = 5
        self.path.write_bytes(json.dumps(self.plan).encode())
        with self.assertRaisesRegex(ValueError, "last input"):
            pkg.verification_inputs(self.project, ["tests/press.json"])

    def test_zero_exit_partial_recording_is_not_success(self):
        for change in [dict(complete=False), dict(protocol=True), dict(checks=0), dict(events_queued=False),
                       dict(results=[]), dict(failed=1), dict(events_planned=2)]:
            result = {"replay": dict(self.receipt, **change)}
            with patch.object(pkg, "run_exe", return_value=(0, result, "", "")), self.assertRaisesRegex(RuntimeError, "incomplete"):
                pkg.record_runs(self.project, {"package": {"record": [["input=tests/press.json"]]}}, self.project, 3)

    def launch(self, exe, args, **kwargs):
        user = Path(next(a.split("=", 1)[1] for a in args if a.startswith("run-dir=")))
        self.assertFalse(user.exists())
        (user / "logs").mkdir(parents=True)
        (user / "logs/run-1.jsonl").write_bytes(b"shader warm-up finished")
        shot = user / "test.png"
        shot.write_bytes(b"capture")
        result = dict(shots=[str(shot)], exit=0, result="ok", deterministic=True, frames=4, validation=dict(errors=0),
                      script=dict(faulted=False), gpu_command_errors=0, replay=self.receipt)
        return 0, result, "", ""

    def test_replay_not_decided_by_startup_or_process_exit(self):
        probes = pkg.verification_inputs(self.project, ["tests/press.json"])
        with patch.object(pkg, "run_exe", side_effect=self.launch) as run:
            good = pkg.verify(self.report, {}, probes)
            self.assertTrue(good["ok"])
            self.assertEqual(good["replays"][0]["replay_sha256"], hashlib.sha256(self.path.read_bytes()).hexdigest())
            self.assertIn("autoshot=4", run.call_args.args[1])
            self.assertFalse(any(a.startswith("seed=") for a in run.call_args.args[1]))
            self.receipt["results"][0]["actual"] = 1  # not true, even if a stale report says ok
            bad = pkg.verify(self.report, {}, probes)
            self.assertTrue(bad["smoke_ok"])
            self.assertFalse(bad["ok"])
            self.assertEqual(bad["replays"][0]["findings"][0]["kind"], "replay_check")

    def test_unavailable_image_comparison_and_compilers_fail(self):
        with patch.object(pkg, "run_exe", side_effect=self.launch):
            for name in ("slang.dll", "DXCompiler.dll", "dxil.dll"):
                dll = Path(self.report["out"]) / name
                dll.touch()
                self.assertFalse(pkg.verify(self.report, {})["ok"])
                dll.unlink()
            (self.project / "golden").mkdir()
            (self.project / "golden/default.png").touch()
            with patch.object(pkg, "flip_compare", return_value={"result": "error"}):
                self.assertFalse(pkg.verify(self.report, {})["ok"])
            with patch.object(pkg, "flip_compare", side_effect=FileNotFoundError()):
                self.assertFalse(pkg.verify(self.report, {})["ok"])
            with patch.object(pkg, "flip_compare", return_value={"mean": 0.001}):
                self.assertTrue(pkg.verify(self.report, {})["ok"])
