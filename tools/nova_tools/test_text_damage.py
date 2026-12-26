import json
from pathlib import Path
import tempfile
import unittest

from .cmd_check import node_exe, tsc_js, run_tsc


class TextDamageTests(unittest.TestCase):
    def test_engine_api_comment_damage_does_not_accept_valid_utf8_as_proof(self):
        from unittest.mock import patch
        from . import cmd_lint
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            engine = root / 'lib/nova/diagnostics.ts'
            engine.parent.mkdir(parents=True)
            project = root / 'src.ts'
            source = ('// ???\n/** 正常说明与 foo ?? 1 */\n/** 采样\n * (????) */\n'
                      'const x = "????";\n/** \ufffd */\nexport const count = 4;')
            for path in (engine, project):
                path.write_text(source, encoding='utf-8')
            findings = []
            with patch.object(cmd_lint, 'repo_files', return_value=[engine, project]):
                cmd_lint.check_api_text(root, findings)
            self.assertEqual([message.split(':')[1] for _, message in findings], ['4', '6'])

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
