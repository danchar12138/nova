"""Regression tests for the distribution and the actual project writer."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from . import cmd_lint
from .cmd_lint import check_content_boundary
from .cmd_new import instantiate
from .common import REPO


class ContentBoundaryTests(unittest.TestCase):
    def test_content_and_backdoors_fail(self):
        for path, content in [("native/a.WAV", ""), ("lib/b.glb", ""), ("types/c.PNG", ""), ("lib/v.mp4", ""),
                              ("docs/acceptance/out.mp4", ""), ("tests/projects/new/asset.gltf", ""), ("tools/a.zip", ""),
                              ("lib/a.ts", 'import "../../tests/scene";'), ("native/r.cpp", "void makeProceduralMesh();"),
                              ("lib/a.slang", "void applyAutomaticDetail();"), ("lib/b.ts", "const surfaceWeather = {};"),
                              ("native/a.cpp", "void withDefaultStyle();"), ("lib/night.slang", "float starField();"),
                              ("engine/quality.ts", ""), ("tools/asset_gen/provider.py", ""),
                              ("templates/blank/extra.ts", ""), ("examples/old", ""), ("tests/data/manifest.json", ""),
                              ("third_party/vendor/sample.zip.part000", ""), ("third_party/misc/scene.zip", ""),
                              ("third_party/downloads.json", '{"downloads":[{"name":"sample"}]}')]:
            with self.subTest(path=path), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                file = root / path
                file.parent.mkdir(parents=True)
                file.write_text(content)
                errors = []
                with patch.object(cmd_lint, "repo_files", return_value=[file]):
                    check_content_boundary(root, errors)
                self.assertTrue(errors)

    def test_exact_blank_output_no_overlay(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp) / "empty"
            instantiate("blank", project, 'a"b')
            self.assertEqual({p.relative_to(project).as_posix() for p in project.rglob("*") if p.is_file()},
                             {"nova.json", "tsconfig.json", "src/main.ts", "ENGINE-GUIDE.md", "AGENTS.md"})
            self.assertEqual((project / "src/main.ts").read_text(), 'import { onFrame } from "nova";\n\nonFrame(() => {});\n')
            self.assertEqual(json.loads((project / "nova.json").read_text()), {"entry": "src/main.ts", "name": 'a"b'})
            self.assertEqual(json.loads((project / "tsconfig.json").read_text()),
                             {"extends": (REPO / "engine/tsconfig.base.json").as_posix(), "include": ["src", "tests"]})
            with self.assertRaises(FileExistsError):
                instantiate("blank", project)
            with self.assertRaises(ValueError):
                instantiate("other", project)
