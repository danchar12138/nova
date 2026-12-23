"""Check an asset against a declared use and report missing evidence explicitly."""
import json
import math
from pathlib import Path

from .asset_validate import ERROR, WARNING, INFO, Report, validate

DOC = "docs/howto/assets-gltf-procedural-ai.md"
FIX = {
    "unreadable": "Re-export the asset and ensure all buffers and images are present.",
    "missing-normals": "Recalculate outward normals before export; preserve sharp edges where intended.",
    "missing-uv": "Unwrap the surface and export the UV set used by the texture.",
    "doctor-uv": "Export the UV set named by the corresponding texture slot and its texture transform.",
    "doctor-uv-collapse": "Re-unwrap collapsed faces so they cover a nonzero region of the texture.",
    "doctor-normals": "Recalculate and normalize vertex normals before export.",
    "doctor-normal-direction": "Inspect winding and smooth normals together. Reverse the inconsistent normals or faces in the authoring tool.",
}


def pair(value):
    return (isinstance(value, list) and len(value) == 2 and
            all(type(x) in (int, float) and math.isfinite(x) for x in value) and 0 < value[0] <= value[1])


def nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def doctor(path):
    """Extend the format/geometry validator; a declaration is never a runtime observation."""
    path = Path(path)
    try:
        report = validate(path, doctor_geometry=True)
    except (OSError, ValueError, TypeError, KeyError, IndexError, OverflowError, RecursionError) as exc:
        report = Report(path)
        report.add("unreadable", path.name, str(exc))
    for finding in report.findings:
        finding.update(fix=FIX.get(finding["code"], "Compare the measurement with the intended use."), doc=DOC)

    def add(code, severity, where, message, fix):
        report.add(code, where, message, severity=severity)
        report.findings[-1].update(fix=fix, doc=DOC)

    sidecar = path.with_name(path.name + ".asset.json")
    try:
        meta = json.loads(sidecar.read_text(encoding="utf-8"))
        if not isinstance(meta, dict) or meta.get("schema") != "nova.asset-doctor/1":
            raise ValueError("expected schema nova.asset-doctor/1")
    except FileNotFoundError:
        report.stats["declaration"] = None
        return report
    except (OSError, ValueError) as exc:
        add("doctor-declaration", ERROR, sidecar.name, f"asset declaration unavailable: {exc}",
            "Correct the optional declaration or remove it.")
        return report

    report.stats["declaration"] = meta
    for key in ("source", "license", "use"):
        if key in meta and not nonempty(meta[key]):
            add("doctor-use" if key == "use" else "doctor-provenance", ERROR, sidecar.name,
                f"invalid {key}", "Supply a nonempty string or omit the field.")
    if path.suffix.lower() not in (".gltf", ".glb"):
        return report

    report.stats["declaredUse"] = meta.get("use")
    allowed = meta.get("heightMeters")
    size = report.stats.get("size")
    if "heightMeters" in meta and not pair(allowed):
        add("doctor-scale-evidence", ERROR, sidecar.name, "invalid heightMeters", "Supply a positive ordered pair in meters.")
    elif allowed and (not size or not allowed[0] <= size[1] <= allowed[1]):
        height = f"{size[1]:.3f} m" if size else "unavailable"
        add("doctor-scale", ERROR, "scene", f"height {height}; expected {allowed[0]:g} to {allowed[1]:g} m",
            "Check transforms, position bounds and declared height.")
    density = report.stats.get("texelsPerMeter", [])
    density_range = meta.get("baseTexelsPerMeter")
    if "baseTexelsPerMeter" in meta and not pair(density_range):
        add("doctor-density-evidence", ERROR, sidecar.name, "baseTexelsPerMeter must be a positive ordered range",
            "Supply a positive ordered pair in texels per meter.")
    elif density_range is not None:
        if not density:
            add("doctor-density-evidence", WARNING, "scene", "declared texel range has no measured base map",
                "Provide an asset with readable base-map dimensions, matching UVs and an applied meter scale.")
        for sample in density:
            if not density_range[0] <= sample["value"] <= density_range[1]:
                add("doctor-density", WARNING, sample["primitive"], f"{sample['value']:.1f} texels/m outside {density_range}",
                    "Adjust UV scale or map dimensions while preserving the real model size.")
    cap = meta.get("triangleBudget")
    tris = report.stats.get("triangles")
    if "triangleBudget" in meta and (type(cap) is not int or cap < 1):
        add("doctor-budget-evidence", ERROR, sidecar.name, "triangleBudget must be a positive integer", "Declare a budget suited to the scene's visible count and frame budget.")
    elif cap is not None and tris is not None and tris > cap:
        add("doctor-budget", ERROR, "scene", f"{tris} triangles exceed the budget {cap}", "Check mesh counts against the declared budget.")

    lods = meta.get("lods", [])
    if not isinstance(lods, list) or not all(nonempty(f) for f in lods):
        add("doctor-lod-evidence", ERROR, sidecar.name, "invalid lods", "List relative glTF files from fine to coarse.")
    elif lods:
        previous = tris
        root = path.parent.resolve()
        for lod in lods:
            lod_path = (root / lod).resolve()
            try:
                if root not in lod_path.parents or lod_path.suffix.lower() not in (".gltf", ".glb") or lod_path == path.resolve():
                    raise ValueError("LOD must be a separate glTF/GLB under the asset directory")
                checked = validate(lod_path)
                n = checked.stats.get("triangles", 0)
                if checked.errors or not n or (previous is not None and n >= previous):
                    raise ValueError(f"LOD is invalid or has {n} triangles (must be below {previous})")
                previous = n
            except (OSError, ValueError, TypeError, KeyError, IndexError, OverflowError, RecursionError) as exc:
                add("doctor-lod", ERROR, lod, str(exc), "Re-export a valid, strictly cheaper mesh at each level.")

    if "rayTracing" not in meta:
        return report
    if meta["rayTracing"] not in ("full", "proxy", "excluded"):
        add("doctor-ray-evidence", ERROR, sidecar.name, "the intended ray tracing policy is unknown",
            "Declare full, proxy or excluded; verify the result in a running traced scene.")
    else:
        report.stats["rayTracing"] = {"declared": meta["rayTracing"], "runtimeVerified": False}
        add("doctor-ray-runtime", INFO, "scene", "asset file cannot prove TLAS participation", "Inspect the asset's reflections/shadow or its proxy in a traced shot.")
    return report
