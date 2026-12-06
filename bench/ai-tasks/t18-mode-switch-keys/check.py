"""Checker of task t18: the keys R, H, P and F switch the render mode (raster, hybrid, pt, reference) while the game runs."""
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


REPLAY = {"version": 1, "seed": 1, "events": [{"frame": 5, "type": "key", "key": "%s", "down": True}, {"frame": 8, "type": "key", "key": "%s", "down": False}], "checks": []}


def main(workdir):
    work = Path(workdir)
    if not (work / "nova.json").exists():
        return False, "no nova.json in the work directory"
    try:
        engine = RunningEngine(work, ["headless=1", "hot=0", "fps=60", "seed=1"])
    except Exception as e:
        return False, f"the engine did not start: {e}"
    seen = []
    try:
        c = engine.ctl
        time.sleep(1.5)
        start = c.call("eval", {"code": "__novaRenderer.mode"})
        for key, mode in (("P", "pt"), ("H", "hybrid"), ("F", "reference"), ("R", "raster"), ("P", "pt")):
            replay = work / ".nova" / f"check-replay-{key}.json"
            replay.parent.mkdir(parents=True, exist_ok=True)
            replay.write_text(json.dumps(REPLAY) % (key, key), encoding="utf-8")
            c.call("input.replay", {"file": str(replay)})
            time.sleep(1.5)
            seen.append((key, mode, c.call("eval", {"code": "__novaRenderer.mode"})))
        shot = c.call("screenshot", {"path": ".nova/shots/t18"})["path"]
    except Exception as e:
        return False, f"ctl failed: {e}"
    finally:
        engine.finish()
    bad = [(k, want, got) for k, want, got in seen if want != got]
    if start != "raster":
        return False, f"the project starts in mode {start!r}, expected 'raster'"
    if bad:
        return False, f"key -> mode mismatches (key, expected, actual): {bad}"
    d = decode_png(shot)
    c = [sum(pixel(d, x, y)[:3]) for x in range(100, d[0], 200) for y in range(100, d[1], 150)]
    if max(c) < 60:
        return False, "the final image is black"
    return True, "R/H/P/F switch raster/hybrid/pt/reference at run time: " + ", ".join(f"{k}->{got}" for k, _, got in seen)


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
