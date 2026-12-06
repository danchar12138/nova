"""Checker of task t20: four spheres (clear coat, fuzz, transmission, MaterialX gold) in hybrid mode; the scene is `globalThis.scene`."""
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tools"))
from nova_tools.accept_p1 import decode_png, pixel  # noqa: E402
from nova_tools.engine_run import RunningEngine  # noqa: E402

PROBE = """(() => {
  const out = [];
  globalThis.scene.traverse((o) => {
    if (!o.isMesh || !o.material) return;
    const m = o.material;
    const g = o.geometry;
    const r = g && g.radius !== undefined ? g.radius : (g && g.parameters ? g.parameters.radius : null);
    out.push({ x: o.position.x, y: o.position.y, z: o.position.z, radius: r === undefined ? null : r, coat: m.coatWeight || 0, fuzz: m.fuzzWeight || 0,
      trans: m.transmissionWeight || 0, metal: m.baseMetalness || 0, r: m.baseColor ? m.baseColor.r : -1, g: m.baseColor ? m.baseColor.g : -1, b: m.baseColor ? m.baseColor.b : -1 });
  });
  return out;
})()"""


def main(workdir):
    work = Path(workdir)
    if not (work / "nova.json").exists():
        return False, "no nova.json in the work directory"
    try:
        cfg = json.loads((work / "nova.json").read_text(encoding="utf-8"))
    except ValueError:
        return False, "nova.json is not valid JSON"
    if (cfg.get("render") or {}).get("mode") != "hybrid":
        return False, f"nova.json render.mode is {(cfg.get('render') or {}).get('mode')!r}, expected 'hybrid'"
    try:
        engine = RunningEngine(work, ["headless=1", "hot=0", "fps=60", "seed=1"])
    except Exception as e:
        return False, f"the engine did not start: {e}"
    try:
        c = engine.ctl
        time.sleep(4.0)
        if not c.call("eval", {"code": "typeof globalThis.scene === 'object' && globalThis.scene !== null"}):
            return False, "globalThis.scene is not set"
        meshes = c.call("eval", {"code": PROBE})
        shot = c.call("screenshot", {"path": ".nova/shots/t20"})["path"]
    except Exception as e:
        return False, f"ctl failed: {e}"
    finally:
        engine.finish()
    spheres = sorted((m for m in meshes if m["radius"] is not None and abs(m["radius"] - 0.5) < 1e-6 and abs(m["y"] - 0.5) < 0.05), key=lambda m: m["x"])
    if len(spheres) != 4:
        return False, f"expected 4 spheres of radius 0.5 at height 0.5, found {len(spheres)}"
    xs = [round(s["x"], 2) for s in spheres]
    if any(abs((xs[i + 1] - xs[i]) - 1.4) > 0.05 for i in range(3)) or abs(sum(xs)) > 0.1:
        return False, f"spheres are not spaced 1.4 m apart and centered: x = {xs}"
    a, b, glass, gold = spheres
    if a["coat"] <= 0.3 or a["r"] < 0.2 or a["g"] > 0.1:
        return False, f"sphere 1 is not a red clear-coated material: {a}"
    if b["fuzz"] <= 0.3:
        return False, f"sphere 2 has no fuzz layer: {b}"
    if glass["trans"] <= 0.5:
        return False, f"sphere 3 has no transmission: {glass}"
    if gold["metal"] < 0.9 or gold["r"] < 0.8 or gold["b"] > gold["r"] * 0.7:
        return False, f"sphere 4 is not the MaterialX gold (metalness {gold['metal']}, color {gold['r']:.2f}, {gold['g']:.2f}, {gold['b']:.2f})"
    d = decode_png(shot)
    lum = [sum(pixel(d, x, y)[:3]) for x in range(100, d[0], 200) for y in range(100, d[1], 150)]
    if max(lum) < 60:
        return False, "the final image is black"
    return True, "four spheres: clear coat red, fuzz purple, transmissive glass, MaterialX gold, hybrid mode"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
