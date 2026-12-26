import copy
import unittest

from verify_reference_camera_motion import FIXTURE, ORACLES, evaluate_capture


class CameraMotionOracle(unittest.TestCase):
    def capture(self):
        return {"version": 1, "fixture": FIXTURE, "cases": [
            {"name": name, "width": 16, "height": 16, "samples": 16384, "sampleOffset": index * 16384,
             "maxBounces": 0, "maxRadiance": 0, "pixels": [expected] * (16 * 16 * 3),
             "cameraMotion": {"shutterOpen": opened, "shutterClose": closed, "keyCount": keys, "aspect": 1}}
            for index, (name, (expected, opened, closed, keys)) in enumerate(ORACLES.items())]}

    def test_analytic_means_and_bounds(self):
        result = evaluate_capture(self.capture())
        self.assertEqual(result["result"], "passed")
        self.assertEqual(len(result["cases"]), 7)
        self.assertFalse(result["independent_evaluation"])
        self.assertEqual(result["cases"][2]["expected"], 0.25)
        self.assertEqual(result["cases"][3]["expected"], 0.75)

    def test_old_linear_travel_cannot_certify_piecewise_or_held_motion(self):
        capture = self.capture()
        capture["cases"][2]["pixels"] = [0.5] * (16 * 16 * 3)
        capture["cases"][3]["pixels"] = [1] * (16 * 16 * 3)
        result = evaluate_capture(capture)
        self.assertEqual(result["result"], "failed")
        self.assertFalse(result["cases"][2]["within_limit"])
        self.assertFalse(result["cases"][3]["within_limit"])

    def test_more_samples_tighten_the_stochastic_bound(self):
        capture = self.capture()
        original = evaluate_capture(capture)["cases"][0]["limit"]
        for row in capture["cases"]:
            row["samples"] *= 4
        self.assertLess(evaluate_capture(capture)["cases"][0]["limit"], original)

    def test_missing_case_and_wrong_configuration_are_rejected(self):
        for transform in (lambda data: data["cases"].pop(),
                          lambda data: data["cases"][0].update(samples=True),
                          lambda data: data["cases"][0].update(samples=1),
                          lambda data: data["cases"][0].update(maxRadiance=32),
                          lambda data: data["cases"][0]["cameraMotion"].update(shutterClose=2),
                          lambda data: data["cases"][0]["cameraMotion"].update(keyCount=True),
                          lambda data: data["cases"][0].update(sampleOffset=4294967295)):
            capture = copy.deepcopy(self.capture())
            transform(capture)
            with self.assertRaises(ValueError):
                evaluate_capture(capture)

    def test_raw_values_and_pixel_coverage_are_checked(self):
        for value in (float("nan"), float("inf"), True, -0.1, 1.1, "0.5"):
            capture = self.capture()
            capture["cases"][0]["pixels"][0] = value
            with self.assertRaises(ValueError):
                evaluate_capture(capture)
        capture = self.capture()
        capture["cases"][0]["pixels"].pop()
        with self.assertRaises(ValueError):
            evaluate_capture(capture)

    def test_bad_radiance_is_a_failure_even_with_valid_metadata(self):
        capture = self.capture()
        capture["cases"][0]["pixels"][0] = 0
        self.assertEqual(evaluate_capture(capture)["result"], "failed")
