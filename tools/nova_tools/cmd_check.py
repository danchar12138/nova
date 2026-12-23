"""nova check <project>: TypeScript type check (tsc) and nova.json validation.

Diagnostics are printed as `file:line:col: error TSnnnn: message` on stderr and listed in the JSON summary. Exit code 1
when anything is wrong, 4 when the portable Node/TypeScript download is missing, 5 on usage errors.
"""
import json
import re
from pathlib import Path

from .common import EXIT_ENV, EXIT_ERROR, EXIT_OK, EXIT_USAGE, REPO, log, run, summary

TSC_LINE = re.compile(r"^(?P<file>.+?)\((?P<line>\d+),(?P<col>\d+)\): (?P<sev>error|warning) (?P<code>TS\d+): (?P<msg>.*)$")


def node_exe():
    found = sorted((REPO / "third_party" / "_downloads" / "node").glob("node-*/node.exe"))
    return found[-1] if found else None


def tsc_js():
    path = REPO / "third_party" / "_downloads" / "typescript" / "package" / "bin" / "tsc"
    return path if path.exists() else None


def check_text_damage(project):
    node = node_exe()
    tsc = tsc_js()
    if not node or not tsc:
        return []
    script = Path(__file__).with_name("text_damage.cjs")
    rc, out = run([str(node), str(script), str(tsc.parent.parent / "lib" / "typescript.js"), str(project)], cwd=project, timeout=60)
    if rc:
        return [{"file": str(project / "tsconfig.json"), "line": 1, "column": 1, "severity": "warning",
                 "code": "NOVA-TEXT-SCAN", "message": "source text scan unavailable: " + out.strip()[-300:]}]
    try:
        return json.loads(out)
    except json.JSONDecodeError:
        return [{"file": str(project / "tsconfig.json"), "line": 1, "column": 1, "severity": "warning",
                 "code": "NOVA-TEXT-SCAN", "message": "source text scan returned invalid data"}]


def run_tsc(tsconfig, cwd):
    """Returns (exit code, diagnostics list, raw output) or raises RuntimeError when the toolchain is missing."""
    node, tsc = node_exe(), tsc_js()
    if not node or not tsc:
        raise RuntimeError("portable Node/TypeScript not found in third_party/_downloads: run `nova fetch`")
    rc, out = run([str(node), str(tsc), "-p", str(tsconfig), "--noEmit", "--pretty", "false"], cwd=cwd, timeout=300)
    return rc, parse_tsc_output(out, cwd, tsconfig), out


def parse_tsc_output(out, cwd, tsconfig):
    """Group pretty=false diagnostic chains without treating overloads as additional errors."""
    diagnostics = []
    details = []

    def finish():
        if details:
            diagnostics[-1]['message'] = '\n'.join(details)
            details.clear()

    for line in out.splitlines():
        if line.startswith((' ', '\t')) and details:
            details.append(line)
            continue
        finish()
        m = TSC_LINE.match(line.strip())
        if not m:
            # Unlocated option and project errors can accompany ordinary source errors.
            # The config is the invocation context, not a compiler-provided source span.
            global_error = re.fullmatch(r'(error|warning) (TS[0-9]+): (.*)', line.strip())
            if global_error:
                severity, code, message = global_error.groups()
                diagnostics.append({'file': Path(tsconfig).resolve().as_posix(), 'line': 1, 'column': 1,
                                    'scope': 'compiler', 'severity': severity, 'code': code, 'message': message})
                details.append(message)
            continue
        file = Path(m["file"])
        if not file.is_absolute():
            file = Path(cwd) / file
        diagnostics.append({"file": file.resolve().as_posix(), "line": int(m["line"]), "column": int(m["col"]),
                            "severity": m["sev"], "code": m["code"], "message": m["msg"]})
        details.append(m['msg'])
    finish()
    return diagnostics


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


def main(args):
    rest = list(args.rest)
    if not rest or rest[0].startswith("-"):
        log("usage: nova check <project>")
        return summary("check", "usage-error", EXIT_USAGE)
    project = Path(rest[0]).resolve()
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
            rc, found, raw = run_tsc(tsconfig, project)
        except RuntimeError as exc:
            log(str(exc))
            return summary("check", "environment", EXIT_ENV, message=str(exc), context=context, diagnostics=diagnostics)
        diagnostics.extend(found)
        if rc != 0 and not found:
            diagnostics.append({"file": tsconfig.as_posix(), "line": 1, "column": 1, "severity": "error", "code": "TSC",
                                "message": raw.strip()[-800:] or f"tsc exited with code {rc}"})
        diagnostics.extend(check_text_damage(project))
    for d in diagnostics:
        location = 'compiler' if d.get('scope') == 'compiler' else f"{d['file']}:{d['line']}:{d['column']}"
        log(f"{location}: {d['severity']} {d['code']}: {d['message']}")
    errors = [d for d in diagnostics if d["severity"] == "error"]
    if errors:
        return summary("check", "failed", EXIT_ERROR, errors=len(errors), diagnostics=diagnostics, context=context)
    return summary("check", "ok", EXIT_OK, errors=0, diagnostics=diagnostics, context=context)
