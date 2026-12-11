"""Mitsuba oracle and optional Nova HDR comparison for the Q-Mirror flat-mirror fixture.

See ADR 0059 for the four Nova capture commands and comparison procedure.
"""
import argparse
import hashlib
import json
import math
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
from nova_tools.tonemap_suite import read_exr  # noqa: E402


def receiver_mask(height: int, width: int) -> np.ndarray:
    origin = np.array([2.5, 5.5, 5.0])
    forward = np.array([0.5, 0.0, 0.0]) - origin
    forward /= np.linalg.norm(forward)
    right = np.cross(forward, [0, 1, 0])
    right /= np.linalg.norm(right)
    up = np.cross(right, forward)
    yy, xx = np.mgrid[0:height, 0:width]
    tan_half = math.tan(math.radians(60) / 2)
    aspect = width / height
    ray = (forward
           + ((2 * (xx + 0.5) / width - 1) * aspect * tan_half)[..., None] * right
           + ((1 - 2 * (yy + 0.5) / height) * tan_half)[..., None] * up)
    ray /= np.linalg.norm(ray, axis=2, keepdims=True)
    distance = -origin[1] / ray[..., 1]
    hit = origin + distance[..., None] * ray
    return ((distance > 0) & (hit[..., 0] > -1.5) & (hit[..., 0] < 0)
            & (hit[..., 2] > -3) & (hit[..., 2] < 3))


def nova_measurement(captures: Path, mask: np.ndarray, frame: str | None) -> dict:
    names = ("mirror-sun", "mirror-sun0", "no-mirror-sun", "no-mirror-sun0")
    files = {}
    for name in names:
        candidates = sorted((captures / name / "shots").glob("*.exr"))
        if not candidates:
            raise FileNotFoundError(f"expected Nova EXR captures in {captures / name / 'shots'}")
        files[name] = {path.stem: path for path in candidates}
    common_frames = set.intersection(*(set(paths) for paths in files.values()))
    if frame is None:
        if len(common_frames) != 1:
            choices = ", ".join(sorted(common_frames)) or "none"
            raise ValueError(f"expected one common Nova frame, found {choices}; select one with --frame")
        frame = next(iter(common_frames))
    elif frame not in common_frames:
        raise ValueError(f"frame {frame!r} is not common to all Nova captures; available: {', '.join(sorted(common_frames)) or 'none'}")

    inputs, images = {}, {}
    for name in names:
        path = files[name][frame]
        image = read_exr(path)
        if image.shape != (*mask.shape, 3) or not np.isfinite(image).all():
            raise ValueError(f"{path}: expected finite RGB pixels with shape {(*mask.shape, 3)}")
        images[name] = image[mask].astype(np.float64)
        inputs[name] = {
            "path": path.as_posix(),
            "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
            "receiver_mean_rgb": images[name].mean(axis=0).tolist(),
        }
    direct_mean = (images["no-mirror-sun"] - images["no-mirror-sun0"]).mean(axis=0)
    caustic_mean = (images["mirror-sun"] - images["mirror-sun0"]).mean(axis=0) - direct_mean
    if np.any(direct_mean <= 0):
        raise ValueError("expected positive direct sunlight in all three receiver channels")
    ratio = float(caustic_mean.mean() / direct_mean.mean())
    return {
        "renderer": "Nova reference HDR EXR",
        "frame": frame,
        "inputs": inputs,
        "direct_mean_rgb": direct_mean.tolist(),
        "caustic_increment_mean_rgb": caustic_mean.tolist(),
        "ratio_rgb": (caustic_mean / direct_mean).tolist(),
        "ratio_scalar": ratio,
        "absolute_error": abs(ratio - 0.888),
    }


def render(mi, with_mirror: bool, spp: int, seed: int) -> np.ndarray:
    transform = mi.ScalarTransform4f
    camera = {
        "type": "perspective",
        "to_world": transform.look_at(origin=[2.5, 5.5, 5], target=[0.5, 0, 0], up=[0, 1, 0]),
        "fov": 60,
        "fov_axis": "y",
        "film": {"type": "hdrfilm", "width": 256, "height": 144, "pixel_format": "rgb", "rfilter": {"type": "box"}},
        "sampler": {"type": "independent", "sample_count": spp},
    }
    scene = {
        "type": "scene", "integrator": {"type": "ptracer", "max_depth": 4, "samples_per_pass": 64},
        "sensor": camera,
        "sun": {"type": "directional", "direction": [-0.507, -0.609, -0.101], "irradiance": 2.0},
        "ground": {
            "type": "rectangle",
            "to_world": transform.translate([0, -0.01, 0]) @ transform.rotate([1, 0, 0], -90) @ transform.scale([30, 30, 1]),
            "bsdf": {"type": "diffuse", "reflectance": {"type": "rgb", "value": [0.604, 0.604, 0.604]}},
        },
    }
    if with_mirror:
        scene["mirror"] = {
            "type": "rectangle",
            "to_world": transform.translate([-2, 1.5, 0]) @ transform.rotate([0, 1, 0], 90) @ transform.scale([5, 1.5, 1]),
            "bsdf": {"type": "conductor", "material": "none", "specular_reflectance": {"type": "rgb", "value": [0.888, 0.888, 0.888]}},
        }
    return mi.render(mi.load_dict(scene), seed=seed, spp=spp).numpy()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--nova-captures", type=Path, help="directory containing the four Nova HDR capture folders")
    parser.add_argument("--frame", help="common Nova EXR frame stem, for example f0060")
    parser.add_argument("--nova-only", action="store_true", help="measure Nova captures without loading Mitsuba")
    args = parser.parse_args()
    if (args.nova_only or args.frame) and not args.nova_captures:
        parser.error("--nova-only and --frame require --nova-captures")
    height, width = 144, 256
    mask = receiver_mask(height, width)

    result = {"receiver_region_world": {"x": [-1.5, 0], "z": [-3, 3], "y": 0},
              "receiver_pixel_count": int(mask.sum()), "expected_ratio": 0.888}
    if args.nova_captures:
        result["nova"] = nova_measurement(args.nova_captures, mask, args.frame)
    if not args.nova_only:
        import mitsuba as mi
        mi.set_variant("scalar_rgb")
        spp = 16384
        trials = []
        for seed in (7, 19, 31, 43):
            with_mirror = render(mi, True, spp, seed)
            without_mirror = render(mi, False, spp, seed)
            control = without_mirror[mask]
            delta = (with_mirror - without_mirror)[mask]
            trials.append({
                "seed": seed,
                "direct_mean_rgb": np.mean(control, axis=0).tolist(),
                "mirror_increment_mean_rgb": np.mean(delta, axis=0).tolist(),
                "ratio_rgb": (np.mean(delta, axis=0) / np.mean(control, axis=0)).tolist(),
                "ratio_scalar": float(np.mean(delta) / np.mean(control)),
            })
        result["mitsuba"] = {
            "renderer": f"Mitsuba {mi.__version__} scalar_rgb ptracer", "spp": spp,
            "trials": trials,
            "ratio_mean": float(np.mean([trial["ratio_scalar"] for trial in trials])),
            "ratio_sample_std": float(np.std([trial["ratio_scalar"] for trial in trials], ddof=1)),
        }
    print(json.dumps(result, separators=(",", ":")))


if __name__ == "__main__":
    main()
