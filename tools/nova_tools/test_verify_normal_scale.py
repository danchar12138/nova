"""Independent recomputation and historical-observation handling for normal-map scale captures."""
import copy
import math
import unittest
from verify_normal_scale import CASES, evaluate


def fixture():
    cases = []
    for scale in CASES:
        expected = 1 / math.sqrt(1 + 0.25 * sum(x*x for x in scale))
        cases.append(dict(scale=list(scale), width=16, height=16, samples=16, maxBounces=0, maxRadiance=0,
                          normalMapping="independent-xy", pixels=[expected] * 768, expected=expected, limit=2e-5, worst=0))
    return dict(schema=1, texel=[0.75, 0.75, 1], cases=cases)


class NormalScaleOracleTests(unittest.TestCase):
    def test_valid_eight_conditions(self):
        self.assertTrue(all(row["within_limit"] for row in evaluate(fixture())))

    def test_ignores_untrusted_expected_and_limit(self):
        value = fixture(); row = value["cases"][0]
        row.update(expected=10, limit=100, worst=0); row["pixels"] = [10.0] * 768
        self.assertFalse(evaluate(value)[0]["within_limit"])

    def test_legacy_observation_is_never_invented(self):
        value = fixture()
        for row in value["cases"]: row["normalMapping"] = None
        self.assertFalse(any(row["within_limit"] for row in evaluate(value)))
        self.assertTrue(all(row["within_limit"] for row in evaluate(value, require_xy=False)))
        self.assertTrue(all(row["normalMapping"] is None for row in value["cases"]))

    def test_rejects_invalid_conditions(self):
        changes = [lambda v: v.update(schema=0), lambda v: v.update(texel=[0.5, 0.5, 1]),
                   lambda v: v.update(cases=[]), lambda v: v["cases"][0].update(scale=[1, 0]),
                   lambda v: v["cases"][0].update(samples=1), lambda v: v["cases"][0].update(width=8),
                   lambda v: v["cases"][0].update(maxBounces=1), lambda v: v["cases"][0].update(maxRadiance=1),
                   lambda v: v["cases"][0].update(pixels=[])]
        for change in changes:
            with self.subTest(change=changes.index(change)):
                value=copy.deepcopy(fixture()); change(value)
                with self.assertRaises(ValueError): evaluate(value)

    def test_nonfinite_and_boolean_pixels_rejected(self):
        for pixel in (float("nan"), float("inf"), True):
            value=fixture(); value["cases"][0]["pixels"][0]=pixel
            with self.subTest(pixel=pixel), self.assertRaises(ValueError): evaluate(value)
