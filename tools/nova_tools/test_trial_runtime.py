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
                   "replay": {"protocol": 1, "events_planned": 1, "events_queued": 1, "events_frame_ack": 1, "checks_planned": 1,
                              "complete": True, "checks": 1, "failed": 0, "results": [check]}}, "unit engine log"

    def invoke(self, *flags):
        output = io.StringIO()
        with redirect_stdout(output):
            code = main(SimpleNamespace(rest=[str(self.project), *(flags or ["--replay", "input.json"])]))
        return code, json.loads(output.getvalue())

    def test_command_errors_are_not_hidden_by_success_or_coerced_to_zero(self):
        from .cmd_trial import outcome
        _, engine, _ = self.engine(self.project, [], 60)
        def check():
            return outcome(self.plan, engine, 0, 2, True, True)
        self.assertEqual(check(), (True, True))  # previous engine without a receipt
        for count in [1, -1, 0.0, False, "0", None]:
            engine["gpu_command_errors"] = count
            self.assertEqual(check(), (False, False))
        engine["gpu_command_errors"] = 0
        self.assertEqual(check(), (True, True))

    def test_review_needs_audited_candidate_delivery_and_real_png(self):
        out = self.root / "pair"
        flags = ("--audit", "--review-pair", str(out))
        self.assertEqual(self.invoke(*flags[1:])[0], 5)
        self.assertEqual(self.invoke(*flags)[0], 5)
        self.assertEqual(self.invoke()[0], 0)
        self.assertEqual(self.invoke(*flags)[0], 5)
        self.assertEqual(self.invoke("--replay", "input.json", "--final")[0], 0)
        self.assertEqual(self.invoke(*flags)[0], 5)  # mocked screenshot is not a PNG
        self.assertFalse(out.exists())

    def png(self, rgba):
        from PIL import Image, PngImagePlugin
        chunks = PngImagePlugin.PngInfo()
        chunks.add_text("Comment", "private project secret")
        image = Image.new("RGBA", (3, 5), rgba)
        image.save(self.project / ".nova/shots/frame.png", pnginfo=chunks)

    def test_review_exports_only_pixels_with_randomized_mapping(self):
        import zipfile
        from PIL import Image
        for is_delivery in [False, True]:
            self.mutate = lambda: self.png((int(is_delivery), 72, 128, 255))
            self.assertEqual(self.invoke("--replay", "input.json", *(["--final"] if is_delivery else []))[0], 0)
        self.assertEqual(self.invoke("--audit", "--review-pair", str(self.project / "bad"))[0], 5)
        self.assertFalse((self.project / "bad").exists())
        for flip in [False, True]:
            out = self.root / str(flip)
            flags = ("--audit", "--review-pair", str(out))
            with patch("secrets.SystemRandom.shuffle", side_effect=lambda rows: rows.reverse() if flip else None):
                code, data = self.invoke(*flags)
            self.assertEqual(code, 0)
            receipt = data["review_pair"]
            self.assertFalse(receipt["independent_evaluation"] or receipt["same_pixels"])
            self.assertIsNone(receipt["scores"])
            private = json.loads((out / "private.json").read_bytes())
            self.assertEqual(private["sources"]["A"]["attempt"], 2 if flip else 1)
            with zipfile.ZipFile(out / "pair.zip") as z:
                self.assertEqual(z.namelist(), ["A.png", "B.png", "pair.json"])
                pair = json.loads(z.read("pair.json"))
                self.assertEqual(set(pair), {"schema", "packet", "scope", "images"})
                self.assertEqual(pair["packet"], private["packet"])
                for side in "AB":
                    with Image.open(io.BytesIO(z.read(side + ".png"))) as image:
                        self.assertEqual(image.info, {})
                        self.assertEqual(image.size, (3, 5))
                        self.assertEqual(image.getpixel((0, 0)), (private["sources"][side]["attempt"] - 1, 72, 128))
            self.assertEqual(self.invoke(*flags)[0], 5)
        Path(data["attempts"][0]["capture"]).write_bytes(b"changed")
        self.assertEqual(self.invoke("--audit", "--review-pair", str(self.root / "invalid"))[0], 5)
        self.assertFalse((self.root / "invalid").exists())

    def handoff(self, reverse=False):
        out = self.root / "handoff"
        for delivery in [False, True]:
            self.mutate = lambda: self.png((int(delivery), 72, 128, 255))
            self.assertEqual(self.invoke("--replay", "input.json", *(["--final"] if delivery else []))[0], 0)
        with patch("secrets.SystemRandom.shuffle", side_effect=lambda rows: rows.reverse() if reverse else None):
            status, exported = self.invoke("--audit", "--review-pair", str(out))
            self.assertEqual(status, 0)
            self.mapping_digest = exported["review_pair"]["private_sha256"]
        info = json.loads((out / "private.json").read_bytes())
        self.folder = out / "responses"
        self.folder.mkdir()
        self.args = ("--audit", "--review-results", str(out))
        self.vote = dict(schema=1, packet=info["packet"], archive_sha256=info["archive_sha256"],
                         reviewer="test-only-01", criterion="synthetic arithmetic", scale=[1, 7], A=6, B=2)
        return out

    def test_review_results_aggregate_both_orders_and_never_infer_independence(self):
        self.handoff(reverse=True)
        self.assertEqual(self.invoke(*self.args[1:])[0], 5)
        self.assertEqual(self.invoke(*self.args, "--review-pair", str(self.root / "unused"))[0], 5)
        with patch("nova_tools.cmd_trial.run_engine", side_effect=AssertionError("must not run")):
            empty = self.invoke(*self.args)[1]["review_results"]
            self.assertEqual(empty["private_sha256"], self.mapping_digest)
            self.assertIsNone(empty["scores"])
            self.assertEqual(empty["responses"], 0)
            for idx, (a, b) in enumerate([(6, 2), (4, 4), (2, 3)]):
                (self.folder / f"{idx}.json").write_bytes(json.dumps(dict(self.vote, reviewer=f"sample-{idx}", A=a, B=b)).encode())
            status, result = self.invoke(*self.args)
            self.assertEqual(status, 0)
            report = result["review_results"]
            self.assertEqual(report["scores"], dict(first_mean=3, delivery_mean=4, paired_delta_mean=1,
                             first_higher=1, delivery_higher=1, equal=1, criterion=self.vote["criterion"], scale=[1, 7]))
            self.assertFalse(any(report[key] for key in ("blinding_verified", "independent_evaluation", "reviewer_identity_verified", "complete_panel_verified")))
            self.assertNotIn("sample-", json.dumps(report))
            self.assertEqual(len(set(report["response_sha256"])), 3)
            self.assertEqual(self.invoke(*self.args)[1]["review_results"], report)

    def test_review_results_reject_bad_responses_instead_of_dropping_them(self):
        self.handoff()
        (self.folder / "valid.json").write_bytes(json.dumps(self.vote).encode())
        self.assertEqual(self.invoke(*self.args)[1]["review_results"]["scores"]["first_mean"], 6)
        bad = self.folder / "bad.json"
        for fields in [dict(packet="other"), dict(archive_sha256="other"), dict(scale=[1, 8]), dict(criterion="different"), dict(criterion="a\n"),
                       dict(reviewer="TEST-ONLY-01"), dict(reviewer=""), dict(A=None), dict(B=True), dict(A=2.5),
                       dict(A=8), dict(B=0), dict(extra="ignore"), dict(schema=True)]:
            doc = {**self.vote, "reviewer": "other", **fields}
            bad.write_bytes(json.dumps(doc).encode())
            self.assertEqual(self.invoke(*self.args)[0], 5, fields)
        bad.write_bytes(b'{"A":2,' + json.dumps({**self.vote, "reviewer": "other"}).encode()[1:])
        self.assertEqual(self.invoke(*self.args)[0], 5)
        bad.rename(self.folder / "ignored.txt")
        self.assertEqual(self.invoke(*self.args)[0], 5)

    def test_review_results_bind_actual_archive_and_private_permutation(self):
        out = self.handoff()
        bundle, private = out / "pair.zip", out / "private.json"
        original, original_map = bundle.read_bytes(), private.read_bytes()
        bundle.write_bytes(original[:-1] + b"!")
        self.assertEqual(self.invoke(*self.args)[0], 5)
        bundle.write_bytes(original)
        doc = json.loads(original_map)
        doc["sources"]["A"], doc["sources"]["B"] = doc["sources"]["B"], doc["sources"]["A"]
        private.write_bytes(json.dumps(doc).encode())
        self.assertEqual(self.invoke(*self.args)[0], 5)
        private.write_bytes(original_map)
        self.assertEqual(self.invoke()[0], 0)
        self.assertEqual(self.invoke(*self.args)[0], 0)
        self.assertEqual(self.invoke("--replay", "input.json", "--final")[0], 0)
        self.assertEqual(self.invoke(*self.args)[0], 5)

    def test_review_never_flattens_transparency(self):
        self.mutate = lambda: self.png((255, 0, 0, 2))
        self.assertEqual(self.invoke()[0], 0)
        self.assertEqual(self.invoke("--replay", "input.json", "--final")[0], 0)
        code, result = self.invoke("--audit", "--review-pair", str(self.root / "pair"))
        self.assertEqual(code, 5)
        self.assertIn("opaque", result["message"])
        self.assertFalse((self.root / "pair").exists())

    def test_public_library_is_retained_and_identity_observed(self):
        code, value = self.invoke()
        self.assertEqual(code, 0)
        report = Path(value["report"])
        row = json.loads(report.read_bytes())
        self.assertEqual(row["schema"], 6)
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

    def test_audit_traces_declared_links_and_unmapped_requirements(self):
        brief = self.project / "brief.json"
        task = json.loads(brief.read_bytes())
        task["requirements"].append({"id": "other", "text": "runtime", "origin": "user"})
        brief.write_bytes(json.dumps(task).encode())
        self.plan["checks"][0]["requirement_ids"] = ["user-request"]
        (self.project / "input.json").write_bytes(json.dumps(self.plan).encode())
        self.assertEqual(self.invoke()[0], 0)
        (self.project / "src/main.ts").write_bytes(b"a real edit")
        self.assertEqual(self.invoke("--replay", "input.json", "--final")[0], 0)
        (self.project / "input.json").unlink()
        with patch("nova_tools.cmd_trial.exe_path", side_effect=AssertionError("engine accessed")):
            code, report = self.invoke("--audit")
        self.assertEqual(code, 0)
        self.assertEqual(report["first_to_latest_delivery"]["changed_outside_replay"], ["src/main.ts"])
        self.assertTrue(report["first_to_latest_delivery"]["same_ordered_checks"])
        self.assertEqual([r["check_indices"] for r in report["attempts"][0]["requirements"]], [[0], []])
        self.assertEqual(report["attempts"][0]["unlinked_requirements"], ["other"])
        self.assertFalse(report["independent_evaluation"])
        self.assertEqual(report["usage"]["missing_attempts"], [1, 2])

    def test_unknown_or_duplicate_requirement_is_not_a_link(self):
        for links in (["absent"], ["user-request", "user-request"], "user-request", [True]):
            self.plan["checks"][0]["requirement_ids"] = links
            (self.project / "input.json").write_bytes(json.dumps(self.plan).encode())
            self.assertEqual(self.invoke()[0], 5)
        self.assertFalse((self.project / ".nova").exists())

    def test_optional_receipts_are_incremental_and_never_merged_across_currencies(self):
        path = self.root / "usage.json"
        def record(ident, amount, currency):
            path.write_bytes(json.dumps(dict(id=ident, currency=currency, amount_micros=amount,
                                             source="test fixture", tool_calls=1)).encode())
            return self.invoke("--replay", "input.json", "--usage", str(path))[0]
        for invalid in [False, -1, 1.5, "1"]:
            self.assertEqual(record("a", invalid, "USD"), 5)
        self.assertEqual(record("a", 10, "USD"), 0)
        self.assertEqual(record("a", 5, "EUR"), 5)
        self.assertEqual(record("b", 0, "EUR"), 0)
        self.assertEqual(record("c", 5, "USD"), 0)
        path.unlink()
        usage = self.invoke("--audit")[1]["usage"]
        self.assertTrue(usage["all_attempts_reported"])
        self.assertEqual(usage["reported_micros_by_currency"], {"USD": 15, "EUR": 0})

    def test_audit_cannot_hide_attempts_or_change_history(self):
        for flags in [("--final",), ("--replay", "input.json"), ("--status",), ("--usage", "no-file")]:
            self.assertEqual(self.invoke("--audit", *flags)[0], 5)
        self.assertEqual(self.invoke("--audit")[1]["attempts"], [])
        self.assertFalse((self.project / ".nova").exists())

    def test_inconsistent_result_delivery_or_log_is_rejected(self):
        path = Path(self.invoke()[1]["report"])
        original = path.read_bytes()
        for updates in [dict(passed=False), dict(delivery=True, final_requested=True), dict(first_runnable=9), dict(plan_attempt=4),
                        dict(runtime_matches_first_in_plan=True), dict(replay_revision=2),
                        dict(findings=[{"kind": "script_fault"}]), dict(schema=9)]:
            path.write_bytes(json.dumps({**json.loads(original), **updates}).encode())
            self.assertEqual(self.invoke("--audit")[0], 5)
        path.write_bytes(original)
        (path.parent / "engine.log").write_bytes(b"changed log")
        self.assertEqual(self.invoke("--status")[0], 5)

    def test_schema_three_history_checks_outcome_and_source_inventory(self):
        path = Path(self.invoke()[1]["report"])
        row = json.loads(path.read_bytes()); row["schema"] = 3
        for key in ("declared_usage", "final_requested", "log_sha256"):
            del row[key]
        path.write_bytes(json.dumps(row).encode())
        self.assertEqual(self.invoke("--audit")[0], 0)
        extra = path.parent / "source/added.ts"
        extra.write_bytes(b"extra")
        self.assertEqual(self.invoke("--status")[0], 5)
        extra.unlink()
        row["delivery"] = True
        path.write_bytes(json.dumps(row).encode())
        self.assertEqual(self.invoke("--audit")[0], 5)

    def test_archive_has_no_dependency_on_original_project_or_active_version(self):
        import shutil
        report = Path(self.invoke()[1]["report"])
        copied = self.root / "relocated"
        shutil.copytree(report.parent.parent, copied)
        (self.project / "brief.json").unlink()
        output = io.StringIO()
        with patch("nova_tools.cmd_trial.source_version", side_effect=AssertionError("version accessed")), \
             patch("nova_tools.cmd_trial.exe_path", side_effect=AssertionError("engine accessed")), redirect_stdout(output):
            self.assertEqual(main(SimpleNamespace(rest=[str(copied), "--audit", "--archive"])), 0)
        view = json.loads(output.getvalue())
        self.assertEqual(view["recorded_version"], "test")
        self.assertEqual(Path(view["attempts"][0]["report"]).parent.parent, copied)
        self.assertEqual(self.invoke("--archive")[0], 5)

    def test_check_diff_preserves_multiplicity_and_value_types(self):
        from .trial_audit import check_changes
        from .cmd_trial import same_value
        check = self.plan["checks"][0]
        other = {**check, "equals": 1}
        diff = check_changes({**self.plan, "checks": [check, check]}, {**self.plan, "checks": [other]})
        self.assertEqual(diff["removed"], [{"count": 2, "check": check}])
        self.assertEqual(diff["added"], [{"count": 1, "check": other}])
        self.assertFalse(same_value({"a": [True]}, {"a": [1]}))
        self.assertTrue(same_value({"a": [1.0]}, {"a": [1]}))

    def test_mismatched_actual_with_ok_flag_cannot_count_as_a_pass(self):
        path = Path(self.invoke()[1]["report"])
        row = json.loads(path.read_bytes())
        row["result"]["replay"]["results"][0]["actual"] = 1
        path.write_bytes(json.dumps(row).encode())
        self.assertEqual(self.invoke("--audit")[0], 5)

    def test_incomplete_dispatch_never_certifies_delivery_even_with_passing_checks(self):
        self.assertEqual(self.invoke()[0], 0)
        for name, value in [("protocol", None), ("complete", 1), ("events_queued", True), ("events_queued", 0),
                            ("events_frame_ack", 0), ("events_frame_ack", True), ("events_planned", 2), ("checks_planned", 2)]:
            code, result, log = self.engine(self.project, [], 0)
            result["replay"][name] = value
            with patch("nova_tools.cmd_trial.run_engine", return_value=(code, result, log)):
                rc, record = self.invoke("--replay", "input.json", "--final")
            self.assertEqual(rc, 2)
            self.assertFalse(record["delivery"])
            self.assertIn("replay_dispatch", [row["kind"] for row in record["findings"]])
        self.assertEqual(self.invoke("--audit")[1]["deliveries"], [])

    def test_replay_receipt_change_invalidates_archived_pass(self):
        path = Path(self.invoke()[1]["report"])
        row = json.loads(path.read_bytes())
        row["result"]["replay"]["events_queued"] = 0
        path.write_bytes(json.dumps(row).encode())
        self.assertEqual(self.invoke("--audit")[0], 5)

    def test_old_schema_does_not_gain_dispatch_evidence(self):
        path = Path(self.invoke()[1]["report"])
        row = json.loads(path.read_bytes())
        row["schema"] = 4
        for key in ("protocol", "complete", "events_planned", "events_queued", "events_frame_ack", "checks_planned"):
            del row["result"]["replay"][key]
        path.write_bytes(json.dumps(row).encode())
        self.assertIsNone(self.invoke("--status")[1]["latest"]["replay_receipt"])
        self.assertIsNone(self.invoke("--audit")[1]["attempts"][0]["replay_receipt"])

    def test_evaluation_error_cannot_be_recorded_as_a_valid_value(self):
        path = Path(self.invoke()[1]["report"])
        row = json.loads(path.read_bytes())
        row["result"]["replay"]["results"][0]["evaluation_error"] = "not a value"
        path.write_bytes(json.dumps(row).encode())
        self.assertEqual(self.invoke("--audit")[0], 5)

    def test_timeout_is_not_lost_before_first_candidate(self):
        with patch("nova_tools.cmd_trial.run_engine", return_value=(124, None, "timeout")):
            self.assertEqual(self.invoke()[0], 2)
        self.assertEqual(self.invoke()[0], 0)
        view = self.invoke("--audit")[1]
        self.assertEqual(view["failed_attempts"], [1])
        self.assertEqual(view["first_runnable"], 2)
        self.assertEqual(view["first_passed"], 2)
        self.assertIsNone(view["first_to_latest_delivery"])
        self.assertIsNone(view["attempts"][0]["capture"])
        self.assertGreaterEqual(view["recorded_trial_elapsed_s"], 0)
