"""Independent multi-view transport validation of the metre-scale understory rig."""
import argparse
import hashlib
import json
import math
import sys
import subprocess
from pathlib import Path

from nova_tools.cmd_test import run_ts_tests, print_ts_report
from verify_reference_combined import register_leaf, nova_source_hash

ROOT = Path(__file__).resolve().parents[1]
PROJECT: Path
OUTPUT = ROOT / "build/quality/reference-understory"
LIMIT = 0.006
VIEWS = ("hero", "shore", "underleaf")


def validate_capture_provenance(saved, source, capture_hashes, verifier_hashes):
    if not isinstance(saved, dict):
        raise ValueError("Nova capture provenance is not an object")
    if saved.get("source_sha256") != source or saved.get("data_sha256") != capture_hashes:
        raise ValueError("Nova sources or linear captures changed; rerun without --reuse-nova")
    if saved.get("verifier_sha256") != verifier_hashes:
        raise ValueError("reference verifier changed since Nova capture; rerun without --reuse-nova")
    if not isinstance(saved.get("base_commit"), str) or not saved["base_commit"]:
        raise ValueError("Nova provenance is missing its base commit")
    return saved["base_commit"]


def error_distribution(actual, expected, limit):
    import numpy as np

    actual = np.asarray(actual, dtype=np.float64)
    expected = np.asarray(expected, dtype=np.float64)
    if actual.shape != expected.shape or actual.ndim != 3 or actual.shape[2] != 3:
        raise ValueError("image comparison requires matching HxWx3 RGB arrays")
    if not np.isfinite(actual).all() or not np.isfinite(expected).all():
        raise ValueError("image comparison contains non-finite radiance")
    if not math.isfinite(limit) or limit <= 0:
        raise ValueError("image comparison limit must be positive and finite")
    difference = np.abs(actual - expected)
    return {
        "max_channel_error": float(difference.max()),
        "mean_absolute_channel_error": [float(v) for v in difference.mean(axis=(0, 1))],
        "p99_absolute_error_by_channel": [float(v) for v in np.quantile(difference, 0.99, axis=(0, 1))],
        "p999_absolute_error_by_channel": [float(v) for v in np.quantile(difference, 0.999, axis=(0, 1))],
        "pixels_with_channel_error_over_limit": int(np.any(difference > limit, axis=2).sum()),
        "pixel_count": int(actual.shape[0] * actual.shape[1]),
    }

def fingerprint():
    h = hashlib.sha256(nova_source_hash().encode("ascii"))
    for path in sorted([PROJECT / "nova.json", *list((PROJECT / "src").glob("*.ts")), *list((PROJECT / "tests").glob("*.ts"))]):
        h.update(path.relative_to(PROJECT).as_posix().encode("ascii"))
        h.update(path.read_bytes())
    return h.hexdigest()


def read_captures():
    import numpy as np
    rows = json.loads((PROJECT / ".nova/outdoor-captures.json").read_text(encoding="utf-8"))
    count = len(rows)
    rows = {(r["view"], r["state"]): r for r in rows}
    if len(rows) != count:
        raise ValueError("duplicate camera/sample-range captures")
    if set(rows) != {(v, s) for v in VIEWS for s in ("coarse", "full", "independent")}:
        raise ValueError("expected all three fixed cameras and three sample ranges per camera")
    for row in rows.values():
        pixels = np.asarray(row["pixels"])
        if row["width"] != 64 or row["height"] != 64 or pixels.shape != (64 * 64 * 3,) or not np.isfinite(pixels).all() or np.any(pixels < 0):
            raise ValueError("invalid or incomplete linear image")
        if row["spp"] != (8192 if row["state"] == "coarse" else 131072):
            raise ValueError("unexpected Nova sample count")
    for view in VIEWS:
        coarse = rows[view, "coarse"]
        a, b = rows[view, "full"], rows[view, "independent"]
        if any(type(r["offset"]) is not int or r["offset"] < 0 for r in (coarse, a, b)) or coarse["offset"] + coarse["spp"] > a["offset"]:
            raise ValueError("invalid or overlapping sample ranges")
        if a["offset"] + a["spp"] > b["offset"] or np.abs(np.asarray(a["pixels"]) - b["pixels"]).max() >= LIMIT:
            raise ValueError(f"Nova independent ranges overlap or have not converged at {view}")
    return rows


def ply(shape, scale):
    path = OUTPUT / (shape["id"] + ".ply")
    p, n, ix = shape["positions"], shape["normals"], shape["indices"]
    if len(p) != len(n) or len(p) % 3 or len(ix) % 3 or not p:
        raise ValueError("invalid exported geometry")
    lines = ["ply", "format ascii 1.0", f"element vertex {len(p) // 3}", "property float x", "property float y", "property float z",
             "property float nx", "property float ny", "property float nz", f"element face {len(ix) // 3}", "property list uchar int vertex_indices", "end_header"]
    lines.extend(" ".join(map(str, [p[i] * scale, p[i+1] * scale, p[i+2] * scale, *n[i:i+3]])) for i in range(0, len(p), 3))
    lines.extend("3 " + " ".join(map(str, ix[i:i+3])) for i in range(0, len(ix), 3))
    path.write_text("\n".join(lines) + "\n", encoding="ascii")
    return str(path)


def scene(mi, rig, view, scale):
    t = mi.ScalarTransform4f
    camera = rig["views"][view]
    config = {
        "type": "scene", "integrator": {"type": "volpath", "max_depth": 32, "rr_depth": 8},
        "sensor": {"type": "perspective", "to_world": t.look_at(origin=[v * scale for v in camera["eye"]], target=[v * scale for v in camera["target"]], up=[0, 1, 0]),
                   "fov": camera["fov"], "fov_axis": "y", "near_clip": 0.001 * scale, "far_clip": 20 * scale,
                   "film": {"type": "hdrfilm", "width": 64, "height": 64, "pixel_format": "rgb", "rfilter": {"type": "box"}}, "sampler": {"type": "independent"}},
        "sky": {"type": "constant", "radiance": {"type": "rgb", "value": rig["sky"]}},
    }
    for shape in rig["shapes"]:
        material = {"type": "twosided", "nested": {"type": "diffuse", "reflectance": {"type": "rgb", "value": shape["color"]}}}
        if shape["kind"] == "leaf":
            material = {"type": "calibration_sheet"}
        elif shape["kind"] == "water":
            material = {"type": "roughdielectric", "distribution": "ggx", "alpha": 0.045 ** 2, "int_ior": 1.333, "ext_ior": 1.0}
        config[shape["id"]] = {"type": "ply", "filename": ply(shape, scale), "bsdf": material}
        # Nova's leaf diffuse sheet is defined on each triangle's geometric normal.
        if shape["kind"] == "leaf":
            config[shape["id"]]["face_normals"] = True
        if shape["kind"] == "water":
            sigma = [-math.log(c) for c in [0.25, 0.65, 0.80]]
            config[shape["id"]]["interior"] = {"type": "homogeneous", "sigma_t": {"type": "rgb", "value": [s / max(sigma) for s in sigma]}, "scale": max(sigma) / scale, "albedo": 0.0}
    fog = rig["fog"]
    config["mist"] = {"type": "cube", "to_world": t.translate([v * scale for v in fog["position"]]) @ t.scale([v * scale / 2 for v in fog["size"]]),
                       "bsdf": {"type": "null"}, "interior": {"type": "homogeneous", "sigma_t": fog["density"] / scale, "albedo": {"type": "rgb", "value": fog["albedo"]}, "phase": {"type": "hg", "g": fog["g"]}}}
    mi.set_log_level(mi.LogLevel.Error)
    return mi.load_dict(config)


def main():
    global OUTPUT, PROJECT
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reuse-nova", action="store_true")
    parser.add_argument("--world-scale", type=float, default=100)
    parser.add_argument("--spp", type=int, default=131072)
    parser.add_argument("--output", type=Path, default=OUTPUT, help="directory for the complete local receipt and arrays")
    parser.add_argument("--project", required=True, type=Path, help="external reference capture project")
    args = parser.parse_args()
    PROJECT = args.project.resolve()
    if not (PROJECT / "nova.json").is_file() or PROJECT.is_relative_to(ROOT):
        parser.error("provide a capture project outside the engine checkout")
    OUTPUT = args.output if args.output.is_absolute() else ROOT / args.output
    if not math.isfinite(args.world_scale) or args.world_scale <= 0 or args.spp <= 0:
        parser.error("positive finite scale and sample count required")
    OUTPUT.mkdir(parents=True, exist_ok=True)
    try:
        import numpy as np
        import mitsuba as mi
        import drjit as dr
        source = fingerprint()
        verifier_paths = [Path(__file__), ROOT / "tools/verify_reference_combined.py"]
        verifier_hashes = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in verifier_paths}
        data_paths = [PROJECT / ".nova/outdoor-rig.json", PROJECT / ".nova/outdoor-captures.json"]
        def data_hashes():
            return {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in data_paths}
        capture_metadata = {}
        if args.reuse_nova:
            saved = json.loads((OUTPUT / "provenance.json").read_text(encoding="utf-8"))
            base_commit = validate_capture_provenance(saved, source, data_hashes(), verifier_hashes)
            capture_metadata = {
                "nova_capture_reused": True,
                "nova_capture_base_commit": base_commit,
            }
        else:
            result = run_ts_tests(PROJECT, timeout=600)
            print_ts_report(result, "reference-understory")
            (OUTPUT / "nova-test.json").write_text(json.dumps(result), encoding="utf-8")
            if result.get("error") or result.get("failed") or result.get("passed") != 1:
                raise RuntimeError("Nova whole-image captures failed or did not finish")
            if source != fingerprint():
                raise ValueError("sources changed during capture")
            base_commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, encoding="ascii").strip()
            (OUTPUT / "provenance.json").write_text(json.dumps({"source_sha256": source, "data_sha256": data_hashes(), "verifier_sha256": verifier_hashes, "base_commit": base_commit}), encoding="utf-8")
            capture_metadata = {
                "nova_capture_reused": False,
                "nova_capture_base_commit": base_commit,
            }
        rows = read_captures()
        rig = json.loads((PROJECT / ".nova/outdoor-rig.json").read_text(encoding="utf-8"))
        mi.set_variant("cuda_ad_rgb")
        register_leaf(mi, dr)
        comparisons = []
        tiles = []
        for view in VIEWS:
            target = scene(mi, rig, view, args.world_scale)
            runs = [mi.render(target, seed=seed, spp=args.spp).numpy() for seed in (7, 41)]
            if not np.isfinite(runs).all():
                raise ValueError(f"non-finite independent image at {view}")
            expected = np.mean(runs, axis=0)
            actual = np.asarray(rows[view, "full"]["pixels"]).reshape(64, 64, 3)
            second = np.asarray(rows[view, "independent"]["pixels"]).reshape(64, 64, 3)
            coarse = np.asarray(rows[view, "coarse"]["pixels"]).reshape(64, 64, 3)
            error = np.abs(actual - expected)
            row = {"view": view, **error_distribution(actual, expected, LIMIT), "independent_range_max_error": float(np.abs(second - expected).max()),
                   "rmse": float(np.sqrt(np.mean(error ** 2))), "coarse_rmse": float(np.sqrt(np.mean((coarse - expected) ** 2))),
                   "mean_channel_error": float(np.abs(actual.mean(axis=(0, 1)) - expected.mean(axis=(0, 1))).max()),
                   "mitsuba_seed_max_difference": float(np.abs(runs[0] - runs[1]).max()), "worst_pixel_channel": list(map(int, np.unravel_index(np.argmax(error), error.shape)))}
            if source != fingerprint() or verifier_hashes != {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in verifier_paths}:
                raise ValueError("renderer, fixture or verifier changed during independent rendering")
            if data_hashes() != json.loads((OUTPUT / "provenance.json").read_text())["data_sha256"]:
                raise ValueError("linear captures or exported geometry changed during comparison")
            comparisons.append(row)
            for label, image in (("nova", actual), ("mitsuba", expected), ("second", second)):
                np.save(OUTPUT / f"{view}-{label}.npy", image)
            pair = []
            for i, image in enumerate((actual, expected, error * 20)):
                x = np.clip(image, 0, 1)
                if i < 2: x = np.where(x <= 0.0031308, 12.92*x, 1.055*x**(1/2.4)-0.055)
                pair.append(np.uint8(x*255))
            tiles.append(np.concatenate(pair, axis=1))
            print(json.dumps(row), flush=True)
        composite = np.concatenate(tiles, axis=0).repeat(3, axis=0).repeat(3, axis=1)
        mi.Bitmap(composite).write(str(OUTPUT / "comparison.png"))
        passed = all(max(r["max_channel_error"], r["independent_range_max_error"], r["mitsuba_seed_max_difference"]) <= LIMIT for r in comparisons)
        result = {"result": "ok" if passed else "failed", "mitsuba": mi.__version__, "limit": LIMIT, "spp_per_seed": args.spp,
                  "world_units_per_metre": args.world_scale, "source_sha256": source, "verifier_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
                  "verifier_inputs_sha256": verifier_hashes, "capture_sha256": data_hashes(), **capture_metadata, "seeds": [7, 41], "comparisons": comparisons}
        (OUTPUT / "comparison.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
        print(json.dumps(result))
        return 0 if passed else 2
    except (KeyError, OSError, RuntimeError, ValueError, TypeError, ImportError) as exc:
        print(json.dumps({"result": "error", "message": str(exc)}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
