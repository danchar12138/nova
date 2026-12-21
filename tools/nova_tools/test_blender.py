import os
import tempfile
import unittest
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from tools.nova_tools import cmd_blender

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "asset_gen"))
import glbwriter


class BlenderCommandTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.script = self.root / "make.py"
        self.script.write_text("print('ok')", encoding="utf-8")
        self.blender = self.root / "blender.exe"
        self.blender.write_bytes(b"stub")
        self.out = self.root / "generated"

    def tearDown(self):
        self.temp.cleanup()

    def test_finds_explicit_existing_executable(self):
        self.assertEqual(cmd_blender.find_blender(str(self.blender)), self.blender.resolve())

    def test_rejects_non_finite_timeout(self):
        with patch.object(cmd_blender, "find_blender", return_value=self.blender.resolve()):
            code = cmd_blender.main(SimpleNamespace(rest=[str(self.script), "--out", str(self.out), "--timeout", "inf"]))
        self.assertEqual(code, 5)

    def test_reports_missing_executable(self):
        with patch.dict(os.environ, {"BLENDER_EXE": str(self.root / "missing.exe"), "BLENDER": ""}), patch("shutil.which", return_value=None):
            self.assertIsNone(cmd_blender.find_blender())

    def test_runs_with_project_and_output_environment(self):
        project = self.root / "project"
        project.mkdir()

        def run(command, **kwargs):
            self.assertIn("--background", command)
            self.assertIn("--python-exit-code", command)
            self.assertEqual(kwargs["env"]["NOVA_OUTPUT_DIR"], str(self.out.resolve()))
            self.assertEqual(kwargs["env"]["NOVA_PROJECT_DIR"], str(project.resolve()))
            (self.out / "result.txt").write_text("generated", encoding="utf-8")
            return SimpleNamespace(returncode=0, stdout="finished")

        with patch.object(cmd_blender, "find_blender", return_value=self.blender.resolve()), patch.object(cmd_blender.subprocess, "run", side_effect=run):
            code = cmd_blender.main(SimpleNamespace(rest=[str(self.script), "--out", str(self.out), "--project", str(project)]))
        self.assertEqual(code, 0)

    def test_validates_exported_glb(self):
        def run(_command, **_kwargs):
            self.out.mkdir(parents=True, exist_ok=True)
            glbwriter.write_glb(self.out / "part.glb", [glbwriter.box()])
            return SimpleNamespace(returncode=0, stdout="finished")

        with patch.object(cmd_blender, "find_blender", return_value=self.blender.resolve()), patch.object(cmd_blender.subprocess, "run", side_effect=run):
            code = cmd_blender.main(SimpleNamespace(rest=[str(self.script), "--out", str(self.out)]))
        self.assertEqual(code, 0)

    def test_rejects_invalid_exported_glb(self):
        def run(_command, **_kwargs):
            self.out.mkdir(parents=True, exist_ok=True)
            (self.out / "broken.glb").write_bytes(b"not a glb")
            return SimpleNamespace(returncode=0, stdout="finished")

        with patch.object(cmd_blender, "find_blender", return_value=self.blender.resolve()), patch.object(cmd_blender.subprocess, "run", side_effect=run):
            code = cmd_blender.main(SimpleNamespace(rest=[str(self.script), "--out", str(self.out)]))
        self.assertEqual(code, 2)

    def test_propagates_script_failure(self):
        with patch.object(cmd_blender, "find_blender", return_value=self.blender.resolve()), patch.object(
                cmd_blender.subprocess, "run", return_value=SimpleNamespace(returncode=1, stdout="traceback")):
            code = cmd_blender.main(SimpleNamespace(rest=[str(self.script), "--out", str(self.out)]))
        self.assertEqual(code, 1)


if __name__ == "__main__":
    unittest.main()
