import tempfile
from pathlib import Path
import unittest

from .cmd_shots import UsageError
from .project_inputs import file_digest, inventory
from .cmd_trial import snapshot


class ProjectInputs(unittest.TestCase):
    def test_data_assets_custom_paths_and_exclusions(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            for name in ("nova.json", "assets/mesh.bin", "custom/map.json", "src/main.ts", "shaders/s.slang",
                         ".nova/shots/frame.png", "node_modules/package/index.js", "saves/game.json", ".git/config"):
                target = root / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(name.encode())
            hashes = inventory(root)
            self.assertEqual(set(hashes), {"nova.json", "assets/mesh.bin", "custom/map.json", "src/main.ts", "shaders/s.slang"})
            first = hashes["assets/mesh.bin"]
            (root / "assets/mesh.bin").write_bytes(b"changed")
            self.assertNotEqual(inventory(root)["assets/mesh.bin"], first)

    def test_snapshot_copies_custom_input_and_ignores_runtime_changes(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            (root / "src").mkdir()
            (root / "src/main.ts").write_bytes(b"source")
            (root / "nova.json").write_bytes(b'{}')
            (root / "input.json").write_bytes(b'{}')
            (root / "data.bin").write_bytes(b"data")
            saved = root / ".nova/snapshot"
            before = snapshot(root, root / "input.json", saved)
            self.assertEqual((saved / "data.bin").read_bytes(), b"data")
            (root / ".nova/run.log").write_bytes(b"output")
            self.assertEqual(before, snapshot(root, root / "input.json"))
            (root / "data.bin").write_bytes(b"new data")
            self.assertNotEqual(before, snapshot(root, root / "input.json"))

    def test_explicit_output_exclusion_and_copy_hash(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            output = root / "output"
            output.mkdir()
            (output / "frame.bin").write_bytes(b"output")
            (root / "large.bin").write_bytes(b"a" * (1024 * 1024 + 7))
            saved = root / ".nova/copy"
            hashes = inventory(root, exclude=(output,), destination=saved)
            self.assertEqual(set(hashes), {"large.bin"})
            self.assertEqual(file_digest(saved / "large.bin"), hashes["large.bin"])

    def test_missing_root_cannot_look_like_empty_evidence(self):
        with tempfile.TemporaryDirectory() as temporary:
            with self.assertRaises(UsageError):
                inventory(Path(temporary) / "missing")

    def test_linked_inputs_are_explicitly_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            original = root / "original.bin"
            original.write_bytes(b"original")
            linked = root / "linked.bin"
            try:
                linked.symlink_to(original)
            except OSError:
                self.skipTest("symbolic links unavailable in this environment")
            with self.assertRaises(UsageError):
                inventory(root)
