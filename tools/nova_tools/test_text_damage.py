import json
from pathlib import Path
import subprocess
import tempfile
import unittest

from .cmd_check import node_exe, tsc_js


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
            result = subprocess.run([str(node_exe()), str(Path(__file__).with_name("text_damage.cjs")),
                                     str(tsc_js().parent.parent / "lib/typescript.js"), str(root)],
                                    capture_output=True, text=True, encoding="utf-8", check=True)
            found = json.loads(result.stdout)
            self.assertEqual([(Path(d["file"]).name, d["line"]) for d in found],
                             [("main.ts", 3), ("main.ts", 4), ("nova.json", 1)])
