import io
import json
from contextlib import redirect_stdout
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from PIL import Image

from .cmd_cinema import main
from .project_inputs import file_digest


class CinemaJobs(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.project = self.root / "project"
        (self.project / "src").mkdir(parents=True)
        (self.project / "nova.json").write_bytes(b'{"cinema":true}')
        (self.project / "src/main.ts").write_bytes(b"project code")
        self.exe = self.root / "nova.exe"
        self.exe.write_bytes(b"test executable")
        self.out = self.root / "output"
        self.calls = 0
        self.fail = None
        self.errors = 0
        self.timeout_seen = []
        self.bad_resolution = False
        self.no_hdr = False
        self.changed_input = False
        self.no_capture = False
        self.patchers = [patch("nova_tools.cmd_cinema.exe_path", return_value=self.exe),
                         patch("nova_tools.cmd_cinema.source_version", return_value="test"),
                         patch("nova_tools.cmd_cinema.subprocess.check_output", return_value=b'{"version":"test"}'),
                         patch("nova_tools.cmd_cinema.run_engine", side_effect=self.engine)]
        for patcher in self.patchers:
            patcher.start()
            self.addCleanup(patcher.stop)

    def engine(self, project, flags, timeout):
        self.calls += 1
        self.timeout_seen.append(timeout)
        if self.fail == self.calls:
            return 124, None, "timeout"
        folder = project / ".nova/shots"
        folder.mkdir(parents=True, exist_ok=True)
        png, exr = folder / "frame.png", folder / "frame.exr"
        Image.new("RGB", (1, 1) if self.bad_resolution else (16, 16), (20, 30, 40)).save(png)
        exr.write_bytes(bytes.fromhex("762f3101") + b"mock EXR contents")
        shots = [] if self.no_capture else [str(png)] + ([] if self.no_hdr else [str(exr)])
        if self.changed_input:
            (project / "src/main.ts").write_bytes(b"changed during rendering")
        return 0, {"exit": 0, "result": "ok", "frames": 3, "shots": shots, "script": {"faulted": False},
                   "deterministic": True, "validation": {"errors": self.errors}}, "engine log"

    def invoke(self, *extra):
        output = io.StringIO()
        with redirect_stdout(output):
            code = main(SimpleNamespace(rest=[str(self.project), "--out", str(self.out), "--res", "16x16", *extra]))
        return code, json.loads(output.getvalue())

    def test_timeout_retains_frames_and_resume_skips_verified_work(self):
        self.fail = 2
        code, result = self.invoke("--frames", "3")
        self.assertEqual(code, 1)
        self.assertEqual(result["completed_frames"], 1)
        original = file_digest(self.out / "frame-0001.png")
        code, result = self.invoke("--frames", "3", "--resume", "--timeout", "1200")
        self.assertEqual(code, 0)
        self.assertEqual(result["resumed_frames"], 1)
        self.assertEqual(self.calls, 4)
        self.assertEqual(original, file_digest(self.out / "frame-0001.png"))
        record = json.loads((self.out / "cinema.json").read_bytes())
        self.assertEqual(record["result"], "complete")
        self.assertEqual(len(record["attempts"]), 4)
        self.assertEqual(len(record["frames"]), 3)
        self.assertFalse(record["independent_evaluation"])
        self.assertEqual(self.timeout_seen, [None, None, 1200, 1200])
        self.assertTrue((self.out / "frame-0001.exr").is_file())
        code, result = self.invoke("--frames", "3", "--resume")
        self.assertEqual(code, 0)
        self.assertEqual(result["resumed_frames"], 3)
        self.assertEqual(self.calls, 4)

    def test_changed_project_prevents_resume(self):
        self.assertEqual(self.invoke()[0], 0)
        (self.project / "custom.bin").write_bytes(b"new input")
        self.assertEqual(self.invoke("--resume")[0], 5)
        self.assertEqual(self.calls, 1)

    def test_changed_capture_prevents_resume(self):
        self.assertEqual(self.invoke()[0], 0)
        (self.out / "frame-0001.exr").write_bytes(b"changed")
        self.assertEqual(self.invoke("--resume")[0], 5)
        self.assertEqual(self.calls, 1)

    def test_changed_binary_prevents_resume(self):
        self.assertEqual(self.invoke()[0], 0)
        self.exe.write_bytes(b"changed binary")
        self.assertEqual(self.invoke("--resume")[0], 5)
        self.assertEqual(self.calls, 1)

    def test_validation_errors_cannot_certify_capture(self):
        self.errors = 1
        code, result = self.invoke()
        self.assertEqual(code, 1)
        self.assertEqual(result["completed_frames"], 0)
        self.assertFalse((self.out / "frame-0001.png").exists())

    def test_missing_hdr_rejects_default_capture(self):
        self.no_hdr = True
        self.assertEqual(self.invoke()[0], 5)
        self.assertEqual(json.loads((self.out / "cinema.json").read_bytes())["result"], "failed")

    def test_explicit_sdr_and_output_inside_project(self):
        self.out = self.project / "renders"
        self.no_hdr = True
        self.assertEqual(self.invoke("--hdr", "off")[0], 0)
        self.assertEqual(self.invoke("--hdr", "off", "--resume")[0], 0)
        self.assertEqual(self.calls, 1)
        self.assertFalse((self.out / "frame-0001.exr").exists())

    def test_wrong_size_and_changed_inputs_are_preserved_as_failures(self):
        self.bad_resolution = True
        self.assertEqual(self.invoke()[0], 5)
        self.bad_resolution = False
        self.changed_input = True
        self.assertEqual(self.invoke("--resume")[0], 5)
        self.assertEqual(self.calls, 2)
        self.assertEqual(json.loads((self.out / "cinema.json").read_bytes())["result"], "failed")

    def test_native_limits_replace_old_sample_cap(self):
        self.assertEqual(self.invoke("--spp", "131072")[0], 0)

    def test_usage_does_not_create_jobs(self):
        for options in (("--timeout", "-1"), ("--timeout", "nan"), ("--res", "16385x16"),
                        ("--spp", "4294967296"), ("--frames", "2", "--start", "1e30")):
            self.assertEqual(self.invoke(*options)[0], 5)
        self.assertFalse(self.out.exists())
        self.assertEqual(self.calls, 0)

    def test_missing_capture_cannot_be_a_success(self):
        self.no_capture = True
        self.assertEqual(self.invoke()[0], 5)
