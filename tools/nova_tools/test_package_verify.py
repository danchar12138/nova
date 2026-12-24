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
        self.receipt = dict(protocol=1, complete=True, events_planned=1, events_queued=1, events_frame_ack=1, checks_planned=1,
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

    def test_variant_recording_follows_frozen_replay_not_preview_duration_or_live_file(self):
        raw = self.path.read_bytes()
        probes = pkg.verification_inputs(self.project, ["tests/press.json"] * 2)
        self.path.write_bytes(b"{}")

        def run(exe, args, **kwargs):
            if "headless=1" not in args:
                self.assertIn("frames=2", args)
                return 0, {"frames": 2}, "", ""
            self.assertIn("frames=4", args)
            self.assertFalse(any(arg.startswith("seed=") for arg in args))
            replay = Path(next(arg[6:] for arg in args if arg.startswith("input=")))
            self.assertEqual(replay.read_bytes(), raw)
            return 0, {"frames": 4, "replay": self.receipt}, "", ""

        with patch.object(pkg, "run_exe", side_effect=run) as launch:
            _, _, result = pkg.record_runs(self.project, {}, self.project, 2, probes)
            self.assertEqual(launch.call_count, 2)
            self.assertEqual(result["runs"][1]["verification_replay_sha256"], hashlib.sha256(raw).hexdigest())
            self.receipt.update(events_planned=0, events_queued=0, events_frame_ack=0)
            with self.assertRaisesRegex(RuntimeError, "dispatch differs"):
                pkg.record_runs(self.project, {}, self.project, 2, probes)
        for flags in [["--config", "dev"], ["--frames", "0"]]:
            with self.assertRaises(ValueError):
                pkg.parse(self.cmd + flags)

    def test_no_implicit_probe_or_external_project_read(self):
        self.assertEqual(pkg.verification_inputs(self.project, []), [])
        for path in ["../input.json", str(self.path), ".nova/replay.json", "input.txt"]:
            with self.assertRaises(ValueError):
                pkg.verification_inputs(self.project, [path])
        self.plan["events"][0]["frame"] = 5
        self.path.write_bytes(json.dumps(self.plan).encode())
        with self.assertRaisesRegex(ValueError, "last input"):
            pkg.verification_inputs(self.project, ["tests/press.json"])

    def test_graphics_declaration_is_strict_and_empty_runtime_removes_vendor_dlls(self):
        for modes in [[], ["raster", "raster"], ["pt"], "pt", ["raster", {}]]:
            with self.assertRaises(ValueError):
                pkg.graphics_config({"graphics": {"modes": modes}})
        with self.assertRaises(ValueError):
            pkg.graphics_config({"package": {"runtime": ["unknown"]}})
        with patch.object(pkg, "SHIPPING_BIN", Path(self.report["out"])):
            for dll in ("sl.common", "nvngx_dlss", "amd_fidelityfx_loader", "v8"):
                (pkg.SHIPPING_BIN / (dll + ".dll")).touch()
            self.assertEqual([p.name for p, _ in pkg.runtime_files([])], ["v8.dll"])
            self.assertEqual(len(pkg.runtime_files()), 4)

    def test_hdr_config_matches_renderer_bounds(self):
        pkg.graphics_config({"render": {"hdr": "pq", "peakNits": "auto", "paperWhiteNits": 1000}})
        for key, bad in [("hdr", "invalid"), ("peakNits", 79), ("paperWhiteNits", 1001), ("paperWhiteNits", "203")]:
            with self.assertRaisesRegex(ValueError, key):
                pkg.graphics_config({"render": {key: bad}})

    def test_modes_record_separately_and_reject_substitution_in_clean_copy(self):
        spec = {"graphics": {"modes": ["pt", "hybrid", "raster"]}, "render": {"mode": "pt"},
                "package": {"record": [["input=tests/press.json"]]}}
        def launch(exe, args, **kwargs):
            mode = next((arg[5:] for arg in args if arg.startswith("mode=")), "pt")
            return 0, {"graphics": {"mode": mode}, "replay": self.receipt}, "", ""
        with patch.object(pkg, "run_exe", side_effect=launch):
            _, _, report = pkg.record_runs(self.project, spec, self.project, 3)
        self.assertEqual([r["args"] for r in report["runs"]], [[], ["input=tests/press.json"], ["mode=hybrid"], ["mode=raster"]])
        def substituted(*args, **kwargs):
            rc, result, out, err = self.launch(*args, **kwargs)
            result["graphics"] = {"mode": "pt"}
            return rc, result, out, err
        with patch.object(pkg, "run_exe", side_effect=substituted):
            result = pkg.verify(self.report, spec)
        self.assertFalse(result["ok"])
        self.assertTrue(result["modes"]["pt"]["ok"])
        self.assertFalse(result["modes"]["hybrid"]["ok"])

    def test_zero_exit_partial_recording_is_not_success(self):
        for change in [dict(complete=False), dict(protocol=True), dict(checks=0), dict(events_queued=False),
                       dict(events_frame_ack=0), dict(events_frame_ack=True), dict(results=[]), dict(failed=1), dict(events_planned=2)]:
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
            self.assertEqual(good["verification_scope"]["project_replays_with_receipt"], 1)
            self.assertEqual(good["replays"][0]["coverage"]["assertions_executed"], 1)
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


    def test_verification_keeps_distinct_complete_records(self):
        with patch.object(pkg, "run_exe", side_effect=self.launch):
            a = pkg.verify(self.report, {}, pkg.verification_inputs(self.project, ["tests/press.json"]))
            folder_a = Path(a["evidence_dir"])
            before = (folder_a / "report.json").read_bytes()
            b = pkg.verify(self.report, {})
        self.assertNotEqual(a["evidence_dir"], b["evidence_dir"])
        self.assertEqual((folder_a / "report.json").read_bytes(), before)
        self.assertTrue((folder_a / "smoke/engine.json").is_file())
        self.assertTrue((folder_a / "smoke/logs/run-1.jsonl").is_file())
        self.assertEqual((folder_a / "replay-1/input.json").read_bytes(), self.path.read_bytes())
        self.assertTrue(Path(a["screenshot"]).is_relative_to(folder_a))
        self.assertFalse(a["independent_evaluation"])
        self.assertEqual(json.loads(before)["ok"], True)

    def test_failed_verification_keeps_engine_result_and_logs(self):
        self.receipt["failed"] = 1
        with patch.object(pkg, "run_exe", side_effect=self.launch):
            result = pkg.verify(self.report, {})
        self.assertFalse(result["ok"])
        folder = Path(result["evidence_dir"])
        self.assertEqual(json.loads((folder / "smoke/engine.json").read_bytes())["replay"]["failed"], 1)
        self.assertFalse(json.loads((folder / "report.json").read_bytes())["ok"])

    def test_copy_input_change_is_detected(self):
        src = Path(self.report["out"]) / "game.exe"
        src.write_bytes(b"before")
        def changed(*args, **kwargs):
            src.write_bytes(b"after")
            return self.launch(*args, **kwargs)
        with patch.object(pkg, "run_exe", side_effect=changed):
            result = pkg.verify(self.report, {})
        self.assertFalse(result["ok"])
        self.assertFalse(result["stable_package_inputs"])

    def test_cli_persists_success_and_failure_in_latest_report(self):
        import contextlib
        import io
        from types import SimpleNamespace
        (self.project / 'nova.json').write_text('{}', encoding='utf8')
        for failed in [0, 1]:
            self.receipt["failed"] = failed
            report = dict(self.report)
            with patch.object(pkg, "package", return_value=(report, {})), patch.object(pkg, "run_exe", side_effect=self.launch):
                stdout = io.StringIO()
                with contextlib.redirect_stdout(stdout):
                    code = pkg.main(SimpleNamespace(rest=[str(self.project), "--verify"]))
            saved = json.loads((Path(report["out"]).parent / "game.package.json").read_bytes())
            self.assertEqual(code, 2 if failed else 0)
            self.assertEqual(saved["verify"]["ok"], not failed)
            self.assertEqual(saved["verification_status"], "failed" if failed else "passed")
            self.assertEqual(saved["verify"], json.loads(stdout.getvalue().splitlines()[-1])["verify"])

    def test_soak_does_not_turn_missing_measurements_into_a_pass(self):
        import contextlib
        import io
        from types import SimpleNamespace
        from . import package_soak
        (self.project / "nova.json").write_text('{"name":"game"}', encoding="utf-8")
        directory = self.project / ".nova/package/game"
        (directory / "data").mkdir(parents=True)
        (directory / "game.exe").touch()
        (directory / "data/game.pak").touch()
        for crashes, growth in [(0, None), (0, 50), (1, None)]:
            result = dict(crashes=crashes, max_private_growth_pct=growth, max_vram_growth_pct=growth, segments=[])
            with patch.object(package_soak, "soak", return_value=result):
                stdout = io.StringIO()
                with contextlib.redirect_stdout(stdout):
                    code = pkg.main(SimpleNamespace(rest=[str(self.project), "--soak", "1"]))
            row = json.loads(stdout.getvalue().splitlines()[-1])
            self.assertEqual(code, 2 if crashes else 0)
            self.assertEqual(row["result"], "soak-failed" if crashes else "soak-recorded")
            self.assertEqual(row["memory_acceptance"], "not-evaluated")
            self.assertEqual(row["max_private_growth_pct"], growth)
