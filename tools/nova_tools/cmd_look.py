"""Measure an SDR image or a nova shots manifest, optionally against a statistical reference."""
import json
import math
import re
from pathlib import Path

from .contracts import Parser, UsageError, read_json
from .common import EXIT_ENV, EXIT_ERROR, EXIT_TARGET_MISSED, EXIT_USAGE, REPO, log, summary

def cohort_limits(cohort):
    """Read only project-selected metric intervals. No default content or target."""
    data = read_json(Path(cohort))
    limits = data.get("limits") if isinstance(data, dict) else None
    if not isinstance(limits, dict) or not limits:
        raise UsageError("provide nonempty metric limits")
    from .look_image import SCALES
    metrics = {"spectrum_slope", "repeat_score", "black_clip", "white_clip", "channel_high_clip", "saturation_p95"}
    metrics.update(f"detail_{step}px_p20" for step in SCALES)
    for metric, pair in limits.items():
        if metric not in metrics:
            raise UsageError(f"unsupported metric: {metric}")
        if (not isinstance(pair, list) or len(pair) != 2 or pair == [None, None]
                or any(v is not None and (type(v) not in (int, float) or not math.isfinite(v)) for v in pair)
                or (None not in pair and pair[0] > pair[1])):
            raise UsageError(f"malformed bounds for {metric}")
    return limits


def normalized(value, count):
    return isinstance(value, list) and len(value) == count and all(type(x) in (int, float) and 0 <= x <= 1 for x in value)


def validate_annotations(shot):
    rect = shot.get("subject")
    if rect is not None and (not normalized(rect, 4) or rect[0] >= rect[2] or rect[1] >= rect[3]):
        raise UsageError("subject must be normalized xyxy with positive area")
    fov = shot.get("vertical_fov_deg")
    if fov is not None and (type(fov) not in (int, float) or not 1 <= fov <= 179):
        raise UsageError("vertical_fov_deg must be in 1..179")
    edges = shot.get("depth_edges_m")
    if edges is not None and (not isinstance(edges, list) or len(edges) < 4 or
                              any(type(x) not in (int, float) or not 0 <= x <= 65536 for x in edges) or
                              any(a >= b for a, b in zip(edges, edges[1:]))):
        raise UsageError("depth_edges_m must contain four or more increasing distances in 0..65536 m")
    checks = shot.get("scale_checks", [])
    if not isinstance(checks, list) or any(not isinstance(s, dict) or not isinstance(s.get("name"), str) or
            not normalized(s.get("pick"), 2) or type(s.get("expected_m")) not in (int, float) or
            not 0 < s["expected_m"] <= 65536 for s in checks):
        raise UsageError("scale_checks require a name, normalized xy pick and positive expected_m")


def inputs(target, only):
    if target.suffix.lower() != ".json":
        if only:
            raise UsageError("--only needs a shots manifest")
        return [{"id": target.stem, "images": {"beauty": target.name}}], None
    manifest = read_json(target)
    if not isinstance(manifest, dict) or type(manifest.get("version")) is not int or manifest["version"] != 2:
        raise UsageError("expected version 2 shots capture manifest")
    size, shots = manifest.get("size"), manifest.get("shots")
    if not isinstance(size, list) or len(size) != 2 or any(type(x) is not int or not 64 <= x <= 4096 for x in size):
        raise UsageError("shot manifest requires the original image dimensions")
    if not isinstance(shots, list) or not shots:
        raise UsageError("shot manifest is empty")
    seen = set()
    for s in shots:
        if not isinstance(s, dict) or not isinstance(s.get("id"), str) or s["id"] in seen:
            raise UsageError("missing or repeated shot id")
        seen.add(s["id"])
        images = s.get("images")
        if not isinstance(images, dict) or "beauty" not in images:
            raise UsageError(f"{s['id']}: no beauty image")
        for v in images.values():
            if not isinstance(v, str) or not v or not (target.parent / v).resolve().is_relative_to(target.parent):
                raise UsageError(f"{s['id']}: image path must stay inside the manifest directory")
        validate_annotations(s)
    if set(only or []) - seen:
        raise UsageError("--only names a shot that is missing in the manifest")
    return [s for s in shots if not only or s["id"] in only], size


def markdown(report):
    lines = ["# nova look", "", "Boxes: normalized `[left, top, right, bottom]`, top-left origin.", ""]
    if report.get("temporal_changes"):
        lines.extend(["## Screen-space luma changes", "", json.dumps(report["temporal_changes"]), ""])
    if report["cohort"]:
        lines.extend([f"Calibration cohort: `{report['cohort']}`. Within-cohort does not mean photorealistic.", ""])
    for s in report["shots"]:
        lines.extend([f"## {s['id']}", "", "| Metric | Region | Status | Value | Evidence |", "|---|---|---|---|---|"])
        for r in s["self_assessment"]:
            region = ", ".join(f"{b:.3f}" for b in r["box"])
            if "paired_box" in r:
                region += " / " + ", ".join(f"{b:.3f}" for b in r["paired_box"])
            value = "" if r["value"] is None else f"{r['value']:.5g}" if isinstance(r["value"], float) else json.dumps(r["value"], ensure_ascii=False)
            fields = [r["metric"], region, r["status"], value, r["evidence"]]
            lines.append("| " + " | ".join(x.replace("|", "\\|").replace("\n", " ") for x in fields) + " |")
        lines.append("")
    return "\n".join(lines)


def command_parser():
    p = Parser(prog="nova look", description=__doc__, allow_abbrev=False)
    p.add_argument("input", type=Path, help="an SDR image, frames directory or a nova shots capture manifest")
    p.add_argument("--ref", type=Path, help="SDR reference photo; only compare shared statistics")
    p.add_argument("--out", type=Path, help="write full JSON report here (otherwise included in stdout summary)")
    p.add_argument("--table", type=Path, help="also write the self-assessment as Markdown")
    p.add_argument("--only", action="append", help="analyze selected manifest shot(s)")
    p.add_argument("--brief", type=Path, help='JSON brief containing "extensions.palette": ["#RRGGBB", ...]')
    p.add_argument("--cohort", help="path to explicit project metric limits JSON")
    p.add_argument("--strict", action="store_true", help="exit 3 when a selected calibrated metric is outside its interval or unavailable")
    p.add_argument("--frames", type=Path, help="nova record storage=separate directory (consecutive frame-NNNN.png, one shot only)")
    p.add_argument("--region", nargs=4, type=int, metavar=("X", "Y", "W", "H"), help="measure full-resolution luma changes in a pixel rectangle across --frames")
    p.add_argument("--fps", type=float, default=60, help="actual cadence of the sequence in frames per second")
    return p


def main(args):
    p = command_parser()
    try:
        opts = p.parse_args(args.rest)
        if opts.strict and not opts.cohort:
            raise UsageError("--strict needs --cohort")
        target = opts.input.resolve()
        if target.is_dir():
            if opts.frames:
                raise UsageError("choose one frame directory")
            opts.frames = target
            target = min((f for f in target.glob('frame-*.png') if re.fullmatch(r'frame-\d+\.png', f.name)),
                         key=lambda f: int(f.stem[6:]), default=None)
            if target is None:
                raise UsageError("expected numbered frame-NNNN.png images")
        shots, size = inputs(target, opts.only)
        brief = read_json(opts.brief) if opts.brief else {}
        palette = brief.get("palette") if isinstance(brief, dict) else None
        if opts.brief:
            from .task_brief import validate_task
            problems = validate_task(brief)
            if problems:
                raise UsageError("; ".join(problems))
            palette = brief.get("extensions", {}).get("palette")
        if palette is not None and (not isinstance(palette, list) or not palette or any(not isinstance(c, str) or
                            not re.fullmatch(r"#[0-9a-fA-F]{6}", c) for c in palette)):
            raise UsageError("brief palette must be a nonempty array of #RRGGBB swatches")
        frames = []
        if opts.region and not opts.frames:
            raise UsageError("--region requires --frames")
        if opts.frames:
            if len(shots) != 1 or not math.isfinite(opts.fps) or not 1 <= opts.fps <= 240:
                raise UsageError("--frames needs one shot and fps in 1..240")
            frames = sorted((int(m[1]), f) for f in opts.frames.glob("frame-*.png") if (m := re.fullmatch(r"frame-(\d+)\.png", f.name)))
            if not 16 <= len(frames) <= 1200 or any(b[0] - a[0] != 1 for a, b in zip(frames, frames[1:])):
                raise UsageError("--frames needs 16..1200 consecutive numbered PNG frames")
        protected = {target, *[(target.parent / path).resolve() for s in shots for path in s["images"].values()],
                     *[p.resolve() for p in (opts.brief, opts.ref) if p], *[f.resolve() for _, f in frames]}
        outputs = [p.resolve() for p in (opts.out, opts.table) if p]
        if len(set(outputs)) != len(outputs) or protected.intersection(outputs):
            raise UsageError("report outputs must be distinct from one another and from all input files")
    except (OSError, ValueError) as exc:
        log(str(exc))
        return summary("look", "usage-error", EXIT_USAGE, message=str(exc))

    try:
        from .look_image import features, read_image
        from .look_report import compare, score_rows
        from .look_scene import flow_spectrum, geometry, read_data, temporal_changes
        from PIL import ImageCms
    except ImportError as exc:
        log("nova look requires NumPy and Pillow: use nova.cmd with the bundled analysis tools")
        return summary("look", "missing-dependency", EXIT_ENV, message=str(exc))

    try:
        limits = cohort_limits(opts.cohort) if opts.cohort else {}
        ref = features(read_image(opts.ref), palette=palette) if opts.ref else None
        motion = flow_spectrum([f for _, f in frames], opts.fps) if frames else None
        changes = temporal_changes(frames, opts.region) if opts.region else None
        by_shot = []
        for shot in shots:
            images = shot["images"]
            image = target.parent / images["beauty"]
            measured = features(read_image(image), shot.get("subject"), palette)
            g = geometry(read_data(image, size).astype("float32") / 255, target.parent, images, shot, size) if size else None
            clay = features(read_image(target.parent / images["clay"])) if "clay" in images else None
            rows = score_rows(measured, g, motion, limits)
            by_shot.append({"id": shot["id"], "role": shot.get("role"), "images": images, "metrics": measured,
                            "clay_metrics": clay, "geometry": g, "motion": motion, "reference_delta": compare(measured, ref) if ref else None,
                            "self_assessment": rows})
        report = {"version": 1, "input": str(target), "reference": str(opts.ref.resolve()) if opts.ref else None,
                  "reference_metrics": ref, "cohort": opts.cohort, "shots": by_shot}
        if changes:
            report["temporal_changes"] = changes
        missed = sum(row["status"] != "within-cohort" for shot in by_shot for row in shot["self_assessment"] if row["metric"] in limits)
        encoded = json.dumps(report, ensure_ascii=False, allow_nan=False, indent=2)
        if opts.out:
            opts.out.parent.mkdir(parents=True, exist_ok=True)
            opts.out.write_text(encoded + "\n", encoding="utf-8")
        if opts.table:
            opts.table.parent.mkdir(parents=True, exist_ok=True)
            opts.table.write_text(markdown(report), encoding="utf-8")
        fail = opts.strict and missed
        return summary("look", "target-missed" if fail else "ok", EXIT_TARGET_MISSED if fail else 0,
                       shots=len(by_shot), cohort_misses=missed, report=str(opts.out.resolve()) if opts.out else report,
                       table=str(opts.table.resolve()) if opts.table else None)
    except (OSError, ValueError, KeyError, ImageCms.PyCMSError) as exc:
        log(str(exc))
        return summary("look", "measurement-error", EXIT_ERROR, message=str(exc))
