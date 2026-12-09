"""Quality suite (docs/roadmap-quality.md, wave W1): renders every view of bench/scenes/q-gi in each render mode and prints FLIP against the
reference images in bench/reference/q-gi-<view>.png, plus the energy error of the closed furnace and the white furnace of ADR 0013.

    python tools/nova_tools/quality_suite.py                          # pt + hybrid, all views, headless NRD path, FLIP + stability + energy
    python tools/nova_tools/quality_suite.py --modes pt --views room  # a subset
    python tools/nova_tools/quality_suite.py --make-reference [views] # (re)render the 16384 spp references (slow)
    python tools/nova_tools/quality_suite.py --flags nocache          # view flags (see bench/scenes/q-gi/src/main.ts): live, bN, nocache
    python tools/nova_tools/quality_suite.py --scene lights           # Q-Lights: 64 shadow-casting spot lights (views plaza, court; flags live, lN, bN)
    python tools/nova_tools/quality_suite.py --scene mirror           # Q-Mirror: mirror on mirror reflections (views corridor, chrome, glass, gallery, caustic-chrome, caustic-mirror, caustic-glass, caustic-pool; flags live, bN, rbN, nocaustic, pathonly)
    python tools/nova_tools/quality_suite.py --scene foliage          # Q-Foliage: plants and virtual meshes in reflections, GI and local light shadows (views mirror, lamp, bleed, dapple, rock, rock2; flags live, old, bN, r0, lodN)
    python tools/nova_tools/quality_suite.py --scene skin             # Q-Skin: head with subsurface skin, eyes and strand hair (views face, eye, hair, profile; flags live, nosss, bN)
    python tools/nova_tools/quality_suite.py --windowed               # DLSS + ray reconstruction (needs a display), hybrid/pt

Per view and mode: `flip` is the mean FLIP of the image at the end of the run (pt: 256 accumulated frames; hybrid: 90 frames, NRD), `stab` the
FLIP between two adjacent frames of the denoised output (pt with accumulation off) and `gpu_ms` the frame's GPU time (p50). Energy: `furnace` is the
closed emissive sphere (converged radiance E / (1 - albedo)), compared with a 32-bounce path tracer, in linear radiance; `white` is the
convex-sphere white furnace of the P10 acceptance (bench/scenes/furnace). The last line is a JSON summary.
"""
import argparse
import json
import shutil
import statistics
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "tools"))
from nova_tools.accept_p1 import decode_png, pixel  # noqa: E402
from nova_tools.engine_run import flip_compare, run_engine  # noqa: E402

SCENES = {"gi": ("q-gi", ["room", "leak", "corridor"]), "lights": ("q-lights", ["plaza", "court"]), "skin": ("q-skin", ["face", "eye", "hair", "profile"]),
          "mirror": ("q-mirror", ["corridor", "chrome", "glass", "gallery", "caustic-chrome", "caustic-mirror", "caustic-glass", "caustic-pool"]), "foliage": ("q-foliage", ["mirror", "lamp", "bleed", "dapple", "rock", "rock2"])}
# Pass limits of Q-Skin (docs/roadmap-quality.md Q4/Q5), mean FLIP against the reference per view in raster and hybrid: skin 0.05, hair 0.08.
LIMITS = {"skin": {"face": 0.05, "eye": 0.05, "profile": 0.05, "hair": 0.08}}
# Pass limit of Q-Foliage (docs/roadmap-quality.md Q3): mean FLIP against the reference per view in hybrid.
LIMITS["foliage"] = {v: 0.08 for v in SCENES["foliage"][1]}
# Pass limit of Q11 (docs/roadmap-quality.md, ADR 0033): the four caustic views of q-mirror, mean FLIP against the reference in hybrid.
LIMITS["mirror"] = {v: 0.08 for v in SCENES["mirror"][1] if v.startswith("caustic-") and v != "caustic-flat"}
PROJECT = REPO / "bench" / "scenes" / "q-gi"
SCENE = "q-gi"
FURNACE = REPO / "bench" / "scenes" / "furnace"
REFERENCE_DIR = REPO / "bench" / "reference"
VIEWS = SCENES["gi"][1]
BASE = ["headless=1", "hot=0", "ctl=0", "seed=1", "res=1280x720"]
FRAMES = {"pt": 300, "hybrid": 90, "raster": 60}
OUT = REPO / "build" / "quality"
RUN_TIMEOUT = 180
REFERENCE_TIMEOUT = 7200


# Q-Skin traces the skin and the hair of raster and hybrid and averages them over frames (renderer.hairTracing): the run is as long as the path tracer's accumulation.
SCENE_FRAMES = {"q-skin": {"hybrid": 192, "raster": 192}}


def shots_of(result):
    return sorted(s for s in (result or {}).get("shots", []) if s.endswith(".png") and not Path(s).name.startswith("contact"))


def render(project, view, mode, extra=(), frames=None, windowed=False, spp=None, autoshot=True, timeout=None):
    """One engine run; returns (png path or None, summary dict, message)."""
    frames = frames or SCENE_FRAMES.get(project.name, {}).get(mode) or FRAMES.get(mode, 60)
    args = [*BASE, f"mode={mode}", f"view={view}"]
    if windowed:
        args = [a for a in args if a != "headless=1"] + ["window=windowed", "upscaler=dlss", "quality=quality"]
        if mode in ("pt", "hybrid"):
            args.append("denoiser=rr")
    elif mode in ("pt", "hybrid"):
        args.append("denoiser=nrd")
    if mode == "pt":
        args.append(f"spp={spp or 256}")
    if mode == "reference":
        args.append(f"spp={spp or 16384}")
    args += ["frames=" + str(frames), f"autoshot={frames}", *extra]
    if timeout is None:
        timeout = REFERENCE_TIMEOUT if mode == "reference" else RUN_TIMEOUT
    rc, result, err = run_engine(project, args, REPO, timeout=timeout)
    shots = shots_of(result)
    if rc != 0 or not shots or (result or {}).get("script", {}).get("faulted"):
        detail = err.splitlines()[0] if rc == 124 else err.strip()
        if not detail:
            detail = "script faulted" if shots else "no screenshot"
        return None, result or {}, f"exit {rc}: {detail[-500:]}"
    return shots[0], result, ""


def make_reference(views, timeout=None):
    REFERENCE_DIR.mkdir(parents=True, exist_ok=True)
    for v in views:
        shot, _, msg = render(PROJECT, v, "reference", frames=2, spp=16384, timeout=timeout)
        if not shot:
            print(f"reference {v} failed: {msg}", file=sys.stderr)
            return 1
        shutil.copyfile(shot, REFERENCE_DIR / f"{SCENE}-{v}.png")
        print(f"wrote bench/reference/{SCENE}-{v}.png", file=sys.stderr)
    return 0


def center_linear(png, size=7):
    """Mean linear value (0..1, sRGB decoded) of a block at the image centre."""
    d = decode_png(png)
    w, h = d[0], d[1]
    vals = [pixel(d, w // 2 + dx, h // 2 + dy)[0] / 255.0 for dx in range(-size, size + 1) for dy in range(-size, size + 1)]
    m = statistics.mean(vals)
    return m / 12.92 if m <= 0.04045 else ((m + 0.055) / 1.055) ** 2.4


def stability(view, mode, extra, windowed, frames=None, timeout=None):
    """FLIP between frame N and N + 1 of two identical runs, accumulation off (the denoised output): how much the picture changes from one frame to the next."""
    live = f"{view}-live" if "-live" not in view else view
    frames = frames or SCENE_FRAMES.get(PROJECT.name, {}).get(mode) or FRAMES.get(mode, 60)
    shots = []
    for n in (frames, frames + 1):
        shot, _, _ = render(PROJECT, live, mode, extra, frames=n, windowed=windowed, timeout=timeout)
        if not shot:
            return None
        keep = OUT / f"stab-{n - frames}.png"
        OUT.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(shot, keep)
        shots.append(keep)
    return flip_compare(shots[0], shots[1], None, REPO).get("mean")


def white_furnace(extra):
    out = {}
    for mode in ("reference", "pt"):
        args = [*BASE, "res=640x360", f"mode={mode}", "spp=256", "frames=260", "autoshot=260", *(["denoiser=nrd"] if mode == "pt" else []), *extra]
        rc, result, _ = run_engine(FURNACE, args, REPO, timeout=900)
        shots = shots_of(result)
        if rc != 0 or not shots:
            return None
        d = decode_png(shots[0])
        w, h = d[0], d[1]
        scale = (h / 2) / (9 * 0.2679491924)
        vals = [statistics.mean(pixel(d, int(w / 2 + x * scale) + dx, h // 2 + dy)[0] for dx in range(-6, 7, 3) for dy in range(-6, 7, 3)) for x in (-3.3, -1.1, 1.1, 3.3)]
        out[mode] = (vals, pixel(d, 5, 5)[0])
    return max(abs(v - bg) / bg for vals, bg in out.values() for v in vals)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--scene", choices=sorted(SCENES), default="gi", help="gi: Q-GI (q-gi, indirect light); lights: Q-Lights (q-lights, many shadowed local lights); skin: Q-Skin (q-skin, skin, eyes, hair); mirror: Q-Mirror (q-mirror, mirror on mirror reflections)")
    ap.add_argument("--modes", default="pt,hybrid")
    ap.add_argument("--views", default=None)
    ap.add_argument("--make-reference", nargs="*", metavar="VIEW", help="render the references (all views when none given) and exit")
    ap.add_argument("--flags", default="", help="comma list of view flags: live, bN, nocache")
    ap.add_argument("--windowed", action="store_true", help="use a window with DLSS Quality and ray reconstruction")
    ap.add_argument("--frames", type=int, help="override the number of frames per comparison")
    ap.add_argument("--timeout", type=int, help=f"per-run timeout in seconds (default: {RUN_TIMEOUT} for comparisons)")
    ap.add_argument("--no-stability", action="store_true")
    ap.add_argument("--no-energy", action="store_true")
    ap.add_argument("--extra", nargs="*", default=[], help="extra key=value options for every engine run")
    a = ap.parse_args()
    if a.timeout is not None and a.timeout <= 0:
        ap.error("--timeout must be positive")
    if a.frames is not None and a.frames <= 0:
        ap.error("--frames must be positive")
    global PROJECT, SCENE
    SCENE, scene_views = SCENES[a.scene]
    PROJECT = REPO / "bench" / "scenes" / SCENE
    a.views = a.views or ",".join(scene_views)
    if a.make_reference is not None:
        return make_reference(a.make_reference or scene_views, timeout=a.timeout)
    suffix = "".join("-" + f for f in a.flags.split(",") if f)
    summary = {"flip": {}, "stab": {}, "gpu_ms": {}}
    print(f"{'view':10} {'mode':8} {'flip':>7} {'stab':>7} {'gpu_ms':>7}")
    failed = False
    for mode in a.modes.split(","):
        for v in a.views.split(","):
            view = v + suffix
            ref = REFERENCE_DIR / f"{SCENE}-{v}.png"
            shot, result, msg = render(PROJECT, view, mode, a.extra, frames=a.frames, windowed=a.windowed, timeout=a.timeout)
            if not shot:
                failed = True
                print(f"{v:10} {mode:8} failed: {msg}")
                continue
            OUT.mkdir(parents=True, exist_ok=True)
            output_name = f"{v}-{mode}{suffix}" + ("-windowed" if a.windowed else "")
            shutil.copyfile(shot, OUT / f"{output_name}.png")
            f = flip_compare(ref, shot, OUT / f"heat-{output_name}.png", REPO) if ref.exists() else {}
            flip = f.get("mean")
            stab = None if a.no_stability or a.windowed else stability(view, mode, a.extra, a.windowed, frames=a.frames, timeout=a.timeout)
            gpu = (result.get("perf") or {}).get("gpu_ms_p50")
            summary["flip"][f"{v}/{mode}"], summary["stab"][f"{v}/{mode}"], summary["gpu_ms"][f"{v}/{mode}"] = flip, stab, gpu
            fmt = lambda x: "   -   " if x is None else f"{x:7.4f}"
            limit = LIMITS.get(a.scene, {}).get(v)
            verdict = "" if limit is None or flip is None or mode not in ("raster", "hybrid") else ("  ok" if flip <= limit else f"  > {limit}")
            print(f"{v:10} {mode:8} {fmt(flip)} {fmt(stab)} {fmt(gpu)}{verdict}", flush=True)
    for mode in a.modes.split(","):
        vals = [x for k, x in summary["flip"].items() if k.endswith("/" + mode) and x is not None]
        if vals:
            print(f"mean FLIP {mode}: {statistics.mean(vals):.4f}")
    if not a.no_energy and a.scene == "gi":
        base = center_linear
        runs = {}
        for label, mode, fl in (("pt", "pt", ["furnace" + suffix]), ("pt-b32", "pt", ["furnace-b32" + suffix.replace("-b32", "")])):
            shot, _, msg = render(PROJECT, fl[0], mode, a.extra)
            runs[label] = base(shot) if shot else None
        summary["furnace"] = runs
        if runs.get("pt") and runs.get("pt-b32"):
            summary["furnace_error"] = abs(runs["pt"] - runs["pt-b32"]) / runs["pt-b32"]
            print(f"closed furnace: pt {runs['pt']:.4f}, pt 32 bounces {runs['pt-b32']:.4f}, error {summary['furnace_error']:.2%}")
        w = white_furnace(a.extra)
        summary["white_furnace_error"] = w
        print(f"white furnace (ADR 0013 spheres): max error {w:.2%}" if w is not None else "white furnace failed")
    print(json.dumps(summary))
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
