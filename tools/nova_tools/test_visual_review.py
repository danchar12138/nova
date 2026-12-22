import json
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

from .cmd_review import Review
from .visual_review import runtime_findings, shot_findings


class VisualReviewTests(unittest.TestCase):
    def test_runtime_guardrails_need_observed_scene_evidence(self):
        review = Review()
        runtime_findings(review, {"floating": ["a"], "badAlbedo": ["b"], "badLight": ["c"]})
        self.assertEqual({f.id for f in review.findings}, {"NR-V101", "NR-V102", "NR-V108"})

    def test_unknown_limits_are_not_silently_ignored(self):
        from .cmd_look import cohort_limits, UsageError
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "limits.json"
            path.write_text('{"limits":{"unknown":[0,1]}}')
            with self.assertRaises(UsageError):
                cohort_limits(path)

    def test_shot_uses_chosen_cohort(self):
        with tempfile.TemporaryDirectory(prefix="nova-visual-shot-") as tmp:
            project = Path(tmp).resolve()
            shot = project / "shots.json"
            # Localized periodic patch contrasting with an otherwise clipped image.
            rgb = np.zeros((288, 384, 3), dtype=np.uint8)
            rng = np.random.default_rng(29)
            rgb[192:, 256:] = np.tile(rng.integers(25, 230, (12, 16, 3), dtype=np.uint8), (8, 8, 1))
            Image.fromarray(rgb).save(project / "beauty.png")
            depth = np.zeros_like(rgb)
            for col, meters in enumerate((1, 5, 20)):
                packed = int(round(np.log2(meters + 1) * 65534 / 16)) + 1
                depth[:, col * 128:(col + 1) * 128, :2] = [packed & 255, packed >> 8]
            Image.fromarray(depth).save(project / "depth.png")
            capture = {"id": "defect", "role": "probe", "depth_edges_m": [0, 3, 10, 40],
                       "images": {"beauty": "beauty.png", "look-depth-ao": "depth.png"}}
            shot.write_text(json.dumps({"version": 2, "project": str(project), "size": [384, 288],
                                        "shots": [capture]}), encoding="utf-8")
            review = Review()
            shot_findings(project, shot, review, None)
            self.assertFalse(review.findings)
            report = Review()
            limits = project / "limits.json"
            limits.write_text(json.dumps({"limits": {"white_clip": [None, 0], "black_clip": [None, 0], "repeat_score": [None, 0]}}))
            shot_findings(project, shot, report, str(limits))
            self.assertEqual({f.id for f in report.findings}, {"NR-V105", "NR-V106"})
            self.assertTrue(np.allclose(report.metrics["visual_shots"]["shots"][0]["repeat_box"], [2/3, 2/3, 1, 1], atol=1/512))
            depth[:, 128:] = 0
            Image.fromarray(depth).save(project / "depth.png")
            flat = Review()
            shot_findings(project, shot, flat, None)
            self.assertFalse(flat.findings)
            self.assertEqual(flat.metrics["visual_shots"]["shots"][0]["depth_bins"]["pixels"][1:], [0, 0])
            with self.assertRaises(ValueError):
                shot_findings(project.parent, shot, Review(), None)
