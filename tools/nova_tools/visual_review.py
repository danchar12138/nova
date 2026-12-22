"""Visual checks backed by runtime observations or explicit shot evidence."""
import json
from pathlib import Path

from .cmd_look import cohort_limits, inputs

DOC = "docs/howto/README.md"


def runtime_findings(review, visual):
    if visual.get("badAlbedo"):
        review.add("NR-V101", "error", "one or more reflective material inputs are outside linear RGB [0, 1]",
                   "negative or greater-than-unit reflectance breaks energy accounting; emission is a separate input",
                   "fix the base color/weight; put HDR light values in emission instead", DOC, where=visual["badAlbedo"])
    if visual.get("badLight"):
        review.add("NR-V102", "error", "a light has negative/non-finite intensity or a non-positive emitter area",
                   "the intensity cannot represent a physical light source in its declared unit",
                   "set a non-negative finite intensity (lux for ambient/directional, cd for point/spot, cd/m2 for rectangles) and positive emitter dimensions",
                   DOC, where=visual["badLight"])
    if visual.get("floating"):
        review.add("NR-V108", "warn", "an object stands above its own declared receiver plane",
                   "the observed gap exceeds contact tolerance", "check pivot and scale at the declared contact",
                   DOC, where=visual["floating"])


def brief_findings(project, review):
    path = project / "brief.json"
    if not path.is_file():
        return None
    from .task_brief import validate_task as validate
    try:
        brief = json.loads(path.read_text(encoding="utf-8-sig"))
        errors = validate(brief)
    except (OSError, ValueError) as exc:
        errors = [str(exc)]
    if errors:
        review.add("NR-V104", "error", "the task brief is invalid",
                   "a requirement that is missing from the plan cannot be checked in the resulting scene",
                   "run nova brief <project> --check, fix the reported structure and verify project-selected evidence",
                   DOC, where=errors[:8])
    return {"valid": not errors}


def shot_findings(project, manifest, review, cohort):
    """Recompute, rather than trusting arbitrary numbers in a user-supplied report."""
    from .look_image import exposure, grid, LUMA, read_image, repetition
    from .look_scene import axial_depth, read_data

    doc = json.loads(manifest.read_text(encoding="utf-8"))
    if not isinstance(doc, dict) or not isinstance(doc.get("project"), str) or Path(doc["project"]).resolve() != project:
        raise ValueError("shots manifest does not identify the reviewed project")
    shots, size = inputs(manifest, None)
    limits = cohort_limits(cohort) if cohort else {}
    notes = review.metrics["visual_shots"] = {"cohort": cohort, "shots": []}
    for shot in shots:
        rgb = read_image(manifest.parent / shot["images"]["beauty"])
        y = rgb @ LUMA
        clipped = exposure(rgb, y)
        tiles = [(repetition(y[slc])["repeat_score"], box) for slc, box in grid(y.shape)]
        peak, box = max(tiles, key=lambda t: t[0])
        values = {k: clipped[k] for k in ("black_clip", "white_clip")}
        row = {"id": shot["id"], **values, "repeat_score": peak, "repeat_box": box}
        notes["shots"].append(row)
        clipping = [f"{k}={v:.3%} (limit {limits[k][1]:.3%})" for k, v in values.items() if k in limits and limits[k][1] is not None and v > limits[k][1]]
        if clipping:
            review.add("NR-V105", "warn", "shot exceeds the project's clipping interval",
                       "flat clipped areas lose texture; weather, silhouettes and visible emitters can also account for this",
                       "check the brightest/darkest region with nova look, then adjust fixed exposure and light intensity if the clipping is not intentional",
                       DOC, where=[shot["id"] + ": " + ", ".join(clipping)])
        if "repeat_score" in limits and limits["repeat_score"][1] is not None and peak > limits["repeat_score"][1]:
            review.add("NR-V106", "info", "a shot region exceeds the project's repetition interval",
                       "it can indicate repeated UV tiles or cloned silhouettes, but repeated architectural rhythm is not necessarily a defect",
                       "compare the same region in beauty and clay; break material tiling or vary instance shape depending on which image repeats",
                       DOC, where=[f"{shot['id']}: {box}, repeat_score={peak:.3f}"])
        if shot.get("depth_edges_m"):
            edges = shot.get("depth_edges_m")
            depth_image = shot["images"].get("look-depth-ao")
            row["depth_bins"] = None
            if edges and depth_image:
                depth = axial_depth(read_data(manifest.parent / depth_image, size))
                pixels = [int(((depth > 0) & (depth >= lo) & (depth < hi)).sum()) for lo, hi in zip(edges, edges[1:])]
                row["depth_bins"] = {"edges_m": edges, "pixels": pixels}
