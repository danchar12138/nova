"""The material capture oracle must recompute observations and pixel comparisons."""
import copy
import unittest
from verify_material_support import evaluate, evaluate_rays


def fixture():
    cases = []
    for custom in (True, False):
        implementation = "custom-ray-surface" if custom else "builtin"
        cases.append(dict(width=16, height=16, samples=16, pixels=[0.25, 0.5, 1.0] * 256,
                          report=dict(schema=1, mode="reference", scope="visible-scene-materials", materials=[
                              dict(primary=dict(reference=implementation), rayHit=implementation,
                                   limitations=[])])))
    return dict(schema=1, cases=cases, worst=0, absoluteLimit=1e-6)


class MaterialSupportOracleTests(unittest.TestCase):
    def test_valid(self):
        self.assertEqual(evaluate(fixture())["result"], "passed")

    def test_untrusted_summary_cannot_hide_pixel_difference(self):
        value = fixture(); value["cases"][0]["pixels"][0] = 1.001
        value.update(worst=0, absoluteLimit=100)
        self.assertEqual(evaluate(value)["result"], "failed")

    def test_two_identical_white_fallbacks_are_not_the_requested_spectrum(self):
        value = fixture()
        for row in value['cases']:
            row['pixels'] = [1.0] * 768
        self.assertEqual(evaluate(value)['result'], 'failed')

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
            lambda v: v["cases"][0]["report"]["materials"][0].update(limitations=[dict(code="forward-only")]),
        ]
        for change in changes:
            with self.subTest(change=changes.index(change)):
                value = copy.deepcopy(fixture()); change(value)
                with self.assertRaises(ValueError): evaluate(value)

    def test_project_rays_require_complete_raw_history_and_spectrum(self):
        primary = []
        for name, left, right in [("split", [1, 2, 4], [2, 4, 8]), ("stable", [1, 2, 4], [2, 4, 8]),
                                  ("edit", [2, 0.25, 0.5], [8, 1, 2]), ("shared program distinct data", [1, 3, 5], [1, 3, 5]),
                                  ("diffuse", [0.125, 0.25, 0.5], [0.125, 0.25, 0.5]), ("remove program", [0.125, 0.25, 0.5], [0.125, 0.25, 0.5])]:
            primary.append(dict(name=name, samples=8 if name == "stable" else 4, pixels=(left * 8 + right * 8) * 16))
        mirror = [dict(depth=0, pixels=[0] * 768), dict(depth=1, pixels=[1, 2, 4] * 256)]
        playable = [dict(mode=m, channels=[15360, 16384, 17408]) for m in ("raster", "hybrid", "pt")]
        self.assertEqual(evaluate_rays(primary, mirror, playable)["reference_max_error"]["mirror-1"], 0)
        for change in [lambda a, b, c: a.pop(), lambda a, b, c: a[1].update(samples=4),
                       lambda a, b, c: b[1].update(pixels=[0] * 768, worst=0), lambda a, b, c: b[0]["pixels"].__setitem__(0, float("nan")),
                       lambda a, b, c: c[2].update(channels=[15360, 15360, 15360])]:
            inputs = copy.deepcopy((primary, mirror, playable)); change(*inputs)
            with self.assertRaises(ValueError): evaluate_rays(*inputs)
