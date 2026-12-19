"""Real-engine reference visibility regression with analytic point and constant-environment lighting."""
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

PROJECT = REPO / "tests/projects/p7-render"
CASES = [("point no AO", None, False, False, 0, 16), ("point black AO", 0, False, False, 0, 16),
         ("point fractional AO", 64, False, False, 0, 16), ("point white AO", 255, False, False, 0, 16),
         ("blocked black AO", 0, False, True, 0, 16), ("blocked white AO", 255, False, True, 0, 16),
         ("environment black AO", 0, True, False, 0, 16384), ("environment white AO", 255, True, False, 0, 16384),
         ("environment continued black AO", 0, True, False, 1, 16384)]
SOURCES = ("VERSION", "lib/nova/render/reference.ts", "lib/nova/scene/material.ts", "lib/shaders/nova/ptcore.slang",
           "lib/shaders/nova/rtscene.slang", "lib/shaders/nova/refenv.slang", "tools/verify_geometric_occlusion.py",
           "tests/projects/p7-render/tests/reference-occlusion.test.ts")


def evaluate(value, *, require_geometry=True):
    if not isinstance(value, dict):
        raise ValueError("capture must be an object")
    if ({key: value.get(key) for key in ("version", "fovDegrees", "lightDistanceMetres", "intensityCandela", "reflectance", "environmentRadiance")} !=
            dict(version=1, fovDegrees=0.001, lightDistanceMetres=2, intensityCandela=4 * math.pi, reflectance=1, environmentRadiance=1)):
        raise ValueError("physical fixture or light energy changed")
    rows = value.get("cases")
    if (not isinstance(rows, list) or len(rows) != len(CASES) or any(not isinstance(row, dict) or not isinstance(row.get("name"), str) for row in rows)
            or {row["name"] for row in rows} != {row[0] for row in CASES}):
        raise ValueError("visibility image coverage is missing or duplicated")
    observed = {row["name"]: row for row in rows}
    checked = []
    for index, (name, ao, environment, blocked, bounces, samples) in enumerate(CASES):
        row = observed[name]
        settings = dict(width=16, height=16, samples=samples, sampleOffset=index * 16384, maxBounces=bounces, maxRadiance=0)
        if (any(type(row.get(key)) is not int or row[key] != wanted for key, wanted in settings.items()) or
                row.get("aoTexel") != ao or row.get("environment") is not environment or row.get("blocked") is not blocked):
            raise ValueError("material, visibility or sample settings changed: " + name)
        if require_geometry and row.get("visibility") != "geometry":
            raise ValueError("applied geometric visibility metadata missing")
        pixels = row.get("pixels")
        if (not isinstance(pixels, list) or len(pixels) != 16 * 16 * 3 or
                any(type(v) not in (int, float) or not math.isfinite(v) or v < 0 for v in pixels)):
            raise ValueError("expected a full finite nonnegative scene-linear RGB image")
        expected = 0 if blocked else 1
        # With a constant 4x2 environment, solid-angle sampling is uniform. The zero-bounce
        # Lambert NEE estimate lies in [0,4], with variance bounded by 4. For the one-bounce MIS
        # case its light term is <=0.5 and continuation term <=1, so the same bound is conservative.
        limit = 6 * math.sqrt(4 / samples) + 0.001 if environment else 2e-5
        worst = max(abs(value - expected) for value in pixels)
        checked.append(dict(name=name, expected=expected, samples=samples, limit=limit, max_error=worst,
                            mean=sum(pixels) / len(pixels), within_limit=worst <= limit))
    return checked


def source_hashes():
    return {name: file_digest(REPO / name) for name in SOURCES}


def verify(output):
    output = output.resolve(); output.mkdir(parents=True, exist_ok=False)
    result = dict(version=source_version(), scope="developer analytic reference visibility and energy regression", independent_evaluation=False)
    try:
        binary = json.loads(subprocess.check_output([str(exe_path()), "version"], timeout=15))
        if binary.get("version") != source_version():
            raise ValueError("source and binary versions differ")
        result.update(binary_sha256=file_digest(exe_path()), source_sha256=source_hashes(), library=inventory(REPO / "lib"))
        raw = PROJECT / ".nova/geometric-occlusion-captures.json"
        if raw.exists():
            if raw.is_symlink() or not raw.resolve().is_relative_to(PROJECT.resolve()):
                raise ValueError("capture path escaped the test project")
            raw.unlink()
        result["tests"] = run_ts_tests(PROJECT, text_filter="reference geometric occlusion >", timeout=900)
        shutil.copyfile(raw, output / "captures.json")
        result["capture_sha256"] = file_digest(output / "captures.json")
        result["cases"] = evaluate(json.loads((output / "captures.json").read_bytes()))
        result["result"] = "passed" if all(row["within_limit"] for row in result["cases"]) else "failed"
        log = PROJECT / ".nova/run.stderr.txt"
        if log.is_file():
            shutil.copyfile(log, output / "engine.log")
        if (result["tests"].get("failed") or result["tests"].get("passed", 0) < 1 or "error" in result["tests"] or
                result["source_sha256"] != source_hashes() or result["binary_sha256"] != file_digest(exe_path()) or
                result["library"] != inventory(REPO / "lib")):
            raise ValueError("test coverage failed or implementation changed during capture")
    except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError) as exc:
        result.update(result="failed", error=str(exc))
    (output / "verification.json").write_bytes((json.dumps(result, indent=2, allow_nan=False) + "\n").encode("utf8"))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path, help="new local evidence directory")
    args = parser.parse_args()
    try:
        result = verify(args.output)
    except OSError as exc:
        print(json.dumps(dict(result="error", message=str(exc)))); return 1
    print(json.dumps(dict(result=result["result"], cases=len(result.get("cases", [])), error=result.get("error"),
                          report=str(args.output / "verification.json"), independent_evaluation=False)))
    return 0 if result["result"] == "passed" else 2


if __name__ == "__main__":
    sys.exit(main())
