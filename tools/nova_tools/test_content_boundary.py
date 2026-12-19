"""The base engine stays image-free while project-selected data remains possible."""
from pathlib import Path
import tempfile
import unittest

from .cmd_lint import check_content_boundary


class ContentBoundaryTests(unittest.TestCase):
    def test_nested_core_images_fail(self):
        with tempfile.TemporaryDirectory(prefix="nova-content-") as temp:
            root = Path(temp)
            for name in ("engine", "lib", "templates"):
                image = root / name / "nested" / "finished.PNG"
                image.parent.mkdir(parents=True)
                image.write_bytes(b"fixture")
            findings = []
            check_content_boundary(root, findings)
            self.assertEqual(len(findings), 3)
            self.assertTrue(all(rule == "base-content" for rule, _ in findings))

    def test_project_data_and_generated_cache_are_not_base_content(self):
        with tempfile.TemporaryDirectory(prefix="nova-content-") as temp:
            root = Path(temp)
            for name in ("examples/optional", "bench/reference", "templates/blank/.nova"):
                image = root / name / "local.png"
                image.parent.mkdir(parents=True)
                image.write_bytes(b"fixture")
            findings = []
            check_content_boundary(root, findings)
            self.assertEqual(findings, [])
