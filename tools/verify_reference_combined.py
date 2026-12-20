"""Independent full-image leaf/water/fog transport comparison using optional Mitsuba 3.9."""
import argparse
import hashlib
import json
import math
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROJECT = ROOT / "tests/projects/p7-render"
OUTPUT = ROOT / "build/quality/reference-combined"
LIMIT = 0.006


def register_leaf(mi, dr):
    # Independent uniform-sphere sampling of a reciprocal Lambertian sheet.
    # Nova uses a luminance-selected cosine proposal, with no shared implementation.
    class DiffuseSheet(mi.BSDF):
        def __init__(self, props):
            super().__init__(props)
            self.r = mi.Color3f(0.12, 0.32, 0.16)
            self.t = mi.Color3f(0.03, 0.24, 0.10)
            sides = mi.BSDFFlags.FrontSide | mi.BSDFFlags.BackSide
            self.m_components = [mi.BSDFFlags.DiffuseReflection | sides, mi.BSDFFlags.DiffuseTransmission | sides]
            self.m_flags = self.m_components[0] | self.m_components[1]

        def sample(self, ctx, si, sample1, sample2, active=True):
            bs = mi.BSDFSample3f()
            bs.wo = mi.warp.square_to_uniform_sphere(sample2)
            reflection = si.wi.z * bs.wo.z > 0
            bs.pdf = 1 / (4 * math.pi)
            bs.eta = 1
            bs.sampled_component = dr.select(reflection, 0, 1)
            bs.sampled_type = dr.select(reflection, mi.UInt32(+mi.BSDFFlags.DiffuseReflection), mi.UInt32(+mi.BSDFFlags.DiffuseTransmission))
            return bs, dr.select(active, dr.select(reflection, self.r, self.t) * (4 * dr.abs(bs.wo.z)), mi.Color3f(0))

        def eval(self, ctx, si, wo, active=True):
            return dr.select(active, dr.select(si.wi.z * wo.z > 0, self.r, self.t) * (dr.abs(wo.z) / math.pi), mi.Color3f(0))

        def pdf(self, ctx, si, wo, active=True):
            return dr.select(active, mi.Float(1 / (4 * math.pi)), mi.Float(0))

        def eval_pdf(self, ctx, si, wo, active=True):
            return self.eval(ctx, si, wo, active), self.pdf(ctx, si, wo, active)

        def to_string(self):
            return "DiffuseSheet[uniform-sphere sampling]"

    mi.register_bsdf("calibration_sheet", DiffuseSheet)


def geometry(world_scale):
    # A triangulated 8 x 4 cm blade. Generate independently and keep artifacts outside source control.
    vertices = [(0, 0, 0)] + [(0.04 * math.cos(2 * math.pi * i / 32), 0.02 * math.sin(2 * math.pi * i / 32), 0) for i in range(33)]
    faces = [(0, i + 1, i + 2) for i in range(32)]
    path = OUTPUT / "leaf.ply"
    lines = ["ply", "format ascii 1.0", f"element vertex {len(vertices)}", "property float x", "property float y", "property float z",
             f"element face {len(faces)}", "property list uchar int vertex_indices", "end_header"]
    lines += [" ".join(str(c * world_scale) for c in v) for v in vertices]
    lines += ["3 " + " ".join(map(str, f)) for f in faces]
    path.write_text("\n".join(lines) + "\n", encoding="ascii")
    return str(path)


def scene(mi, view, state, leaf_file, world_scale):
    t = mi.ScalarTransform4f
    body = {"type": "cube", "to_world": t.translate([0.04, 0, -0.175]) @ t.scale([0.07, 0.15, 0.075]),
            "bsdf": {"type": "roughdielectric", "distribution": "ggx", "alpha": 0.045 ** 2, "int_ior": 1.333, "ext_ior": 1.0},
            "interior": {"type": "homogeneous", "sigma_t": {"type": "rgb", "value": [-math.log(c) / -math.log(0.25) for c in [0.25, 0.65, 0.8]]}, "scale": -math.log(0.25) / world_scale, "albedo": 0.0}}
    origin = [0, 0, 0.4] if view == "front" else [0.14, 0.04, 0.4]
    configuration = {
        "type": "scene", "integrator": {"type": "volpath", "max_depth": 32, "rr_depth": 8},
        "sensor": {"type": "perspective", "to_world": t.look_at(origin=[c * world_scale for c in origin], target=[0, 0, -0.04 * world_scale], up=[0, 1, 0]),
                   "fov": 30, "fov_axis": "y", "near_clip": 0.001 * world_scale, "far_clip": 10 * world_scale,
                   "film": {"type": "hdrfilm", "width": 32, "height": 32, "pixel_format": "rgb", "rfilter": {"type": "box"}},
                   "sampler": {"type": "independent"}},
        "leaf": {"type": "ply", "filename": leaf_file, "bsdf": {"type": "calibration_sheet"}},
        "panel": {"type": "rectangle", "to_world": t.translate([0, 0, -0.4]) @ t.scale([0.5, 0.5, 1]),
                  "bsdf": {"type": "diffuse", "reflectance": 0.0}, "emitter": {"type": "area", "radiance": {"type": "rgb", "value": [1, 0.8, 0.6]}}},
    }
    if state != "noFog":
        configuration["fog"] = {"type": "cube", "to_world": t.translate([0, 0, 0.18]) @ t.scale([0.2, 0.2, 0.06]), "bsdf": {"type": "null"},
                                "interior": {"type": "homogeneous", "sigma_t": 1.3 / world_scale, "albedo": {"type": "rgb", "value": [0.5, 0.7, 0.9]}, "phase": {"type": "hg", "g": 0.3}}}
    if state != "noWater":
        if state == "opaque":
            body = {"type": "cube", "to_world": body["to_world"], "bsdf": {"type": "diffuse", "reflectance": 0.0}}
        configuration["water"] = body
    for name in ("panel", "fog", "water"):
        if name in configuration:
            configuration[name]["to_world"] = t.scale(world_scale) @ configuration[name]["to_world"]
    return mi.load_dict(configuration)


def nova_source_hash():
    h = hashlib.sha256()
    paths = [p for folder in ("lib", "engine") for p in (ROOT / folder).rglob("*") if p.suffix in (".ts", ".slang", ".cpp", ".h")]
    paths.append(PROJECT / "tests/reference-combined.test.ts")
    for path in sorted(paths):
        h.update(path.relative_to(ROOT).as_posix().encode("utf-8"))
        h.update(hashlib.sha256(path.read_bytes()).digest())
    return h.hexdigest()


def validate_measurements(rows):
    import numpy as np
    wanted = {(view, state) for view in ("front", "oblique") for state in ("coarse", "full", "independent", "noFog", "noWater", "opaque")}
    if set(rows) != wanted:
        raise ValueError("expected exactly twelve distinct captures for two cameras and six states")
    for row in rows.values():
        pixels = np.asarray(row["pixels"])
        if row["width"] != 32 or row["height"] != 32 or pixels.shape != (32 * 32 * 3,) or not np.isfinite(pixels).all() or np.any(pixels < 0):
            raise ValueError("expected finite, nonnegative full RGB images at the declared dimensions")
        if row["spp"] != (8192 if row["state"] == "coarse" else 131072):
            raise ValueError("unexpected Nova sample count")
    for view in ("front", "oblique"):
        first, second = rows[view, "full"], rows[view, "independent"]
        if first["offset"] + first["spp"] > second["offset"]:
            raise ValueError("independent Nova sample ranges overlap")
        if np.abs(np.asarray(first["pixels"]) - second["pixels"]).max() >= LIMIT:
            raise ValueError("Nova independent sample ranges have not converged")


def nova_measurements():
    result = subprocess.run([sys.executable, str(ROOT / "tools/nova.py"), "test", str(PROJECT), "--filter", "reference combined"],
                            cwd=ROOT, capture_output=True, encoding="utf-8", errors="replace")
    if result.returncode:
        raise RuntimeError(result.stdout + result.stderr)
    rows = {}
    for line in (PROJECT / ".nova/logs/latest.jsonl").read_text(encoding="utf-8").splitlines():
        message = json.loads(line).get("msg", "")
        if message.startswith('{"name":"combined leaf water fog image"'):
            row = json.loads(message)
            rows[row["view"], row["state"]] = row
    validate_measurements(rows)
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, encoding="ascii").strip()
    (OUTPUT / "nova.json").write_text(json.dumps({"base_commit": commit, "source_sha256": nova_source_hash(), "images": list(rows.values())}), encoding="utf-8")
    return rows


def main():
    global OUTPUT
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--variant", choices=("cuda_ad_rgb", "llvm_ad_rgb"), default="cuda_ad_rgb")
    parser.add_argument("--reuse-nova", action="store_true", help="read this tool's local Nova captures without rerunning the engine")
    parser.add_argument("--spp", type=int, default=131072)
    parser.add_argument("--world-scale", type=float, default=100.0, help="independent scene units per metre, with inverse extinction scaling")
    parser.add_argument("--output", type=Path, default=OUTPUT, help="directory for the complete local receipt and arrays")
    args = parser.parse_args()
    OUTPUT = args.output if args.output.is_absolute() else ROOT / args.output
    if args.spp <= 0 or not math.isfinite(args.world_scale) or args.world_scale <= 0:
        parser.error("positive finite world scale and positive spp required")
    OUTPUT.mkdir(parents=True, exist_ok=True)
    try:
        import mitsuba as mi
        import drjit as dr
        import numpy as np
        mi.set_variant(args.variant)
        register_leaf(mi, dr)
        capture_metadata = {}
        if args.reuse_nova:
            saved = json.loads((OUTPUT / "nova.json").read_text(encoding="utf-8"))
            if not isinstance(saved, dict) or saved.get("source_sha256") != nova_source_hash():
                raise ValueError("saved Nova image sources differ from the current renderer or fixture; rerun without --reuse-nova")
            if not isinstance(saved.get("base_commit"), str) or not saved["base_commit"]:
                raise ValueError("saved Nova capture is missing its base commit")
            if not isinstance(saved.get("images"), list):
                raise ValueError("saved Nova capture is missing its image rows")
            measurements = {(r["view"], r["state"]): r for r in saved["images"]}
            validate_measurements(measurements)
            capture_metadata = {
                "nova_capture_reused": True,
                "nova_capture_base_commit": saved["base_commit"],
                "nova_capture_source_sha256": saved["source_sha256"],
            }
        else:
            measurements = nova_measurements()
            capture_metadata = {
                "nova_capture_reused": False,
                "nova_capture_base_commit": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, encoding="ascii").strip(),
                "nova_capture_source_sha256": nova_source_hash(),
            }
        leaf_file = geometry(args.world_scale)
        comparisons = []
        for view in ("front", "oblique"):
            for state in ("full", "noFog", "noWater", "opaque"):
                target = scene(mi, view, state, leaf_file, args.world_scale)
                images = [mi.render(target, seed=seed, spp=args.spp).numpy() for seed in (7, 41)]
                if not np.isfinite(images).all():
                    raise ValueError(f"non-finite Mitsuba image for {view}/{state}")
                expected = np.mean(images, axis=0)
                actual = np.asarray(measurements[view, state]["pixels"]).reshape(32, 32, 3)
                second = np.asarray(measurements[view, "independent"]["pixels"]).reshape(32, 32, 3) if state == "full" else actual
                if not np.isfinite(actual).all():
                    raise ValueError(f"non-finite Nova image for {view}/{state}")
                np.save(OUTPUT / f"{view}-{state}-mitsuba.npy", expected)
                np.save(OUTPUT / f"{view}-{state}-nova.npy", actual)
                error = np.abs(actual - expected)
                row = {"view": view, "state": state, "max_channel_error": float(error.max()),
                       "independent_range_max_error": float(np.abs(second - expected).max()), "rmse": float(np.sqrt(np.mean(error ** 2))),
                       "mean_channel_error": float(np.abs(actual.mean(axis=(0, 1)) - expected.mean(axis=(0, 1))).max()),
                       "mitsuba_seed_max_difference": float(np.abs(images[0] - images[1]).max()),
                       "worst_pixel_channel": list(map(int, np.unravel_index(np.argmax(error), error.shape)))}
                if state == "full":
                    coarse = np.asarray(measurements[view, "coarse"]["pixels"]).reshape(32, 32, 3)
                    row["coarse_rmse"] = float(np.sqrt(np.mean((coarse - expected) ** 2)))
                    row["independent_range_rmse"] = float(np.sqrt(np.mean((second - expected) ** 2)))
                comparisons.append(row)
                print(json.dumps(row), flush=True)
        passed = all(max(r["max_channel_error"], r["independent_range_max_error"], r["mitsuba_seed_max_difference"]) <= LIMIT for r in comparisons)
        result = {"result": "ok" if passed else "failed", "mitsuba": mi.__version__, "variant": mi.variant(), "limit": LIMIT,
                  "nova_source_sha256": nova_source_hash(), "verifier_source_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
                  "spp_per_seed": args.spp, "world_units_per_metre": args.world_scale, "seeds": [7, 41],
                  **capture_metadata, "comparisons": comparisons}
        (OUTPUT / "comparison.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
        print(json.dumps(result))
        return 0 if passed else 2
    except (ImportError, KeyError, OSError, RuntimeError, TypeError, ValueError) as exc:
        print(json.dumps({"result": "error", "message": str(exc)}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
