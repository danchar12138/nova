"""Checker of task t16: raster mode with only ray traced reflections; the red emissive box must be reflected in the mirror floor."""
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


def capture(work, name, expr=None, extra=()):
    if not (Path(work) / "nova.json").exists():
        return None, "no nova.json in the work directory", None
    try:
        engine = RunningEngine(Path(work), ["headless=1", "hot=0", "fps=60", "seed=1", *extra])
    except Exception as e:
        return None, f"the engine did not start: {e}", None
    try:
        time.sleep(3.0)
        value = engine.ctl.call("eval", {"code": expr}) if expr else None
        shot = engine.ctl.call("screenshot", {"path": f".nova/shots/{name}"})["path"]
    except Exception as e:
        return None, f"ctl failed: {e}", None
    finally:
        engine.finish()
    return decode_png(shot), "", value


def at(d, p):
    return pixel(d, max(0, min(d[0] - 1, p[0])), max(0, min(d[1] - 1, p[1])))[:3]


def main(workdir):
    expr = ("JSON.stringify({mode: __novaRenderer.mode, refl: __novaRenderer.rayTracedReflections, shadows: __novaRenderer.rayTracedShadows, "
            "ssr: __novaRenderer.ssr.enabled, gi: __novaRenderer.gi.enabled})")
    d, err, value = capture(workdir, "t16", expr)
    if d is None:
        return False, err
    w, h = d[0], d[1]
    if (w, h) != (1280, 720):
        return False, f"window is {w}x{h}, expected 1280x720"
    state = json.loads(value) if isinstance(value, str) else value
    if state["mode"] != "raster":
        return False, f"render mode is {state['mode']!r}, expected the default raster mode"
    if not state["refl"] or state["ssr"] or state["shadows"] or state["gi"]:
        return False, f"expected only ray traced reflections on, got {state}"
    eye, target, fov = [0, 2, 8], [0, 1, 0], 50

    def redness(point, spread):
        p = project(point, eye, target, fov, w, h)
        best = 0.0
        for dx in range(-spread, spread + 1, max(1, spread // 2)):
            for dy in range(-spread, spread + 1, max(1, spread // 2)):
                c = at(d, (p[0] + dx, p[1] + dy))
                best = max(best, c[0] - 1.4 * max(c[1], c[2]))
        return best

    box = redness([0, 1, 0], 6)
    mirror = redness([0, -1, 0], 6)
    if box < 40:
        return False, f"the red box is not visible (redness {box:.0f})"
    if mirror < 20:
        return False, f"no red reflection of the box in the floor (redness {mirror:.0f} where its mirror image should be)"
    return True, f"box redness {box:.0f}, reflection redness {mirror:.0f}; state {state}"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
