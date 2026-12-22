"""A missing pass measurement must be handled as unavailable by the P3 check."""
from pathlib import Path
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock, patch
from . import timing_checks


class PerfAvailabilityTests(TestCase):
    def check_samples(self, samples):
        engine = Mock()
        engine.ctl.call.side_effect = samples
        with patch.object(timing_checks, "need_build", return_value=(True, None)), \
             patch.object(timing_checks, "RunningEngine", return_value=engine), \
             patch.object(timing_checks.time, "sleep"):
            result = timing_checks.check_perf(SimpleNamespace(clone=Path(".")))
        engine.finish.assert_called_once()
        return result

    def sample(self, available, total=2.0):
        return {"frame": 42, "gpu_ms": 2.0, "passes_available": available,
                "passes_frame": 42 if available else None,
                "passes_gpu_ms_sum": total if available else None,
                "passes": [{"name": n, "gpu_ms": total / 3} for n in ("heavy A", "heavy B", "present")] if available else []}

    def test_unavailable_is_failure_without_numeric_exception(self):
        result = self.check_samples([self.sample(False)] * 15)
        self.assertEqual(result[0], timing_checks.FAIL)

    def test_complete_measurements_recover_after_unavailability(self):
        result = self.check_samples([self.sample(False)] * 3 + [self.sample(True)] * 12)
        self.assertEqual(result[0], timing_checks.PASS)

    def test_complete_measurements_keep_original_ten_percent_gate(self):
        result = self.check_samples([self.sample(False)] * 3 + [self.sample(True, 3.0)] * 12)
        self.assertEqual(result[0], timing_checks.FAIL)
