"""Checker of task t12: six pillars in volumetric fog: the far ones lose contrast."""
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
    d, err = capture(workdir, "t12")
    if d is None:
        return False, err
    w, h = d[0], d[1]
    if (w, h) != (1280, 720):
        return False, f"window is {w}x{h}, expected 1280x720"
    s = (h / 2) / math.tan(math.radians(25))

    def column(x, z, y=1.7):
        depth = 3 - z
        return int(w / 2 + x / depth * s), int(h / 2 - (y - 1.7) / depth * s), int(0.5 / depth * s)

    def contrast(x, z):
        px, py, rad = column(x, z)
        body = lum(at(d, (px, py)))
        side = lum(at(d, (px + rad + max(6, rad // 2), py)))
        return abs(body - side), body, side

    near = contrast(-1.5, -4)
    far = contrast(1.5, -34)
    if near[0] < 15:
        return False, f"the nearest pillar should be clearly visible against the background, contrast {near[0]:.1f}"
    if not far[0] < near[0] * 0.6:
        return False, f"the fog should wash out the far pillar: contrast near {near[0]:.1f}, far {far[0]:.1f}"
    return True, f"contrast near {near[0]:.1f} (body {near[1]:.0f} vs {near[2]:.0f}), far {far[0]:.1f} (body {far[1]:.0f} vs {far[2]:.0f})"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
