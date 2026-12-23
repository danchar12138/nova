import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from .cmd_docs import ERROR_DEF, error_catalog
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
            with patch("nova_tools.cmd_lint.repo_files", return_value=[root / f for f in files]):
                check_current_docs(root, errors)
            return errors

    def test_single_guide_and_source_links(self):
        self.assertTrue(self.scan({}))
        self.assertTrue(self.scan({"AGENTS.md": "[gone](missing.ts)"}))
        self.assertFalse(self.scan({"AGENTS.md": "[ok](lib/a%20b.ts#anchor)", "lib/a b.ts": "", "LICENSE.md": "license"}))
        for other in ("docs/history.txt", "engine/ctl/README.md", "tools/notes.MD", "PLAN.rst"):
            self.assertTrue(self.scan({"AGENTS.md": "current", other: "other"}), other)
        for text in ("ADR 0034", "PLAN section 8.3", "### v2.0 regression"):
            self.assertTrue(self.scan({"AGENTS.md": text}))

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
