import copy
import math
from pathlib import Path
import struct
import sys
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from verify_volume_absorption import IMAGES, PROBES, f32, transmission, evaluate_images, evaluate_probes, evaluate_modes


def images():
    return {"version": 1, "fovDegrees": 0.001, "cases": [dict(name=name, width=16, height=16, samples=16,
        sampleOffset=index * 16, maxBounces=4, maxRadiance=0, color=list(map(f32, color)), attenuationDistanceMetres=depth,
        pathMetres=distance, sourceRadiance=energy, pixels=[f32(energy * transmission(f32(c), depth, distance)) for c in color] * 256)
        for index, (name, color, depth, distance, energy) in enumerate(IMAGES)]}


def probes():
    rows = []
    for color, depth, distance in PROBES:
        color = list(map(f32, color)); bits = []
        for c in color:
            coefficient = 0 if depth == 0 or c == 1 else math.inf if c == 0 else -math.log(c) / depth
            bits.append(struct.unpack("<I", struct.pack("<f", coefficient))[0])
        rows.append(dict(color=color, attenuationDistanceMetres=depth, pathMetres=distance,
            pixels=[f32(transmission(c, depth, distance)) for c in color], coefficientBits=bits))
    return {"version": 1, "cases": rows}


class VolumeAbsorption(unittest.TestCase):
    def test_exact_fixture_and_float32_rounding(self):
        self.assertTrue(all(row["within_limit"] for row in evaluate_images(images())))
        self.assertTrue(all(row["within_limit"] for row in evaluate_probes(probes())))

    def test_old_transmittance_floor_is_rejected(self):
        value = images(); value["cases"][0]["pixels"][0] = 0.001
        self.assertFalse(evaluate_images(value)[0]["within_limit"])

    def test_zero_channel_cannot_leak(self):
        value = images(); value["cases"][0]["pixels"][2] = 1e-12
        self.assertFalse(evaluate_images(value)[0]["within_limit"])

    def test_missing_duplicate_or_changed_physical_inputs(self):
        for mutation in (lambda v: v["cases"].pop(), lambda v: v["cases"].__setitem__(1, copy.deepcopy(v["cases"][0])),
                         lambda v: v["cases"][0].__setitem__("sourceRadiance", 2), lambda v: v.__setitem__("fovDegrees", 0.1)):
            value = images(); mutation(value)
            with self.assertRaises(ValueError): evaluate_images(value)

    def test_nonfinite_or_malformed_pixels(self):
        for pixels in ([math.nan] * 768, [math.inf] * 768, [True] * 768, [0]):
            value = images(); value["cases"][0]["pixels"] = pixels
            with self.assertRaises(ValueError): evaluate_images(value)

    def test_zero_length_with_infinite_extinction_is_one(self):
        value = probes(); value["cases"][0]["pixels"][0] = 0
        self.assertFalse(evaluate_probes(value)[0]["within_limit"])

    def test_coefficient_bits_are_checked_independently(self):
        value = probes(); value["cases"][0]["coefficientBits"][0] = 0
        with self.assertRaises(ValueError): evaluate_probes(value)

    def test_render_mode_and_photon_coverage_is_required(self):
        rows = [dict(mode=mode, width=16, height=16, finite=True, caustics=dict(active=True, photons=1))
                for mode in ("raster", "hybrid", "pt", "reference")]
        self.assertEqual(len(evaluate_modes({"cases": rows})), 4)
        for row in rows: row["caustics"]["photons"] = 0
        with self.assertRaises(ValueError): evaluate_modes({"cases": rows})
