"""Compare linear means for single-scattered sunlight through a separate absorber against optional Mitsuba 3.9 and analytic depths."""
import argparse
import hashlib
import json
import math
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
PROJECT = ROOT / "tests/projects/p7-render"
SEEDS = (7, 41)
SPP = 16384
LIMIT = 0.004  # froxel discretization; same bound as the per-channel fixture


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def capture():
    # Read only a new result, not a previous successful run after today's test failed to write its measurements.
    file = PROJECT / ".nova/incident137.json"
    before = file.stat().st_mtime_ns if file.exists() else None
    result = subprocess.run([sys.executable, "tools/nova.py", "test", str(PROJECT), "--filter", "incident fog >"],
                            cwd=ROOT, capture_output=True, encoding="utf-8", errors="replace")
    if result.returncode or not file.is_file() or file.stat().st_mtime_ns == before:
        raise RuntimeError("missing new incident fog measurements: " + result.stdout[-1200:] + result.stderr[-1200:])
    observed = json.loads(file.read_bytes())
    rows = [r for r in observed["rows"] if r["light"] == "sun"]
    if observed["failures"] or len({(r["label"], r["march"]) for r in rows}) != len(rows):
        raise ValueError("failed or ambiguous Nova incident fog results")
    return rows


def model(mi, np, kind):
    t = mi.ScalarTransform4f
    scene = {"type": "scene", "integrator": {"type": "volpath", "max_depth": 2},
             "sensor": {"type": "perspective", "to_world": t.look_at(origin=[0, 0, 1], target=[0, 0, 0], up=[0, 1, 0]),
                        "fov": 0.01, "near_clip": 0.001, "far_clip": 10.0,
                        "film": {"type": "hdrfilm", "width": 16, "height": 16, "pixel_format": "rgb", "rfilter": {"type": "box"}},
                        "sampler": {"type": "independent"}},
             "column": {"type": "cube", "to_world": t.scale([0.1, 1, 0.5]), "bsdf": {"type": "null"},
                        "interior": {"type": "homogeneous", "sigma_t": 1.0, "albedo": 1.0, "phase": {"type": "isotropic"}}},
             "sun": {"type": "directional", "direction": [-1, 0, 0], "irradiance": math.pi}}
    if kind != "self":
        medium = {"type": "homogeneous", "albedo": 0.0, "sigma_t": 2.0}
        if kind == "rotated gradient":
            cells = np.tile(np.array([2, 0], dtype=np.float32)[None, None, :, None], (2, 2, 1, 1))
            medium = {"type": "heterogeneous", "albedo": 0.0,
                      "sigma_t": {"type": "gridvolume", "grid": mi.VolumeGrid(cells),
                                  "to_world": t.translate([0.75, -2, -2]) @ t.scale([0.5, 4, 4])}}
        scene["slab"] = {"type": "cube", "to_world": t.translate([1, 0, 0]) @ t.scale([0.25, 2, 2]),
                         "bsdf": {"type": "null"}, "interior": medium}
    return mi.load_dict(scene)


def compare(mi, np, rows):
    # One real scattering event: the camera column has unit optical thickness; incident sunlight also
    # crosses half its width (0.1 m). The off-axis slab is purely absorbing. No surface or ambient term.
    values = {(r["label"], r["march"]): r["mean"] for r in rows}
    trials = []
    for label, slab_depth in [("self", 0), ("box", 1), ("rotated gradient", 0.5)]:
        scene = model(mi, np, label)
        means = [float(mi.render(scene, seed=seed, spp=SPP).numpy().mean(dtype=np.float64)) for seed in SEEDS]
        analytic = -math.expm1(-1) * math.exp(-0.1 - slab_depth) / 4
        froxel, march = values[label, False], values[label, True]
        estimates = [froxel, march, analytic, *means]
        if not all(map(math.isfinite, estimates)):
            raise ValueError("invalid measurement for " + label)
        trials.append(dict(label=label, froxel=froxel, march=march, analytic=analytic, mitsuba=means,
                           spread=max(estimates) - min(estimates)))
    return trials


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--variant", default="cuda_ad_rgb")
    parser.add_argument("--output", type=Path, required=True, help="new file for the comparison report")
    args = parser.parse_args()
    try:
        import mitsuba as mi
        import numpy as np
        mi.set_variant(args.variant)
        if args.output.exists():
            raise ValueError("use a new report file")
        rows = capture()
        trials = compare(mi, np, rows)
        passed = max(r["spread"] for r in trials) <= LIMIT
        report = dict(result="passed" if passed else "failed", scope="achromatic linear means only: 12x12 playable single scattering vs 16x16 Mitsuba volpath depth 2",
                      limit=LIMIT, engine_version=(ROOT / "VERSION").read_text().strip(), nova_slices=256, nova_march_steps=512, mitsuba=mi.__version__,
                      variant=mi.variant(), spp_per_seed=SPP, seeds=SEEDS, comparisons=trials, verifier_sha256=digest(Path(__file__)),
                      fixture_sha256=digest(PROJECT / "tests/incident-fog.test.ts"), measurements=rows)
        with args.output.open("x", encoding="utf-8") as stream:
            json.dump(report, stream, indent=2, allow_nan=False)
        print(json.dumps(report))
        return 0 if passed else 2
    except (OSError, ImportError, KeyError, ValueError, RuntimeError) as exc:
        print(json.dumps({"result": "error", "message": str(exc)}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
