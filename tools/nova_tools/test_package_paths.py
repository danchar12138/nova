"""Package destinations must not destroy source or unrelated files."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from . import cmd_package as pkg

class PackageDestinationTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.project = self.root / "project"
        (self.project / "src").mkdir(parents=True)
        (self.project / "nova.json").write_text('{"name":"Game"}', encoding="utf8")
        (self.project / "src/main.ts").write_text("export {};", encoding="utf8")

    def reject(self, out, name="Game"):
        opts = pkg.parse([str(self.project), "--out", str(out), "--name", name])
        with patch.object(pkg, "bundle", side_effect=RuntimeError("TOO LATE")) as bundle:
            with self.assertRaises(ValueError):
                pkg.package(opts)
            bundle.assert_not_called()
        self.assertTrue((self.project / "src/main.ts").is_file())

    def test_ancestors_and_source_are_rejected_before_build(self):
        for out in [self.project, self.root, self.project / "src", self.project / ".nova/package-stage"]:
            with self.subTest(out=out): self.reject(out)

    def test_names_cannot_escape_or_form_windows_devices(self):
        for name in ["../escape", "CON", "nul.txt", "game.", "game ", "x:y", "a/b", "a\\b", "", ".."]:
            with self.subTest(name=name): self.reject(self.root / "game", name)

    def test_unrelated_existing_directory_survives(self):
        out = self.root / "other"
        out.mkdir()
        sentinel = out / "private.txt"
        sentinel.write_text("keep", encoding="utf8")
        self.reject(out)
        self.assertEqual(sentinel.read_text(), "keep")

    def test_output_subtree_is_never_repackaged(self):
        out = self.project / "dist"
        out.mkdir()
        (out / "old.exe").write_bytes(b"old")
        self.assertNotIn("dist/old.exe", pkg.project_files(self.project, [], exclude=(out,)))

    def test_linked_destination_is_not_followed(self):
        target = self.root / "target"
        target.mkdir()
        link = self.root / "linked"
        try: link.symlink_to(target, target_is_directory=True)
        except OSError as exc: self.skipTest(str(exc))
        self.reject(link)

    def test_empty_and_existing_package_destinations_are_valid(self):
        out = self.root / "game"
        opts = pkg.parse([str(self.project), "--out", str(out)])
        self.assertEqual(pkg.destination(opts, {"name": "Game"}), (out, "Game"))
        out.mkdir()
        self.assertEqual(pkg.destination(opts, {"name": "Game"}), (out, "Game"))
        (out / "data").mkdir()
        (out / "data/game.pak").write_bytes(b"NPK1existing package")
        (out / "Game.exe").touch()
        self.assertEqual(pkg.destination(opts, {"name": "Game"}), (out, "Game"))
        (out / "data/game.pak").write_bytes(b"invalid")
        self.reject(out)

    def test_failed_receipt_publish_restores_package_symbols_and_previous_result(self):
        out, candidate = self.root / 'release', self.root / 'candidate'
        symbols, report = self.root / 'old.pdb', self.root / 'old.json'
        pdb, receipt = self.root / 'new.pdb', self.root / 'new.json'
        for folder, debug, meta, contents in [(out, symbols, report, b'old'), (candidate, pdb, receipt, b'new')]:
            folder.mkdir()
            for path in [folder / 'game.exe', debug, meta]:
                path.write_bytes(contents)
        rename = Path.rename

        def fail_last(path, target):
            if path == receipt:
                raise PermissionError('locked')
            return rename(path, target)

        with patch.object(Path, 'rename', fail_last), self.assertRaises(PermissionError):
            pkg.publish_package(candidate, out, pdb, symbols, receipt, report)
        for path in [out / 'game.exe', symbols, report]:
            self.assertEqual(path.read_bytes(), b'old')
        for path in [candidate / 'game.exe', pdb, receipt]:
            self.assertEqual(path.read_bytes(), b'new')

    def test_runtime_and_sidecar_collisions_are_rejected(self):
        for out in [pkg.SHIPPING_BIN, self.root / "Game.symbols", self.root / "Game.verify", self.root / "Game.package.json"]:
            with self.subTest(out=out): self.reject(out)
