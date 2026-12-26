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

    def test_game_payload_excludes_native_inputs(self):
        from .common import REPO
        from .release import inputs
        from .cmd_fetch import GAME_TOOLS
        from unittest.mock import patch
        with patch('nova_tools.release.verified_parts', side_effect=lambda _d, name, _h: [name]):
            self.assertEqual(set(inputs(REPO, False)), GAME_TOOLS)
            self.assertTrue({'msvc', 'clang', 'kit', 'v8'} <= set(inputs(REPO, True)))

    def test_query_does_not_expand_runtime_or_toolchain(self):
        import shutil
        from .common import REPO
        from .cmd_fetch import restore
        from unittest.mock import patch
        third = self.root / 'third_party'
        third.mkdir()
        for name in ('bootstrap.json', 'downloads.json'):
            shutil.copyfile(REPO / 'third_party' / name, third / name)
        with patch('nova_tools.cmd_fetch._unpack'):
            self.assertEqual(set(restore(self.root, {'node', 'typescript', 'crt'})), {'node', 'typescript', 'crt'})
