"""Run a project-owned Blender Python script in a clean background process."""
import argparse
import math
import os
import shutil
import subprocess
from pathlib import Path

from .asset_validate import validate
from .common import EXIT_CHECK_FAILED, EXIT_ENV, EXIT_ERROR, EXIT_OK, EXIT_USAGE, log, summary


def find_blender(explicit=None):
    candidates = [explicit, os.environ.get("BLENDER_EXE"), os.environ.get("BLENDER"), shutil.which("blender")]
    for candidate in candidates:
        if not candidate:
            continue
        path = Path(candidate).expanduser()
        if path.is_file():
            return path.resolve()
    return None


def parse(argv):
    parser = argparse.ArgumentParser(prog="nova blender", description="run a Blender Python script headlessly and inspect exported glTF assets")
    parser.add_argument("script", type=Path)
    parser.add_argument("--out", required=True, type=Path, help="output directory made available as NOVA_OUTPUT_DIR")
    parser.add_argument("--project", type=Path, help="optional project directory made available as NOVA_PROJECT_DIR")
    parser.add_argument("--exe", help="Blender executable, or use BLENDER_EXE / BLENDER / PATH")
    parser.add_argument("--timeout", type=float, default=600, help="maximum runtime in seconds (default 600)")
    return parser.parse_args(argv)


def main(args):
    try:
        opts = parse(args.rest)
    except SystemExit as exc:
        return summary("blender", "help" if exc.code == 0 else "usage-error", EXIT_OK if exc.code == 0 else EXIT_USAGE)

    script = opts.script.expanduser().resolve()
    out = opts.out.expanduser().resolve()
    project = opts.project.expanduser().resolve() if opts.project else None
    if not script.is_file() or script.suffix.lower() != ".py":
        log("script must be an existing .py file")
        return summary("blender", "bad-script", EXIT_USAGE, script=str(script))
    if project is not None and not project.is_dir():
        log("project directory does not exist")
        return summary("blender", "bad-project", EXIT_USAGE, project=str(project))
    if not math.isfinite(opts.timeout) or opts.timeout <= 0:
        log("timeout must be positive")
        return summary("blender", "bad-timeout", EXIT_USAGE)
    blender = find_blender(opts.exe)
    if blender is None:
        log("Blender was not found. Pass --exe or set BLENDER_EXE to an existing executable.")
        return summary("blender", "not-found", EXIT_ENV)

    try:
        out.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        log(f"cannot create output directory: {exc}")
        return summary("blender", "bad-output", EXIT_USAGE, out=str(out))
    env = dict(os.environ)
    env["NOVA_OUTPUT_DIR"] = str(out)
    if project is not None:
        env["NOVA_PROJECT_DIR"] = str(project)
    else:
        env.pop("NOVA_PROJECT_DIR", None)
    command = [str(blender), "--background", "--factory-startup", "--python-exit-code", "1", "--python", str(script)]
    log(f"running Blender headlessly with {blender}")
    try:
        proc = subprocess.run(command, cwd=str(project or script.parent), env=env, stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, encoding="utf-8", errors="replace", timeout=opts.timeout)
    except subprocess.TimeoutExpired as exc:
        text = exc.stdout or ""
        if isinstance(text, bytes):
            text = text.decode("utf-8", errors="replace")
        log((text or "")[-3000:])
        return summary("blender", "timeout", EXIT_ERROR, timeout_s=opts.timeout)
    except OSError as exc:
        log(f"could not start Blender: {exc}")
        return summary("blender", "launch-failed", EXIT_ENV, message=str(exc))

    text = proc.stdout or ""
    if text.strip():
        log(text[-5000:])
    if proc.returncode != 0:
        return summary("blender", "script-failed", EXIT_ERROR, blender_exit=proc.returncode)

    files = sorted(p for p in out.rglob("*") if p.is_file())
    if not files:
        log("Blender completed without writing any files to the output directory")
        return summary("blender", "empty-output", EXIT_CHECK_FAILED, out=str(out))
    models = [p for p in files if p.suffix.lower() in (".gltf", ".glb")]
    reports = [validate(p) for p in models]
    for report in reports:
        data = report.to_json()
        log(f"{report.path}: {data['counts']['error']} errors, {data['counts']['warning']} warnings, {data['counts']['info']} notes")
        for finding in report.findings:
            log(f"  [{finding['severity']}] {finding['code']} @ {finding['where']}: {finding['message']}")
    errors = sum(len(report.errors) for report in reports)
    warnings = sum(1 for report in reports for finding in report.findings if finding["severity"] == "warning")
    if errors:
        return summary("blender", "failed-validation", EXIT_CHECK_FAILED, out=str(out), files=len(files), models=len(models), errors=errors, warnings=warnings)
    return summary("blender", "ok", EXIT_OK, out=str(out), files=len(files), models=len(models), errors=0, warnings=warnings)
