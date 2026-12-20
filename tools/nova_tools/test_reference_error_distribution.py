"""Per-region diagnostics for whole-image reference comparisons."""
import sys
import unittest
from pathlib import Path
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from verify_reference_understory import error_distribution


class ErrorDistributionTests(unittest.TestCase):
    def test_reports_channel_distribution_and_distinct_over_limit_pixels(self):
        expected = np.zeros((2, 2, 3), dtype=np.float32)
        actual = expected.copy()
        actual[0, 0] = [0.01, 0.02, 0.03]
        result = error_distribution(actual, expected, 0.015)
        self.assertAlmostEqual(result["max_channel_error"], 0.03)
        for value, expected_value in zip(result["mean_absolute_channel_error"], [0.0025, 0.005, 0.0075]):
            self.assertAlmostEqual(value, expected_value, places=7)
        for value, expected_value in zip(result["p99_absolute_error_by_channel"], np.quantile(np.abs(actual), 0.99, axis=(0, 1))):
            self.assertAlmostEqual(value, float(expected_value), places=6)
        for value, expected_value in zip(result["p999_absolute_error_by_channel"], np.quantile(np.abs(actual), 0.999, axis=(0, 1))):
            self.assertAlmostEqual(value, float(expected_value), places=6)
        self.assertEqual(result["pixels_with_channel_error_over_limit"], 1)
        self.assertEqual(result["pixel_count"], 4)

    def test_rejects_shape_mismatch_and_nonfinite_inputs(self):
        with self.assertRaisesRegex(ValueError, "matching HxWx3"):
            error_distribution(np.zeros((2, 2, 3)), np.zeros((2, 2, 1)), 0.01)
        bad = np.zeros((1, 1, 3)); bad[0, 0, 0] = np.nan
        with self.assertRaisesRegex(ValueError, "non-finite"):
            error_distribution(bad, np.zeros_like(bad), 0.01)

    def test_rejects_invalid_limit(self):
        image = np.zeros((1, 1, 3))
        for limit in (0, -1, float("inf"), float("nan")):
            with self.subTest(limit=limit), self.assertRaisesRegex(ValueError, "positive and finite"):
                error_distribution(image, image, limit)


if __name__ == "__main__":
    unittest.main()
