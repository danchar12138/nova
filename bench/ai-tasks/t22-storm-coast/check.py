"""Checker of task t22: terrain + ocean + clouds + weather; a 5 s transition to a storm starts at frame 60."""
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tools"))
from nova_tools.accept_p1 import decode_png, pixel  # noqa: E402
from nova_tools.engine_run import RunningEngine  # noqa: E402

READY = "typeof globalThis.weather === 'object' && globalThis.weather !== null && typeof globalThis.renderer === 'object' && globalThis.renderer !== null && typeof globalThis.terrain === 'object' && globalThis.terrain !== null"
STATE = """(() => { const w = globalThis.weather; const r = globalThis.renderer;
  return { rain: w.state.rain, coverage: w.state.coverage, sunlight: w.state.sunlight, wetness: r.surfaceWeather.wetness,
    effects: r.effects.effects.map((e) => e.name), visible: globalThis.terrain.stats ? globalThis.terrain.stats.visible : -1, size: globalThis.terrain.height ? globalThis.terrain.height.size : -1 }; })()"""


def main(workdir):
    work = Path(workdir)
    if not (work / "nova.json").exists():
        return False, "no nova.json in the work directory"
    try:
        engine = RunningEngine(work, ["headless=1", "hot=0", "fps=60", "seed=1"])
    except Exception as e:
        return False, f"the engine did not start: {e}"
    try:
        c = engine.ctl
        deadline = time.time() + 45
        early = None
        s = None
        arrived = False
        while time.time() < deadline:
            time.sleep(0.15)
            if not c.call("eval", {"code": READY}):
                continue
            s = c.call("eval", {"code": STATE})
            if early is None:
                early = s
            if s["rain"] > 0.95:
                arrived = True
                break
        if not arrived:
            return False, f"the storm never arrived (rain {s['rain'] if s else 'n/a'}); is the transition started at frame 60 with transitionTo('storm', 5)?"
        if early["rain"] > 0.3:
            return False, f"the weather was not clear at the start (rain {early['rain']:.2f})"
        # the surfaces get wet over several seconds
        for _ in range(60):
            s = c.call("eval", {"code": STATE})
            if s["wetness"] > 0.4:
                break
            time.sleep(0.25)
        shot = c.call("screenshot", {"path": ".nova/shots/t22"})["path"]
    except Exception as e:
        return False, f"ctl failed: {e}"
    finally:
        engine.finish()
    names = s["effects"]
    if "ocean" not in names:
        return False, f"no ocean in renderer.effects: {names}"
    if not any("cloud" in n for n in names):
        return False, f"no volumetric clouds in renderer.effects: {names}"
    if s["size"] != 1024:
        return False, f"terrain size {s['size']}, expected 1024"
    if s["visible"] <= 0:
        return False, "no terrain chunks are visible (terrain.update must be called every frame)"
    if s["coverage"] < 0.95 or s["sunlight"] > 0.2:
        return False, f"storm state not reached: coverage {s['coverage']:.2f}, sunlight {s['sunlight']:.2f}"
    if s["wetness"] < 0.4:
        return False, f"surfaces did not get wet (wetness {s['wetness']:.2f})"
    d = decode_png(shot)
    lum = [sum(pixel(d, x, y)[:3]) for x in range(100, d[0], 200) for y in range(100, d[1], 150)]
    if max(lum) < 40:
        return False, "the final image is black"
    return True, f"clear at the start, storm after the transition (rain {s['rain']:.2f}, coverage {s['coverage']:.2f}, sunlight {s['sunlight']:.2f}), wetness {s['wetness']:.2f}, terrain 1024 m with {s['visible']} chunks, ocean + clouds present"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
