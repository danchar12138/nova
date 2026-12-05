"""Checker of task t09: a rectangular area light above a floor and a sphere, as the only light."""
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


EYE, TARGET = [0, 4, 9], [0, 0, 0]


def main(workdir):
    d, err = capture(workdir, "t09")
    if d is None:
        return False, err
    w, h = d[0], d[1]
    if (w, h) != (1280, 720):
        return False, f"window is {w}x{h}, expected 1280x720"

    def px(p):
        q = project(p, EYE, TARGET, 50, w, h)
        return at(d, q) if q else (0, 0, 0)

    top = px([0, 0.5, 0])
    near = px([1.8, 0, 0.6])
    far = px([7, 0, 0.6])
    corner = at(d, (20, 20))
    if lum(corner) > 8:
        return False, f"the background should be black (no sky, no ambient light), got {corner}"
    if lum(top) < 40:
        return False, f"the top of the sphere under the light should be bright, got {top}"
    if lum(near) < 20:
        return False, f"the floor under the light should be lit, got {near}"
    if not lum(near) > lum(far) * 1.6:
        return False, f"the floor should fall off away from the light: near {near}, far {far}"
    return True, f"sphere top {top}, floor under light {near}, floor far {far}, background {corner}"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
