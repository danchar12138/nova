"""Visual checks backed by runtime observations or explicit shot evidence."""
import json
import re
from pathlib import Path

from .cmd_look import cohort_limits, inputs

DOC = "docs/look/procedures/guardrails.md"


def runtime_findings(review, visual, auto_exposure, brief):
    if visual.get("badAlbedo"):
        review.add("NR-V101", "error", "one or more reflective material inputs are outside linear RGB [0, 1]",
                   "negative or greater-than-unit reflectance breaks energy accounting; emission is a separate input",
                   "fix the base color/weight; put HDR light values in emission instead", DOC, where=visual["badAlbedo"])
    if visual.get("badLight"):
        review.add("NR-V102", "error", "a light has negative/non-finite intensity or a non-positive emitter area",
                   "the intensity cannot represent a physical light source in its declared unit",
                   "set a non-negative finite intensity (lux for ambient/directional, cd for point/spot, cd/m2 for rectangles) and positive emitter dimensions",
                   DOC, where=visual["badLight"])
    if brief and auto_exposure and brief.get("requires_locked_exposure", True):
        review.add("NR-V103", "warn", "auto exposure is active in a brief-driven 3D project",
                   "histogram adaptation changes comparisons with framing and capture frame",
                   "for comparison views lock exposure with renderer.autoExposure = false and set toneMappingExposure explicitly", DOC)
    for key, ident, severity, what, why, fix in (
        ("clones", "NR-V107", "warn", "a natural vegetation set repeats the same orientation and scale",
         "uniform rotations and sizes make even distinct silhouettes look cloned", "use deterministic per-specimen scale/rotation, and give age classes different geometry"),
        ("floating", "NR-V108", "warn", "an object stands above its own declared receiver plane",
         "no contact shading can bridge the visible gap", "place the object's base onto the measured ground; check pivot and scale, then capture the contact region"),
        ("uniformPlanting", "NR-V110", "info", "a set marked for clustered vegetation is evenly distributed at quadrant scale",
         "equally populated areas can indicate missing groves and openings; quadrant counts alone do not prove spatial randomness",
         "measure pair correlation and slope or moisture dependence before moving placements; use density masks and competition rules if meadow-like spacing is unintended"),
    ):
        if visual.get(key):
            review.add(ident, severity, what, why, fix, DOC, where=visual[key])
    if brief and brief.get("valid"):
        missing = sorted(set(brief["scene_requirements"]) - visual.get("requirements", {}).keys())
        review.metrics["observed_look_tags"] = visual.get("requirements", {})
        if missing:
            review.add("NR-V109", "warn", "one or more mandatory scene layers lack a visible runtime anchor",
                       "a construction step in a brief is not proof that the layer exists in this view",
                       "tag the actual corresponding scene node with look:<requirement-id> and check the shot; do not tag an empty placeholder",
                       DOC, where=missing)


def brief_findings(project, review):
    path = project / "brief.json"
    if not path.is_file():
        return None
    from .look_brief import validate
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
    result = {"valid": not errors, "scene_requirements": sorted(r["id"] for r in brief["requirements"]
              if r.get("tier") == "must" and r.get("layer") in ("L2", "L3", "L4", "L5", "L6")) if not errors else []}
    if not errors and brief.get("version") == 2:
        result["requires_locked_exposure"] = False
    return result


def terrain_source_findings(review, sources):
    # Only flag a bare fBm result used directly as a named height field; arbitrary terrain code needs world data.
    raw_height = re.compile(r"\bheightAt\s*(?:=\s*)?\([^\n{}]*\)\s*(?::\s*number\s*)?(?:\{\s*return\s+|=>\s*)"
                            r"(?:[A-Za-z_]\w*\.)?f[Bb][Mm]\([^();{}]*\)(?:\s*\*\s*[\d.]+)?\s*(?:;|,|\})")
    where = [f"{path}:{source.count(chr(10), 0, match.start()) + 1}" for path, source in sources for match in raw_height.finditer(source)]
    if where:
        review.add("NR-V111", "info", "a height-field callback returns only fBm noise (possibly multiplied by a constant)",
                   "noise alone supplies no drainage or large landform constraints", "build a landform and drainage first, then use seeded noise to add smaller detail",
                   DOC, where=where[:8])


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
        if shot.get("role") == "hero":
            edges = shot.get("depth_edges_m")
            depth_image = shot["images"].get("look-depth-ao")
            row["depth_bins"] = None
            if edges and depth_image:
                depth = axial_depth(read_data(manifest.parent / depth_image, size))
                pixels = [int(((depth > 0) & (depth >= lo) & (depth < hi)).sum()) for lo, hi in zip(edges, edges[1:])]
                row["depth_bins"] = {"edges_m": edges, "pixels": pixels}
                if sum(n >= 64 for n in pixels) < 3:
                    review.add("NR-V112", "warn", "the hero shot lacks three occupied authored depth bands",
                               "without foreground, midground and background anchors a hero image can read as a flat backdrop",
                               "reframe and stage readable masses at the intended ranges; inspect the depth capture rather than moving the band edges to pass",
                               DOC, where=[f"{shot['id']}: edges {edges} m; geometry pixels {pixels}"])
