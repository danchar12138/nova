import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from .engine_run import run_engine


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
