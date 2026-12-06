"""Checker of task t21: a GPU particle fountain whose update stage is a project Slang shader that swirls the particles around the y axis."""
import json
import math
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tools"))
from nova_tools.accept_p1 import decode_png, pixel  # noqa: E402
from nova_tools.engine_run import RunningEngine  # noqa: E402

START = "(() => { globalThis.__snap = null; globalThis.particles.readback().then((d) => { globalThis.__snap = Array.from(d); }); return true; })()"
POLL = "globalThis.__snap"


def snapshot(c):
    c.call("eval", {"code": START})
    for _ in range(40):
        time.sleep(0.25)
        snap = c.call("eval", {"code": POLL})
        if snap:
            return snap
    return None


def main(workdir):
    work = Path(workdir)
    if not (work / "nova.json").exists():
        return False, "no nova.json in the work directory"
    shaders = list((work / "shaders").glob("*.slang")) if (work / "shaders").is_dir() else []
    if not shaders:
        return False, "the project has no Slang file in shaders/ (the update stage must be a project shader)"
    try:
        engine = RunningEngine(work, ["headless=1", "hot=0", "fps=60", "seed=1"])
    except Exception as e:
        return False, f"the engine did not start: {e}"
    try:
        c = engine.ctl
        time.sleep(5.0)
        if not c.call("eval", {"code": "typeof globalThis.particles === 'object' && globalThis.particles !== null && typeof globalThis.particles.readback === 'function'"}):
            return False, "globalThis.particles is not a ParticleSystem"
        info = c.call("eval", {"code": "({ capacity: globalThis.particles.capacity, update: globalThis.particles.shaderFiles ? globalThis.particles.shaderFiles.update : null, rate: globalThis.particles.rate })"})
        if info["capacity"] < 120000:
            return False, f"pool capacity {info['capacity']} < 120000"
        if info["rate"] < 25000:
            return False, f"emit rate {info['rate']} < 25000"
        if not info["update"] or info["update"].startswith("nova/"):
            return False, f"the update stage is not a project shader (shaderFiles.update = {info['update']!r})"
        a = snapshot(c)
        if a is None:
            return False, "readback of the particle pool timed out"
        time.sleep(0.4)
        b = snapshot(c)
        if b is None:
            return False, "second readback timed out"
        shot = c.call("screenshot", {"path": ".nova/shots/t21"})["path"]
    except Exception as e:
        return False, f"ctl failed: {e}"
    finally:
        engine.finish()
    n = len(a) // 12
    alive = sum(1 for i in range(n) if a[i * 12 + 3] < a[i * 12 + 7])
    if alive < 20000:
        return False, f"only {alive} particles alive"
    rates = []
    heights = []
    for i in range(n):
        o = i * 12
        if not (a[o + 3] < a[o + 7] and b[o + 3] < b[o + 7]):
            continue
        dage = b[o + 3] - a[o + 3]
        if dage < 0.05 or dage > 1.5:
            continue
        ra = math.hypot(a[o], a[o + 2])
        rb = math.hypot(b[o], b[o + 2])
        if ra < 0.4 or rb < 0.4:
            continue
        # angle seen from above: counterclockwise = from +x toward -z (right handed, y up)
        t0 = math.atan2(-a[o + 2], a[o])
        t1 = math.atan2(-b[o + 2], b[o])
        d = (t1 - t0 + math.pi) % (2 * math.pi) - math.pi
        rates.append(d / dage)
        heights.append(a[o + 1])
    if len(rates) < 2000:
        return False, f"too few particles to measure the rotation ({len(rates)})"
    rates.sort()
    median = rates[len(rates) // 2]
    if not (1.2 <= median <= 3.0):
        return False, f"the median angular velocity about the y axis is {median:.2f} rad/s, expected about 2 (1.2 to 3, counterclockwise seen from above)"
    if max(heights) < 2.0:
        return False, f"the fountain does not rise (highest particle {max(heights):.2f} m)"
    d = decode_png(shot)
    lum = [sum(pixel(d, x, y)[:3]) for x in range(100, d[0], 200) for y in range(100, d[1], 150)]
    if max(lum) < 60:
        return False, "the final image is black"
    return True, f"{alive} particles alive, project update shader {info['update']}, median swirl {median:.2f} rad/s counterclockwise about y, fountain reaches {max(heights):.1f} m"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
