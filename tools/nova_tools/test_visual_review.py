import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

from .cmd_review import Review
from .common import REPO, run
from .engine_run import last_json
from .visual_review import shot_findings


def nova(*args):
    rc, text = run([sys.executable, str(REPO / "tools/nova.py"), *map(str, args)], cwd=REPO, timeout=150)
    return rc, last_json(text) or {}, text


class VisualReviewTests(unittest.TestCase):
    def test_shot_uses_chosen_cohort(self):
        with tempfile.TemporaryDirectory(prefix="nova-visual-shot-") as tmp:
            project = Path(tmp).resolve()
            shot = project / "shots.json"
            # Localized periodic patch contrasting with an otherwise clipped image.
            rgb = np.zeros((288, 384, 3), dtype=np.uint8)
            rng = np.random.default_rng(29)
            rgb[192:, 256:] = np.tile(rng.integers(25, 230, (12, 16, 3), dtype=np.uint8), (8, 8, 1))
            Image.fromarray(rgb).save(project / "beauty.png")
            shot.write_text(json.dumps({"version": 1, "project": str(project), "size": [384, 288],
                                        "shots": [{"id": "defect", "images": {"beauty": "beauty.png"}}]}), encoding="utf-8")
            review = Review()
            shot_findings(project, shot, review, None)
            self.assertFalse(review.findings)
            report = Review()
            shot_findings(project, shot, report, "north-american-nature-sdr")
            self.assertEqual({f.id for f in report.findings}, {"NR-V105", "NR-V106"})
            self.assertTrue(np.allclose(report.metrics["visual_shots"]["shots"][0]["repeat_box"], [2/3, 2/3, 1, 1], atol=1/512))
            with self.assertRaises(ValueError):
                shot_findings(project.parent, shot, Review(), None)

    def test_running_bad_material_light_and_brief(self):
        with tempfile.TemporaryDirectory(prefix="nova-visual-runtime-") as tmp:
            project = Path(tmp) / "game"
            rc, _, text = nova("new", "3d", project)
            self.assertEqual(rc, 0, text)
            entry = project / "src" / "main.ts"
            entry.write_text('''import { AmbientLight, BoxGeometry, Color, Mesh, MeshStandardMaterial, PerspectiveCamera, Renderer, Scene } from "nova";
const r = new Renderer(), s = new Scene(), c = new PerspectiveCamera();
c.position.z = 6;
r.autoExposure = true;
s.add(new AmbientLight(0xffffff, -10), new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial({ color: new Color(2, 0.5, 0.5) })));
r.setAnimationLoop(() => r.render(s, c));
''', encoding="utf-8")
            (project / "brief.json").write_text("{}", encoding="utf-8")
            rc, report, text = nova("review", project, "frames=30", "res=320x180", "mode=raster", "--strict")
            self.assertEqual(rc, 3, text)
            self.assertTrue(report["ran"], text)
            actual = {f["id"] for f in report["findings"]}
            self.assertTrue({"NR-V101", "NR-V102", "NR-V103", "NR-V104"} <= actual, text)


if __name__ == "__main__":
    unittest.main()
