"""The analytic oracle and diagnostic protocol are independent of Mitsuba installation."""
import copy
import math
import unittest

from verify_reference_contact import CASES, LIMIT, normal_fresnel, summarize, validate_capture


class ReferenceContactTests(unittest.TestCase):
    def capture(self):
        return {"version": 1, "ior": 1.333, "fovDegrees": 0.1, "spp": 131072, "sampleOffset": 2621440,
                "maxBounces": 8, "limit": LIMIT,
                "cases": [{"gap": gap, "scale": scale, "translation": translation, "width": 4, "height": 4,
                           "pixels": [normal_fresnel(1.333)] * 48} for gap, scale, translation in CASES]}

    def test_fresnel_air_and_water(self):
        self.assertEqual(normal_fresnel(1), 0)
        self.assertAlmostEqual(normal_fresnel(1.333), 0.020373187841971414)
        self.assertAlmostEqual(normal_fresnel(1.5), 0.04)

    def test_invalid_ior_is_rejected(self):
        for value in (0, -1, math.inf, math.nan, True, "1.333"):
            with self.assertRaises(ValueError):
                normal_fresnel(value)

    def test_absolute_limit_retains_strict_comparison(self):
        self.assertTrue(summarize([0.0039] * 48, 0)["within_limit"])
        self.assertFalse(summarize([LIMIT] * 48, 0)["within_limit"])

    def test_every_channel_is_checked(self):
        pixels = [0.0] * 48
        pixels[-1] = LIMIT
        self.assertFalse(summarize(pixels, 0)["within_limit"])

    def test_partial_or_nonfinite_capture_is_rejected(self):
        for pixels in ([0] * 47, [0] * 49, [math.nan] * 48, [math.inf] * 48, [-1] * 48, [True] * 48):
            with self.assertRaises(ValueError):
                summarize(pixels, 0)

    def test_exact_suite_preserves_units_and_mirror_case(self):
        rows = validate_capture(self.capture())
        self.assertEqual(len(rows), 9)
        self.assertEqual(rows[4]["scale"], -1)
        self.assertEqual(rows[-1]["translation"], 10)

    def test_missing_duplicate_and_changed_cases_are_rejected(self):
        for change in (lambda c: c["cases"].pop(), lambda c: c["cases"].__setitem__(1, copy.deepcopy(c["cases"][0])),
                       lambda c: c["cases"][0].update(width=8), lambda c: c["cases"][0].update(gap=0.1), lambda c: c["cases"][0].update(scale=True)):
            capture = self.capture()
            change(capture)
            with self.assertRaises(ValueError):
                validate_capture(capture)

    def test_changed_measurement_conditions_are_rejected(self):
        for key, value in (("ior", 1.5), ("fovDegrees", 2), ("spp", 8192), ("limit", 0.01), ("sampleOffset", 1), ("maxBounces", 2)):
            capture = self.capture()
            capture[key] = value
            with self.assertRaises(ValueError):
                validate_capture(capture)

    def test_finite_field_of_view_negligibly_changes_the_analytic_radiance(self):
        ior = 1.333
        cosine = 1 / math.sqrt(1 + 2 * math.tan(math.radians(0.1) / 2) ** 2)
        transmitted = math.sqrt(1 - (1 - cosine ** 2) / ior ** 2)
        rs = (cosine - ior * transmitted) / (cosine + ior * transmitted)
        rp = (ior * cosine - transmitted) / (ior * cosine + transmitted)
        corner = (rs ** 2 + rp ** 2) / 2
        self.assertLess(abs(corner - normal_fresnel(ior)), 1e-10)
