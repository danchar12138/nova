"""Analytic contact calibration for Nova and an unmodified optional independent renderer.

The image is a smooth air/water interface, a perfectly black submerged plane,
and unit radiance sky. At normal incidence its radiance is the Fresnel reflectance.
Finite 0.1-degree field of view changes this by less than 1e-10.
This diagnostic never substitutes for or changes the original whole-image gate.
"""
import argparse
import hashlib
import json
import math
from pathlib import Path
import shutil
import tempfile

from nova_tools.cmd_test import run_ts_tests
from nova_tools.common import REPO
from verify_reference_combined import nova_source_hash

LIMIT = 0.004
CASES = ((0.01, 1, 0), (0.00001, 1, 0), (0.00001, 0.1, 0), (0.0001, 1, 10), (0.0001, -1, 0),
         (0.00001, 100, 0), (0.00001, 100, 10), (0.00001, 1000, 0), (0.00001, 1000, 10))


def normal_fresnel(ior):
    """Unpolarized lossless air-to-dielectric reflectance, dimensionless, at normal incidence."""
    if isinstance(ior, bool) or not isinstance(ior, (int, float)) or not math.isfinite(ior) or ior <= 0:
        raise ValueError("positive finite refractive index required")
    return ((ior - 1) / (ior + 1)) ** 2


def summarize(pixels, expected):
    """Validate all 4x4 linear RGB channels and measure the unchanged absolute-error limit."""
    if len(pixels) != 4 * 4 * 3 or any(isinstance(p, bool) or not isinstance(p, (int, float)) or not math.isfinite(p) or p < 0 for p in pixels):
        raise ValueError("expected complete finite nonnegative 4x4 RGB capture")
    error = max(abs(p - expected) for p in pixels)
    return {"max_channel_error": error, "mean": sum(pixels) / len(pixels), "within_limit": error < LIMIT}


def validate_capture(capture):
    """Reject truncated suites, changed conditions, repeated cases and invalid geometry units."""
    if (capture.get("version"), capture.get("ior"), capture.get("fovDegrees"), capture.get("spp"),
            capture.get("sampleOffset"), capture.get("maxBounces"), capture.get("limit")) != (1, 1.333, 0.1, 131072, 2621440, 8, LIMIT):
        raise ValueError("contact capture conditions changed")
    rows = capture.get("cases", [])
    if len(rows) != len(CASES):
        raise ValueError("incomplete contact suite")
    for row, wanted in zip(rows, CASES):
        if any(isinstance(row.get(key), bool) or not isinstance(row.get(key), (int, float)) or not math.isfinite(row[key]) for key in ("gap", "scale", "translation")):
            raise ValueError("contact geometry must have finite numeric units")
        if (row.get("gap"), row.get("scale"), row.get("translation")) != wanted or row.get("width") != 4 or row.get("height") != 4:
            raise ValueError("unexpected contact case or dimensions")
        summarize(row.get("pixels", []), normal_fresnel(capture["ior"]))
    return rows


def independent_scene(mi, row):
    """Build the same symmetric slab in external-renderer units, without modifying its implementation."""
    scale = abs(row["scale"])
    translation, gap = row["translation"] * scale, row["gap"] * scale
    t = mi.ScalarTransform4f
    # Mirroring this symmetric cube about x leaves the physical surface and Fresnel result unchanged.
    return mi.load_dict({
        "type": "scene", "integrator": {"type": "path", "max_depth": 16},
        "sensor": {"type": "perspective", "to_world": t.look_at(origin=[translation, 0, scale], target=[translation, 0, 0], up=[0, 1, 0]),
                   "fov": 0.1, "fov_axis": "y", "near_clip": 0.001 * scale, "far_clip": 10 * scale,
                   "film": {"type": "hdrfilm", "width": 4, "height": 4, "pixel_format": "rgb", "rfilter": {"type": "box"}},
                   "sampler": {"type": "independent"}},
        "sky": {"type": "constant", "radiance": 1.0},
        "water": {"type": "cube", "to_world": t.translate([translation, 0, -0.2 * scale]) @ t.scale([scale, scale, 0.2 * scale]),
                  "bsdf": {"type": "dielectric", "int_ior": 1.333, "ext_ior": 1.0}},
        "absorber": {"type": "rectangle", "to_world": t.translate([translation, 0, -gap]) @ t.scale([scale, scale, 1]),
                     "bsdf": {"type": "diffuse", "reflectance": 0.0}},
    })


def intersection_probe(mi, row):
    """Deterministic normal-incidence probe, measuring the independent solver's own spawned ray."""
    scale = abs(row["scale"])
    origin = mi.Point3f(row["translation"] * scale, 0, scale)
    direction = mi.Vector3f(0, 0, -1)
    scene = independent_scene(mi, row)
    first = scene.ray_intersect(mi.Ray3f(origin, direction))
    if not first.is_valid() or first.shape.id() != "water":
        raise ValueError("contact ray missed the upper water interface")
    ray = first.spawn_ray(direction)
    second = scene.ray_intersect(ray)
    return {"variant": "scalar_rgb", "spawn_offset_metres": float(first.p.z - ray.o.z),
            "spawn_offset_per_scale_metres": float(first.p.z - ray.o.z) / scale,
            "secondary_shape": second.shape.id() if second.is_valid() else None,
            "absorber_preserved": bool(second.is_valid() and second.shape.id() == "absorber")}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--spp", type=int, default=131072, help="independent samples per pixel per seed, at least 131072")
    parser.add_argument("--variant", choices=("cuda_ad_rgb", "scalar_rgb"), default="cuda_ad_rgb")
    args = parser.parse_args()
    if args.spp < 131072:
        parser.error("at least 131072 independent samples per pixel per seed required")
    output = args.output.resolve()
    if output.exists():
        parser.error("choose an unused output directory to preserve prior evidence")
    output.mkdir(parents=True)
    receipt = {"kind": "analytic-contact-calibration", "limit": LIMIT, "whole_image_gate_changed": False,
               "independent_spp_per_seed": args.spp, "seeds": [7, 41], "variant": args.variant}
    def save():
        (output / "comparison.json").write_bytes(json.dumps(receipt, indent=2).encode("utf-8"))
    try:
        import numpy as np
        import mitsuba as mi
        receipt["mitsuba"] = mi.__version__
        module_root = Path(mi.__file__).parent
        files = [Path(mi.__file__), module_root / "include/mitsuba/render/interaction.h"]
        files.extend(p for p in module_root.glob("*.pyd") if "scalar_rgb" in p.name or args.variant in p.name)
        receipt["independent_implementation_sha256"] = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in files}

        source = nova_source_hash()
        fixture = REPO / "tests/projects/render/tests/reference-origin.test.ts"
        receipt["nova_source_sha256"] = source
        receipt["fixture_sha256"] = hashlib.sha256(fixture.read_bytes()).hexdigest()
        receipt["verifier_inputs_sha256"] = {p.name: hashlib.sha256(p.read_bytes()).hexdigest()
                                               for p in (Path(__file__), REPO / "tools/verify_reference_combined.py")}
        receipt["source_version"] = (REPO / "VERSION").read_text(encoding="utf-8").strip()
        receipt["binary_sha256"] = hashlib.sha256((REPO / "build/native/dev/bin/nova.exe").read_bytes()).hexdigest()
        with tempfile.TemporaryDirectory(prefix="nova-reference-contact-") as directory:
            project = Path(directory)
            (project / "src").mkdir()
            (project / "tests").mkdir()
            (project / "src/main.ts").write_bytes(b"export {};\n")
            (project / "nova.json").write_bytes(b'{"name":"reference-contact","entry":"src/main.ts","window":{"width":4,"height":4}}\n')
            shutil.copyfile(fixture, project / "tests/reference-origin.test.ts")
            try:
                result = run_ts_tests(project, timeout=600)
                receipt["nova_test"] = result
                if result.get("error") or result.get("failed") or result.get("passed") != 1:
                    raise RuntimeError("Nova analytic contact test failed")
                raw = (project / ".nova/reference-contact.json").read_bytes()
                (output / "nova-captures.json").write_bytes(raw)
                receipt["capture_sha256"] = hashlib.sha256(raw).hexdigest()
                capture = json.loads(raw)
                rows = validate_capture(capture)
            finally:
                for source_file in project.rglob("*"):
                    if source_file.is_file():
                        target = output / "input-project" / source_file.relative_to(project)
                        target.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copyfile(source_file, target)
        if source != nova_source_hash() or receipt["fixture_sha256"] != hashlib.sha256(fixture.read_bytes()).hexdigest():
            raise ValueError("Nova sources changed during capture")
        expected = normal_fresnel(capture["ior"])
        receipt["normal_incidence_radiance"] = expected
        receipt["cases"] = []
        mi.set_variant("scalar_rgb")
        for row in rows:
            receipt["cases"].append({"base_gap_metres": row["gap"], "scale": row["scale"], "base_translation_metres": row["translation"],
                                     "transformed_gap_metres": row["gap"] * abs(row["scale"]),
                                     "transformed_translation_metres": row["translation"] * abs(row["scale"]),
                                     "nova": summarize(row["pixels"], expected), "independent_intersection": intersection_probe(mi, row)})
        save()
        mi.set_variant(args.variant)
        for index, (row, measured) in enumerate(zip(rows, receipt["cases"])):
            scene = independent_scene(mi, row)
            runs = [mi.render(scene, spp=args.spp, seed=seed).numpy() for seed in receipt["seeds"]]
            if not np.isfinite(runs).all() or np.min(runs) < 0:
                raise ValueError("invalid independent image")
            image = np.mean(runs, axis=0)
            measured["independent"] = summarize(image.reshape(-1).tolist(), expected)
            measured["independent"]["seed_max_difference"] = float(np.abs(runs[0] - runs[1]).max())
            measured["independent"]["seeds_converged"] = measured["independent"]["seed_max_difference"] < LIMIT
            np.save(output / f"case-{index}-independent.npy", image)
            print(json.dumps(measured), flush=True)
            save()
        nova_ok = all(row["nova"]["within_limit"] for row in receipt["cases"])
        independent_ok = all(row["independent"]["within_limit"] and row["independent"]["seeds_converged"]
                             and row["independent_intersection"]["absorber_preserved"] for row in receipt["cases"])
        receipt["nova_result"] = "passed" if nova_ok else "failed"
        receipt["independent_result"] = "passed" if independent_ok else "failed"
        receipt["result"] = "passed" if nova_ok and independent_ok else "failed"
        save()
        print(json.dumps({"result": receipt["result"], "nova": receipt["nova_result"], "independent": receipt["independent_result"], "output": str(output)}))
        return 0 if receipt["result"] == "passed" else 2
    except Exception as error:
        receipt["result"], receipt["error"] = "error", str(error)
        save()
        print(json.dumps({"result": "error", "message": str(error), "output": str(output)}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
