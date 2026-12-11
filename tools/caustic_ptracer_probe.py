"""Independent Mitsuba probe for the Q-Mirror flat-mirror caustic fixture."""
import json
import math

import mitsuba as mi
import numpy as np


def render(with_mirror: bool, spp: int) -> np.ndarray:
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
    return mi.render(mi.load_dict(scene), seed=7, spp=spp).numpy()


def main() -> None:
    mi.set_variant("scalar_rgb")
    spp = 16384
    with_mirror = render(True, spp)
    without_mirror = render(False, spp)
    delta = with_mirror - without_mirror
    camera = mi.ScalarTransform4f.look_at(origin=[2.5, 5.5, 5], target=[0.5, 0, 0], up=[0, 1, 0])
    point = camera.inverse() @ mi.ScalarPoint3f(-0.75, 0.001, -0.25)
    tan_half = math.tan(math.radians(60) / 2)
    px = int((float(point.x) / -float(point.z) / (tan_half * 256 / 144) + 1) * 128)
    py = int((1 - float(point.y) / -float(point.z) / tan_half) * 72)
    rois = []
    for half_width, half_height in ((20, 15), (40, 30), (60, 45)):
        bounds = (max(0, py - half_height), min(144, py + half_height + 1),
                  max(0, px - half_width), min(256, px + half_width + 1))
        y0, y1, x0, x1 = bounds
        roi = delta[y0:y1, x0:x1]
        control_roi = without_mirror[y0:y1, x0:x1]
        mirror_roi = with_mirror[y0:y1, x0:x1]
        rois.append({
            "size_px": [int(roi.shape[1]), int(roi.shape[0])],
            "control_direct_rgb": np.mean(control_roi, axis=(0, 1)).tolist(),
            "mirror_minus_control_rgb": np.mean(roi, axis=(0, 1)).tolist(),
            "normalized_delta_over_control": float(np.mean(roi) / np.mean(control_roi)),
        })
    print(json.dumps({
        "renderer": "Mitsuba 3.9.0 scalar_rgb ptracer", "spp": spp,
        "projected_patch_center_px": [px, py], "roi_stats": rois,
        "whole_image_mean_delta_rgb": np.mean(delta, axis=(0, 1)).tolist(),
    }, separators=(",", ":")))


if __name__ == "__main__":
    main()
