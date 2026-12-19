import math
from pathlib import Path
import sys
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from verify_medium_direct import CASES, evaluate, f32


def valid():
    return dict(version=1, fovDegrees=0.001, eyeMetres=0.25, shadowMetres=2, attenuationDistanceMetres=1,
        intensityCandela=4 * math.pi, reflectance=1,
        cases=[dict(name=name, color=list(map(f32, color)), medium=medium, air=air, standard=standard,
                    width=16, height=16, samples=16, sampleOffset=index * 16, maxBounces=0, maxRadiance=0,
                    pixels=[f32(f32(c) ** 2.25) for c in color] * 256)
               for index, (name, color, medium, air, standard) in enumerate(CASES)])


class MediumDirect(unittest.TestCase):
    def test_exact_analytic_values(self):
        self.assertTrue(all(row["within_limit"] for row in evaluate(valid())))

    def test_old_eye_only_absorption_is_rejected(self):
        value = valid()
        value["cases"][2]["pixels"] = [0.5 ** 0.25] * (16 * 16 * 3)
        self.assertFalse(evaluate(value)[2]["within_limit"])

    def test_atmosphere_leaking_into_closed_dielectric_is_rejected(self):
        value = valid(); value["cases"][5]["pixels"] = [0.5] * (16 * 16 * 3)
        self.assertFalse(evaluate(value)[5]["within_limit"])

    def test_changed_geometry_samples_or_coverage_are_rejected(self):
        for change in (lambda v: v.__setitem__("shadowMetres", 1), lambda v: v["cases"].pop(),
                       lambda v: v["cases"][0].__setitem__("maxBounces", 4),
                       lambda v: v["cases"][0].__setitem__("pixels", [0]),
                       lambda v: v.__setitem__("reflectance", 0.5), lambda v: v.__setitem__("intensityCandela", 1)):
            value = valid(); change(value)
            with self.assertRaises(ValueError): evaluate(value)

    def test_nonfinite_observations_are_rejected(self):
        value = valid(); value["cases"][0]["pixels"][0] = math.nan
        with self.assertRaises(ValueError): evaluate(value)

    def test_zero_channel_cannot_be_replaced_by_a_small_leak(self):
        value = valid(); value["cases"][4]["pixels"][2] = 1e-12
        self.assertFalse(evaluate(value)[4]["within_limit"])
