import copy
from pathlib import Path
import sys
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from verify_reference_exr import EXPECTED, evaluate_decoded


def valid():
    return {"images": [{"name": name, "width": width, "height": height, "dtype": "float32",
                        "shape": [height, width, 3], "bits": list(bits)} for name, (width, height, bits) in EXPECTED.items()]}


class ReferenceExr(unittest.TestCase):
    def test_valid_bit_exact_extremes_and_gpu_outputs(self):
        self.assertEqual(len(evaluate_decoded(valid())), 4)

    def test_missing_duplicate_and_unknown_captures(self):
        for rows in [[], valid()["images"][:-1], [valid()["images"][0]] * 4]:
            with self.assertRaises(ValueError):
                evaluate_decoded({"images": rows})
        with self.assertRaises(ValueError):
            evaluate_decoded(None)

    def test_corrupted_bits_and_lost_negative_zero(self):
        for index in [0, 7, 8, 11]:
            value = valid()
            value["images"][0]["bits"][index] = 0
            with self.assertRaises(ValueError):
                evaluate_decoded(value)

    def test_metadata_and_pixel_type_cannot_substitute_for_bits(self):
        for field, changed in [("width", 2), ("height", 3), ("dtype", "float16"),
                               ("shape", [2, 3, 4]), ("bits", [0])]:
            value = valid(); value["images"][0][field] = copy.deepcopy(changed)
            with self.assertRaises(ValueError):
                evaluate_decoded(value)

    def test_exposed_or_clamped_reference_is_rejected(self):
        for index in [2, 3]:
            value = valid(); value["images"][index]["bits"][0] = 0x477fe000
            with self.assertRaises(ValueError):
                evaluate_decoded(value)
