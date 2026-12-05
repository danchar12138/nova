"""Checker of task t14: a world partition of 30 m cells with a red box in each cell within 100 m of the camera."""
import json
import math
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tools"))
from nova_tools.accept_p1 import decode_png, pixel  # noqa: E402
from nova_tools.engine_run import RunningEngine  # noqa: E402


def lum(p):
    return 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]


def sub(a, b):
    return [a[i] - b[i] for i in range(3)]


def norm(a):
    n = math.sqrt(sum(x * x for x in a))
    return [x / n for x in a]


def cross(a, b):
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]


def project(point, eye, target, fov, w, h):
    """Pixel of a world point for a camera at `eye` looking at `target` (y up), vertical field of view `fov` degrees; None behind it."""
    f = norm(sub(target, eye))
    r = norm(cross(f, [0, 1, 0]))
    u = cross(r, f)
    d = sub(point, eye)
    z = sum(d[i] * f[i] for i in range(3))
    if z <= 0:
        return None
    s = (h / 2) / math.tan(math.radians(fov) / 2)
    return int(w / 2 + sum(d[i] * r[i] for i in range(3)) / z * s), int(h / 2 - sum(d[i] * u[i] for i in range(3)) / z * s)


def capture(work, name):
    if not (Path(work) / "nova.json").exists():
        return None, "no nova.json in the work directory"
    try:
        engine = RunningEngine(Path(work), ["headless=1", "hot=0", "fps=60", "seed=1"])
    except Exception as e:
        return None, f"the engine did not start: {e}"
    try:
        time.sleep(1.5)
        shot = engine.ctl.call("screenshot", {"path": f".nova/shots/{name}"})["path"]
    except Exception as e:
        return None, f"ctl failed: {e}"
    finally:
        engine.finish()
    return decode_png(shot), ""


def at(d, p):
    return pixel(d, max(0, min(d[0] - 1, p[0])), max(0, min(d[1] - 1, p[1])))[:3]


def main(workdir):
    d, err = capture(workdir, "t14")
    if d is None:
        return False, err
    w, h = d[0], d[1]
    if (w, h) != (1280, 720):
        return False, f"window is {w}x{h}, expected 1280x720"
    eye, target, fov = [15, 5, 75], [15, 1, 15], 60

    def redness(x, z):
        p = project([x, 1.5, z], eye, target, fov, w, h)
        best = 0.0
        for dx in (-3, 0, 3):
            for dy in (-3, 0, 3):
                c = at(d, (p[0] + dx, p[1] + dy))
                best = max(best, c[0] - 1.4 * max(c[1], c[2]))
        return best

    loaded = {(15, 45): redness(15, 45), (15, 15): redness(15, 15), (15, -15): redness(15, -15), (45, 45): redness(45, 45), (-15, 15): redness(-15, 15)}
    missing = [k for k, v in loaded.items() if v < 25]
    if missing:
        return False, f"red boxes of the cells with centres {missing} are not visible (redness {[round(v) for v in loaded.values()]})"
    far = redness(45, -45)
    if far > 25:
        return False, f"the cell centred at (45, -45) is 124 m away, beyond the 100 m load radius, but its box is visible (redness {far:.0f})"
    return True, f"loaded cells redness {[round(v) for v in loaded.values()]}, far cell {far:.0f}"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
