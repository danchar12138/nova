"""Open task intent, editable assumptions and evidence, independent of model providers."""
import math

from .cmd_shots import UsageError, validate_plan


def compile_task(request):
    """Preserve the user request without inferring genre, style, cameras or budgets."""
    return {"version": 2, "request": request,
            "requirements": [{"id": "user-request", "text": request, "origin": "user"}],
            "assumptions": [], "capabilities": [], "evidence": [], "shots": [],
            "assets": [], "references": [], "performance": {}, "extensions": {}}


def validate_task(brief):
    """Check structure and provenance links. This does not certify evidence or quality."""
    errors = []
    def expect(ok, message):
        if not ok:
            errors.append(message)
        return bool(ok)
    def text(value):
        return isinstance(value, str) and bool(value.strip())
    def rows(key):
        value = brief.get(key)
        if not expect(isinstance(value, list), f"{key}: expected an array"):
            return []
        result, seen = [], set()
        for row in value:
            if not expect(isinstance(row, dict), f"{key}: expected object entries"):
                continue
            ident = row.get("id")
            if expect(text(ident) and ident not in seen, f"{key}: nonempty distinct IDs required"):
                seen.add(ident)
            result.append(row)
        return result

    if not isinstance(brief, dict):
        return ["brief: expected an object"]
    expect(type(brief.get("version")) is int and brief["version"] == 2, "version: expected 2")
    request = brief.get("request")
    request_ok = expect(text(request) and len(request) <= 4096, "request: preserve 1..4096 characters of user intent")
    required = rows("requirements")
    expect(bool(required), "requirements: preserve the user request")
    for row in required:
        expect(row.get("origin") == "user" and text(row.get("text")) and request_ok and row["text"] in request,
               "requirements: user text must be a verbatim part of request; put model choices in assumptions")
    expect(any(row.get("text") == request for row in required), "requirements: retain the complete original request")
    for row in rows("assumptions"):
        expect(text(row.get("text")) and text(row.get("reason")), "assumptions: text and reason required")
    evidence = rows("evidence")
    evidence_ids = {r["id"] for r in evidence if text(r.get("id"))}
    for row in evidence:
        expect(text(row.get("kind")) and text(row.get("source")) and row.get("status") in ("unverified", "observed"),
               "evidence: kind, source and unverified/observed status required; validation is not certification")
    for row in rows("capabilities"):
        status, linked = row.get("status"), row.get("evidence", [])
        linked_ok = isinstance(linked, list) and all(text(i) and i in evidence_ids for i in linked)
        expect(status in ("unknown", "available", "unavailable") and linked_ok and (status == "unknown" or bool(linked)),
               "capabilities: available/unavailable needs linked evidence; otherwise use unknown")
    for row in rows("assets"):
        expect(text(row.get("source")), "assets: record a project-selected source")
    for row in rows("references"):
        expect(text(row.get("source")), "references: record a project-selected source")
    shots = brief.get("shots")
    if expect(isinstance(shots, list), "shots: expected an array") and shots:
        try:
            validate_plan({"version": 2, "shots": shots})
        except UsageError as exc:
            errors.append(f"shots: {exc}")
    performance = brief.get("performance")
    if expect(isinstance(performance, dict), "performance: expected an object"):
        fps = performance.get("target_fps")
        expect(fps is None or (type(fps) in (int, float) and math.isfinite(fps) and fps > 0),
               "performance.target_fps: use a positive finite explicit target or null")
    palette = brief.get("palette")
    if palette is not None:
        import re
        expect(isinstance(palette, list) and bool(palette) and all(isinstance(c, str) and
               re.fullmatch(r"#[0-9a-fA-F]{6}", c) for c in palette), "palette: expected explicit #RRGGBB swatches")
    expect(isinstance(brief.get("extensions"), dict), "extensions: expected an open object")
    return errors


def markdown_task(brief, cell):
    """Render open sections without turning absent choices into requirements."""
    lines = ["# Task brief", "", cell(brief["request"]), "",
             "Only the request is user intent. Model choices belong in editable assumptions.",
             "Schema validation does not verify execution, physics, image quality or independent review."]
    for title, key in (("User requirements", "requirements"), ("Editable assumptions", "assumptions"),
                       ("Capabilities", "capabilities"), ("Evidence", "evidence"), ("Project views", "shots"),
                       ("Project assets", "assets"), ("Optional references", "references")):
        lines.extend(["", f"## {title}", ""])
        lines.extend(["- " + cell(row) for row in brief[key]] or ["No entries supplied."])
    lines.extend(["", "## Explicit performance targets", "", cell(brief["performance"]), "",
                  "## Extensions", "", cell(brief["extensions"]), ""])
    return "\n".join(lines)
