"""Checker of task t17: a room with a red and a green wall lit by a ceiling panel, in the real-time path tracing mode (colour bleeding on the white wall)."""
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


def capture(work, name, exprs=(), extra=()):
    if not (Path(work) / "nova.json").exists():
        return None, "no nova.json in the work directory", None
    try:
        engine = RunningEngine(Path(work), ["headless=1", "hot=0", "fps=60", "seed=1", *extra])
    except Exception as e:
        return None, f"the engine did not start: {e}", None
    try:
        time.sleep(4.0)
        values = [engine.ctl.call("eval", {"code": e}) for e in exprs]
        shot = engine.ctl.call("screenshot", {"path": f".nova/shots/{name}"})["path"]
    except Exception as e:
        return None, f"ctl failed: {e}", None
    finally:
        engine.finish()
    return decode_png(shot), "", values


def at(d, p):
    return pixel(d, max(0, min(d[0] - 1, p[0])), max(0, min(d[1] - 1, p[1])))[:3]


def region(d, point, eye, target, fov, spread=10):
    p = project(point, eye, target, fov, d[0], d[1])
    acc = [0.0, 0.0, 0.0]
    n = 0
    for dx in range(-spread, spread + 1, spread // 2):
        for dy in range(-spread, spread + 1, spread // 2):
            c = at(d, (p[0] + dx, p[1] + dy))
            for i in range(3):
                acc[i] += c[i]
            n += 1
    return [a / n for a in acc]


def main(workdir):
    cfg = json.loads((Path(workdir) / "nova.json").read_text(encoding="utf-8")) if (Path(workdir) / "nova.json").exists() else {}
    if cfg.get("render", {}).get("mode") != "pt":
        return False, 'nova.json does not set "render": {"mode": "pt"}'
    d, err, values = capture(workdir, "t17", ["__novaRenderer.mode"])
    if d is None:
        return False, err
    w, h = d[0], d[1]
    if (w, h) != (1280, 720):
        return False, f"window is {w}x{h}, expected 1280x720"
    if values[0] != "pt":
        return False, f"the renderer runs in mode {values[0]!r}, expected 'pt' (the GPU may lack ray tracing)"
    eye, target, fov = [0, 2.5, 9.5], [0, 2.4, 0], 40
    left = region(d, [-3, 2.5, -1], eye, target, fov)
    right = region(d, [3, 2.5, -1], eye, target, fov)
    back_l = region(d, [-2.2, 2.0, -3], eye, target, fov)
    back_r = region(d, [2.2, 2.0, -3], eye, target, fov)
    panel = region(d, [0, 4.9, 0], eye, target, fov, 4)
    if left[0] < 1.4 * max(left[1], left[2]) or left[0] < 60:
        return False, f"the left wall is not red (colour {[round(v) for v in left]})"
    if right[1] < 1.4 * max(right[0], right[2]) or right[1] < 50:
        return False, f"the right wall is not green (colour {[round(v) for v in right]})"
    if lum(panel) < 200:
        return False, f"the ceiling panel is not bright (luminance {lum(panel):.0f})"
    bleed = (back_l[0] - back_l[1]) - (back_r[0] - back_r[1])
    if bleed < 4:
        return False, f"no colour bleeding on the white back wall: red-green difference left {back_l[0] - back_l[1]:.1f}, right {back_r[0] - back_r[1]:.1f} (need left to be redder by 4)"
    return True, f"walls red/green, panel {lum(panel):.0f}, bleeding {bleed:.1f}, mode pt"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
