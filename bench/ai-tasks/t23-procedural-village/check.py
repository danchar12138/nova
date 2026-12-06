"""Checker of task t23: a village made only from code (no asset files), houses scattered by rules, instanced trees, SDF geometry, baked textures."""
import json
import re
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tools"))
from nova_tools.accept_p1 import decode_png, pixel  # noqa: E402
from nova_tools.engine_run import RunningEngine  # noqa: E402

ASSET_EXT = {".glb", ".gltf", ".png", ".jpg", ".jpeg", ".wav", ".mp3", ".ogg", ".flac", ".ktx2", ".dds", ".hdr", ".exr"}
READY = "typeof globalThis.scene === 'object' && globalThis.scene !== null && typeof globalThis.renderer === 'object' && globalThis.renderer !== null"
STATE = """(() => { const s = globalThis.scene; const houses = []; let instances = 0, meshes = 0;
  s.traverse((o) => { if (o.name === 'house') houses.push(o); if (o.isInstancedMesh) instances += o.count; if (o.isMesh) meshes++; });
  const span = (h) => { let lo = 1e9, hi = -1e9; for (const c of h.children) { const p = c.geometry && c.geometry.getAttribute && c.geometry.getAttribute('position');
    if (!p) continue; for (let i = 0; i < p.count; i++) { const x = p.getX(i) * (c.scale ? c.scale.x : 1) + c.position.x; if (x < lo) lo = x; if (x > hi) hi = x; } } return hi - lo; };
  return { houses: houses.map((h) => [h.position.x, h.position.z, h.children.length, span(h)]), instances, meshes }; })()"""


def main(workdir):
    work = Path(workdir)
    if not (work / "nova.json").exists():
        return False, "no nova.json in the work directory"
    for p in work.rglob("*"):
        if p.is_file() and ".nova" not in p.parts and "node_modules" not in p.parts and p.suffix.lower() in ASSET_EXT:
            return False, f"the project contains an external asset file: {p.relative_to(work)}"
    src = "\n".join(p.read_text(encoding="utf-8", errors="replace") for p in (work / "src").rglob("*.ts"))
    if "bench:" in src or "engine:" in src or ".glb" in src or ".gltf" in src or ".png" in src:
        return False, "the sources load an external asset"
    for needle, what in (("sdfToGeometry", "SDF modelling (sdfToGeometry)"), ("bakeTexture", "baked procedural textures (bakeTexture)"), ("InstancedMesh", "instanced trees (InstancedMesh)")):
        if needle not in src:
            return False, f"the sources do not use {what}"
    if not re.search(r"\bscatter\b|\bpoissonDisk\b", src):
        return False, "houses must be placed by scatter rules (scatter or poissonDisk)"
    if not re.search(r"\bnoise\b|fbm3|perlin3|ridged3|fbm2|perlin2", src):
        return False, "the ground must come from noise"
    try:
        engine = RunningEngine(work, ["headless=1", "hot=0", "fps=60", "seed=1"])
    except Exception as e:
        return False, f"the engine did not start: {e}"
    try:
        c = engine.ctl
        deadline = time.time() + 60
        while time.time() < deadline and not c.call("eval", {"code": READY}):
            time.sleep(0.2)
        else:
            if not c.call("eval", {"code": READY}):
                return False, "globalThis.scene / globalThis.renderer are not set"
        time.sleep(1.0)
        state = c.call("eval", {"code": STATE})
        shot = c.call("screenshot", {"path": ".nova/shots/t23"})["path"]
        perf = c.call("perf.get", {})
    except Exception as e:
        return False, f"ctl failed: {e}"
    finally:
        engine.finish()
    houses = state["houses"]
    if len(houses) < 10:
        return False, f"{len(houses)} objects named 'house' in the scene, need at least 10"
    if min(h[2] for h in houses) < 3:
        return False, "every house must be a Group of several meshes (walls, roof, ...)"
    closest = min(((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2) ** 0.5 for i, a in enumerate(houses) for b in houses[i + 1:])
    if closest < 7.5:
        return False, f"two houses are only {closest:.1f} m apart (spacing must be at least 8 m)"
    if state["instances"] < 60:
        return False, f"{state['instances']} instanced objects, need at least 60 trees"
    d = decode_png(shot)
    px = [pixel(d, x, y)[:3] for x in range(40, d[0], 80) for y in range(40, d[1], 60)]
    lum = [sum(p) for p in px]
    if max(lum) < 60:
        return False, "the image is black"
    if (max(lum) - min(lum)) < 80:
        return False, "the image is flat: no variation between sky, ground and houses"
    widths = {round(h[3] * 2) / 2 for h in houses}
    if len(widths) < 3:
        return False, f"the houses must have at least 3 different widths, found {sorted(widths)}"
    ms = perf.get("gpu_ms") if isinstance(perf, dict) else None
    if isinstance(ms, (int, float)) and ms > 16.7:
        return False, f"frames take {ms:.1f} ms; the village must render in 16 ms or less"
    return True, f"{len(houses)} houses (closest {closest:.1f} m, widths vary), {state['instances']} instanced trees, {state['meshes']} meshes, no external assets, image varied"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
