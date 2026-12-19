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
from .visual_review import runtime_findings, shot_findings, terrain_source_findings


def nova(*args):
    rc, text = run([sys.executable, str(REPO / "tools/nova.py"), *map(str, args)], cwd=REPO, timeout=150)
    return rc, last_json(text) or {}, text


class VisualReviewTests(unittest.TestCase):
    def test_runtime_guardrails_need_observed_scene_evidence(self):
        review = Review()
        brief = {"valid": True, "scene_requirements": ["forest-strata", "water-body"]}
        visual = {"requirements": {"forest-strata": 1}, "clones": ["oak"], "floating": ["rock"],
                  "uniformPlanting": ["grove"]}
        runtime_findings(review, visual, False, brief)
        by_id = {f.id: f for f in review.findings}
        self.assertEqual(set(by_id), {"NR-V107", "NR-V108", "NR-V109", "NR-V110"})
        self.assertEqual(by_id["NR-V109"].where, ["water-body"])
        self.assertEqual(review.metrics["observed_look_tags"], visual["requirements"])

    def test_terrain_rule_only_flags_bare_noise_height(self):
        bare = Review()
        terrain_source_findings(bare, [("src/terrain.ts", "const heightAt = (x: number, z: number) => noise.fBm(x, z) * 4;")])
        self.assertEqual([f.id for f in bare.findings], ["NR-V111"])
        structured = Review()
        terrain_source_findings(structured, [("src/terrain.ts", "const heightAt = (x: number, z: number) => basin(x, z) + noise.fBm(x, z) * 4;")])
        self.assertFalse(structured.findings)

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
            capture = {"id": "defect", "role": "hero", "depth_edges_m": [0, 3, 10, 40],
                       "images": {"beauty": "beauty.png", "look-depth-ao": "depth.png"}}
            shot.write_text(json.dumps({"version": 1, "project": str(project), "size": [384, 288],
                                        "shots": [capture]}), encoding="utf-8")
            review = Review()
            shot_findings(project, shot, review, None)
            self.assertFalse(review.findings)
            report = Review()
            shot_findings(project, shot, report, "north-american-nature-sdr")
            self.assertEqual({f.id for f in report.findings}, {"NR-V105", "NR-V106"})
            self.assertTrue(np.allclose(report.metrics["visual_shots"]["shots"][0]["repeat_box"], [2/3, 2/3, 1, 1], atol=1/512))
            depth[:, 128:] = 0
            Image.fromarray(depth).save(project / "depth.png")
            flat = Review()
            shot_findings(project, shot, flat, None)
            self.assertEqual([f.id for f in flat.findings], ["NR-V112"])
            with self.assertRaises(ValueError):
                shot_findings(project.parent, shot, Review(), None)

    def test_running_bad_material_light_and_brief(self):
        with tempfile.TemporaryDirectory(prefix="nova-visual-runtime-") as tmp:
            project = Path(tmp) / "game"
            rc, _, text = nova("new", "--legacy-fixture", "3d", project)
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

    def test_runtime_placement_and_layer_anchors(self):
        with tempfile.TemporaryDirectory(prefix="nova-visual-placement-") as tmp:
            project = Path(tmp) / "game"
            rc, _, text = nova("new", "--legacy-fixture", "3d", project)
            self.assertEqual(rc, 0, text)
            rc, _, text = nova("brief", project, "A temperate forest with a stream at noon", "--guidance", "domains")
            self.assertEqual(rc, 0, text)
            required = [r["id"] for r in json.loads((project / "brief.json").read_text(encoding="utf-8"))["requirements"]
                        if r["tier"] == "must" and r["layer"] in ("L2", "L3", "L4", "L5", "L6")]
            self.assertGreaterEqual(len(required), 2)
            entry = project / "src" / "main.ts"
            entry.write_text('''import { AmbientLight, BoxGeometry, Color, Group, InstancedMesh, Matrix4, Mesh, MeshStandardMaterial, PerspectiveCamera, Renderer, Scene } from "nova";
const r = new Renderer(), s = new Scene(), c = new PerspectiveCamera();
c.position.set(0, 2, 16);
const geometry = new BoxGeometry(1, 1, 1), material = new MeshStandardMaterial({ color: 0x586732 });
const grove = new InstancedMesh(geometry, material, 64);
grove.tags.push("look:clustered-vegetation");
for (let i = 0; i < 64; i++) grove.setMatrixAt(i, new Matrix4().makeTranslation(i % 8 - 3.5, 0.5, Math.floor(i / 8) - 5));
grove.instanceMatrixNeedsUpdate = true;
const prop = new Mesh(geometry, material);
prop.position.y = 2;
prop.groundContact = { depth: 0.12, groundY: 0, color: new Color(0x60503c) };
const group = new Group(), placeholder = new Group();
group.add(prop);
group.tags.push("look:''' + required[0] + '''");
placeholder.tags.push("look:''' + required[1] + '''");
s.add(new AmbientLight(0xffffff, 3), grove, group, placeholder);
r.setAnimationLoop(() => r.render(s, c));
''', encoding="utf-8", newline="\n")
            rc, report, text = nova("review", project, "frames=30", "res=320x180", "mode=raster")
            self.assertEqual(rc, 0, text)
            self.assertTrue(report["ran"], text)
            actual = {f["id"]: f for f in report["findings"]}
            self.assertTrue({"NR-V107", "NR-V108", "NR-V109", "NR-V110"} <= actual.keys(), text)
            self.assertNotIn(required[0], actual["NR-V109"]["where"])
            self.assertIn(required[1], actual["NR-V109"]["where"])


if __name__ == "__main__":
    unittest.main()
