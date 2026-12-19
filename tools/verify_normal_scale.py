"""Real-engine reference normal-map scale regression with analytic Lambert radiance."""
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
CASES = [(0, 0), (1, 1), (1, 0), (0, 1), (1, 2), (-1, -2), (2, 1), (3, 0.25)]
SOURCES = ("VERSION", "lib/nova/render/reference.ts", "lib/nova/render/gpuscene.ts",
           "lib/nova/render/material-support.ts", "lib/shaders/nova/common.slang", "lib/shaders/nova/rtscene.slang",
           "lib/shaders/nova/surface.slang", "lib/shaders/nova/forward.slang", "tools/verify_normal_scale.py",
           "tests/projects/p7-render/tests/reference-normal-scale.test.ts")


def evaluate(value, *, require_xy=True):
    if not isinstance(value, dict) or value.get("schema") != 1 or value.get("texel") != [0.75, 0.75, 1]:
        raise ValueError("invalid normal-map fixture")
    rows = value.get("cases")
    if not isinstance(rows, list) or len(rows) != len(CASES):
        raise ValueError("missing normal-map scale cases")
    result = []
    for row, scale in zip(rows, CASES):
        if row.get("scale") != list(scale) or (row.get("width"), row.get("height"), row.get("samples")) != (16, 16, 16):
            raise ValueError("unexpected scale or capture settings")
        if row.get("maxBounces") != 0 or row.get("maxRadiance") != 0:
            raise ValueError("unexpected transport settings")
        pixels = row.get("pixels")
        if not isinstance(pixels, list) or len(pixels) != 768 or any(type(x) not in (int, float) or not math.isfinite(x) for x in pixels):
            raise ValueError("invalid float32 image")
        expected = 1 / math.sqrt(1 + 0.25 * sum(x*x for x in scale))
        worst = max(abs(x - expected) for x in pixels)
        numerical = worst <= 2e-5
        metadata = row.get("normalMapping") == "independent-xy"
        result.append(dict(scale=list(scale), expected=expected, absolute_limit=2e-5, worst=worst,
                           numerical_within_limit=numerical, metadata_valid=metadata,
                           within_limit=numerical and (metadata or not require_xy)))
    return result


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
        raw = PROJECT / ".nova/normal-scale-captures.json"
        if raw.exists():
            if raw.is_symlink() or not raw.resolve().is_relative_to(PROJECT.resolve()):
                raise ValueError("capture path escaped the test project")
            raw.unlink()
        result["tests"] = run_ts_tests(PROJECT, text_filter="reference normal scale >", timeout=900)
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
