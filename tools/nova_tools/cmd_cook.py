"""nova asset cook <project> [asset ...] [scale=<factor>]: cooks the project's glTF assets into <project>/.nova/cache ahead of time.

Without asset arguments it cooks every .gltf/.glb in the project. The cache key is the content hash, so a second run with nothing changed only hashes the sources and returns.
The last stdout line is the engine's JSON summary.
"""
import subprocess

from .common import EXIT_ENV, EXIT_ERROR, REPO, log, summary
from .engine_run import exe_path, last_json


def main(args):
    exe = exe_path(REPO)
    if not exe.exists():
        log("build the engine first: nova build")
        return summary("cook", "not-built", EXIT_ENV)
    proc = subprocess.run([str(exe), "cook", *args.rest], capture_output=True, encoding="utf-8", errors="replace")
    result = last_json(proc.stdout)
    if proc.stderr.strip():
        log(proc.stderr.strip()[-400:])
    if not isinstance(result, dict):
        return summary("cook", "error", proc.returncode or EXIT_ERROR, message="missing engine summary")
    result.pop("nova", None)
    result.pop("exit", None)
    return summary("cook", result.pop("result", "error"), proc.returncode, **result)
