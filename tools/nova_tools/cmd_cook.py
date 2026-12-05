"""nova cook <project> [asset ...] [scale=<factor>]: cooks the project's glTF assets into <project>/.nova/cache ahead of time.

Without asset arguments it cooks every .gltf/.glb in the project plus the "bench:" / "engine:" assets its TypeScript sources
name. The cache key is the content hash, so a second run with nothing changed only hashes the sources and returns (PLAN P4-8).
The last stdout line is the engine's JSON summary.
"""
import subprocess

from .common import EXIT_ENV, REPO, log, summary
from .engine_run import exe_path, last_json


def main(args):
    exe = exe_path(REPO)
    if not exe.exists():
        log("build the engine first: nova build")
        return summary("cook", "not-built", EXIT_ENV)
    proc = subprocess.run([str(exe), "cook", *args.rest], capture_output=True, encoding="utf-8", errors="replace")
    result = last_json(proc.stdout)
    print(proc.stdout.strip().splitlines()[-1] if proc.stdout.strip() else summary("cook", "error", 1))
    if proc.stderr.strip():
        log(proc.stderr.strip()[-400:])
    return proc.returncode
