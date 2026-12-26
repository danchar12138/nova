"""Record open task intent, or validate an edited brief."""
import html
import json
from pathlib import Path

from .contracts import Parser, UsageError, read_json
from .common import EXIT_ERROR, EXIT_TARGET_MISSED, EXIT_USAGE, log, summary
from .task_brief import compile_task, validate_task as validate


def cell(value):
    return html.escape(str(value)).replace("|", "\\|").replace("\n", " ")


def markdown(b):
    from .task_brief import markdown_task
    return markdown_task(b, cell)


def command_parser():
    p = Parser(prog="nova trial brief", description=__doc__, allow_abbrev=False)
    p.add_argument("project", type=Path)
    p.add_argument("request", nargs="?", help="quote the original one-sentence request")
    p.add_argument("--input-file", type=Path, help="read the request from a UTF-8 file")
    p.add_argument("--reference", help="record a user-provided reference path or source, without claiming measured statistics")
    p.add_argument("--check", action="store_true", help="validate existing brief.json without changing files")
    p.add_argument("--force", action="store_true", help="replace existing brief files")
    return p


def main(args):
    p = command_parser()
    checking = False
    try:
        opts = p.parse_args(args.rest)
        project = opts.project.resolve()
        if not (project / "nova.json").is_file():
            raise UsageError(f"missing nova.json in {project}; initialize the project with nova new")
        target, report = project / "brief.json", project / "brief.md"
        if opts.check:
            if any((opts.request, opts.input_file, opts.reference, opts.force)):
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
        b = compile_task(request)
        if opts.reference:
            b["references"].append({"id": "user-reference", "source": opts.reference, "status": "unverified"})
        problems = validate(b)
        if problems:
            for problem in problems:
                log(problem)
            return summary("brief", "invalid-draft", EXIT_TARGET_MISSED, errors=problems)
        target.write_text(json.dumps(b, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8", newline="\n")
        report.write_text(markdown(b), encoding="utf-8", newline="\n")
        mandatory = [r["id"] for r in b["requirements"] if r.get("tier") == "must" or r.get("origin") == "user"]
        return summary("brief", "ok", 0, brief=str(target), markdown=str(report), version=b["version"],
                       mandatory=mandatory)
    except (UsageError, ValueError, OSError) as exc:
        log(str(exc))
        rc = EXIT_USAGE if isinstance(exc, UsageError) else EXIT_TARGET_MISSED if checking and isinstance(exc, ValueError) else EXIT_ERROR
        return summary("brief", "error", rc, message=str(exc))
