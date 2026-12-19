"""Exercise optional data recovery without relying on any actual historical images."""
import hashlib
import json
from pathlib import Path
from subprocess import CompletedProcess
import tempfile
import unittest
from unittest.mock import patch

from . import test_data
from .cmd_package import project_files
from .version import source_version


class HistoryTests(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.TemporaryDirectory()
        self.addCleanup(self.work.cleanup)
        self.root = Path(self.work.name)
        manifest = self.root / test_data.MANIFEST
        manifest.parent.mkdir(parents=True)
        self.paths = ["examples/a/golden/a.png", "bench/reference/r.png"]
        rows = [{"path": p, "group": group, "bytes": 3, "sha256": hashlib.sha256(b"abc").hexdigest()}
                for p, group in zip(self.paths, ["golden", "reference"])]
        manifest.write_text(json.dumps({"version": 1, "source_revision": "1" * 40, "files": rows}), encoding="utf-8")

    def test_bad_second_blob_installs_neither(self):
        for second in (CompletedProcess([], 1), CompletedProcess([], 0, b"bad")):
            with patch.object(test_data.subprocess, "run", side_effect=[CompletedProcess([], 0, b"abc"), second]):
                with self.assertRaises((RuntimeError, ValueError)):
                    test_data.restore(self.root)
            self.assertFalse(any((self.root / p).exists() for p in self.paths))

    def test_explicit_group_is_repeatable_and_never_overwrites(self):
        with patch.object(test_data.subprocess, "run", return_value=CompletedProcess([], 0, b"abc")) as git:
            result = test_data.restore(self.root, "golden")
            self.assertEqual(result["restored"], self.paths[:1])
            self.assertFalse((self.root / self.paths[1]).exists())
            self.assertEqual(test_data.restore(self.root, "golden")["up_to_date"], self.paths[:1])
            file = self.root / self.paths[0]
            file.write_bytes(b"locally changed")
            with self.assertRaises(ValueError):
                test_data.restore(self.root, "golden")
            self.assertEqual(file.read_bytes(), b"locally changed")
            git.assert_called_once()

    def test_only_portable_optional_data_paths(self):
        for name in ("bench/../escape.png", "C:/escape.png", "engine/image.png", "docs/CON.png", "bench/thing.py", "docs/a.png:alt", "//share/path.png"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                test_data.target_path(self.root, name)

    def test_source_version_rejects_ambiguous_values(self):
        for invalid in ("1.2", "01.2.3", "1.2.3\n4.5.6", "v1.2.3"):
            (self.root / "VERSION").write_text(invalid, encoding="utf-8")
            with self.assertRaises(ValueError):
                source_version(self.root)

    def test_packaging_omits_user_intent_but_keeps_game_data(self):
        for name in ("brief.json", "data/game.json", "data/brief.json"):
            path = self.root / name
            path.parent.mkdir(exist_ok=True)
            path.write_bytes(b"{}")
        self.assertEqual(set(project_files(self.root, [])), {"data/game.json", "data/brief.json"})
