"""Renders the reference images of the P7-2 quality check (bench/reference/b2-{a,b,c}.png): the B2 city seen from its three fixed cameras,
traced by the reference path tracer at 1280x720 and 16384 samples per pixel. Slow (tens of minutes on an RTX 5070 Ti Laptop); the images are
committed, so this is only needed after the tracer or the B2 scene changed. Usage: python tools/make_reference.py [a b c]."""
import json
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXE = ROOT / "build" / "dev" / "bin" / "nova.exe"


def main(views):
    out = ROOT / "bench" / "reference"
    out.mkdir(parents=True, exist_ok=True)
    for v in views:
        proc = subprocess.run([str(EXE), "run", str(ROOT / "examples" / "10-city"), "headless=1", "hot=0", "ctl=0", "seed=1", f"view={v}", "res=1280x720",
                               "mode=reference", "spp=16384", "frames=2", "autoshot=2"], capture_output=True, encoding="utf-8", errors="replace")
        lines = [l for l in proc.stdout.splitlines() if l.startswith("{")]
        result = json.loads(lines[-1]) if lines else {}
        shots = [s for s in result.get("shots", []) if s.endswith(".png")]
        if proc.returncode != 0 or not shots:
            print(f"view {v} failed (exit {proc.returncode}): {proc.stderr[-300:]}", file=sys.stderr)
            return 1
        shutil.copyfile(shots[0], out / f"b2-{v}.png")
        print(f"wrote bench/reference/b2-{v}.png")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:] or list("abc")))
