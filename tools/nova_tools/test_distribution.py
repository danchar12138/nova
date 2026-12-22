from pathlib import Path
import tempfile
import unittest

from .cmd_package import project_files
from .version import source_version


class DistributionTests(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.TemporaryDirectory()
        self.addCleanup(self.work.cleanup)
        self.root = Path(self.work.name)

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
