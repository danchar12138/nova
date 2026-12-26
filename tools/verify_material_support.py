"""Verify public material observations against retained real-engine built-in and project ray captures."""
import argparse
import json
import math
from pathlib import Path
import shutil
import subprocess
import sys

from nova_tools.cmd_test import run_ts_tests
from nova_tools.common import REPO
from nova_tools.engine_run import exe_path
from nova_tools.project_inputs import file_digest, inventory
from nova_tools.version import source_version

PROJECT = REPO / "tests/projects/render"
SOURCES = ("VERSION", "lib/nova/render/material-support.ts", "lib/nova/render/renderer.ts",
           "lib/nova/render/gpuscene.ts", "lib/nova/scene/material.ts", "tools/verify_material_support.py",
           "tests/projects/render/tests/material-support.test.ts", "tests/projects/render/tests/custom-ray.test.ts",
           "tests/projects/render/shaders/probeEmission.slang", "tests/projects/render/shaders/probeDiffuse.slang")


def evaluate(value):
    if not isinstance(value, dict) or value.get("schema") != 1:
        raise ValueError("invalid capture schema")
    cases = value.get("cases")
    if not isinstance(cases, list) or len(cases) != 2:
        raise ValueError("two real captures required")
    for index, row in enumerate(cases):
        if not isinstance(row, dict) or (row.get("width"), row.get("height"), row.get("samples")) != (16, 16, 16):
            raise ValueError("unexpected capture settings")
        pixels = row.get("pixels")
        if not isinstance(pixels, list) or len(pixels) != 768 or any(type(x) not in (int, float) or not math.isfinite(x) or x <= 0 for x in pixels):
            raise ValueError("invalid or unlit pixels")
        report = row.get("report", {})
        if report.get("schema") != 1 or report.get("mode") != "reference" or report.get("scope") != "visible-scene-materials":
            raise ValueError("unexpected report scope")
        materials = report.get("materials")
        if not isinstance(materials, list) or len(materials) != 1:
            raise ValueError("one receiver material required")
        material = materials[0]
        implementation = "custom-ray-surface" if index == 0 else "builtin"
        if material.get("rayHit") != implementation or material.get("primary", {}).get("reference") != implementation:
            raise ValueError("observation does not match reference encoding")
        codes = [row.get("code") for row in material.get("limitations", [])]
        if codes:
            raise ValueError("missing or unexpected limitation")
    expected = [0.25, 0.5, 1.0] * 256
    worst = max(abs(a - b) for left, right in ((cases[0]["pixels"], cases[1]["pixels"]),
                                               (cases[0]["pixels"], expected), (cases[1]["pixels"], expected))
                for a, b in zip(left, right))
    # Recompute the declared comparison. Do not trust the capture's own limit or worst value.
    return dict(result="passed" if worst < 1e-6 else "failed", images=2, worst=worst, absolute_limit=1e-6)


def evaluate_rays(primary, mirror, playable):
    # Independent of the expected fields and reported differences in the TS captures.
    expected = [("split", [2, 4, 8], 0.5), ("stable", [2, 4, 8], 0.5), ("edit", [8, 1, 2], 0.25),
                ("shared program distinct data", [1, 3, 5], 1), ("diffuse", [0.125, 0.25, 0.5], 1),
                ("remove program", [0.125, 0.25, 0.5], 1)]
    if not all(isinstance(rows, list) for rows in (primary, mirror, playable)) or (len(primary), len(mirror), len(playable)) != (6, 2, 3):
        raise ValueError("incomplete ray capture set")
    differences = {}

    def check(row, name, rgb, left, limit):
        pixels = row["pixels"]
        if not isinstance(pixels, list) or len(pixels) != 768 or not all(type(x) in (int, float) and math.isfinite(x) for x in pixels):
            raise ValueError(f"invalid ray pixels: {name}")
        differences[name] = max(abs(x - rgb[i % 3] * (left if i % 48 < 24 else 1)) for i, x in enumerate(pixels))
        if differences[name] >= limit:
            raise ValueError(f"ray mismatch: {name} ({differences[name]} >= {limit})")

    for row, (name, rgb, left) in zip(primary, expected):
        if row["name"] != name or row["samples"] != (8 if name == "stable" else 4):
            raise ValueError("invalid project program or accumulation history")
        check(row, name, rgb, left, 2e-5)
    for depth, row in enumerate(mirror):
        if row["depth"] != depth:
            raise ValueError("invalid bounce count")
        check(row, f"mirror-{depth}", [depth, 2 * depth, 4 * depth], 1, 0.01 if depth else 1e-6)
    for mode, row in zip(("raster", "hybrid", "pt"), playable):
        values = row["channels"]
        if row["mode"] != mode or not isinstance(values, list) or len(values) != 3 or any(type(x) is not int for x in values):
            raise ValueError("invalid playable mirror capture")
        r, g, b = values
        if not (r > 0x3800 and b < 0x4900 and abs(g - r - 1024) < 32 and abs(b - g - 1024) < 32):
            raise ValueError(f"unexpected mirror spectrum: {mode}")
    return dict(reference_max_error=differences, playable_center_rgb16_bits=playable)


def verify(output):
    output.mkdir(parents=True, exist_ok=False)
    sources = {path: file_digest(REPO / path) for path in SOURCES}
    library = inventory(REPO / "lib")
    binary_hash = file_digest(exe_path())
    result = dict(result="failed", independent_evaluation=False, source_sha256=sources,
                  library=library, binary_sha256=binary_hash, version=source_version())
    try:
        binary = json.loads(subprocess.check_output([str(exe_path()), "version"], timeout=15))
        if binary.get("version") != source_version():
            raise ValueError("source and binary versions differ")
        files = ["material-support-captures.json", "custom-ray-primary.json", "custom-ray-mirror.json", "custom-ray-playable.json"]
        for name in files:
            raw = PROJECT / ".nova" / name
            if raw.is_symlink() or not raw.resolve().is_relative_to(PROJECT.resolve()):
                raise ValueError("capture escaped project")
            raw.unlink(missing_ok=True)
        result["tests"] = run_ts_tests(PROJECT, text_filter="material support >", timeout=900)
        result["ray_tests"] = run_ts_tests(PROJECT, text_filter="custom ray >", timeout=900)
        result["capture_sha256"] = {}
        for name in files:
            target = output / ("captures.json" if name == files[0] else name)
            shutil.copyfile(PROJECT / ".nova" / name, target)
            result["capture_sha256"][target.name] = file_digest(target)
        rays = result["ray_tests"]
        if rays.get("failed") or rays.get("passed") != 4 or rays.get("skipped") or "error" in rays:
            raise ValueError("project ray tests failed")
        result["ray_comparison"] = evaluate_rays(*(json.loads((output / name).read_bytes()) for name in files[1:]))
        result["comparison"] = evaluate(json.loads((output / "captures.json").read_bytes()))
        tests = result["tests"]
        if tests.get("failed") or tests.get("passed", 0) < 10 or tests.get("skipped") or "error" in tests:
            raise ValueError("material observation tests failed")
        if sources != {path: file_digest(REPO / path) for path in SOURCES} or library != inventory(REPO / "lib") or binary_hash != file_digest(exe_path()):
            raise ValueError("implementation changed during capture")
        result["result"] = result["comparison"]["result"]
    except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError) as exc:
        result.update(result="failed", error=str(exc))
    (output / "verification.json").write_bytes((json.dumps(result, indent=2, allow_nan=False) + "\n").encode("utf8"))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    try:
        result = verify(args.output)
    except OSError as exc:
        print(json.dumps(dict(result="error", message=str(exc)))); return 1
    print(json.dumps(dict(result=result["result"], comparison=result.get("comparison"), rays=result.get("ray_comparison"), error=result.get("error"), independent_evaluation=False)))
    return 0 if result["result"] == "passed" else 2


if __name__ == "__main__":
    sys.exit(main())
