"""Visual checks backed by runtime observations or explicit shot evidence."""
import json
from pathlib import Path

from .cmd_look import CALIBRATION, inputs

DOC = "docs/look/procedures/guardrails.md"


def runtime_findings(review, visual, auto_exposure, has_brief):
    if visual.get("badAlbedo"):
        review.add("NR-V101", "error", "one or more reflective material inputs are outside linear RGB [0, 1]",
                   "negative or greater-than-unit reflectance breaks energy accounting; emission is a separate input",
                   "fix the base color/weight; put HDR light values in emission instead", DOC, where=visual["badAlbedo"])
    if visual.get("badLight"):
        review.add("NR-V102", "error", "a light has negative/non-finite intensity or a non-positive emitter area",
                   "the intensity cannot represent a physical light source in its declared unit",
                   "set a non-negative finite intensity (lux for ambient/directional, cd for point/spot, cd/m2 for rectangles) and positive emitter dimensions",
                   DOC, where=visual["badLight"])
    if has_brief and auto_exposure:
        review.add("NR-V103", "warn", "auto exposure is active in a brief-driven 3D project",
                   "histogram adaptation changes comparisons with framing and capture frame",
                   "for comparison views lock exposure with renderer.autoExposure = false and set toneMappingExposure explicitly", DOC)


def brief_findings(project, review):
    path = project / "brief.json"
    if not path.is_file():
        return False
    from .look_brief import catalog, validate
    try:
        errors = validate(json.loads(path.read_text(encoding="utf-8")), catalog())
    except (OSError, ValueError) as exc:
        errors = [str(exc)]
    if errors:
        review.add("NR-V104", "error", "the visual brief is invalid or lacks mandatory construction coverage",
                   "a requirement that is missing from the plan cannot be checked in the resulting scene",
                   "run nova brief <project> --check and restore the required layers/steps; then verify their actual shot evidence",
                   DOC, where=errors[:8])
    return True


def shot_findings(project, manifest, review, cohort):
    """Recompute, rather than trusting arbitrary numbers in a user-supplied report."""
    from .look_image import exposure, grid, LUMA, read_image, repetition

    doc = json.loads(manifest.read_text(encoding="utf-8"))
    if not isinstance(doc, dict) or not isinstance(doc.get("project"), str) or Path(doc["project"]).resolve() != project:
        raise ValueError("shots manifest does not identify the reviewed project")
    shots, _ = inputs(manifest, None)
    limits = json.loads(CALIBRATION.read_text(encoding="utf-8"))["limits"] if cohort else {}
    notes = review.metrics["visual_shots"] = {"cohort": cohort, "shots": []}
    for shot in shots:
        rgb = read_image(manifest.parent / shot["images"]["beauty"])
        y = rgb @ LUMA
        clipped = exposure(rgb, y)
        tiles = [(repetition(y[slc])["repeat_score"], box) for slc, box in grid(y.shape)]
        peak, box = max(tiles, key=lambda t: t[0])
        values = {k: clipped[k] for k in ("black_clip", "white_clip")}
        notes["shots"].append({"id": shot["id"], **values, "repeat_score": peak, "repeat_box": box})
        clipping = [f"{k}={v:.3%} (limit {limits[k][1]:.3%})" for k, v in values.items() if k in limits and v > limits[k][1]]
        if clipping:
            review.add("NR-V105", "warn", "shot exceeds the selected SDR photo cohort's clipping interval",
                       "flat clipped areas lose texture; weather, silhouettes and visible emitters can also account for this",
                       "check the brightest/darkest region with nova look, then adjust fixed exposure and light intensity if the clipping is not intentional",
                       DOC, where=[shot["id"] + ": " + ", ".join(clipping)])
        if "repeat_score" in limits and peak > limits["repeat_score"][1]:
            review.add("NR-V106", "info", "a shot region exceeds the selected photo cohort's repetition interval",
                       "it can indicate repeated UV tiles or cloned silhouettes, but repeated architectural rhythm is not necessarily a defect",
                       "compare the same region in beauty and clay; break material tiling or vary instance shape depending on which image repeats",
                       DOC, where=[f"{shot['id']}: {box}, repeat_score={peak:.3f}"])
