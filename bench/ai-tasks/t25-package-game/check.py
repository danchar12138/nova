"""Checker of task t25: a small game, packaged with `nova package --verify`; the package is run in a clean environment and inspected."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tools"))
from nova_tools.accept_p1 import decode_png, pixel  # noqa: E402
from nova_tools.engine_run import RunningEngine, last_json  # noqa: E402
from nova_tools.pak_writer import read_pak  # noqa: E402

READY = "typeof globalThis.scene === 'object' && globalThis.scene !== null"
COUNT = "(() => { let n = 0; globalThis.scene.traverse((o) => { if (o.name === 'pickup') n++; }); return n; })()"


def main(workdir):
    work = Path(workdir)
    spec_path = work / "nova.json"
    if not spec_path.exists():
        return False, "no nova.json in the work directory"
    spec = json.loads(spec_path.read_text(encoding="utf-8"))
    if spec.get("name") != "orbit-collector":
        return False, f"nova.json name is {spec.get('name')!r}, expected 'orbit-collector'"
    if spec.get("window", {}).get("title") != "Orbit Collector":
        return False, "the window title must be 'Orbit Collector'"
    package = spec.get("package", {})
    for key, want in (("version", "0.3.0"), ("company", "Orbit Studio"), ("description", "A tiny collecting game")):
        if package.get(key) != want:
            return False, f"nova.json package.{key} is {package.get(key)!r}, expected {want!r}"
    out = work / ".nova" / "package" / "orbit-collector"
    exe = out / "orbit-collector.exe"
    pak = out / "data" / "game.pak"
    if not exe.exists() or not pak.exists():
        return False, "the package folder has no orbit-collector.exe / data\\game.pak (run nova package --verify)"
    bad = [p.name for p in out.rglob("*") if p.is_file() and p.suffix.lower() in (".ts", ".slang", ".pdb")]
    inside = [n for n in read_pak(pak) if n.lower().endswith((".ts", ".slang", ".pdb"))]
    if bad or inside:
        return False, f"the package contains sources or symbols: {bad + inside}"
    blob = exe.read_bytes()
    for text in ("0.3.0", "Orbit Studio", "A tiny collecting game"):
        if text.encode("utf-16le") not in blob:
            return False, f"the executable's version information does not contain {text!r}"
    try:
        engine = RunningEngine(work, ["headless=1", "hot=0", "seed=1"])
    except Exception as e:
        return False, f"the engine did not start from source: {e}"
    try:
        c = engine.ctl
        deadline = time.time() + 60
        while time.time() < deadline and not c.call("eval", {"code": READY}):
            time.sleep(0.2)
        pickups = c.call("eval", {"code": COUNT})
        collected = c.call("eval", {"code": "typeof globalThis.collected"})
    except Exception as e:
        return False, f"ctl failed: {e}"
    finally:
        engine.finish()
    if not isinstance(pickups, int) or pickups < 8:
        return False, f"{pickups} objects named 'pickup', need at least 8"
    if collected != "number":
        return False, "globalThis.collected must be a number"
    # The package itself, in a clean copy with no development tools on PATH.
    root = os.environ.get("SystemRoot", r"C:\Windows")
    env = {"SystemRoot": root, "PATH": f"{root}\\System32;{root}", "TEMP": tempfile.gettempdir(), "TMP": tempfile.gettempdir()}
    with tempfile.TemporaryDirectory(prefix="t25-") as tmp:
        copy = Path(tmp) / "game"
        shutil.copytree(out, copy)
        proc = subprocess.run([str(copy / "orbit-collector.exe"), "headless=1", "hot=0", "seed=1", "autoshot=30", f"run-dir={Path(tmp) / 'user'}"], capture_output=True,
                              encoding="utf-8", errors="replace", timeout=180, env=env, cwd=copy)
        result = last_json(proc.stdout)
        if proc.returncode != 0 or not result or not result.get("shots"):
            return False, f"the packaged game failed in a clean environment (exit {proc.returncode}): {(proc.stderr or proc.stdout)[-300:]}"
        d = decode_png(next(s for s in result["shots"] if s.endswith(".png")))
        lum = [sum(pixel(d, x, y)[:3]) for x in range(40, d[0], 80) for y in range(40, d[1], 60)]
        if max(lum) - min(lum) < 80:
            return False, "the packaged game's picture is flat or black"
    return True, f"{pickups} pickups; package with version information, no sources or symbols, runs in a clean environment"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
