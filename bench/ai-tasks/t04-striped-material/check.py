"""Checker of task t04: a sphere with a user-written Slang material: 8 alternating red/white bands along v."""
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tools"))
from nova_tools.accept_p1 import decode_png, pixel  # noqa: E402
from nova_tools.engine_run import RunningEngine  # noqa: E402


def kind(p):
    r, g, b = p[:3]
    if r > 120 and g < 0.5 * r and b < 0.5 * r:
        return "red"
    if r > 150 and g > 120 and b > 120:
        return "white"
    return "other"


def main(workdir):
    work = Path(workdir)
    if not (work / "nova.json").exists():
        return False, "no nova.json in the work directory"
    if not list(work.rglob("*.slang")):
        return False, "the project has no .slang file (the material must be a Slang shader)"
    try:
        engine = RunningEngine(work, ["headless=1", "hot=0", "fps=60", "seed=1"])
    except Exception as e:
        return False, f"the engine did not start: {e}"
    try:
        time.sleep(1.2)
        shot = engine.ctl.call("screenshot", {"path": ".nova/shots/t04"})["path"]
    except Exception as e:
        return False, f"ctl failed: {e}"
    finally:
        engine.finish()
    d = decode_png(shot)
    w, h = d[0], d[1]
    # Walk down the vertical line through the sphere's centre and count red <-> white changes.
    kinds = [kind(pixel(d, w // 2, y)) for y in range(h)]
    inside = [k for k in kinds if k != "other"]
    if len(inside) < 100:
        return False, f"too few red/white pixels on the centre line ({len(inside)})"
    runs = [inside[0]]
    for k in inside[1:]:
        if k != runs[-1]:
            runs.append(k)
    if not 7 <= len(runs) <= 9:
        return False, f"expected 8 alternating red/white bands along the centre line, found {len(runs)} runs: {runs}"
    corner = pixel(d, 5, 5)[:3]
    if max(corner) > 12:
        return False, f"the background should be black, got {corner}"
    return True, f"{len(runs)} alternating bands on the centre line, background {corner}"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
