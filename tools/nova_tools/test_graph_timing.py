"""Historical graph acceptance fails cleanly on missing measurements, retaining its positive-time gate."""
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

from nova_tools import timing_checks


class GraphTimingConsumerTests(unittest.TestCase):
    def evaluate(self, graphs):
        engine = MagicMock()
        engine.ctl.call.return_value = graphs
        with patch.object(timing_checks, "need_build", return_value=(True, None)), \
             patch.object(timing_checks, "RunningEngine", return_value=engine), \
             patch.object(timing_checks.time, "sleep"):
            return timing_checks.check_graph_json(SimpleNamespace(clone=Path(".")))

    def test_empty_registry_fails_without_index_error(self):
        self.assertEqual(self.evaluate([])[0], timing_checks.FAIL)

    def test_null_measurement_fails_without_type_error(self):
        graphs = [{"passes": [{"name": "same", "gpu_ms": None}], "gpu_ms_total": None, "timing_available": False}]
        self.assertEqual(self.evaluate(graphs)[0], timing_checks.FAIL)

    def test_partial_measurement_does_not_pass(self):
        graphs = [{"passes": [{"name": "same", "gpu_ms": 0.3}], "gpu_ms_total": 0.3, "timing_available": False}]
        self.assertEqual(self.evaluate(graphs)[0], timing_checks.FAIL)

    def test_zero_total_retains_historical_failure(self):
        graphs = [{"passes": [{"name": "same", "gpu_ms": 0.0}], "gpu_ms_total": 0.0, "timing_available": True}]
        self.assertEqual(self.evaluate(graphs)[0], timing_checks.FAIL)

    def test_complete_sample_reports_graph_and_frame_separately(self):
        graphs = [{"passes": [{"name": "same", "gpu_ms": 0.2}, {"name": "same", "gpu_ms": 0.5}],
                   "gpu_ms_total": 0.7, "timing_available": True, "timing_frame": 13, "frame_gpu_ms": 1.5}]
        status, measured, _ = self.evaluate(graphs)
        self.assertEqual(status, timing_checks.PASS)
        self.assertIn("0.700 ms", measured)
        self.assertIn("1.500 ms", measured)
        self.assertIn("13", measured)
