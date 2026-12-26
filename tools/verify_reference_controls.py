"""Scientific normal/origin controls of the understory comparison. No artistic defaults.

Run with the optional Mitsuba environment and an unused --output directory.
Results describe a controlled input, and never replace the original smooth-normal gate.
"""
import argparse
import copy
import hashlib
import json
from pathlib import Path
import shutil
import sys
import tempfile

import verify_reference_understory as verifier


def geometric_normals(source):
    """Duplicate triangle vertices before normal generation, preserving positions and winding."""
    anchor = "        const geometry = new BufferGeometry();"
    if source.count(anchor) != 1:
        raise ValueError("the scientific fixture changed; review the control transformation")
    replacement = """        // Scientific control only. Triangle positions and winding are unchanged.
        positions = indices.flatMap(i => positions.slice(i * 3, i * 3 + 3));
        indices = Array.from({ length: positions.length / 3 }, (_, i) => i);
        const geometry = new BufferGeometry();"""
    return source.replace(anchor, replacement)


def translated_rig(rig, origin):
    """Translate all independent-renderer positions in metres. Preserve material and normal data."""
    result = copy.deepcopy(rig)
    def shift(point):
        return [point[i] - origin[i] for i in range(3)]
    for view in result["views"].values():
        for name in ("eye", "target"):
            view[name] = shift(view[name])
    result["fog"]["position"] = shift(result["fog"]["position"])
    for shape in result["shapes"]:
        positions = shape["positions"]
        if len(positions) % 3:
            raise ValueError("invalid exported positions")
        shape["positions"] = [value for i in range(0, len(positions), 3) for value in shift(positions[i:i + 3])]
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--geometric-normals", action="store_true")
    parser.add_argument("--origin", type=float, nargs=3, default=[0.0, 0.0, 0.0], metavar=("X", "Y", "Z"))
    parser.add_argument("--spp", type=int, default=131072)
    args = parser.parse_args()
    import math
    if args.spp <= 0 or not all(math.isfinite(v) for v in args.origin):
        parser.error("positive sample count and finite origin coordinates required")
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    original_project, original_output = verifier.PROJECT, verifier.OUTPUT
    original_fingerprint, original_scene = verifier.fingerprint, verifier.scene
    old_argv = sys.argv
    metadata = {"scope": "diagnostic only; does not replace the original smooth-normal acceptance result",
                "geometric_normals": args.geometric_normals, "independent_origin_metres": args.origin,
                "parent_source_sha256": original_fingerprint(),
                "driver_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
                "engine_version": (verifier.ROOT / "VERSION").read_text().strip()}
    with tempfile.TemporaryDirectory(prefix="nova-reference-control-") as temporary:
        project = Path(temporary)
        for directory in ("src", "tests"):
            (project / directory).mkdir()
            for source in (original_project / directory).glob("*.ts"):
                shutil.copyfile(source, project / directory / source.name)
        shutil.copyfile(original_project / "nova.json", project / "nova.json")
        rig_file = project / "src/rig.ts"
        if args.geometric_normals:
            rig_file.write_bytes(geometric_normals(rig_file.read_text(encoding="utf-8")).encode("utf-8"))
        def fingerprint():
            h = hashlib.sha256(verifier.nova_source_hash().encode("ascii"))
            h.update(json.dumps(metadata, sort_keys=True).encode("ascii"))
            for path in sorted(project.rglob("*")):
                if path.suffix not in (".ts", ".json") or ".nova" in path.parts:
                    continue
                h.update(path.relative_to(project).as_posix().encode("ascii"))
                h.update(path.read_bytes())
            return h.hexdigest()
        try:
            verifier.PROJECT, verifier.OUTPUT, verifier.fingerprint = project, output, fingerprint
            verifier.scene = lambda mi, rig, view, scale: original_scene(mi, translated_rig(rig, args.origin), view, scale)
            metadata["source_sha256"] = fingerprint()
            # Keep the recorded digest outside the input hashed by fingerprint.
            source_digest = metadata.pop("source_sha256")
            (output / "control.json").write_text(json.dumps(dict(metadata, source_sha256=source_digest), indent=2), encoding="utf-8")
            sys.argv = [str(Path(__file__)), "--spp", str(args.spp)]
            return verifier.main()
        finally:
            for path in project.rglob("*"):
                if path.is_file() and ((".nova" not in path.parts and path.suffix in (".ts", ".json")) or path.name in ("outdoor-rig.json", "outdoor-captures.json")):
                    target = output / "input-project" / path.relative_to(project)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(path, target)
            verifier.PROJECT, verifier.OUTPUT = original_project, original_output
            verifier.fingerprint, verifier.scene = original_fingerprint, original_scene
            sys.argv = old_argv


if __name__ == "__main__":
    sys.exit(main())
