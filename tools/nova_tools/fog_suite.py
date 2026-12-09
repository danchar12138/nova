"""Fog and cloud quality suite (docs/roadmap-quality.md Q6): renders every view of bench/scenes/q-fog and prints FLIP against the ground truth images in
bench/reference/q-fog-<view>.png.

    python tools/nova_tools/fog_suite.py                         # all views, current renderer (hybrid, NRD path, 1280x720)
    python tools/nova_tools/fog_suite.py --legacy                # the same views with the Q6 features off (the baseline before Q6)
    python tools/nova_tools/fog_suite.py --views hall --extra fog.temporalWeight=0.05
    python tools/nova_tools/fog_suite.py --make-reference [views]   # (re)render the ground truth (slow: hundreds of frames of a brute force
                                                                    # ray march / Monte Carlo volume path tracer averaged over a static camera)
    python tools/nova_tools/fog_suite.py --cost                  # GPU cost of the fog and the clouds at 2560x1440 (view with and without the effect)

The reference path tracer (`mode=reference`) has no participating media: the ground truth comes from `renderer.fog.reference` (fog_reference.slang:
per pixel march with exact ray queried visibility of the sun and of every shadow casting local light, light extinction through the fog) and
`VolumetricClouds.reference` (cloud_reference.slang: delta tracking Monte Carlo with every scattering order, the sun, sky and ground as lights),
both applied on top of the same hybrid frame as the renderer's own fog and clouds, so the FLIP isolates the volume. Set NOVA_GLOCK to a command
prefix (for example `python glock.py --`) to run the engine through a lock. The last line is a JSON summary.
"""
import argparse
import json
import os
import shlex
import shutil
import statistics
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "tools"))
from nova_tools.engine_run import exe_path, flip_compare, last_json  # noqa: E402

PROJECT = REPO / "bench" / "scenes" / "q-fog"
REFERENCE_DIR = REPO / "bench" / "reference"
OUT = REPO / "build" / "quality"
VIEWS = ["hall", "shafts", "clouds"]
BASE = ["headless=1", "hot=0", "ctl=0", "seed=1", f"mode={os.environ.get('NOVA_FOG_MODE', 'hybrid')}", "denoiser=nrd"]
REFERENCE_FRAMES = {"hall": 600, "shafts": 600, "clouds": 1200}


def run(view, frames, res="1280x720", extra=()):
    """One engine run. Returns (png path or None, summary dict, message)."""
    cmd = shlex.split(os.environ.get("NOVA_GLOCK", "")) + [str(exe_path(REPO)), "run", str(PROJECT), *BASE, f"res={res}", f"view={view}",
                                                           f"frames={frames}", f"autoshot={frames}", *extra]
    try:
        proc = subprocess.run(cmd, capture_output=True, encoding="utf-8", errors="replace", timeout=7200)
    except subprocess.TimeoutExpired:
        return None, {}, "timeout"
    result = last_json(proc.stdout) or {}
    shots = sorted(s for s in result.get("shots", []) if s.endswith(".png") and not Path(s).name.startswith("contact"))
    if proc.returncode != 0 or not shots or result.get("script", {}).get("faulted"):
        detail = proc.stderr[-500:].strip() or ("script faulted" if shots else "no screenshot")
        return None, result, f"exit {proc.returncode}: {detail}"
    return shots[0], result, ""


def pass_ms(result, name):
    for p in (result.get("perf") or {}).get("passes", []):
        if p.get("name") == name:
            return p.get("gpu_ms")
    return None


def make_reference(views):
    REFERENCE_DIR.mkdir(parents=True, exist_ok=True)
    for v in views:
        shot, _, msg = run(f"{v}-ref", REFERENCE_FRAMES[v])
        if not shot:
            print(f"reference {v} failed: {msg}", file=sys.stderr)
            return 1
        shutil.copyfile(shot, REFERENCE_DIR / f"q-fog-{v}.png")
        print(f"wrote bench/reference/q-fog-{v}.png", file=sys.stderr)
    return 0


def stability(view, frames=90):
    """Mean FLIP between two consecutive frames of a static camera (temporal noise of the volume, with the denoised surfaces in both)."""
    cmd = shlex.split(os.environ.get("NOVA_GLOCK", "")) + [str(exe_path(REPO)), "run", str(PROJECT), *BASE, "res=1280x720", f"view={view}",
                                                           f"shots={frames}:{frames + 1}:1", f"frames={frames + 1}"]
    proc = subprocess.run(cmd, capture_output=True, encoding="utf-8", errors="replace", timeout=1800)
    result = last_json(proc.stdout) or {}
    shots = sorted(s for s in result.get("shots", []) if s.endswith(".png"))   # shots=a:b:c writes the frames as contact-NNNN.png
    if proc.returncode != 0 or len(shots) < 2 or result.get("script", {}).get("faulted"):
        return None
    return flip_compare(shots[0], shots[1], None, REPO).get("mean")


def cost(views, frames):
    """GPU ms at 2560x1440 of the frame with and without the fog / clouds (view flag nofx), and of the effects pass."""
    out = {}
    for v in views:
        _, with_fx, m1 = run(v + ("-legacy" if ARGS.legacy else ""), frames, "2560x1440")
        _, without, m2 = run(v + "-nofx", frames, "2560x1440")
        a = (with_fx.get("perf") or {}).get("gpu_ms_p50")
        b = (without.get("perf") or {}).get("gpu_ms_p50")
        out[v] = {"with": a, "without": b, "delta": None if a is None or b is None else a - b,
                  "effects_ms": pass_ms(with_fx, "effects"), "msg": m1 or m2}
        print(f"{v:8} gpu {a} ms with, {b} ms without, effects pass {out[v]['effects_ms']}", flush=True)
    return out


def main():
    global ARGS
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--views", default=",".join(VIEWS))
    ap.add_argument("--make-reference", nargs="*", metavar="VIEW")
    ap.add_argument("--legacy", action="store_true", help="turn off the features Q6 added (the baseline)")
    ap.add_argument("--frames", type=int, default=120)
    ap.add_argument("--cost", action="store_true")
    ap.add_argument("--stability", action="store_true", help="also report the FLIP between two consecutive frames")
    ap.add_argument("--extra", nargs="*", default=[])
    ARGS = ap.parse_args()
    if ARGS.make_reference is not None:
        return make_reference(ARGS.make_reference or VIEWS)
    views = ARGS.views.split(",")
    if ARGS.cost:
        measurements = cost(views, 90)
        print(json.dumps(measurements))
        return int(any(row["msg"] or row["delta"] is None for row in measurements.values()))
    suffix = "-legacy" if ARGS.legacy else ""
    summary = {"flip": {}, "max": {}, "gpu_ms": {}}
    print(f"{'view':8} {'flip':>7} {'gpu_ms':>7}")
    failed = False
    for v in views:
        ref = REFERENCE_DIR / f"q-fog-{v}.png"
        shot, result, msg = run(v + suffix, ARGS.frames, extra=ARGS.extra)
        if not shot:
            failed = True
            print(f"{v:8} failed: {msg}")
            continue
        OUT.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(shot, OUT / f"fog-{v}{suffix}.png")
        f = flip_compare(ref, shot, OUT / f"fog-heat-{v}{suffix}.png", REPO) if ref.exists() else {}
        gpu = (result.get("perf") or {}).get("gpu_ms_p50")
        summary["flip"][v], summary["max"][v], summary["gpu_ms"][v] = f.get("mean"), f.get("max"), gpu
        stab = stability(v + suffix) if ARGS.stability else None
        summary.setdefault("stab", {})[v] = stab
        failed |= f.get("mean") is None or (ARGS.stability and stab is None)
        print(f"{v:8} {f.get('mean', float('nan')):7.4f} {gpu if gpu is not None else float('nan'):7.2f}" + (f"  stab {stab:.4f}" if stab is not None else ""), flush=True)
    vals = [x for x in summary["flip"].values() if x is not None]
    if vals:
        print(f"mean FLIP: {statistics.mean(vals):.4f}")
    print(json.dumps(summary))
    return int(failed)


ARGS = None

if __name__ == "__main__":
    sys.exit(main())
