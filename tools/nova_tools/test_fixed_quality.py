"""Do not substitute another graphics profile or publish timings for an invalid run."""
import io
import json
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from . import cmd_bench, cmd_review
from .ctl_client import CtlClient, CtlError
from .engine_run import EngineStartError


class FixedQuality(unittest.TestCase):
    def test_instances_are_unambiguous_and_ignore_stale_files(self):
        with tempfile.TemporaryDirectory() as root, patch('os.listdir', return_value=['nova-12', 'nova-13']):
            folder = Path(root) / '.nova'
            folder.mkdir()
            for pid in (12, 13, 14):
                (folder / f'ctl-{pid}.json').write_text(json.dumps(dict(pid=pid, pipe=rf'\\.\pipe\nova-{pid}')))
            with self.assertRaisesRegex(CtlError, 'Multiple instances'):
                CtlClient.pipe_for_project(root)
            self.assertEqual(CtlClient.pipe_for_project(root, 12), r'\\.\pipe\nova-12')
            (folder / 'ctl-13.json').unlink()
            self.assertEqual(CtlClient.pipe_for_project(root), r'\\.\pipe\nova-12')

    def test_bom_preserves_config_and_check_locations(self):
        from .contracts import read_json
        from .cmd_check import check_nova_json
        with tempfile.TemporaryDirectory() as root:
            project = Path(root)
            (project / 'main.ts').touch()
            path = project / 'nova.json'
            path.write_text('{"entry":"main.ts"}', encoding='utf-8-sig')
            self.assertEqual(read_json(path), {'entry':'main.ts'})
            self.assertEqual(check_nova_json(project), [])

    def test_dead_child_stops_before_pipe_lookup(self):
        child = SimpleNamespace(poll=lambda: 4, returncode=4)
        with patch.object(CtlClient, "pipe_for_project") as lookup, self.assertRaises(CtlError):
            CtlClient.connect_project(".", process=child)
        lookup.assert_not_called()

    def test_stale_pipe_not_used_for_new_run(self):
        polls = iter([None, 4])
        child = SimpleNamespace(poll=lambda: next(polls), returncode=4, pid=123)
        with patch.object(CtlClient, "pipe_for_project", return_value="previous"), patch.object(CtlClient, "open") as opened:
            with self.assertRaises(CtlError):
                CtlClient.connect_project(".", process=child)
            opened.assert_not_called()

    def test_review_keeps_explicit_budget_and_observed_dimensions(self):
        review = cmd_review.Review()
        result = {"perf": {"gpu_ms_p50": 24, "gpu_ms_p95": 28, "passes": [{"name": "hybrid", "gpu_ms": 10}]}}
        state = {"upscaler": "taa", "renderWidth": 64, "renderHeight": 36, "denoiser": "auto", "frameGeneration": 1}
        config = {"render": {"upscaler": "auto"}, "bench": {"gpu_ms_p95": 20}}
        cmd_review.analyse(Path("."), review, config, result, state, [], {}, 24)
        issue = next(f for f in review.findings if f.id == "NR-P001")
        self.assertEqual(issue.severity, "error")
        self.assertNotIn("mode=raster", issue.fix)
        self.assertEqual(review.metrics["renderer"], state)
        review = cmd_review.Review()
        cmd_review.analyse(Path("."), review, {}, result, state, [], {}, 24)
        self.assertFalse(any(f.id == "NR-P001" for f in review.findings))

    def test_review_reports_early_environment_failure(self):
        failure = {"exit": 4, "error": "NV-UPSCALE-0003", "message": "unavailable"}
        review = cmd_review.Review()
        with patch.object(cmd_review, "exe_path", return_value=Path(__file__)), redirect_stderr(io.StringIO()), \
                patch.object(cmd_review, "RunningEngine", side_effect=EngineStartError(4, failure)):
            self.assertFalse(cmd_review.dynamic_review(Path("."), review, {}, 24, []))
        self.assertEqual(review.metrics["engine_failure"], failure)
        self.assertNotIn("gpu_ms_p50", review.metrics)

    def test_review_does_not_ignore_errors_matching_driver_warning_text(self):
        review = cmd_review.Review()
        with patch.object(cmd_review, "parse_log", return_value=[("error", "NV-UPSCALE-0002", "already created", 1)]):
            cmd_review.analyse(Path("."), review, {}, {}, None, [], {}, 24)
        self.assertEqual([(f.id, f.severity) for f in review.findings], [("NR-V012", "error")])

    def bench(self, results, expected, *extra):
        with tempfile.TemporaryDirectory() as folder, redirect_stdout(io.StringIO()) as out, redirect_stderr(io.StringIO()), \
                patch.object(cmd_bench, "exe_path", return_value=Path(__file__)), patch.object(cmd_bench, "run_engine", side_effect=results):
            code = cmd_bench.main(SimpleNamespace(rest=[folder, f"runs={len(results)}", "frames=12", *extra]))
            self.assertEqual(code, expected)
            self.assertEqual((Path(folder) / ".nova/bench/history.jsonl").exists(), expected == 0)
            return json.loads(out.getvalue())

    def test_bench_propagates_missing_feature(self):
        result = self.bench([(4, {"error": "NV-UPSCALE-0003", "message": "unavailable"}, "")], 4)
        self.assertEqual(result["error"], "NV-UPSCALE-0003")
        self.assertEqual(result["result"], "environment")

    def test_bench_refuses_mixed_or_incomplete_runs(self):
        perf = {f"{group}_ms_{q}": 1 for group in ("game", "cpu", "gpu", "frame") for q in ("p50", "p95", "p99")}
        good = dict(result="ok", exit=0, frames=12, perf=dict(perf, vram_mb=2), adapter="test", upscaling={"upscaler": "taa"})
        first = (0, good, "")
        for change in ({"frames": 1}, {"adapter": "other"}, {"upscaling": {"upscaler": "fsr"}}, {"script": {"faulted": True}}):
            self.bench([first, (0, {**good, **change}, "")], 1)
        self.assertEqual(self.bench([first, first], 0)["engine_upscaling"], good["upscaling"])

    def test_no_preset_or_stock_look_required(self):
        with tempfile.TemporaryDirectory() as folder:
            project = Path(folder)
            (project / "src").mkdir()
            (project / "src/main.ts").write_bytes(b"const r = new Renderer();")
            review = cmd_review.Review()
            cmd_review.static_scan(project, review, {"render": {"mode": "pt"}})
            self.assertEqual(review.metrics["declared_render"], {"mode": "pt"})
            cmd_review.analyse(project, review, {}, {}, {"scene": {"meshes": 1}}, [], {}, 20)
            ids = {f.id for f in review.findings}
            self.assertFalse(ids.intersection({"NR-Q001", "NR-Q002", "NR-Q003", "NR-Q004"}))
            self.assertFalse(ids.intersection({"NR-V001", "NR-V002", "NR-V003", "NR-V004", "NR-X003", "NR-X004"}))

    def test_bench_invalid_counts_never_start(self):
        for arg in ("runs=0", "frames=-1", "frames=abc"):
            self.bench([], 5, "runs=1", arg)

    def test_source_patterns_do_not_invent_resource_or_design_defects(self):
        with tempfile.TemporaryDirectory() as folder:
            project = Path(folder)
            (project / "src").mkdir()
            (project / "src/main.ts").write_text(
                'onFrame(() => { const m = new Mesh(g, material); m.dispose(); Math.random(); });'
                'for (let i = 0; i < 1000; i++) { const m = new Mesh(g, material); }',
                encoding="utf-8")
            review = cmd_review.Review()
            cmd_review.static_scan(project, review, {"render": {"mode": "pt", "ptBounces": 5}})
            self.assertEqual(review.findings, [])
            self.assertEqual(review.metrics["source_files"], 1)
            self.assertEqual(review.metrics["declared_render"], {"mode": "pt", "ptBounces": 5})
            self.assertNotIn("texture_files_mb", review.metrics)
            self.assertEqual(review.metrics["image_files"], [])

    def test_image_inventory_does_not_invent_gpu_residency(self):
        with tempfile.TemporaryDirectory() as folder:
            project = Path(folder)
            (project / "texture.png").write_bytes(b"image")
            (project / ".nova").mkdir()
            (project / ".nova/cache.png").write_bytes(b"cache")
            review = cmd_review.Review()
            with patch.object(cmd_review, "image_size", return_value=(8192, 4096)):
                cmd_review.static_scan(project, review, {})
            self.assertEqual(review.metrics["image_files"], [{"path": "texture.png", "width": 8192, "height": 4096}])
            self.assertEqual(review.findings, [])

    def test_review_keeps_driver_warnings(self):
        review = cmd_review.Review()
        with patch.object(cmd_review, "parse_log", return_value=[("warn", "NV-UPSCALE-0002", "already created", 1)]):
            cmd_review.analyse(Path("."), review, {}, {}, None, [], {}, 24)
        self.assertEqual([(f.id, f.severity) for f in review.findings], [("NR-V012", "warn")])
