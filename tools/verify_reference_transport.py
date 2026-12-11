"""Compare Nova's linear transport fixtures with Mitsuba 3.9 (optional developer dependency)."""
import argparse
import json
import math
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROJECT = ROOT / "tests" / "projects" / "p7-render"
WATER_CAUSTIC_TEST = "through a closed absorbing water body"
PENUMBRA_TEST = "reference finite sun penumbra"
LIMIT = 0.006


def render(mi, *, origin, fov, depth, spp, shapes, medium_id=None, target=(0, 0, -1), up=(0, 1, 0)):
    sensor = {
        "type": "perspective", "to_world": mi.ScalarTransform4f.look_at(origin=origin, target=target, up=up),
        "fov": fov, "near_clip": 0.001, "far_clip": 100.0,
        "film": {"type": "hdrfilm", "width": 16, "height": 16, "pixel_format": "rgb", "rfilter": {"type": "box"}},
        "sampler": {"type": "independent", "sample_count": spp},
    }
    if medium_id:
        sensor["medium"] = {"type": "ref", "id": medium_id}
    scene = {"type": "scene", "integrator": {"type": "volpath", "max_depth": depth}, "sensor": sensor, **shapes}
    return mi.render(mi.load_dict(scene), seed=7, spp=spp).numpy().mean(axis=(0, 1)).tolist()


def rgb(values):
    return {"type": "rgb", "value": values}


def absorption_medium(attenuation):
    sigma = [-math.log(channel) for channel in attenuation]
    scale = max(sigma)
    return {"type": "homogeneous", "sigma_t": rgb([value / scale for value in sigma]), "scale": scale, "albedo": 0.0}


def water(mi, thickness, submerged):
    transform = mi.ScalarTransform4f
    shapes = {
        "water_medium": absorption_medium([0.25, 0.65, 0.80]),
        "slab": {"type": "cube", "to_world": transform.translate([0, 0, -thickness / 2]) @ transform.scale([3, 3, thickness / 2]),
                 "bsdf": {"type": "dielectric", "int_ior": 1.333, "ext_ior": 1.0}, "interior": {"type": "ref", "id": "water_medium"}},
        "target": {"type": "rectangle", "to_world": transform.translate([0, 0, -thickness - 0.2]) @ transform.scale([3, 3, 1]),
                   "emitter": {"type": "area", "radiance": 1.0}},
    }
    return render(mi, origin=[0, 0, -0.3 if submerged else 0.5], fov=2, depth=12, spp=8192, shapes=shapes,
                  medium_id="water_medium" if submerged else None)


def water_caustic(mi, measurements, angle):
    """Trace the slab along the reciprocal solar direction for the receiver's interior."""
    import numpy as np

    transform = mi.ScalarTransform4f
    incidence = math.radians(angle)
    origin = [0, -0.5 * math.tan(incidence), 0.5]
    sensor = transform.look_at(origin=origin, target=[0, 0, 0], up=[0, 1, 0]) @ transform.scale([0.25, 0.25, 1])
    scene = {
        "type": "scene", "integrator": {"type": "volpath", "max_depth": 12},
        "sensor": {"type": "orthographic", "to_world": sensor,
                   "film": {"type": "hdrfilm", "width": 16, "height": 16, "pixel_format": "rgb", "rfilter": {"type": "box"}},
                   "sampler": {"type": "independent"}},
        "target": {"type": "rectangle", "to_world": transform.translate([0, 0, -0.6]) @ transform.scale([2, 2, 1]),
                   "emitter": {"type": "area", "radiance": 1.0}},
    }
    slab = {"type": "cube", "to_world": transform.translate([0, 0, -0.2]) @ transform.scale([2, 2, 0.2]),
            "bsdf": {"type": "dielectric", "int_ior": 1.333, "ext_ior": 1.0}}
    cases = {
        "air": {},
        "blocked": {"slab": {**slab, "bsdf": {"type": "diffuse", "reflectance": 0.0}}},
        "clear": {"slab": slab},
        "absorbing": {"slab": {**slab, "interior": absorption_medium([0.7, 0.85, 0.95])}},
    }
    scenes = {name: mi.load_dict({**scene, **shapes}) for name, shapes in cases.items()}
    if angle == 0:
        shifted = transform.translate([0, -2, 0]) @ slab["to_world"]
        for name in ("blocked", "absorbing"):
            scenes[f"{name}_edge"] = mi.load_dict({**scene, "slab": {**cases[name]["slab"], "to_world": shifted}})
        def fog(z, thickness, density):
            return {"type": "cube", "to_world": transform.translate([0, 0, z]) @ transform.scale([2, 2, thickness / 2]),
                    "bsdf": {"type": "null"}, "interior": {"type": "homogeneous", "sigma_t": density, "albedo": 0.0}}

        upstream_sensor = transform.look_at(origin=[0, 0, 6.2], target=[0, 0, 0], up=[0, 1, 0]) @ transform.scale([0.25, 0.25, 1])
        fog_scene = {**scene, "sensor": {**scene["sensor"], "to_world": upstream_sensor},
                     "target": {**scene["target"], "to_world": transform.translate([0, 0, -1.9]) @ transform.scale([2, 2, 1])},
                     **cases["absorbing"], "integrator": {"type": "volpath", "max_depth": 24}, "upstream": fog(5.6, 0.5, 0.4)}
        scenes["fog_upstream"] = mi.load_dict(fog_scene)
        scenes["fog_both"] = mi.load_dict({**fog_scene, "downstream": fog(-0.9, 0.4, 0.5)})
        # A triangular ozone layer between 10 and 40 km. Store a zero border at the
        # exact extrema and place grid sample centres at integer kilometres.
        heights = np.arange(10, 41, dtype=np.float32)
        profile = 1 - np.abs(heights - 25) / 15
        extent = transform.translate([-200, -200, 9500]) @ transform.scale([400, 400, 31000])
        ozone = {"type": "cube", "to_world": extent @ transform.translate([0.5, 0.5, 0.5]) @ transform.scale([0.5, 0.5, 0.5]),
                 "bsdf": {"type": "null"}, "interior": {"type": "heterogeneous", "albedo": 0.0,
                     "sigma_t": {"type": "gridvolume", "grid": mi.VolumeGrid(
                         np.tile((profile[:, None, None, None] * np.array([0.000650, 0.001881, 0.000085], dtype=np.float32)
                                  * 0.03), (1, 2, 2, 1))), "to_world": extent}}}
        orbit = transform.look_at(origin=[0, 0, 41000], target=[0, 0, 0], up=[0, 1, 0]) @ transform.scale([0.25, 0.25, 1])
        scenes["ozone"] = mi.load_dict({**scene, **cases["absorbing"], "ozone": ozone,
            "sensor": {**scene["sensor"], "to_world": orbit, "far_clip": 50000},
            "integrator": {"type": "volpath", "max_depth": 24}})
    trials = []
    for seed in (7, 19, 31, 43):
        captures = {name: mi.render(model, seed=seed, spp=16384).numpy() for name, model in scenes.items()}
        means = {name: image.mean(axis=(0, 1), dtype=np.float64) for name, image in captures.items()}
        trial = {"seed": seed, "transmission": (means["absorbing"] / means["air"]).tolist(),
                 "unabsorbed": (means["clear"] / means["air"]).tolist(),
                 "absorption": (means["absorbing"] / means["clear"]).tolist(), "blocked": means["blocked"].tolist()}
        if angle == 0:
            for name in ("fog_both", "fog_upstream", "ozone"):
                trial[name] = (means[name] / means["air"]).tolist()
            for name in ("blocked", "absorbing"):
                for band, pixels in (("outside", slice(2, 6)), ("inside", slice(10, 14))):
                    sample = captures[f"{name}_edge"][pixels, 2:14]
                    trial[f"{name}_{band}"] = sample.mean(axis=(0, 1), dtype=np.float64).tolist()
        trials.append(trial)

    rows = []
    center = measurements[f"water caustic receiver {angle} degrees"]
    pairs = {"transmission": center["measuredTransmission"], "unabsorbed": center["measuredUnabsorbed"],
             "absorption": center["measuredAbsorption"], "blocked": center["blocked"]}
    if angle == 0:
        bands = measurements["water caustic boundary bands"]
        pairs.update({"blocked_outside": bands["shadowOutside"], "blocked_inside": bands["shadowInside"],
                      "absorbing_outside": bands["transmittedOutside"], "absorbing_inside": bands["transmittedInside"]})
        medium = measurements["water caustic absorbing fog"]
        pairs.update({"fog_both": medium["both"], "fog_upstream": medium["upstream"]})
        pairs["ozone"] = measurements["planet water caustic after ozone"]["mean"]
    for quantity, nova in pairs.items():
        values = np.array([trial[quantity] for trial in trials])
        mean = values.mean(axis=0)
        error = float(np.max(np.abs(mean - nova)))
        rows.append({"fixture": f"water caustic {angle} degrees {quantity}", "nova": nova, "mitsuba": mean.tolist(),
                     "sample_std": values.std(axis=0, ddof=1).tolist(), "max_channel_error": error})
    return rows, trials


def water_penumbra(mi, measurement):
    """Integrate reciprocal radiance over the projected solar cone at every receiver row."""
    import numpy as np

    transform = mi.ScalarTransform4f
    source = {
        "type": "rectangle",
        "to_world": transform.translate([-1.5, 0, 0]) @ transform.rotate([0, 1, 0], 90) @ transform.scale([2, 2, 1]),
        "emitter": {"type": "area", "radiance": 1.0},
    }
    slab = {"type": "cube", "to_world": transform.translate([-0.2, -0.5, 0]) @ transform.scale([0.2, 0.5, 0.7])}
    cases = {
        "air": {},
        "direct": {"slab": {**slab, "bsdf": {"type": "diffuse", "reflectance": 0.0}}},
        "illuminated": {"slab": {**slab,
            "bsdf": {"type": "roughdielectric", "distribution": "ggx", "alpha": 0.045 ** 2, "int_ior": 1.333, "ext_ior": 1.0},
            "interior": absorption_medium([0.7, 0.85, 0.95])}},
    }
    scenes = {name: mi.load_dict({"type": "scene", "integrator": {"type": "volpath", "max_depth": 12, "rr_depth": 12},
                                "source": source, **case}) for name, case in cases.items()}
    sampler = mi.load_dict({"type": "independent"})
    trials = {name: [] for name in cases}
    height, samples_per_row = 64, 65536
    count = height * samples_per_row
    rows = np.arange(count, dtype=np.int32) // samples_per_row
    seeds = (7, 41, 57, 81)
    for seed in seeds:
        uv = np.random.default_rng(seed).random((4, count), dtype=np.float32)
        y = (0.25 - 0.5 * (rows + uv[0]) / height).astype(np.float32)
        z = 0.4 * uv[1] - 0.2
        cosine = 1 - uv[2] * (1 - math.cos(0.08))
        sine = np.sqrt(1 - cosine ** 2)
        phi = 2 * math.pi * uv[3]
        origin = mi.Point3f(1.5, mi.Float(y), mi.Float(z))
        direction = mi.Vector3f(mi.Float(-cosine), mi.Float(sine * np.cos(phi)), mi.Float(sine * np.sin(phi)))
        ray = mi.RayDifferential3f(origin, direction, 0)
        for name, scene in scenes.items():
            sampler.seed(seed, count)
            radiance, _, _ = scene.integrator().sample(scene, sampler, ray)
            projected = radiance.numpy().T * cosine[:, None]
            trials[name].append(projected.reshape(height, samples_per_row, 3).mean(axis=1))

    nova = {name: np.asarray(measurement[name], dtype=np.float64) for name in cases}
    if any(value.shape != (height, 3) or not np.isfinite(value).all() for value in nova.values()) or np.any(nova["air"] <= 0):
        raise ValueError("expected 64 finite RGB rows per Nova penumbra capture and a positive air control")
    independent = {name: np.asarray(values) for name, values in trials.items()}
    for data in (nova, independent):
        data["caustic"] = data["illuminated"] - data["direct"]
    comparisons = []
    for name in ("direct", "illuminated", "caustic"):
        runs = independent[name] / independent["air"]
        expected = runs.mean(axis=0)
        actual = nova[name] / nova["air"]
        error = np.abs(actual - expected)
        row, channel = np.unravel_index(np.argmax(error), error.shape)
        comparisons.append({"fixture": f"finite sun water penumbra {name}",
                            "max_channel_error": float(error[row, channel]), "worst_row": int(row), "worst_rgb_channel": int(channel),
                            "rmse": float(np.sqrt(np.mean(error ** 2))), "max_seed_std": float(runs.std(axis=0, ddof=1).max()),
                            "nova": actual.tolist(), "mitsuba": expected.tolist()})
    return {"seeds": seeds, "samples_per_seed_per_row": samples_per_row, "comparisons": comparisons}


def leaf(mi):
    # Under uniform radiance each diffuse hemisphere integrates to its energy fraction.
    # Reflect both lobes into the same hemisphere for this independent energy check.
    r, t = [0.12, 0.32, 0.16], [0.03, 0.24, 0.10]
    return render(mi, origin=[0, 0, 0.15], fov=12, depth=2, spp=4096, shapes={
        "sky": {"type": "constant", "radiance": 1.0},
        "sheet": {"type": "rectangle", "to_world": mi.ScalarTransform4f.scale([0.04, 0.02, 1]),
                  "bsdf": {"type": "diffuse", "reflectance": rgb([a + b for a, b in zip(r, t)])}},
    })


def fog(mi, light):
    transform = mi.ScalarTransform4f
    # Coextensive Nova regions are equivalent to one independently modeled homogeneous region with summed
    # extinction and scattering coefficients. This avoids ambiguous coincident boundary meshes in Mitsuba.
    density = 2.0 if light == "mixed" else 1.3
    color = [(1.3 * a + 0.7 * b) / 2.0 for a, b in zip([0.6, 0.8, 1.0], [1, 0.3, 0.2])] if light == "mixed" else [0.6, 0.8, 1.0]
    shapes = {
        "fog": {"type": "cube", "to_world": transform.translate([0, 0, -0.8]) @ transform.scale([0.25, 0.25, 0.2]),
                "bsdf": {"type": "null"}, "interior": {
                    "type": "homogeneous", "sigma_t": density, "albedo": 0.0 if light == "emitter" else rgb(color),
                    "phase": {"type": "hg", "g": 0.3 if light == "forward" else 0.0},
                }},
    }
    if light == "emitter":
        shapes["target"] = {"type": "rectangle", "to_world": transform.translate([0, 0, -1.4]) @ transform.scale([0.25, 0.25, 1]),
                            "emitter": {"type": "area", "radiance": 1.0}}
    else:
        shapes["sun"] = {"type": "directional", "direction": [0, 0, 1], "irradiance": 4.0}
    return render(mi, origin=[0, 0, 0.5], fov=2, depth=2, spp=8192, shapes=shapes)


def narrow_hdr_environment(mi, column):
    import numpy as np

    # Mitsuba aligns latitude rows to the poles, while Nova centers each texel.
    # Subdivide the latitude grid so the center and both slopes of the tent coincide.
    # Callers select the longitude column in Mitsuba's half-shifted convention.
    pixels = np.zeros((129, 128, 3), dtype=np.float32)
    pixels[78:81, column, :] = np.array([0.5, 1.0, 0.5])[:, None] * [10000, 5000, 2500]
    return {"type": "envmap", "bitmap": mi.Bitmap(pixels)}


def hdr_leaf(mi, backlit):
    # Fold the transmitting hemisphere into a Lambertian reflection for this one-light energy check.
    column = 63 if backlit else 64
    albedo = [0.03, 0.24, 0.10] if backlit else [0.12, 0.32, 0.16]
    return render(mi, origin=[0, 0, 0.15], fov=12, depth=2, spp=16384, shapes={
        "sky": narrow_hdr_environment(mi, column),
        "leaf": {"type": "rectangle", "to_world": mi.ScalarTransform4f.scale([0.04, 0.02, 1]),
                 "bsdf": {"type": "diffuse", "reflectance": rgb(albedo)}},
    })


def hdr_fog_scatter(mi):
    """Single-scattering radiance through a slab lit by the Nova test's narrow HDR texel."""
    import numpy as np

    transform = mi.ScalarTransform4f
    scene = mi.load_dict({
        "type": "scene", "integrator": {"type": "volpath", "max_depth": 2},
        "sensor": {"type": "orthographic", "to_world": transform.look_at(origin=[0, 0, 0.5], target=[0, 0, -1], up=[0, 1, 0])
                   @ transform.scale([0.002, 0.002, 1]),
                   "film": {"type": "hdrfilm", "width": 16, "height": 16, "pixel_format": "rgb", "rfilter": {"type": "box"}},
                   "sampler": {"type": "independent"}},
        "sky": narrow_hdr_environment(mi, 64),
        "slab": {"type": "cube", "to_world": transform.translate([0, 0, -0.8]) @ transform.scale([10, 10, 0.2]),
                 "bsdf": {"type": "null"}, "interior": {"type": "homogeneous", "sigma_t": 0.6, "albedo": rgb([0.7, 0.8, 0.9]),
                                                           "phase": {"type": "hg", "g": -0.4}}},
    })
    images = [mi.render(scene, seed=seed, spp=8192).numpy().mean(axis=(0, 1)) for seed in (7, 41, 57, 81)]
    return np.mean(images, axis=0).tolist()


def water_scattering_fog(mi):
    import numpy as np

    transform = mi.ScalarTransform4f
    width, height = 1024, 513
    phi = (np.arange(width) + 0.5) * (2 * math.pi / width)
    theta = np.arange(height) * (math.pi / (height - 1))
    cos_sun = math.cos(0.25)
    # Uniform radiance toward -x. pi is Nova's cone-integrated light input.
    disk = -np.sin(theta[:, None]) * np.sin(phi[None, :]) >= cos_sun
    radiance = (disk / (2 * (1 - cos_sun))).astype(np.float32)
    bitmap = mi.Bitmap(np.repeat(radiance[:, :, None], 3, axis=2))

    def sensor(origin, target):
        return {"type": "orthographic", "to_world": transform.look_at(origin=origin, target=target, up=[0, 1, 0])
                @ transform.scale([0.02, 0.02, 1]),
                "film": {"type": "hdrfilm", "width": 16, "height": 16, "pixel_format": "rgb", "rfilter": {"type": "box"}},
                "sampler": {"type": "independent"}}

    scene = {
        "type": "scene", "integrator": {"type": "volpathmis", "max_depth": 14},
        "sensor": sensor([0.8, 0, 2], [0.8, 0, 0]), "sun": {"type": "envmap", "bitmap": bitmap},
        "fog": {"type": "cube", "to_world": transform.translate([0.8, 0, 0]) @ transform.scale([0.2, 0.2, 0.2]),
                "bsdf": {"type": "null"}, "interior": {"type": "homogeneous", "sigma_t": 0.5, "albedo": 0.5}},
        "back": {"type": "rectangle", "to_world": transform.translate([0.8, 0, -1.1]) @ transform.scale([0.4, 0.5, 1]),
                 "bsdf": {"type": "diffuse", "reflectance": 0.0}},
    }
    body = {"type": "cube", "to_world": transform.translate([-0.2, 0, 0]) @ transform.scale([0.2, 2, 2])}
    water = {**body, "bsdf": {"type": "roughdielectric", "distribution": "ggx", "alpha": 0.045 ** 2, "int_ior": 1.333, "ext_ior": 1.0},
             "interior": absorption_medium([0.7, 0.85, 0.95])}
    receiver = {"type": "rectangle", "to_world": transform.translate([1.5, 0, 0]) @ transform.rotate([0, 1, 0], -90)
                @ transform.scale([0.45, 0.45, 1]), "bsdf": {"type": "diffuse", "reflectance": 1.0}}
    configurations = {
        "air": scene,
        "water": {**scene, "slab": water},
        "blocked": {**scene, "slab": {**body, "bsdf": {"type": "diffuse", "reflectance": 0.0}}},
        "mixed": {**scene, "slab": water, "receiver": receiver, "sensor": sensor([0.3, 0, 0], [1.5, 0, 0])},
    }
    results = {}
    for name, configuration in configurations.items():
        target = mi.load_dict(configuration)
        images = [mi.render(target, seed=seed, spp=16384).numpy() for seed in (7, 41, 57, 81)]
        if not np.isfinite(images).all():
            raise ValueError(f"Mitsuba water and scattering fog {name} rendered non-finite radiance")
        results[name] = np.mean(images, axis=(0, 1, 2), dtype=np.float64).tolist()
    return results


def fog_sky(mi, sealed):
    transform = mi.ScalarTransform4f
    shapes = {
        "sky": {"type": "constant", "radiance": 1.0},
        "fog": {"type": "cube", "to_world": transform.translate([0, 0, -0.8]) @ transform.scale([0.25, 0.25, 0.2]),
                "bsdf": {"type": "null"}, "interior": {"type": "homogeneous", "sigma_t": 0.3, "albedo": 1.0}},
    }
    if sealed:
        shapes["room"] = {"type": "cube", "to_world": transform.scale([2, 2, 2]),
                          "bsdf": {"type": "diffuse", "reflectance": 0.0}}
    return render(mi, origin=[0, 0, 0.5], fov=2, depth=12, spp=8192, shapes=shapes)


def height_fog(mi, case):
    import numpy as np

    transform = mi.ScalarTransform4f
    low, high, layers = -2.0, 38.0, 2048
    heights = low + (np.arange(layers) + 0.5) * (high - low) / layers
    density = (0.2 * np.exp(-0.5 * np.maximum(heights, 0))).astype(np.float32)
    # A gridded, finite heterogeneous medium and Mitsuba's tracker are independent of Nova's analytic ray inversion.
    # Omitted optical depth above +38 m is < 3e-9 on the near-vertical test rays.
    grid = mi.VolumeGrid(np.tile(density[None, :, None, None], (2, 1, 2, 1)))
    lit_surface = case == "surface"
    shapes = {
        "height_medium": {"type": "heterogeneous", "albedo": 0.0 if lit_surface else rgb([0.6, 0.8, 1.0]),
                          "sigma_t": {"type": "gridvolume", "grid": grid,
                                      "to_world": transform.translate([-4, low, -4]) @ transform.scale([8, high - low, 8])}},
        "box": {"type": "cube", "to_world": transform.translate([0, (high + low) / 2, 0]) @ transform.scale([4, (high - low) / 2, 4]),
                "bsdf": {"type": "null"}, "interior": {"type": "ref", "id": "height_medium"}},
        "sun": {"type": "directional", "direction": [0, -1, 0], "irradiance": math.pi if lit_surface else 4.0},
        "ground": {"type": "rectangle", "to_world": transform.translate([0, -1, 0]) @ transform.rotate([1, 0, 0], -90) @ transform.scale([5, 5, 1]),
                   "bsdf": {"type": "diffuse", "reflectance": 1.0 if lit_surface else 0.0}},
    }
    return render(mi, origin=[0, 3, 0], target=[0, 4 if case == "up" else 0, 0], up=[0, 0, 1], fov=2, depth=2, spp=8192,
                  shapes=shapes, medium_id="height_medium")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subset = parser.add_mutually_exclusive_group()
    subset.add_argument("--water-caustic-only", action="store_true", help="run only the closed water caustic comparisons")
    subset.add_argument("--penumbra-only", choices=("cuda_ad_rgb", "llvm_ad_rgb"), metavar="VARIANT",
                        help="run only the 64-row finite-sun penumbra comparison using the selected vectorized Mitsuba backend")
    args = parser.parse_args()
    try:
        import mitsuba as mi
        mi.set_variant(args.penumbra_only or "scalar_rgb")
        filter_text = PENUMBRA_TEST if args.penumbra_only else WATER_CAUSTIC_TEST if args.water_caustic_only else "reference "
        result = subprocess.run([sys.executable, str(ROOT / "tools" / "nova.py"), "test", str(PROJECT), "--filter", filter_text],
                                cwd=ROOT, check=False, capture_output=True, encoding="utf-8", errors="replace")
        if result.returncode:
            print(result.stdout, file=sys.stderr)
            raise RuntimeError("Nova transport fixtures failed")
        measurements = {}
        log = PROJECT / ".nova" / "logs" / "latest.jsonl"
        for line in log.read_text(encoding="utf-8").splitlines():
            msg = json.loads(line).get("msg", "")
            if msg.startswith('{"name":'):
                row = json.loads(msg)
                measurements[row["name"]] = row
        if args.penumbra_only:
            profile = water_penumbra(mi, measurements["finite sun water caustic profile"])
            passed = all(row["max_channel_error"] <= LIMIT for row in profile["comparisons"])
            print(json.dumps({"result": "ok" if passed else "failed", "mitsuba": mi.__version__, "variant": mi.variant(),
                              "max_error": LIMIT, **profile}))
            return 0 if passed else 2
        comparisons, water_trials = [], {}
        for angle in (0, 45):
            rows, trials = water_caustic(mi, measurements, angle)
            comparisons.extend(rows)
            water_trials[angle] = trials
        if not args.water_caustic_only:
            water_fog = water_scattering_fog(mi)
            hdr_scatter = hdr_fog_scatter(mi)
            hdr_backlit = hdr_leaf(mi, True)
            open_sky, sealed_sky = fog_sky(mi, False), fog_sky(mi, True)
        for name, independent in [] if args.water_caustic_only else [
            ("unit sky, fine", leaf(mi)),
            ("backlit HDR leaf, terminal surface", hdr_backlit),
            ("backlit HDR leaf, MIS", hdr_backlit),
            ("frontlit HDR leaf, MIS", hdr_leaf(mi, False)),
            ("water slab 0.15 m", water(mi, 0.15, False)),
            ("water slab 0.8 m", water(mi, 0.8, False)),
            ("water slab submerged camera", water(mi, 0.8, True)),
            ("sunlit scattering box, no water", water_fog["air"]),
            ("scattering box behind water, camera only", water_fog["water"]),
            ("scattering box behind water, surface photons and camera", water_fog["water"]),
            ("scattering box with opaque water surrogate", water_fog["blocked"]),
            ("mixed camera and photon paths behind water and scattering fog", water_fog["mixed"]),
            ("fog camera extinction", fog(mi, "emitter")),
            ("fog forward scatter", fog(mi, "forward")),
            ("fog isotropic scatter", fog(mi, "isotropic")),
            ("fog overlapping colored scattering", fog(mi, "mixed")),
            ("fog unit sky multiple scattering", open_sky),
            ("fog sealed room multiple scattering", sealed_sky),
            ("narrow HDR terminal fog scatter", hdr_scatter),
            ("narrow HDR terminal fog scatter scaled", [channel * 0.25 for channel in hdr_scatter]),
            ("fog unit HDR multiple scattering", open_sky),
            ("fog sealed room HDR multiple scattering", sealed_sky),
            ("height fog crossing camera and sun", height_fog(mi, "surface")),
            ("height fog descending single scatter", height_fog(mi, "down")),
            ("height fog sky single scatter", height_fog(mi, "up")),
        ]:
            nova = measurements[name]
            error = max(abs(a - b) for a, b in zip(nova["mean"], independent))
            comparisons.append({"fixture": name, "nova": nova["mean"], "mitsuba": independent, "max_channel_error": error})
    except (ImportError, KeyError, OSError, RuntimeError, TypeError, ValueError) as exc:
        print(json.dumps({"result": "error", "message": str(exc)}))
        return 1
    passed = all(row["max_channel_error"] <= LIMIT for row in comparisons)
    print(json.dumps({"result": "ok" if passed else "failed", "mitsuba": mi.__version__, "max_error": LIMIT,
                      "comparisons": comparisons, "water_caustic_trials": water_trials}))
    return 0 if passed else 2


if __name__ == "__main__":
    sys.exit(main())
