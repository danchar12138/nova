import tempfile
import unittest
from pathlib import Path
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
            check_current_docs(root, errors)
            return errors

    def test_local_links_require_real_targets(self):
        self.assertTrue(self.scan({"README.md": "[gone](docs/missing.md)"}))
        self.assertFalse(self.scan({"README.md": "[ok](docs/a%20b.md#anchor) [external](https://example.org/x)", "docs/a b.md": "# anchor"}))

    def test_retired_decisions_and_phase_instructions_fail(self):
        for text in ("ADR 0034", "PLAN section 8.3", "### v2.0 regression", "`docs/decisions/0034-colour.md`"):
            self.assertTrue(self.scan({"README.md": text}))
        self.assertTrue(self.scan({"docs/decisions/0166-history.md": "new history"}))
        self.assertFalse(self.scan({"README.md": "See ADR 0165"}))

    def test_duplicate_plan_document_is_removed(self):
        self.assertTrue(self.scan({"docs/PLAN.md": "current plan"}))
