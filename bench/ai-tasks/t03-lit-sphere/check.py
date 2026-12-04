"""Checker of task t03: a red sphere lit from the upper left over a grey floor on a blue background."""
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tools"))
from nova_tools.accept_p1 import decode_png, pixel  # noqa: E402
from nova_tools.engine_run import RunningEngine  # noqa: E402


def lum(p):
    return 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]


def main(workdir):
    work = Path(workdir)
    if not (work / "nova.json").exists():
        return False, "no nova.json in the work directory"
    try:
        engine = RunningEngine(work, ["headless=1", "hot=0", "fps=60", "seed=1"])
    except Exception as e:
        return False, f"the engine did not start: {e}"
    try:
        time.sleep(1.2)
        shot = engine.ctl.call("screenshot", {"path": ".nova/shots/t03"})["path"]
    except Exception as e:
        return False, f"ctl failed: {e}"
    finally:
        engine.finish()
    d = decode_png(shot)
    w, h = d[0], d[1]
    if (w, h) != (1280, 720):
        return False, f"window is {w}x{h}, expected 1280x720"
    # The sphere (radius 1 at distance 5, fov 50) covers about 0.43 of the half height around the centre (row ~ 340).
    cx, cy = w // 2, int(h * 0.47)
    unit = int(h / 2 * (1 / 5) / 0.4663 * 1.0)  # pixels per metre at the sphere's distance, roughly
    centre = pixel(d, cx, cy)[:3]
    left = pixel(d, cx - unit // 2, cy)[:3]
    right = pixel(d, cx + unit // 2, cy)[:3]
    sky = pixel(d, 40, 40)[:3]
    floor = pixel(d, w // 2, h - 40)[:3]
    if not (centre[0] > 1.8 * centre[1] and centre[0] > 1.8 * centre[2]):
        return False, f"the sphere centre should be red, got {centre}"
    if not (sky[2] > 1.5 * sky[0] and sky[2] > sky[1]):
        return False, f"the background should be blue, got {sky}"
    if max(floor) - min(floor) > 30 or lum(floor) < 10:
        return False, f"the floor should be grey and lit, got {floor}"
    if not lum(left) > lum(right) * 1.1:
        return False, f"the left side of the sphere should be brighter than the right (light from the upper left): left {left}, right {right}"
    return True, f"sphere {centre}, left {left} > right {right}, sky {sky}, floor {floor}"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
