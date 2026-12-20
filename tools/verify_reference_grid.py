"""Compare linear means for cell-centered density grids against optional Mitsuba 3.9 and analytic depths."""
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
LIMIT = 0.004


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def capture():
    # Read only a new result, not a previous successful run after today's test failed to write its measurements.
    file = PROJECT / ".nova/grid133-reference.json"
    before = file.stat().st_mtime_ns if file.exists() else None
    result = subprocess.run([sys.executable, "tools/nova.py", "test", str(PROJECT), "--filter", "fog grid > checks camera"],
                            cwd=ROOT, capture_output=True, encoding="utf-8", errors="replace")
    if result.returncode or not file.is_file() or file.stat().st_mtime_ns == before:
        raise RuntimeError("missing new grid measurements: " + result.stdout[-1200:] + result.stderr[-1200:])
    observed = json.loads(file.read_bytes())
    rows = {r["label"]: r for r in observed["rows"]}
    if observed["failures"] or len(rows) != len(observed["rows"]):
        raise ValueError("failed or ambiguous Nova grid results")
    return rows


def model(mi, cells, x, y, sun):
    t = mi.ScalarTransform4f
    medium = {"type": "heterogeneous", "albedo": 0.0,
              "sigma_t": {"type": "gridvolume", "grid": mi.VolumeGrid(cells),
                          "to_world": t.translate([-1, -1, -0.5]) @ t.scale([2, 2, 1])}}
    panel = {"type": "rectangle", "to_world": t.translate([0, 0, -1]) @ t.scale([2, 2, 1])}
    scene = {"type": "scene", "integrator": {"type": "volpath", "max_depth": 8},
             "sensor": {"type": "perspective", "to_world": t.look_at(origin=[x, y, 1], target=[x, y, 0], up=[0, 1, 0]),
                        "fov": 0.05, "near_clip": 0.001, "far_clip": 10.0,
                        "film": {"type": "hdrfilm", "width": 16, "height": 16, "pixel_format": "rgb", "rfilter": {"type": "box"}},
                        "sampler": {"type": "independent"}},
             "slab": {"type": "cube", "to_world": t.scale([1, 1, 0.5]), "bsdf": {"type": "null"}, "interior": medium},
             "panel": panel}
    if sun:
        panel["bsdf"] = {"type": "diffuse", "reflectance": 1.0}
        scene["sun"] = {"type": "directional", "direction": [0, 0, -1], "irradiance": math.pi}
    else:
        panel["emitter"] = {"type": "area", "radiance": 1.0}
    return mi.load_dict(scene)


def compare(mi, np, rows):
    # Specify the field independently by its columns (Z runs from the panel toward the camera).
    cells = np.empty((3, 2, 2, 1), dtype=np.float32)
    cells[:, 0, 0, 0] = [0, 0, 0]
    cells[:, 0, 1, 0] = [0.25, 0.5, 0.75]
    cells[:, 1, 0, 0] = [0.75, 0.75, 0.75]
    cells[:, 1, 1, 0] = [1, 0.5, 0]
    axial = np.tile(np.array([0, 0.5, 1], dtype=np.float32)[:, None, None, None], (1, 2, 2, 1))
    cases = [(f"clamp and interpolate {x},{y}", x, y, cells, depth) for x, y, depth in
             [(-0.75, -0.75, 0), (0.75, -0.75, 0.5), (-0.75, 0.75, 0.75), (0.75, 0.75, 0.5), (0, 0, 0.4375)]]
    cases.extend([("axial", 0, 0, axial, 0.5), ("camera and sun", 0, 0, axial, 1)])
    trials = []
    for label, x, y, field, depth in cases:
        row = rows[label]
        scene = model(mi, field, x, y, label == "camera and sun")
        means = [float(mi.render(scene, seed=seed, spp=SPP).numpy().mean(dtype=np.float64)) for seed in SEEDS]
        estimates = [row["mean"], math.exp(-depth), *means]
        if not all(map(math.isfinite, estimates)) or row["samples"] != 2048:
            raise ValueError("invalid measurement for " + label)
        trials.append(dict(label=label, nova=row["mean"], analytic=math.exp(-depth), mitsuba=means,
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
        report = dict(result="passed" if passed else "failed", scope="scalar frame means of 16x16 achromatic absorption fixtures only",
                      limit=LIMIT, engine_version=(ROOT / "VERSION").read_text().strip(), nova_spp=2048, mitsuba=mi.__version__,
                      variant=mi.variant(), spp_per_seed=SPP, seeds=SEEDS, comparisons=trials, verifier_sha256=digest(Path(__file__)),
                      fixture_sha256=digest(PROJECT / "tests/fog-density-grid.test.ts"), measurements=rows)
        with args.output.open("x", encoding="utf-8") as stream:
            json.dump(report, stream, indent=2, allow_nan=False)
        print(json.dumps(report))
        return 0 if passed else 2
    except (OSError, ImportError, KeyError, ValueError, RuntimeError) as exc:
        print(json.dumps({"result": "error", "message": str(exc)}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
