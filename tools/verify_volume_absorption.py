"""Real-engine Beer-Lambert regression without a transmittance floor, plus all-mode execution smoke."""
import argparse
import json
import math
from pathlib import Path
import shutil
import struct
import subprocess
import sys

from nova_tools.cmd_test import run_ts_tests
from nova_tools.common import REPO
from nova_tools.engine_run import exe_path
from nova_tools.project_inputs import file_digest, inventory
from nova_tools.version import source_version

PROJECT = REPO / "tests/projects/p7-render"
RELATIVE_LIMIT, ABSOLUTE_LIMIT = 2e-5, 1e-37
IMAGES = [("near black and zero", [1e-6, 1e-5, 0], 1, 1, 1),
          ("half distance", [1e-8, 0.25, 1], 2, 1, 1),
          ("double distance", [1e-6, 1e-4, 0.5], 1, 2, 1),
          ("bright source", [1e-6, 1e-5, 0], 1, 1, 131072),
          ("disabled absorption", [0, 0, 0], None, 1, 1),
          ("wide optical depth", [1e-30, 1e-20, 1e-10], 1, 0.5, 1)]
MATERIALS = [([0, 1e-6, 1], 1), ([0.25, 0.5, 0.75], 2), ([1e-30, 1e-20, 1e-10], 1), ([0, 0, 0], 0)]
PROBES = [(color, depth, distance) for color, depth in MATERIALS for distance in (0, 0.5, 1, 2, None)]
SOURCES = ("VERSION", "lib/shaders/nova/pbr.slang", "lib/shaders/nova/ptcore.slang", "lib/shaders/nova/forward.slang",
           "lib/shaders/nova/rtreflect.slang", "lib/shaders/nova/caustic_photons.slang", "lib/nova/scene/material.ts",
           "tests/projects/p7-render/tests/reference-absorption.test.ts", "tests/projects/p7-render/tests/absorption-shared.test.ts",
           "tests/projects/p7-render/tests/absorption-modes.test.ts", "tests/projects/p7-render/shaders/absorption-probe.slang",
           "tools/verify_volume_absorption.py")


def f32(value):
    return struct.unpack("<f", struct.pack("<f", value))[0]


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def transmission(color, depth, distance):
    if depth in (None, 0) or distance == 0 or color == 1:
        return 1.0
    if distance is None or color == 0:
        return 0.0
    return color ** (distance / depth)


def compare(actual, expected):
    if not isinstance(actual, list) or not actual or len(actual) % 3 or not all(finite(v) and v >= 0 for v in actual):
        raise ValueError("expected finite nonnegative RGB observations")
    errors = [abs(value - expected[index % 3]) for index, value in enumerate(actual)]
    return {"max_error": max(errors), "within_limit": all(error <= max(RELATIVE_LIMIT * expected[index % 3], ABSOLUTE_LIMIT)
            for index, error in enumerate(errors))}


def evaluate_images(value):
    if not isinstance(value, dict):
        raise ValueError("capture must be an object")
    rows = value.get("cases") if isinstance(value, dict) else None
    if (value.get("version") != 1 or value.get("fovDegrees") != 0.001 or not isinstance(rows, list) or len(rows) != len(IMAGES)
            or any(not isinstance(row, dict) for row in rows) or {row.get("name") for row in rows} != {row[0] for row in IMAGES}):
        raise ValueError("incomplete image capture or changed projection")
    observations = {row["name"]: row for row in rows}
    checked = []
    for index, (name, color, depth, distance, energy) in enumerate(IMAGES):
        row = observations[name]
        if ({key: row.get(key) for key in ("width", "height", "samples", "sampleOffset", "maxBounces", "maxRadiance")} !=
                dict(width=16, height=16, samples=16, sampleOffset=index * 16, maxBounces=4, maxRadiance=0) or
                row.get("color") != list(map(f32, color)) or row.get("attenuationDistanceMetres") != depth or
                row.get("pathMetres") != distance or row.get("sourceRadiance") != energy or len(row.get("pixels", [])) != 16 * 16 * 3):
            raise ValueError("image fixture or integrator differs: " + name)
        expected = [energy * transmission(f32(c), depth, distance) for c in color]
        geometry = (math.sqrt(1 + 2 * math.tan(math.radians(0.001) / 2) ** 2) - 1)
        optical_depth = max((-math.log(f32(c)) * distance / depth for c in color if c > 0 and depth), default=0)
        if geometry * optical_depth >= RELATIVE_LIMIT / 10:
            raise ValueError("fixture projection exceeds its allocated numerical allowance")
        checked.append({"name": name, "expected": expected, **compare(row["pixels"], expected)})
    return checked


def evaluate_probes(value):
    if not isinstance(value, dict):
        raise ValueError("capture must be an object")
    rows = value.get("cases") if isinstance(value, dict) else None
    if not isinstance(rows, list) or len(rows) != len(PROBES) or value.get("version") != 1:
        raise ValueError("shared GPU probe coverage differs")
    checked = []
    for index, (color, depth, distance) in enumerate(PROBES):
        row = rows[index]
        if (not isinstance(row, dict) or row.get("color") != list(map(f32, color)) or
                row.get("attenuationDistanceMetres") != depth or row.get("pathMetres") != distance or
                not isinstance(row.get("pixels"), list) or len(row["pixels"]) != 3):
            raise ValueError("shared GPU probe parameters differ")
        bits = row.get("coefficientBits")
        if not isinstance(bits, list) or len(bits) != 3 or any(type(v) is not int or v < 0 or v > 0xffffffff for v in bits):
            raise ValueError("coefficient bits missing")
        for channel, raw in enumerate(bits):
            c = f32(color[channel])
            if depth == 0 or c == 1:
                valid = raw == 0
            elif c == 0:
                valid = raw == 0x7f800000
            else:
                actual = struct.unpack("<f", struct.pack("<I", raw))[0]
                expected = -math.log(c) / depth
                valid = math.isfinite(actual) and abs(actual - expected) <= RELATIVE_LIMIT * max(1, expected)
            if not valid:
                raise ValueError("extinction coefficient differs from the authored transmittance")
        expected = [transmission(f32(c), depth, distance) for c in color]
        checked.append({"index": index, "expected": expected, **compare(row["pixels"], expected)})
    return checked


def evaluate_modes(value):
    if not isinstance(value, dict):
        raise ValueError("capture must be an object")
    rows = value.get("cases") if isinstance(value, dict) else None
    if (not isinstance(rows, list) or len(rows) != 4 or any(not isinstance(row, dict) for row in rows) or
            {row.get("mode") for row in rows} != {"raster", "hybrid", "pt", "reference"} or
            any(row.get("width") != 16 or row.get("height") != 16 or row.get("finite") is not True for row in rows) or
            not any(row.get("caustics", {}).get("active") is True and row["caustics"].get("photons", 0) > 0 for row in rows)):
        raise ValueError("render mode or actual photon execution coverage missing")
    return rows


def source_hashes():
    return {name: file_digest(REPO / name) for name in SOURCES}


def verify(output):
    output = output.resolve(); output.mkdir(parents=True, exist_ok=False)
    result = {"version": source_version(), "scope": "developer Beer-Lambert numeric regression and render-mode smoke",
              "independent_evaluation": False, "relative_limit": RELATIVE_LIMIT, "absolute_limit": ABSOLUTE_LIMIT}
    try:
        binary = json.loads(subprocess.check_output([str(exe_path()), "version"], timeout=15))
        if binary.get("version") != source_version():
            raise ValueError("source and binary versions differ")
        result.update(binary_sha256=file_digest(exe_path()), source_sha256=source_hashes(), library=inventory(REPO / "lib"))
        names = ("absorption-captures.json", "absorption-probe.json", "absorption-modes.json")
        for name in names:
            path = PROJECT / ".nova" / name
            if path.exists():
                if path.is_symlink() or not path.resolve().is_relative_to(PROJECT.resolve()):
                    raise ValueError("capture path escaped the test project")
                path.unlink()
        result["tests"] = run_ts_tests(PROJECT, text_filter="absorption >", timeout=900)
        raw = []
        for name in names:
            target = output / name
            shutil.copyfile(PROJECT / ".nova" / name, target)
            raw.append(json.loads(target.read_bytes()))
        result["capture_sha256"] = {name: file_digest(output / name) for name in names}
        result.update(images=evaluate_images(raw[0]), probes=evaluate_probes(raw[1]), modes=evaluate_modes(raw[2]))
        result["result"] = "passed" if all(row["within_limit"] for row in result["images"] + result["probes"]) else "failed"
        log = PROJECT / ".nova/run.stderr.txt"
        if log.is_file():
            shutil.copyfile(log, output / "engine.log")
        if (result["tests"].get("failed") or result["tests"].get("passed", 0) < 3 or "error" in result["tests"] or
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
        print(json.dumps({"result": "error", "message": str(exc)})); return 1
    print(json.dumps({"result": result["result"], "images": len(result.get("images", [])), "probes": len(result.get("probes", [])),
                      "modes": len(result.get("modes", [])), "error": result.get("error"), "report": str(args.output / "verification.json")}))
    return 0 if result["result"] == "passed" else 2


if __name__ == "__main__":
    sys.exit(main())
