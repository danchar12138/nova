"""Checker of task t26: four quality presets that really change the renderer, switchable by function and by key, with 'auto' detection."""
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tools"))
from nova_tools.accept_p1 import decode_png, pixel  # noqa: E402
from nova_tools.engine_run import RunningEngine  # noqa: E402

READY = "typeof globalThis.setQuality === 'function' && typeof globalThis.renderer === 'object' && typeof globalThis.scene === 'object'"
STATE = """(() => { const r = globalThis.renderer; let size = 0; let meshes = 0;
  globalThis.scene.traverse((o) => { if (o.isDirectionalLight && o.shadow) size = o.shadow.mapSize.x; if (o.isMesh) meshes++; });
  return { ao: r.ao.enabled, gi: r.gi.enabled, giCascades: r.gi.cascades, shadow: size, current: globalThis.currentQuality(), meshes }; })()"""
REPLAY = {"version": 1, "seed": 1, "events": [{"frame": 5, "type": "key", "key": "%s", "down": True}, {"frame": 8, "type": "key", "key": "%s", "down": False}], "checks": []}
PRESETS = ("low", "medium", "high", "ultra")


def main(workdir):
    work = Path(workdir)
    if not (work / "nova.json").exists():
        return False, "no nova.json in the work directory"
    src = "\n".join(p.read_text(encoding="utf-8", errors="replace") for p in (work / "src").rglob("*.ts"))
    if "applyQuality" not in src:
        return False, "the game does not use applyQuality (nova's quality presets)"
    try:
        engine = RunningEngine(work, ["headless=1", "hot=0", "fps=60", "seed=1"])
    except Exception as e:
        return False, f"the engine did not start: {e}"
    states, shots = {}, {}
    try:
        c = engine.ctl
        deadline = time.time() + 60
        while time.time() < deadline and not c.call("eval", {"code": READY}):
            time.sleep(0.2)
        if not c.call("eval", {"code": READY}):
            return False, "globalThis.setQuality / renderer / scene are not all set"
        first = c.call("eval", {"code": "globalThis.currentQuality()"})
        if first not in PRESETS:
            return False, f"currentQuality() at start is {first!r}: 'auto' must resolve to one of the four presets"
        for name in ("low", "ultra", "medium", "high"):
            applied = c.call("eval", {"code": f"globalThis.setQuality('{name}')"})
            if applied != name:
                return False, f"setQuality('{name}') returned {applied!r}"
            time.sleep(0.8)
            states[name] = c.call("eval", {"code": STATE})
            shots[name] = c.call("screenshot", {"path": f".nova/shots/t26-{name}"})["path"]
        c.call("eval", {"code": "globalThis.setQuality('ultra')"})
        time.sleep(0.5)
        replay = work / ".nova" / "check-replay-key.json"
        replay.parent.mkdir(parents=True, exist_ok=True)
        replay.write_text(json.dumps(REPLAY) % ("1", "1"), encoding="utf-8")
        c.call("input.replay", {"file": str(replay)})
        time.sleep(1.5)
        by_key = c.call("eval", {"code": "globalThis.currentQuality()"})
        auto = c.call("eval", {"code": "globalThis.setQuality('auto')"})
    except Exception as e:
        return False, f"ctl failed: {e}"
    finally:
        engine.finish()
    if states["low"]["meshes"] < 20:
        return False, f"{states['low']['meshes']} meshes, need at least 20 objects"
    differing = [k for k in ("ao", "gi", "shadow") if len({states[n][k] for n in states}) > 1]
    if len(differing) < 2:
        return False, f"the presets must differ in at least two of AO / GI / shadow map size; differing: {differing} ({states})"
    if states["ultra"]["shadow"] <= states["low"]["shadow"]:
        return False, "ultra must use larger shadow maps than low"
    if by_key != "low":
        return False, f"pressing key 1 should select low, currentQuality() is {by_key!r}"
    if auto not in PRESETS:
        return False, f"setQuality('auto') returned {auto!r}"
    a, b = decode_png(shots["low"]), decode_png(shots["ultra"])
    diff = sum(abs(sum(pixel(a, x, y)[:3]) - sum(pixel(b, x, y)[:3])) for x in range(20, a[0], 40) for y in range(20, a[1], 30))
    if diff < 400:
        return False, "the low and ultra pictures are identical"
    return True, f"presets differ in {differing}; shadow maps {states['low']['shadow']} to {states['ultra']['shadow']}; key 1 selects low; auto resolves to {auto}"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
