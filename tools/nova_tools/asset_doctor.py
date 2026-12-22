"""Check an asset against a declared use and report missing evidence explicitly."""
import json
import math
from pathlib import Path

from .asset_validate import ERROR, WARNING, INFO, Report, validate

DOC = "docs/howto/assets-gltf-procedural-ai.md"
FIX = {
    "unreadable": "Re-export the asset and ensure all buffers and images are present.",
    "pivot": "Move the model so its intended ground contact is at local y = 0, then apply transforms and re-export.",
    "axis": "Export glTF Y-up; check the intended forward axis before moving the pivot.",
    "missing-normals": "Recalculate outward normals before export; preserve sharp edges where intended.",
    "missing-uv": "Unwrap the surface and export the UV set used by the texture.",
    "doctor-uv": "Export the UV set named by the corresponding texture slot and its texture transform.",
    "doctor-uv-collapse": "Re-unwrap collapsed faces so they cover a nonzero region of the texture.",
    "doctor-normals": "Recalculate and normalize vertex normals before export.",
    "doctor-normal-direction": "Inspect winding and smooth normals together. Reverse the inconsistent normals or faces in the authoring tool.",
    "base-color-bright": "Use measured diffuse reflectance instead of pure white; move bright emitters to the emission slot.",
    "base-color-dark": "Check texture color space and use measured diffuse reflectance instead of pure black.",
    "roughness-zero": "Author roughness for the material; reserve zero roughness for intentional perfect specular surfaces.",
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
        finding.update(fix=FIX.get(finding["code"], "Re-export or correct the reported asset property; see the validator rules."), doc=DOC)

    def add(code, severity, where, message, fix):
        report.add(code, where, message, severity=severity)
        report.findings[-1].update(fix=fix, doc=DOC)

    sidecar = path.with_name(path.name + ".asset.json")
    try:
        meta = json.loads(sidecar.read_text(encoding="utf-8"))
        if not isinstance(meta, dict) or meta.get("schema") != "nova.asset-doctor/1":
            raise ValueError("expected schema nova.asset-doctor/1")
    except (OSError, ValueError) as exc:
        add("doctor-declaration", ERROR, sidecar.name, f"asset declaration unavailable: {exc}",
            "Add an adjacent .asset.json with the real source, license and constraints for this use.")
        return report

    for key in ("source", "license"):
        if not nonempty(meta.get(key)):
            add("doctor-provenance", ERROR, sidecar.name, f"{key} was not declared", "Record the original author/source and the actual license or permission.")
    if path.suffix.lower() not in (".gltf", ".glb"):
        return report

    report.stats["declaredUse"] = meta.get("use")
    if not nonempty(meta.get("use")):
        add("doctor-use", ERROR, sidecar.name, "the asset has no declared use", "Name the represented object/species and its intended role.")
    allowed = meta.get("heightMeters")
    size = report.stats.get("size")
    if not pair(allowed):
        add("doctor-scale-evidence", ERROR, sidecar.name, "no positive ordered heightMeters bounds", "Declare the real-world min and max height for this use (e.g. door: [1.9, 2.2]).")
    elif not size or not allowed[0] <= size[1] <= allowed[1]:
        height = f"{size[1]:.3f} m" if size else "unavailable"
        add("doctor-scale", ERROR, "scene", f"height {height}; expected {allowed[0]:g} to {allowed[1]:g} m",
            "Correct import scale and Y-up; only change the declared range when the represented object changes.")
    density = report.stats.get("texelsPerMeter", [])
    density_range = meta.get("baseTexelsPerMeter")
    if density_range is not None and not pair(density_range):
        add("doctor-density-evidence", ERROR, sidecar.name, "baseTexelsPerMeter must be a positive ordered range",
            "Use the same authored density interval for assets visible together in the comparison shot.")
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
    if type(cap) is not int or cap < 1:
        add("doctor-budget-evidence", ERROR, sidecar.name, "triangleBudget must be a positive integer", "Declare a budget suited to the scene's visible count and frame budget.")
    elif tris is not None and tris > cap:
        add("doctor-budget", ERROR, "scene", f"{tris} triangles exceed the budget {cap}", "Simplify the mesh or bake detail to textures; keep the silhouette intact.")

    lods = meta.get("lods")
    if not isinstance(lods, list) or not all(nonempty(f) for f in lods):
        add("doctor-lod-evidence", ERROR, sidecar.name, "lods must list the relative glTF files from fine to coarse (empty for exempt assets)",
            "Declare the LOD chain; a single fixed asset needs a lodExemption explaining why.")
    elif not lods:
        if not nonempty(meta.get("lodExemption")):
            add("doctor-lod-evidence", ERROR, sidecar.name, "empty LOD chain without a stated exemption", "Add measured LODs or explain why this asset can be used at only one LOD.")
    else:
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

    if meta.get("rayTracing") not in ("full", "proxy", "excluded"):
        add("doctor-ray-evidence", ERROR, sidecar.name, "the intended ray tracing policy is unknown",
            "Declare full, proxy or excluded; verify the result in a running traced scene.")
    else:
        report.stats["rayTracing"] = {"declared": meta["rayTracing"], "runtimeVerified": False}
        add("doctor-ray-runtime", INFO, "scene", "asset file cannot prove TLAS participation", "Inspect the asset's reflections/shadow or its proxy in a traced shot.")
        if meta["rayTracing"] == "excluded" and not nonempty(meta.get("rayExemption")):
            add("doctor-ray-exemption", WARNING, sidecar.name, "asset is excluded from tracing without explanation", "Explain why the omission is safe or give it a traceable proxy.")
    return report
