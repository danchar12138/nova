"""Regenerate V1 photo statistics from files downloaded outside the worktree.

python -m tools.nova_tools.look_calibrate <directory> --out <statistics.json>
Each <id>.image must be the exact asset recorded in v1-photo-sources.json.
"""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np

from .common import REPO
from .look_image import calibration_values, features, read_image

SOURCES = REPO / "docs" / "look" / "metrics" / "v1-photo-sources.json"


def calibrate(directory):
    manifest = json.loads(SOURCES.read_text(encoding="utf-8"))
    measurements = []
    for src in manifest["sources"]:
        path = directory / f"{src['id']}.image"
        v = calibration_values(features(read_image(path)))
        measurements.append({"id": src["id"], "split": src["split"], "sha256": hashlib.sha256(path.read_bytes()).hexdigest(), "metrics": v})
    train = [s["metrics"] for s in measurements if s["split"] == "calibration"]
    limits = {}
    for k in train[0]:
        lo, hi = np.quantile([s[k] for s in train], [.05, .95])
        limits[k] = [float(lo) if k.startswith("detail_") or k == "spectrum_slope" else None,
                     None if k.startswith("detail_") else float(hi)]
    return {"version": 1, "cohort": manifest["cohort"], "limits": limits,
            "method": "5th/95th sample quantiles (linear); lower-only for detail, two-sided for amplitude slope, upper-only otherwise",
            "samples": measurements}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    opts = parser.parse_args()
    opts.out.write_text(json.dumps(calibrate(opts.directory), indent=2, allow_nan=False) + "\n", encoding="utf-8", newline="\n")
