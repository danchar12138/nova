from pathlib import Path
import os
import tempfile
import unittest
from unittest.mock import patch

from . import cmd_workspace
from .cmd_new import instantiate


class WorkspaceTests(unittest.TestCase):
    def test_blank_project_uses_relative_runtime_path(self):
        with tempfile.TemporaryDirectory() as root:
            runtime = Path(root) / "runtime"
            runtime.mkdir()
            (runtime / "ENGINE-GUIDE.md").write_text("canonical guide", encoding="utf-8")
            project = Path(root) / "project"
            instantiate("blank", project, engine=Path("../runtime"))
            config = (project / "tsconfig.json").read_text(encoding="utf-8")
            self.assertIn("../runtime/lib/tsconfig.base.json", config)
            self.assertEqual({p.name for p in project.iterdir()}, {"nova.json", "tsconfig.json", "src", "ENGINE-GUIDE.md"})
            self.assertEqual((project / "ENGINE-GUIDE.md").read_text(encoding="utf-8"), "canonical guide")

    def test_api_lookup_is_part_of_the_clean_runtime(self):
        tools = {path.as_posix() for path in cmd_workspace.tool_files()}
        self.assertIn("tools/nova_tools/cmd_api.py", tools)
        self.assertIn("tools/nova_tools/api_lookup.cjs", tools)
        self.assertIn("tools/nova_tools/check_project.cjs", tools)
        sources = {path.relative_to(cmd_workspace.REPO).as_posix() for path in cmd_workspace.sources()}
        self.assertIn("engine/core/include/nova/core/error_codes.def", sources)
        self.assertIn("engine/app/src/run_options.def", sources)
        self.assertIn("tools/nova_tools/cmd_docs.py", sources)
        self.assertIn("third_party/components.json", sources)
        self.assertIn("third_party/potion/zh-en.nvec", sources)
        self.assertIn("third_party/potion/LICENSE", sources)
        self.assertIn("tools/nova_tools/api_vectors.cjs", sources)
        self.assertIn("tools/nova_tools/api_references.cjs", sources)
        self.assertIn("ENGINE-GUIDE.md", sources)
        self.assertIn("third_party/_downloads/typescript/package/lib/typescript.js", sources)
        self.assertFalse(any(p.endswith(("/tsc", "/tsc.js", "/_tsc.js")) for p in sources))
        self.assertFalse(any(p.startswith("docs/") or p in {"AGENTS.md", "DEVELOPMENT-ROADMAP.md"} for p in sources))

    def test_version_mismatch_precedes_copy(self):
        with tempfile.TemporaryDirectory() as root, patch.object(cmd_workspace, "sources") as sources, \
                patch.object(cmd_workspace.subprocess, "check_output", return_value=b'{"version":"old","config":"dev"}'):
            target = Path(root) / "new"
            with self.assertRaisesRegex(ValueError, "nova build --config dev"):
                cmd_workspace.prepare(target, None)
            sources.assert_not_called()
            self.assertFalse(target.exists())

    def test_runtime_payload_excludes_unrelated_build_products(self):
        with tempfile.TemporaryDirectory() as root:
            bindir = Path(root) / "build/dev/bin"
            bindir.mkdir(parents=True)
            for name in ("nova.exe", "D3D12/D3D12Core.dll", "dxcompiler.dll", "v8.dll", "nova_tests.exe", "stray.dll"):
                path = bindir / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"payload")
            with patch.object(cmd_workspace, "REPO", Path(root)):
                rows = {p.relative_to(Path(root)).as_posix() for p in cmd_workspace.runtime_files("dev")}
            self.assertIn("build/dev/bin/nova.exe", rows)
            self.assertIn("build/dev/bin/D3D12/D3D12Core.dll", rows)
            self.assertNotIn("build/dev/bin/nova_tests.exe", rows)
            self.assertNotIn("build/dev/bin/stray.dll", rows)

    def test_identical_configuration_payload_is_linked_only_inside_copy(self):
        with tempfile.TemporaryDirectory() as root:
            repo = Path(root) / "source"
            tools = Path(root) / "copy"
            shipping = repo / "build/shipping/bin/shared.dll"
            dev = repo / "build/dev/bin/shared.dll"
            shipping.parent.mkdir(parents=True)
            dev.parent.mkdir(parents=True)
            shipping.write_bytes(b"same")
            dev.write_bytes(b"same")
            with patch.object(cmd_workspace, "REPO", repo):
                cmd_workspace.copy_input(dev, tools)
                copied, shared = cmd_workspace.copy_input(shipping, tools)
            target = tools / "build/shipping/bin/shared.dll"
            twin = tools / "build/dev/bin/shared.dll"
            self.assertEqual((copied, shared), (0, 4))
            self.assertTrue(os.path.samefile(target, twin))
            self.assertFalse(os.path.samefile(target, shipping))
            target.unlink()
            self.assertTrue(shipping.exists())

    def test_publication_retries_short_windows_lock_but_never_replaces_a_target(self):
        locked = PermissionError('busy')
        locked.winerror = 5
        with tempfile.TemporaryDirectory() as temp, patch.object(cmd_workspace.time, 'sleep') as wait:
            stage, target = Path(temp) / 'stage', Path(temp) / 'target'
            with patch.object(Path, 'rename', side_effect=[locked, None]) as rename:
                cmd_workspace.publish(stage, target)
                self.assertEqual(rename.call_count, 2)
                wait.assert_called_once()
            target.mkdir()
            with patch.object(Path, 'rename', side_effect=locked) as rename, self.assertRaises(PermissionError):
                cmd_workspace.publish(stage, target)
            rename.assert_called_once()

    def test_destination_rejects_existing_and_source_tree_paths(self):
        with tempfile.TemporaryDirectory() as root:
            existing = Path(root) / "existing"
            existing.mkdir()
            with patch.object(cmd_workspace, "REPO", Path(root) / "nova"):
                with self.assertRaises(ValueError):
                    cmd_workspace.destination(existing)
                with self.assertRaises(ValueError):
                    cmd_workspace.destination(Path(root) / "nova" / "workspace")
