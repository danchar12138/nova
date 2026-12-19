"""Verify public material observations against retained real-engine fallback captures."""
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
SOURCES = ("VERSION", "lib/nova/render/material-support.ts", "lib/nova/render/renderer.ts",
           "lib/nova/render/gpuscene.ts", "lib/nova/scene/material.ts", "tools/verify_material_support.py",
           "tests/projects/p7-render/tests/material-support.test.ts")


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
        implementation = "default-material" if index == 0 else "builtin"
        if material.get("rayHit") != implementation or material.get("primary", {}).get("reference") != implementation:
            raise ValueError("observation does not match reference encoding")
        codes = [row.get("code") for row in material.get("limitations", [])]
        if codes != (["custom-shader-ray-fallback"] if index == 0 else []):
            raise ValueError("missing or unexpected limitation")
    worst = max(abs(a - b) for a, b in zip(cases[0]["pixels"], cases[1]["pixels"]))
    # Recompute the declared comparison. Do not trust the capture's own limit or worst value.
    return dict(result="passed" if worst < 1e-6 else "failed", images=2, worst=worst, absolute_limit=1e-6)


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
        raw = PROJECT / ".nova/material-support-captures.json"
        if raw.exists():
            if raw.is_symlink() or not raw.resolve().is_relative_to(PROJECT.resolve()):
                raise ValueError("capture escaped project")
            raw.unlink()
        result["tests"] = run_ts_tests(PROJECT, text_filter="material support >", timeout=900)
        shutil.copyfile(raw, output / "captures.json")
        result["capture_sha256"] = file_digest(output / "captures.json")
        result["comparison"] = evaluate(json.loads((output / "captures.json").read_bytes()))
        tests = result["tests"]
        if tests.get("failed") or tests.get("passed") != 6 or "error" in tests:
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
    print(json.dumps(dict(result=result["result"], comparison=result.get("comparison"), error=result.get("error"), independent_evaluation=False)))
    return 0 if result["result"] == "passed" else 2


if __name__ == "__main__":
    sys.exit(main())
