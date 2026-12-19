"""Real-engine analytic test of eye and finite direct-light segments in one closed dielectric."""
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
from verify_volume_absorption import compare, f32

PROJECT = REPO / "tests/projects/p7-render"
CASES = [("air", [1, 1, 1], False, False, False), ("clear dielectric", [1, 1, 1], True, False, False),
         ("gray dielectric", [0.5, 0.5, 0.5], True, False, False), ("colored dielectric", [0.25, 0.5, 0.75], True, False, False),
         ("near black dielectric", [1e-4, 1e-6, 0], True, False, False),
         ("clear dielectric displaces air", [1, 1, 1], True, True, False),
         ("clear standard surface", [1, 1, 1], True, False, True), ("gray standard surface", [0.5, 0.5, 0.5], True, False, True)]
SOURCES = ("VERSION", "lib/shaders/nova/ptcore.slang", "lib/shaders/nova/rtscene.slang", "lib/shaders/nova/pbr.slang",
           "lib/nova/render/reference.ts", "tests/projects/p7-render/tests/reference-medium-direct.test.ts",
           "tools/verify_medium_direct.py", "tools/verify_volume_absorption.py")


def evaluate(value):
    if not isinstance(value, dict):
        raise ValueError("expected a raw capture object")
    rows = value.get("cases")
    if (value.get("version") != 1 or value.get("fovDegrees") != 0.001 or value.get("eyeMetres") != 0.25 or
            value.get("shadowMetres") != 2 or value.get("attenuationDistanceMetres") != 1 or
            value.get("intensityCandela") != 4 * math.pi or value.get("reflectance") != 1 or
            not isinstance(rows, list) or len(rows) != len(CASES) or any(not isinstance(row, dict) for row in rows) or
            {row.get("name") for row in rows} != {row[0] for row in CASES}):
        raise ValueError("changed fixture or missing direct-medium image coverage")
    observed = {row["name"]: row for row in rows}
    result = []
    for index, (name, color, medium, air, standard) in enumerate(CASES):
        row = observed[name]
        if ({key: row.get(key) for key in ("width", "height", "samples", "sampleOffset", "maxBounces", "maxRadiance")} !=
                dict(width=16, height=16, samples=16, sampleOffset=index * 16, maxBounces=0, maxRadiance=0) or
                row.get("color") != list(map(f32, color)) or row.get("medium") is not medium or row.get("air") is not air or
                row.get("standard") is not standard or not isinstance(row.get("pixels"), list) or len(row["pixels"]) != 16 * 16 * 3):
            raise ValueError("fixture material or sampling settings differ: " + name)
        # Lambertian receiver, unit reflectance, I=4*pi cd, distance=2m gives unattenuated radiance one.
        # The eye travels another 0.25m inside the same material, yielding color**2.25.
        expected = [f32(c) ** 2.25 for c in color]
        result.append({"name": name, "expected": expected, **compare(row["pixels"], expected)})
    return result


def source_hashes():
    return {name: file_digest(REPO / name) for name in SOURCES}


def verify(output):
    output = output.resolve(); output.mkdir(parents=True, exist_ok=False)
    result = {"version": source_version(), "scope": "developer analytic direct-light absorption in a closed homogeneous dielectric",
              "independent_evaluation": False, "relative_limit": 2e-5, "absolute_limit": 1e-37}
    try:
        binary = json.loads(subprocess.check_output([str(exe_path()), "version"], timeout=15))
        if binary.get("version") != source_version():
            raise ValueError("source and binary versions differ")
        result.update(binary_sha256=file_digest(exe_path()), source_sha256=source_hashes(), library=inventory(REPO / "lib"))
        raw = PROJECT / ".nova/medium-direct-captures.json"
        if raw.exists():
            if raw.is_symlink() or not raw.resolve().is_relative_to(PROJECT.resolve()):
                raise ValueError("capture path escaped the test project")
            raw.unlink()
        result["tests"] = run_ts_tests(PROJECT, text_filter="reference medium direct >", timeout=900)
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
            raise ValueError("tests failed or implementation changed during capture")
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
        print(json.dumps({"result": "error", "message": str(exc)})); return 1
    print(json.dumps({"result": result["result"], "cases": len(result.get("cases", [])), "error": result.get("error"),
                      "report": str(args.output / "verification.json"), "independent_evaluation": False}))
    return 0 if result["result"] == "passed" else 2


if __name__ == "__main__":
    sys.exit(main())
