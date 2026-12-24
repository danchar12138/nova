import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from .engine_run import _run_capture, run_engine


class EngineTimeout(unittest.TestCase):
    def test_timeout_retains_decoded_bytes_and_text(self):
        for value in (b"diagnostic bytes", "diagnostic text", None):
            error = subprocess.TimeoutExpired("engine", 2, stderr=value)
            with patch("nova_tools.engine_run.subprocess.run", side_effect=error):
                code, result, text = run_engine("project", [], timeout=2)
            self.assertEqual(code, 124)
            self.assertIsNone(result)
            self.assertIsInstance(text, str)
            self.assertNotIn("b'", text)
            self.assertIn("timeout after 2s", text)

    def test_none_timeout_is_forwarded_for_explicit_unlimited_runs(self):
        with patch("nova_tools.engine_run.subprocess.run", return_value=SimpleNamespace(returncode=0, stdout='{"exit":0}', stderr="")) as mock:
            self.assertEqual(run_engine("project", [], timeout=None), (0, {"exit": 0}, ""))
            self.assertIsNone(mock.call_args.kwargs["timeout"])

    def test_capture_extends_for_progress_but_not_repeated_stats_or_unrelated_logs(self):
        with TemporaryDirectory() as folder:
            log = Path(folder) / "engine.stderr.log"
            script = ("import time, sys\n"
                      "for line in ['app: stats: frame 10 private_mb 1', 'gpu: screenshot written: a.png', "
                      "'image: contact sheet: frame 1 of 2', 'image: contact sheet: frame 2 of 2']:\n"
                      " print('[info]', line, file=sys.stderr, flush=True); time.sleep(0.18)\n"
                      "print('{\"exit\":0}')")
            code, result, text = _run_capture([sys.executable, '-c', script], log, 0.45)
            self.assertEqual((code, result), (0, {'exit': 0}), text)
            script = ("import time, sys\nfor n in range(50):\n"
                      " print('[info] app: stats: frame 10 private_mb', n, file=sys.stderr, flush=True)\n"
                      " print('noise', n, file=sys.stderr, flush=True); time.sleep(0.06)")
            code, result, text = _run_capture([sys.executable, '-c', script], log, 0.3)
            self.assertEqual((code, result), (124, None))
            self.assertIn('without observed capture progress', text)
            self.assertIn('noise', text)
