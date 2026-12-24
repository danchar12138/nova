import json
from pathlib import Path
import tempfile
import unittest

from .cmd_check import node_exe, tsc_js, run_tsc


class TextDamageTests(unittest.TestCase):
    @unittest.skipUnless(node_exe() and tsc_js(), "portable TypeScript is not fetched")
    def test_locations_literals_and_json_without_operator_or_comment_false_positive(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "src").mkdir()
            (root / "tsconfig.json").write_text(json.dumps({"compilerOptions": {"strict": True}, "include": ["src"]}), encoding="utf-8")
            (root / "nova.json").write_text('{"name":"demo ?????"}', encoding="utf-8")
            (root / "src/main.ts").write_text(
                '// ????? comment\nconst fallback = null ?? "fine";\nconst label = "???? bad";\nconst mark = "�";\n', encoding="utf-8")
            diagnostics = run_tsc(root / "tsconfig.json", root, inspect=True)
            found = [d for d in diagnostics if d["code"] == "NOVA-TEXT-ENCODING"]
            self.assertEqual([(Path(d["file"]).name, d["line"]) for d in found],
                             [("main.ts", 3), ("main.ts", 4), ("nova.json", 1)])
