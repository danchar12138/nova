import copy
import math
from pathlib import Path
import sys
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from verify_geometric_occlusion import CASES, evaluate


def valid():
    return dict(version=1, fovDegrees=0.001, lightDistanceMetres=2, intensityCandela=4 * math.pi, reflectance=1,
        environmentRadiance=1, cases=[dict(name=name, aoTexel=ao, environment=env, blocked=blocked,
            width=16, height=16, samples=spp, sampleOffset=index * 16384, maxBounces=bounces, maxRadiance=0,
            visibility="geometry", pixels=[0 if blocked else 1] * (16 * 16 * 3))
            for index, (name, ao, env, blocked, bounces, spp) in enumerate(CASES)])


class GeometricOcclusion(unittest.TestCase):
    def test_analytic_unit_and_blocked_energy(self):
        self.assertTrue(all(row["within_limit"] for row in evaluate(valid())))

    def test_old_ao_direct_darkening_is_rejected(self):
        value = valid(); value["cases"][1]["pixels"] = [0] * (16 * 16 * 3)
        self.assertFalse(evaluate(value)[1]["within_limit"])

    def test_actual_geometry_must_still_occlude(self):
        value = valid(); value["cases"][4]["pixels"] = [1] * (16 * 16 * 3)
        self.assertFalse(evaluate(value)[4]["within_limit"])

    def test_continued_environment_bias_is_rejected(self):
        value = valid(); value["cases"][8]["pixels"] = [0.8] * (16 * 16 * 3)
        self.assertFalse(evaluate(value)[8]["within_limit"])

    def test_sample_count_material_and_metadata_are_observed(self):
        for key, changed in [("aoTexel", 255), ("samples", 1), ("sampleOffset", 1), ("visibility", None)]:
            value = valid(); value["cases"][1][key] = changed
            with self.assertRaises(ValueError): evaluate(value)

    def test_physical_fixture_and_coverage_cannot_change(self):
        for change in (lambda v: v.__setitem__("lightDistanceMetres", 1), lambda v: v["cases"].pop(),
                       lambda v: v["cases"].__setitem__(1, copy.deepcopy(v["cases"][0]))):
            value = valid(); change(value)
            with self.assertRaises(ValueError): evaluate(value)

    def test_nonfinite_or_truncated_capture_is_rejected(self):
        for pixels in ([math.nan] * 768, [math.inf] * 768, [True] * 768, [1]):
            value = valid(); value["cases"][0]["pixels"] = pixels
            with self.assertRaises(ValueError): evaluate(value)

    def test_reported_expectation_cannot_override_analytic_result(self):
        value = valid(); value["cases"][1].update(expected=0, limit=100, pixels=[0] * 768)
        self.assertFalse(evaluate(value)[1]["within_limit"])

    def test_historical_numeric_evaluation_does_not_forge_metadata(self):
        value = valid()
        for row in value["cases"]: row["visibility"] = None
        with self.assertRaises(ValueError): evaluate(value)
        self.assertTrue(all(row["within_limit"] for row in evaluate(value, require_geometry=False)))
