"""Real GPU material channel sampling and four-mode material-equivalence regression."""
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
SOURCES = (
    "VERSION", "engine/gpu/src/gpu.cpp", "engine/gpu/include/nova/gpu/gpu.h", "engine/script/generated/bindings.cpp",
    "lib/nova/render/gpuscene.ts", "lib/nova/render/renderer.ts", "lib/nova/render/reference.ts", "lib/nova/render/ddgi.ts",
    "lib/nova/render/caustics.ts", "lib/nova/render/material-defines.ts", "lib/shaders/nova/common.slang",
    "lib/shaders/nova/surface.slang", "lib/shaders/nova/forward.slang", "lib/shaders/nova/rtscene.slang",
    "tests/projects/p7-render/tests/material-semantics.test.ts", "tests/projects/p7-render/shaders/material-semantics-probe.slang",
    "tools/verify_material_semantics.py",
)
# Independent G * 0.6 and B * 0.8 products at the selected texels. Missing multipliers are one.
PROBES = [("none", .6, .8), ("rough-only", .15, .8), ("metal-only", .6, .6), ("separate", .15, .6),
          ("shared", .15, .6), ("independent-uv", .12, .44), ("rotated-metal", .06, .28), ("clamp-metal", .12, .12)]
PAIRS = [(mode, forward, kind) for mode in ("raster", "hybrid", "pt", "reference")
         for forward in ([False, True] if mode == "raster" else [False])
         for kind in ("normal-xy", "separate", "rough-only", "metal-only")]


def valid_samples(values, count):
    return (isinstance(values, list) and len(values) == count and
            all(type(x) in (float, int) and math.isfinite(x) for x in values))


def evaluate(probes, images):
    for capture, count in ((probes, len(PROBES)), (images, len(PAIRS))):
        if (not isinstance(capture, dict) or capture.get("schema") != 1 or not isinstance(capture.get("cases"), list)
                or len(capture["cases"]) != count or not all(isinstance(row, dict) for row in capture["cases"])):
            raise ValueError("invalid or incomplete capture")
    if (images.get("width"), images.get("height")) != (16, 16):
        raise ValueError("unexpected image dimensions")
    results = []
    for row, (name, rough, metal) in zip(probes["cases"], PROBES):
        values = row.get("values")
        if row.get("name") != name or not valid_samples(values, 4):
            raise ValueError("invalid probe")
        expected = [rough, metal, 2, -3]
        worst = max(abs(x-y) for x, y in zip(values, expected))
        results.append(dict(name=name, expected=expected, worst=worst, absolute_limit=2e-6, within_limit=worst <= 2e-6))
    for row, (mode, forward, kind) in zip(images["cases"], PAIRS):
        name = f"{mode}/{'forward' if forward else 'opaque'}/{kind}"
        if (row.get("name") != name or row.get("mode") != mode or row.get("forward") is not forward or row.get("kind") != kind):
            raise ValueError("unexpected image condition or order")
        actual, canonical = row.get("actual"), row.get("canonical")
        if not valid_samples(actual, 768) or not valid_samples(canonical, 768):
            raise ValueError("invalid half-float image")
        worst = max(abs(x-y) / max(1, abs(y)) for x, y in zip(actual, canonical))
        signal = max(canonical)
        results.append(dict(name=name, worst_normalized_error=worst, normalized_limit=2e-3, signal=signal,
                            within_limit=worst <= 2e-3 and signal >= 1e-4))
    return results


def source_hashes():
    return {name: file_digest(REPO / name) for name in SOURCES}


def verify(output):
    output = output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    result = dict(version=source_version(), scope="developer GPU channel and material equivalence regression", independent_evaluation=False)
    try:
        binary = json.loads(subprocess.check_output([str(exe_path()), "version"], timeout=15))
        if binary.get("version") != source_version():
            raise ValueError("source and binary versions differ")
        result.update(binary_sha256=file_digest(exe_path()), source_sha256=source_hashes(), library=inventory(REPO / "lib"))
        paths = {name: PROJECT / f".nova/material-semantics-{name}.json" for name in ("images", "probes")}
        for path in paths.values():
            if path.is_symlink() or not path.resolve().is_relative_to(PROJECT.resolve()):
                raise ValueError("capture path escaped the test project")
            if path.exists():
                path.unlink()
        result["tests"] = run_ts_tests(PROJECT, text_filter="material semantics >", timeout=900)
        for name, path in paths.items():
            if path.is_symlink() or not path.resolve().is_relative_to(PROJECT.resolve()):
                raise ValueError("unexpected capture path")
            shutil.copyfile(path, output / f"{name}.json")
        result["capture_sha256"] = {name: file_digest(output / name) for name in ["probes.json", "images.json"]}
        result["cases"] = evaluate(json.loads((output / "probes.json").read_bytes()), json.loads((output / "images.json").read_bytes()))
        result["result"] = "passed" if all(row["within_limit"] for row in result["cases"]) else "failed"
        log = PROJECT / ".nova/run.stderr.txt"
        if log.is_file():
            shutil.copyfile(log, output / "engine.log")
        if (result["tests"].get("failed") or result["tests"].get("passed") != 2 or result["tests"].get("skipped") or "error" in result["tests"] or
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
        print(json.dumps(dict(result="error", message=str(exc))))
        return 1
    print(json.dumps(dict(result=result["result"], cases=len(result.get("cases", [])), error=result.get("error"),
                          report=str(args.output / "verification.json"), independent_evaluation=False)))
    return 0 if result["result"] == "passed" else 2


if __name__ == "__main__":
    sys.exit(main())
