"""Negative tests for the material equivalence capture reader."""
import unittest
from verify_material_semantics import PAIRS, PROBES, evaluate


def fixture():
    probes = dict(schema=1, cases=[dict(name=k, values=[g, b, 2, -3]) for k, g, b in PROBES])
    images = dict(schema=1, width=16, height=16, cases=[
        dict(mode=m, forward=f, kind=k, name=f"{m}/{'forward' if f else 'opaque'}/{k}", actual=[1.] * 768, canonical=[1.] * 768)
        for m, f, k in PAIRS])
    return probes, images


class MaterialSemanticsTests(unittest.TestCase):
    def test_positive(self):
        rows = evaluate(*fixture())
        self.assertEqual(len(rows), 28)
        self.assertTrue(all(row["within_limit"] for row in rows))

    def test_untrusted_summary(self):
        probes, images = fixture()
        probes["cases"][0].update(expected=[1] * 4, values=[1] * 4, worst=0, limit=1)
        images["cases"][-1].update(actual=[10] * 768, worst=0, normalized_limit=20)
        rows = evaluate(probes, images)
        self.assertFalse(rows[0]["within_limit"])
        self.assertFalse(rows[-1]["within_limit"])

    def test_rejects_black_controls(self):
        probes, images = fixture()
        images["cases"][0].update(actual=[0] * 768, canonical=[0] * 768)
        self.assertFalse(evaluate(probes, images)[8]["within_limit"])

    def test_rejects_partial_or_invalid(self):
        for index, change in enumerate((lambda p, i: p["cases"].pop(), lambda p, i: i["cases"].pop(),
                                        lambda p, i: i.update(width=8), lambda p, i: i["cases"][0].update(mode="pt"),
                                        lambda p, i: i["cases"][0].update(forward=True), lambda p, i: p.update(schema=2),
                                        lambda p, i: p["cases"][0].update(values=[True] * 4),
                                        lambda p, i: i["cases"][0].update(canonical=[float("inf")] * 768),
                                        lambda p, i: i["cases"][0].update(actual=[float("nan")] * 768))):
            p, i = fixture()
            change(p, i)
            with self.subTest(index=index), self.assertRaises(ValueError):
                evaluate(p, i)
