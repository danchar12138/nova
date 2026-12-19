"""Verify public float32 EXR export with the real engine and an optional-development Mitsuba decoder."""
import argparse
import json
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
SOURCES = ("VERSION", "lib/nova/image.ts", "lib/nova/index.ts", "lib/nova/render/reference.ts",
           "tests/projects/p7-render/tests/exr-float.test.ts", "tools/verify_reference_exr.py")
VALUE_BITS = [0x80000000, 0, 0x3f800000, 0xc0000000, 0x477fe000, 0x47800000,
              0x48000000, 1, 0x7f7fffff, 0x00800000, 0x80000001, 0xff7fffff,
              0x3eaaaaab, 0x3f000000, 0x3fc00000, 0x40400000, 0x40800000, 0x40a00000]
EXPECTED = {"values": (3, 2, VALUE_BITS),
            "subarray": (1, 2, [0x3f800000, 0x40000000, 0x40400000, 0x40800000, 0x40a00000, 0x40c00000]),
            "reference-1": (17, 19, [0x48000000, 0x47800000, 0x47000000] * (17 * 19)),
            "reference-4": (17, 19, [0x48000000, 0x47800000, 0x47000000] * (17 * 19))}

DECODER = r"""
import json, sys
from pathlib import Path
import mitsuba as mi
import numpy as np
root = Path(sys.argv[1])
rows = []
for name in sys.argv[2:]:
    bitmap = mi.Bitmap(str(root / (name + '.exr')))
    pixels = np.asarray(bitmap)
    rows.append({'name': name, 'width': bitmap.width(), 'height': bitmap.height(),
                 'dtype': str(pixels.dtype), 'shape': list(pixels.shape),
                 'bits': pixels.view(np.uint32).flatten().tolist()})
print(json.dumps({'decoder': 'Mitsuba Bitmap', 'version': mi.__version__, 'images': rows}))
"""


def evaluate_decoded(value):
    rows = value.get("images") if isinstance(value, dict) else None
    if (not isinstance(rows, list) or len(rows) != len(EXPECTED) or
            any(not isinstance(row, dict) or not isinstance(row.get("name"), str) for row in rows) or
            {row["name"] for row in rows} != set(EXPECTED)):
        raise ValueError("missing, duplicate or unexpected decoded images")
    for row in rows:
        width, height, bits = EXPECTED[row["name"]]
        if (type(row.get("width")) is not int or type(row.get("height")) is not int or
                row["width"] != width or row["height"] != height or row.get("shape") != [height, width, 3] or
                row.get("dtype") != "float32" or not isinstance(row.get("bits"), list) or
                any(type(bit) is not int or bit < 0 or bit > 0xffffffff for bit in row["bits"]) or row["bits"] != bits):
            raise ValueError("decoded float32 bits or dimensions differ: " + row["name"])
    return [{"name": row["name"], "width": row["width"], "height": row["height"],
             "float_components": len(row["bits"]), "bit_exact": True} for row in rows]


def source_hashes():
    return {name: file_digest(REPO / name) for name in SOURCES}


def verify(output, decoder_python):
    output = output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    result = {"version": source_version(), "scope": "local float32 EXR interoperability and numeric regression",
              "independent_evaluation": False}
    try:
        result.update(binary_sha256=file_digest(exe_path()), source_sha256=source_hashes(), library=inventory(REPO / "lib"))
        binary = json.loads(subprocess.check_output([str(exe_path()), "version"], timeout=15))
        if binary.get("version") != source_version():
            raise ValueError("source and binary versions differ")
        manifest = PROJECT / ".nova/exr-float-captures.json"
        if manifest.exists():
            if manifest.is_symlink() or not manifest.resolve().is_relative_to(PROJECT.resolve()):
                raise ValueError("capture manifest escaped the test project")
            manifest.unlink()
        result["tests"] = run_ts_tests(PROJECT, text_filter="float RGB EXR", timeout=900)
        shutil.copyfile(manifest, output / "captures.json")
        captures = json.loads((output / "captures.json").read_bytes())
        if not isinstance(captures, list) or len(captures) != len(EXPECTED):
            raise ValueError("required authored EXR captures missing")
        authored = {"images": [{**row, "dtype": "float32", "shape": [row["height"], row["width"], 3]} for row in captures]}
        evaluate_decoded(authored)
        hashes = {}
        for row in captures:
            source = PROJECT / row["file"]
            if source.is_symlink() or not source.resolve().is_relative_to((PROJECT / ".nova").resolve()):
                raise ValueError("EXR capture escaped the test project")
            target = output / (row["name"] + ".exr")
            shutil.copyfile(source, target)
            hashes[target.name] = file_digest(target)
        result["capture_sha256"] = hashes
        proc = subprocess.run([str(decoder_python.resolve()), "-c", DECODER, str(output), *EXPECTED],
                              capture_output=True, encoding="utf8", errors="replace", timeout=120)
        (output / "decoder.stdout.json").write_bytes(proc.stdout.encode("utf8"))
        (output / "decoder.stderr.txt").write_bytes(proc.stderr.encode("utf8"))
        if proc.returncode:
            raise ValueError("external EXR decoder failed; see retained stderr")
        decoded = json.loads(proc.stdout)
        result["cases"] = evaluate_decoded(decoded)
        result["external_decoder"] = {"name": decoded["decoder"], "version": decoded["version"],
                                      "python": str(decoder_python.resolve())}
        if (result["tests"].get("failed") or result["tests"].get("passed", 0) < 6 or "error" in result["tests"] or
                result["binary_sha256"] != file_digest(exe_path()) or result["source_sha256"] != source_hashes() or
                result["library"] != inventory(REPO / "lib")):
            raise ValueError("tests failed, coverage missing, or implementation changed during capture")
        result["result"] = "passed"
    except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError) as exc:
        result.update(result="failed", error=str(exc))
    (output / "verification.json").write_bytes((json.dumps(result, indent=2, allow_nan=False) + "\n").encode("utf8"))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True, help="new local evidence directory")
    parser.add_argument("--decoder-python", type=Path, required=True, help="optional development interpreter with Mitsuba and numpy")
    args = parser.parse_args()
    try:
        result = verify(args.output, args.decoder_python)
    except OSError as exc:
        print(json.dumps({"result": "error", "message": str(exc)}))
        return 1
    print(json.dumps({"result": result["result"], "cases": len(result.get("cases", [])),
                      "tests": result.get("tests", {}).get("passed"), "error": result.get("error"),
                      "report": str(args.output / "verification.json"), "independent_evaluation": False}))
    return 0 if result["result"] == "passed" else 2


if __name__ == "__main__":
    sys.exit(main())
