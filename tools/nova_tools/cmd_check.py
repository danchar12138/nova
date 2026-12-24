"""nova check <project>: TypeScript compiler diagnostics and nova.json validation.

Diagnostics are printed as `file:line:col: error TSnnnn: message` on stderr and listed in the JSON summary. Exit code 1
when anything is wrong, 4 when the portable Node/TypeScript download is missing, 5 on usage errors.
"""
import json
from pathlib import Path

from .common import EXIT_ENV, EXIT_ERROR, EXIT_OK, EXIT_USAGE, REPO, log, run, summary


def node_exe():
    found = sorted((REPO / "third_party" / "_downloads" / "node").glob("node-*/node.exe"))
    return found[-1] if found else None


def tsc_js():
    path = REPO / "third_party" / "_downloads" / "typescript" / "package" / "lib" / "typescript.js"
    return path if path.exists() else None


def run_tsc(tsconfig, cwd, *, inspect=False, entry=None):
    """Check once, preserving structured compiler locations and full diagnostic chains."""
    node, tsc = node_exe(), tsc_js()
    if not node or not tsc:
        raise RuntimeError("portable Node/TypeScript not found in third_party/_downloads: run `nova fetch`")
    script = Path(__file__).with_name("check_project.cjs")
    rc, out = run([str(node), str(script), str(tsc), str(tsconfig),
                   str(REPO), "project" if inspect else "library", entry or ""], cwd=cwd, timeout=300)
    if rc:
        raise RuntimeError(out.strip()[-800:] or f"TypeScript compiler exited with code {rc}")
    try:
        return json.loads(out)
    except json.JSONDecodeError as exc:
        raise RuntimeError("Invalid TypeScript diagnostic output: " + out.strip()[-300:]) from exc


def project_context(project):
    """One compact static snapshot. Relative paths use the indicated root, never the caller's cwd."""
    version = REPO / 'VERSION'
    return dict(scope='static-check', engine_root=REPO.resolve().as_posix(),
                version=version.read_text(encoding='utf-8').strip() if version.is_file() else None,
                cli='tools/nova.py', project_root=project.as_posix(),
                config='nova.json' if (project / 'nova.json').is_file() else None,
                tsconfig='tsconfig.json' if (project / 'tsconfig.json').is_file() else None,
                entry=None, entry_source=None, entry_is_file=None)


def check_nova_json(project, context=None):
    path = project / "nova.json"
    if not path.exists():
        return []
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError) as exc:
        return [{"file": path.as_posix(), "line": 1, "column": 1, "severity": "error", "code": "NOVA-JSON",
                 "message": f"cannot read nova.json as UTF-8: {exc}"}]
    except json.JSONDecodeError as exc:
        return [{"file": path.as_posix(), "line": exc.lineno, "column": exc.colno, "severity": "error", "code": "NOVA-JSON",
                 "message": f"nova.json is not valid JSON: {exc.msg}"}]
    problems = []
    if not isinstance(doc, dict):
        problems.append("nova.json must contain a JSON object")
    else:
        from .cmd_package import graphics_config
        try:
            graphics_config(doc)
        except ValueError as exc:
            problems.append(str(exc))
        entry = doc.get("entry", "src/main.ts")
        if not isinstance(entry, str):
            problems.append("nova.json: 'entry' must be a string")
        elif not entry or chr(0) in entry:
            problems.append("nova.json: 'entry' must be a non-empty file path without NUL")
        else:
            target = project / entry
            try:
                is_file = target.is_file()
                if not is_file:
                    reason = 'is not a file' if target.exists() else 'does not exist'
                    problems.append(f"nova.json: entry '{entry}' {reason}")
            except (OSError, ValueError) as exc:
                is_file = False
                problems.append(f"nova.json: cannot inspect entry '{entry}': {exc}")
            if context is not None:
                context.update(entry=entry, entry_source='nova.json' if 'entry' in doc else 'default',
                               entry_is_file=is_file)
    return [{"file": path.as_posix(), "line": 1, "column": 1, "severity": "error", "code": "NOVA-JSON", "message": m}
            for m in problems]


def command_parser():
    from .contracts import Parser
    p = Parser(prog='nova check', description='Check configuration, entry and TypeScript. Diagnostics link to the actual declaration.')
    p.add_argument('project', type=Path)
    return p


def main(args):
    project = command_parser().parse_args(args.rest).project.resolve()
    if not project.is_dir():
        log(f"project directory does not exist: {project}")
        return summary("check", "usage-error", EXIT_USAGE, message=f"no such directory: {project}")
    context = project_context(project)
    diagnostics = check_nova_json(project, context)
    tsconfig = project / "tsconfig.json"
    if not tsconfig.is_file():
        diagnostics.append({"file": project.as_posix(), "line": 1, "column": 1, "severity": "error", "code": "NOVA-TSCONFIG",
                            "message": "tsconfig.json is missing or not a file (it should extend lib/tsconfig.base.json of the engine)"})
    else:
        try:
            diagnostics.extend(run_tsc(tsconfig, project, inspect=True,
                                       entry=context['entry'] if context['entry_is_file'] else None))
        except RuntimeError as exc:
            log(str(exc))
            return summary("check", "environment", EXIT_ENV, message=str(exc), context=context, diagnostics=diagnostics)
    for d in diagnostics:
        location = 'compiler' if d.get('scope') == 'compiler' else f"{d['file']}:{d['line']}:{d['column']}"
        log(f"{location}: {d['severity']} {d['code']}: {d['message']}")
        api = d.get('api')
        if api and 'signature' in api:
            role = 'candidate' if api.get('candidate') else 'declaration'
            log(f"  {role}: {api['file']}:{api['line']}:{api['column']} {api['name']}{api['signature']}"
                + (' - ' + api['note'] if api.get('note') else ''))
    errors = [d for d in diagnostics if d["severity"] == "error"]
    if errors:
        return summary("check", "failed", EXIT_ERROR, errors=len(errors), diagnostics=diagnostics, context=context)
    return summary("check", "ok", EXIT_OK, errors=0, diagnostics=diagnostics, context=context)
