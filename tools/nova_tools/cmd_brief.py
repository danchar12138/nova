"""Record open task intent, opt into domain guidance, or validate an edited brief."""
import html
import json
from pathlib import Path

from .cmd_shots import Parser, UsageError, read_json
from .common import EXIT_ERROR, EXIT_TARGET_MISSED, EXIT_USAGE, log, summary
from .look_brief import compile_brief, validate


def cell(value):
    return html.escape(str(value)).replace("|", "\\|").replace("\n", " ")


def markdown(b):
    if b.get("version") == 2:
        from .task_brief import markdown_task
        return markdown_task(b, cell)
    lines = ["# Visual brief", "", f"Request: {cell(b['request'])}", "",
             f"Domains: {', '.join(b['domains'])}; primary: {b['primary_domain']} ({b['assumptions']['domain_origin']}).", ""]
    lines.extend("- " + cell(s) for s in b["assumptions"]["review"])
    for title, key in (("Geography", "geography"), ("Lighting", "lighting"), ("Scale", "scale"),
                       ("Art direction", "art_direction"), ("Performance target", "performance")):
        lines.extend(["", f"## {title}", "", *[f"- `{k}`: {cell(v)}" for k, v in b[key].items()]])
    lines.extend(["", "Palette (sRGB): " + ", ".join(f"`{x}`" for x in b["palette"]), "", "## Camera plan", "",
                  "| View | Role | Focal mm | Range m | Intent |", "|---|---|---:|---:|---|"])
    lines.extend(f"| `{s['view']}` | {s['role']} | {s['focal_mm']} | {s['distance_m']} | {cell(s['intent'])} |" for s in b["shots"])
    lines.extend(["", "Implement these `view=` names in the project before running `nova shots --plan brief.json`.",
                  "", "## Implicit requirements", "", "| ID | Tier | Layer | Operator | Action | Evidence |", "|---|---|---|---|---|---|"])
    for r in b["requirements"]:
        lines.append("| " + " | ".join(cell(r[k]) for k in ("id", "tier", "layer", "operator", "action", "evidence")) + " |")
    lines.extend(["", "## Construction by layer", ""])
    lines.extend(f"- {layer['id']}: " + (", ".join(f"`{s['requirement']}`" for s in layer["steps"]) or "No automatic step; review applicability.") for layer in b["layers"])
    lines.extend(["", "## Asset sourcing", ""])
    lines.extend(f"- {cell(a['class'])} ({a['route']}): {cell(a['provenance'])}" for a in b["assets"])
    lines.extend(["", "## Reference features", ""])
    lines.extend(f"- `{r['region']}` / `{r['metric']}`: {cell(r['comparison'])} ({cell(r['source'])})" for r in b["references"])
    return "\n".join([*lines, ""])


def main(args):
    p = Parser(prog="nova brief", description=__doc__)
    p.add_argument("project", type=Path)
    p.add_argument("request", nargs="?", help="quote the original one-sentence request")
    p.add_argument("--input-file", type=Path, help="read the request from a UTF-8 file")
    p.add_argument("--guidance", choices=("domains",), help="opt into legacy domain methods and their assumptions")
    p.add_argument("--domain", action="append", choices=("nature", "indoor", "city"), help="opt into domain guidance for these domains; repeat for mixed scenes")
    p.add_argument("--reference", help="record a user-provided reference path or source, without claiming measured statistics")
    p.add_argument("--check", action="store_true", help="validate existing brief.json without changing files")
    p.add_argument("--force", action="store_true", help="replace existing brief files")
    checking = False
    try:
        opts = p.parse_args(args.rest)
        project = opts.project.resolve()
        if not (project / "nova.json").is_file():
            raise UsageError(f"missing nova.json in {project}; initialize the project with nova new")
        target, report = project / "brief.json", project / "brief.md"
        if opts.check:
            if any((opts.request, opts.input_file, opts.domain, opts.guidance, opts.reference, opts.force)):
                raise UsageError("--check does not take generation options")
            checking = True
        elif bool(opts.request) == bool(opts.input_file):
            raise UsageError("supply one request or --input-file")
        if checking:
            problems = validate(read_json(target))
            for problem in problems:
                log(problem)
            return summary("brief", "invalid" if problems else "ok", EXIT_TARGET_MISSED if problems else 0,
                           brief=str(target), errors=problems)
        request = opts.input_file.read_text(encoding="utf-8-sig").strip() if opts.input_file else opts.request.strip()
        if not request or len(request) > 4096:
            raise UsageError("request must contain 1..4096 characters")
        if target.is_symlink() or report.is_symlink() or target.is_dir() or report.is_dir():
            raise UsageError("brief outputs must be regular project files")
        if not opts.force and (target.exists() or report.exists()):
            raise UsageError("brief already exists; edit it, use --check, or explicitly replace it with --force")
        b = compile_brief(request, opts.domain, guidance=opts.guidance)
        if opts.reference:
            if b["version"] == 2:
                b["references"].append({"id": "user-reference", "source": opts.reference, "status": "unverified"})
            else:
                for r in b["references"]:
                    r["source"] = f"Provided reference (not measured): {opts.reference}"
        problems = validate(b)
        if problems:
            for problem in problems:
                log(problem)
            return summary("brief", "invalid-draft", EXIT_TARGET_MISSED, errors=problems)
        target.write_text(json.dumps(b, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8", newline="\n")
        report.write_text(markdown(b), encoding="utf-8", newline="\n")
        mandatory = [r["id"] for r in b["requirements"] if r.get("tier") == "must" or r.get("origin") == "user"]
        return summary("brief", "ok", 0, brief=str(target), markdown=str(report), version=b["version"],
                       domains=b.get("domains", []), mandatory=mandatory)
    except (UsageError, ValueError, OSError) as exc:
        log(str(exc))
        rc = EXIT_USAGE if isinstance(exc, UsageError) else EXIT_TARGET_MISSED if checking and isinstance(exc, ValueError) else EXIT_ERROR
        return summary("brief", "error", rc, message=str(exc))
