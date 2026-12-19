"""Pure checks for scientific input transformations, without rendering dependencies."""
from unittest import TestCase
from verify_reference_controls import geometric_normals, translated_rig


class ReferenceControlTests(TestCase):
    def test_normal_control_is_explicit_and_preserves_surrounding_source(self):
        source = "before\n        const geometry = new BufferGeometry();\nafter\n"
        result = geometric_normals(source)
        self.assertTrue(result.startswith("before\n"))
        self.assertTrue(result.endswith("\nafter\n"))
        self.assertIn("indices.flatMap(i => positions.slice(i * 3, i * 3 + 3))", result)
        self.assertEqual(source.count("flatMap"), 0)

    def test_unreviewed_source_layout_is_rejected(self):
        for source in ("", "        const geometry = new BufferGeometry();" * 2):
            with self.assertRaises(ValueError):
                geometric_normals(source)

    def test_translation_preserves_relative_geometry_and_materials(self):
        rig = {"views": {"camera": {"eye": [2, 3, 4], "target": [1, 2, 3], "fov": 50}},
               "fog": {"position": [1, 1, 1], "size": [2, 2, 2], "density": 0.2},
               "shapes": [{"positions": [1, 2, 3, 4, 5, 6], "normals": [0, 1, 0, 0, 1, 0], "color": [0.1, 0.2, 0.3]}]}
        result = translated_rig(rig, [0.25, 0.5, -0.75])
        self.assertEqual(result["views"]["camera"]["eye"], [1.75, 2.5, 4.75])
        self.assertEqual(result["shapes"][0]["positions"], [0.75, 1.5, 3.75, 3.75, 4.5, 6.75])
        self.assertEqual(result["shapes"][0]["normals"], rig["shapes"][0]["normals"])
        self.assertEqual(result["shapes"][0]["color"], rig["shapes"][0]["color"])
        self.assertEqual(result["fog"]["size"], rig["fog"]["size"])
        self.assertEqual(rig["views"]["camera"]["eye"], [2, 3, 4])

    def test_incomplete_positions_are_rejected(self):
        with self.assertRaises(ValueError):
            translated_rig({"views": {}, "fog": {"position": [0, 0, 0]}, "shapes": [{"positions": [1]}]}, [0, 0, 0])
