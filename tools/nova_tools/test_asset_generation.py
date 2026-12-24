"""Exercise generation and validation on real temporary inputs, including rejected publication."""
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import json
from pathlib import Path
import tempfile
import unittest

from PIL import Image

from . import cli


class AssetGenerationTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.publish = self.root / "assets/generated/check"
        self.script = self.root / "generate.py"
        self.request = self.root / "request.json"
        self.source = self.root / "source.png"
        Image.new("RGB", (8, 8), (32, 96, 180)).save(self.source)
        self.script.write_text('''import json, sys
from pathlib import Path
request = json.load(sys.stdin)
root = Path(request["output_dir"])
mode = request["prompt"]
data = Path(__file__).with_name("source.png").read_bytes()
(root / "x.png").write_bytes(b"broken" if mode == "invalid" else data)
(root / "check.meta.json").write_bytes(b"{}")
(root / "data.bin").write_bytes(data)
files = {"duplicate": ["x.png", "./x.png"], "escape": ["../x.png"], "metadata": ["check.meta.json", "x.png"],
         "no-primary": ["data.bin"]}.get(mode, ["x.png"])
print(json.dumps({"ok": True, "files": [{"path": name} for name in files]}))
if mode == "trailing": print("failed")
sys.exit(3 if mode == "failed" else 0)
''', encoding="utf-8")

    def invoke(self, code, *args):
        with redirect_stdout(StringIO()) as output, redirect_stderr(StringIO()) as error:
            rc = cli.main(["asset", *map(str, args)])
        self.assertEqual(rc, code, (output.getvalue(), error.getvalue()))
        result = json.loads(output.getvalue())
        self.assertEqual(result["exit"], rc)
        return result

    def generate(self, code, mode, *args):
        self.request.write_text(json.dumps(dict(id="check", type="texture", prompt=mode)), encoding="utf-8")
        return self.invoke(code, "gen", self.script, self.request, *args)

    def test_existing_directories_and_invalid_parameters_never_launch(self):
        for args in (("--out", self.root), ("--timeout", "NaN"), ("--timeout",), ("--out",),
                     ("--out", self.publish.parent), ("--out", self.publish / "inner"), ("--unknown",)):
            self.generate(5, "valid", *args)
        self.assertTrue(self.source.is_file())
        self.publish.mkdir(parents=True)
        sentinel = self.publish / "keep"
        sentinel.write_bytes(b"original")
        self.generate(5, "valid")
        self.assertEqual(sentinel.read_bytes(), b"original")
        self.assertFalse((self.root / ".nova").exists())

    def test_failure_preserves_evidence_and_does_not_publish(self):
        for mode in ("duplicate", "escape", "metadata", "no-primary", "invalid", "failed", "trailing"):
            with self.subTest(mode=mode):
                result = self.generate(2 if mode == "invalid" else 1, mode)
                self.assertTrue((Path(result["staging"]) / "x.png").is_file())
                self.assertFalse(self.publish.exists())
                if mode == "invalid":
                    self.assertEqual(result["findings"][0]["file"], "x.png")

    def test_success_is_recheckable_and_reports_cannot_overwrite_inputs(self):
        result = self.generate(0, "valid", "--out", self.root / "staging")
        self.assertEqual(Path(result["imported"]), self.publish)
        report = json.loads((self.publish / "check.validation.json").read_bytes())
        image = self.publish / report["files"][0]["file"]
        self.assertEqual(image.read_bytes(), self.source.read_bytes())
        self.invoke(5, "validate", image, "--report", image)
        self.invoke(5, "validate", self.request, "--report", self.request)
        self.invoke(5, "validate", image, "--doctor", "--doctor")
        out = self.root / "checked.json"
        self.assertEqual(self.invoke(0, "validate", self.publish, "--report", out)["files"], 1)
        self.assertEqual(json.loads(out.read_bytes())["errors"], 0)
        self.assertEqual(self.invoke(0, "validate", image, "--doctor")["files"], 1)
        self.assertEqual(image.read_bytes(), self.source.read_bytes())
