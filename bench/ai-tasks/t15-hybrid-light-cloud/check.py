"""Checker of task t15: a cloud of 400 orange lights on the left half of a grey floor, in the hybrid render mode."""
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
    cfg = json.loads((Path(workdir) / "nova.json").read_text(encoding="utf-8")) if (Path(workdir) / "nova.json").exists() else {}
    if cfg.get("render", {}).get("mode") != "hybrid":
        return False, 'nova.json does not set "render": {"mode": "hybrid"}'
    d, err, value = capture(workdir, "t15", "__novaRenderer.mode")
    if d is None:
        return False, err
    w, h = d[0], d[1]
    if (w, h) != (1280, 720):
        return False, f"window is {w}x{h}, expected 1280x720"
    if value != "hybrid":
        return False, f"the renderer runs in mode {value!r}, expected 'hybrid' (the GPU may lack ray tracing)"
    eye, target, fov = [0, 6, 10], [0, 0, 0], 50

    def region(x, z):
        p = project([x, 0, z], eye, target, fov, w, h)
        acc = [0.0, 0.0, 0.0]
        n = 0
        for dx in range(-12, 13, 6):
            for dy in range(-12, 13, 6):
                c = at(d, (p[0] + dx, p[1] + dy))
                for i in range(3):
                    acc[i] += c[i]
                n += 1
        return [a / n for a in acc]

    lit = [region(-7, 0), region(-5, -2), region(-9, 2)]
    dark = [region(7, 0), region(9, 2)]
    lit_lum = statistics_mean([lum(c) for c in lit])
    dark_lum = statistics_mean([lum(c) for c in dark])
    lit_c = [sum(c[i] for c in lit) / len(lit) for i in range(3)]
    if lit_lum < 25:
        return False, f"the floor under the lights is not lit (mean luminance {lit_lum:.0f}, colour {[round(v) for v in lit_c]})"
    if lit_c[0] < 1.3 * lit_c[2]:
        return False, f"the lit floor is not orange (mean colour {[round(v) for v in lit_c]})"
    if dark_lum > 0.35 * lit_lum:
        return False, f"the right half of the floor is not dark (luminance {dark_lum:.0f} against {lit_lum:.0f} under the lights)"
    return True, f"lit floor colour {[round(v) for v in lit_c]}, luminance {lit_lum:.0f}; right half {dark_lum:.0f}; mode {value}"


def statistics_mean(values):
    return sum(values) / len(values)


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
