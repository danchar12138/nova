"""The material capture oracle must recompute observations and pixel comparisons."""
import copy
import unittest
from verify_material_support import evaluate


def fixture():
    cases = []
    for custom in (True, False):
        implementation = "default-material" if custom else "builtin"
        cases.append(dict(width=16, height=16, samples=16, pixels=[1.0] * 768,
                          report=dict(schema=1, mode="reference", scope="visible-scene-materials", materials=[
                              dict(primary=dict(reference=implementation), rayHit=implementation,
                                   limitations=[dict(code="custom-shader-ray-fallback")] if custom else [])])))
    return dict(schema=1, cases=cases, worst=0, absoluteLimit=1e-6)


class MaterialSupportOracleTests(unittest.TestCase):
    def test_valid(self):
        self.assertEqual(evaluate(fixture())["result"], "passed")

    def test_untrusted_summary_cannot_hide_pixel_difference(self):
        value = fixture(); value["cases"][0]["pixels"][0] = 1.001
        value.update(worst=0, absoluteLimit=100)
        self.assertEqual(evaluate(value)["result"], "failed")

    def test_rejects_invalid_captures(self):
        changes = [
            lambda v: v.update(schema=0),
            lambda v: v.update(cases=v["cases"][:1]),
            lambda v: v["cases"][0].update(width=8),
            lambda v: v["cases"][0].update(samples=1),
            lambda v: v["cases"][0].update(pixels=[1.0]),
            lambda v: v["cases"][0]["pixels"].__setitem__(0, float("nan")),
            lambda v: v["cases"][0]["pixels"].__setitem__(0, float("inf")),
            lambda v: v["cases"][0]["pixels"].__setitem__(0, True),
            lambda v: v["cases"][0]["pixels"].__setitem__(0, 0),
            lambda v: v["cases"][0]["report"].update(mode="raster"),
            lambda v: v["cases"][0]["report"].update(scope="all-scene"),
            lambda v: v["cases"][0]["report"].update(materials=[]),
            lambda v: v["cases"][0]["report"]["materials"][0].update(rayHit="builtin"),
            lambda v: v["cases"][0]["report"]["materials"][0].update(limitations=[]),
        ]
        for change in changes:
            with self.subTest(change=changes.index(change)):
                value = copy.deepcopy(fixture()); change(value)
                with self.assertRaises(ValueError): evaluate(value)
