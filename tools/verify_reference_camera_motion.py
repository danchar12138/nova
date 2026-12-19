"""Analytic camera-shutter coverage and GPU-ray regression using raw float32 reference captures."""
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
FIXTURE = {"widthMetres": 1, "heightMetres": 10, "cameraDistanceMetres": 1, "fovDegrees": 0.01}
ORACLES = {"translation": (0.5, 0, 1, 2), "pan": (0.5, 0, 1, 2),
           "piecewise timing": (0.25, 0, 1, 4), "held endpoint": (0.75, -0.5, 0.5, 3),
           "focused moving lens": (0.5, 0, 1, 2), "moving camera fog absorption": (0.5 * math.exp(-0.2), 0, 1, 2),
           "moving camera enclosing absorption": (0.25, 0, 1, 2)}
SOURCES = ("tools/verify_reference_camera_motion.py", "tools/nova_tools/cmd_test.py", "tools/nova_tools/engine_run.py",
           "lib/nova/render/camera-motion.ts", "lib/nova/render/cinema.ts", "lib/nova/render/reference.ts",
           "lib/shaders/nova/refcamera.slang", "lib/shaders/nova/pathtrace.slang",
           "tests/projects/p7-render/tests/reference-camera-motion.test.ts",
           "tests/projects/p7-render/shaders/camera-motion-probe.slang")


def number(value):
    return type(value) in (int, float) and math.isfinite(value)


def evaluate_capture(capture):
    if (not isinstance(capture, dict) or type(capture.get("version")) is not int or capture["version"] != 1
            or capture.get("fixture") != FIXTURE or not isinstance(capture.get("cases"), list)
            or len(capture["cases"]) != len(ORACLES)):
        raise ValueError("camera motion fixture or capture coverage differs")
    result = []
    for index, (name, (expected, opened, closed, keys)) in enumerate(ORACLES.items()):
        row = capture["cases"][index]
        if not isinstance(row, dict) or row.get("name") != name or row.get("width") != 16 or row.get("height") != 16:
            raise ValueError("camera capture ordering or dimensions differ")
        samples, offset = row.get("samples"), row.get("sampleOffset")
        if (type(samples) is not int or not 16384 <= samples <= 0xffffffff or type(offset) is not int
                or offset < 0 or offset + samples > 0x100000000 or row.get("maxBounces") != 0 or row.get("maxRadiance") != 0):
            raise ValueError("camera capture integrator or sample settings differ")
        motion = row.get("cameraMotion")
        if (not isinstance(motion, dict) or not all(number(motion.get(field)) for field in ("shutterOpen", "shutterClose", "aspect"))
                or motion["shutterOpen"] != opened or motion["shutterClose"] != closed or motion["aspect"] != 1
                or type(motion.get("keyCount")) is not int or motion["keyCount"] != keys):
            raise ValueError("applied exposure metadata differs")
        values = row.get("pixels")
        if not isinstance(values, list) or len(values) != 16 * 16 * 3 or not all(number(value) and 0 <= value <= 1 for value in values):
            raise ValueError("expected bounded finite scene-linear RGB capture")
        # All observations lie in [0,1]. This bounds variance by p*(1-p), including weighted absorption.
        # Eight times tan(half FOV) remains below the separate geometric allowance for this fixture.
        if 8 * math.tan(math.radians(FIXTURE["fovDegrees"]) / 2) >= 0.001:
            raise ValueError("fixture exceeds the geometric projection allowance")
        limit = 6 * math.sqrt(expected * (1 - expected) / samples) + 0.001
        worst = max(abs(value - expected) for value in values)
        result.append({"name": name, "samples": samples, "sample_offset": offset, "expected": expected,
                       "mean": sum(values) / len(values), "max_error": worst, "limit": limit, "within_limit": worst <= limit,
                       "camera_motion": motion})
    return {"result": "passed" if all(row["within_limit"] for row in result) else "failed", "cases": result,
            "scope": "local analytic camera and static-scene absorption regression", "independent_evaluation": False}


def source_hashes():
    return {name: file_digest(REPO / name) for name in SOURCES}


def verify(output):
    output = output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    receipt = {"version": source_version(), "independent_evaluation": False,
               "scope": "local analytic camera and static-scene absorption regression"}
    try:
        if not exe_path().is_file():
            raise ValueError("build the engine before verification")
        binary = json.loads(subprocess.check_output([str(exe_path()), "version"], timeout=15))
        if binary.get("version") != source_version():
            raise ValueError("source and binary versions differ")
        receipt.update(binary_sha256=file_digest(exe_path()), source_sha256=source_hashes(), library=inventory(REPO / "lib"))
        raw = PROJECT / ".nova/camera-motion-captures.json"
        if raw.exists():
            if raw.is_symlink() or not raw.resolve().is_relative_to(PROJECT.resolve()):
                raise ValueError("capture path must stay inside the test project")
            raw.unlink()
        tests = run_ts_tests(PROJECT, text_filter="reference camera motion", timeout=900)
        receipt["tests"] = tests
        if raw.is_file():
            shutil.copyfile(raw, output / "captures.json")
            receipt["capture_sha256"] = file_digest(output / "captures.json")
            receipt.update(evaluate_capture(json.loads((output / "captures.json").read_bytes())))
        else:
            raise ValueError("the test did not produce camera-motion captures")
        log = PROJECT / ".nova/run.stderr.txt"
        if log.is_file():
            shutil.copyfile(log, output / "engine.log")
        if (tests.get("failed") or tests.get("passed", 0) < 7 or "error" in tests
                or receipt["source_sha256"] != source_hashes() or receipt["library"] != inventory(REPO / "lib")
                or receipt["binary_sha256"] != file_digest(exe_path())):
            receipt["result"] = "failed"
            receipt["error"] = "tests failed, required tests were missing, or implementation changed during capture"
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as exc:
        receipt["result"] = "failed"
        receipt["error"] = str(exc)
    (output / "verification.json").write_bytes((json.dumps(receipt, indent=2, allow_nan=False) + "\n").encode("utf8"))
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True, help="new local evidence directory")
    args = parser.parse_args()
    try:
        receipt = verify(args.output)
    except OSError as exc:
        print(json.dumps({"result": "error", "message": str(exc)}))
        return 1
    print(json.dumps({"result": receipt["result"], "cases": len(receipt.get("cases", [])),
                      "tests": receipt.get("tests", {}).get("passed"), "error": receipt.get("error"),
                      "report": str(args.output / "verification.json"), "independent_evaluation": False}))
    return 0 if receipt["result"] == "passed" else 2


if __name__ == "__main__":
    sys.exit(main())
