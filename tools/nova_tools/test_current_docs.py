import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from .cmd_docs import ERROR_DEF, error_catalog
from . import cmd_lint
from .cmd_lint import check_current_docs


class CurrentDocumentationTests(unittest.TestCase):
    def scan(self, files):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for rel, text in files.items():
                path = root / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text, encoding="utf-8")
            errors = []
            with patch.object(cmd_lint, "repo_files", return_value=[root / f for f in files]):
                check_current_docs(root, errors)
            return errors

    def test_repository_front_page_and_separate_maintenance_and_game_instructions(self):
        docs = {"sdk/AGENTS.md":"play", "README.md": "[guide](ENGINE-GUIDE.md)", "AGENTS.md": "[route](DEVELOPMENT-ROADMAP.md) [guide](ENGINE-GUIDE.md)",
                "DEVELOPMENT-ROADMAP.md": "[guide](ENGINE-GUIDE.md)", "ENGINE-GUIDE.md": "[api](engine/index.ts)",
                "engine/index.ts": "", "LICENSE.md": "license"}
        self.assertFalse(self.scan(docs))
        for other in ("docs/history.txt", "native/ctl/README.md", "tools/notes.MD", "PLAN.rst", "fourth.md"):
            extra = dict(docs)
            extra[other] = "other"
            self.assertTrue(self.scan(extra), other)
        for missing in ("sdk/AGENTS.md", "README.md", "AGENTS.md", "DEVELOPMENT-ROADMAP.md", "ENGINE-GUIDE.md"):
            incomplete = dict(docs)
            incomplete.pop(missing)
            self.assertTrue(self.scan(incomplete), missing)
        broken = dict(docs)
        broken["ENGINE-GUIDE.md"] = "[missing](not-here.ts)"
        self.assertTrue(self.scan(broken))
        self.assertTrue(self.scan({**docs, "README.md": "![Nova](.github/assets/missing.svg)"}))
        for text in ("ADR 0034", "PLAN section 8.3", "### v2.0 regression"):
            self.assertTrue(self.scan({**docs, "DEVELOPMENT-ROADMAP.md": text}))

    def test_front_page_excluded_from_game_sdk(self):
        from .release import OMIT
        self.assertTrue({"README.md", "AGENTS.md", "DEVELOPMENT-ROADMAP.md"} <= OMIT)
        self.assertNotIn("ENGINE-GUIDE.md", OMIT)

    def test_live_error_registry_rejects_malformed_and_duplicate_entries(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / ERROR_DEF
            path.parent.mkdir(parents=True)
            entry = 'NOVA_ERROR(TEST, 1, "failure", "action")'
            path.write_text("// note\n" + entry, encoding="utf-8")
            self.assertEqual(error_catalog(root)["NV-TEST-0001"]["line"], 2)
            for text in ("", entry + "\n" + entry, entry + "\nNOVA_ERROR(bad)"):
                path.write_text(text, encoding="utf-8")
                with self.assertRaises(ValueError):
                    error_catalog(root)
