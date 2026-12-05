"""Checker of task t10: a red 2x2 m decal on a grey floor."""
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


EYE, TARGET = [0, 6, 6], [0, 0, 0]


def main(workdir):
    d, err = capture(workdir, "t10")
    if d is None:
        return False, err
    w, h = d[0], d[1]
    if (w, h) != (1280, 720):
        return False, f"window is {w}x{h}, expected 1280x720"

    def px(p):
        q = project(p, EYE, TARGET, 50, w, h)
        return at(d, q) if q else (0, 0, 0)

    centre = px([0, 0, 0])
    inside = px([0.7, 0, 0.7])
    outside = px([2.6, 0, 0])
    outside2 = px([0, 0, -2.6])
    floor = px([6, 0, 3])
    if not (centre[0] > 1.8 * centre[1] and centre[0] > 1.8 * centre[2] and centre[0] > 40):
        return False, f"the decal centre should be red, got {centre}"
    if not (inside[0] > 1.8 * inside[1] and inside[0] > 1.8 * inside[2]):
        return False, f"the decal should cover the whole 2x2 m square, got {inside} at (0.7, 0, 0.7)"
    for name, p in (("(2.6, 0, 0)", outside), ("(0, 0, -2.6)", outside2), ("(6, 0, 3)", floor)):
        if p[0] > 1.4 * max(p[1], 1):
            return False, f"the floor outside the decal should stay grey, got {p} at {name}"
    if lum(floor) < 10:
        return False, f"the floor should be lit, got {floor}"
    return True, f"decal centre {centre}, corner {inside}, floor outside {outside}"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
