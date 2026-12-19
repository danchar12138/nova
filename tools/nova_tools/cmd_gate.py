"""Run the brief, layer/shot, asset and performance gates without replacing evidence."""
from pathlib import Path
import sys
import tempfile

from .asset_validate import collect
from .cmd_shots import Parser, UsageError, read_json
from .cmd_look import cohort_files
from .common import EXIT_ENV, EXIT_TARGET_MISSED, EXIT_USAGE, log, summary
from .look_acceptance import nova


def main(args):
    parser = Parser(prog="nova gate", description=__doc__)
    parser.add_argument("project", type=Path)
    parser.add_argument("--shots", required=True, type=Path)
    parser.add_argument("--cohort", choices=tuple(cohort_files()))
    parser.add_argument("--frames", type=int, default=120)
    if args.rest in (["-h"], ["--help"]):
        parser.print_help(file=sys.stderr)
        return summary("gate", "help", 0)
    try:
        opts = parser.parse_args(args.rest)
        project, shots = opts.project.resolve(), opts.shots.resolve()
        if not 2 <= opts.frames <= 100000 or not (project / "nova.json").is_file():
            raise UsageError("expected an initialized project and 2..100000 frames")
        captures = read_json(shots)
        if Path(captures["project"]).resolve() != project or not captures["shots"]:
            raise UsageError("shots manifest must identify this project and contain captures")
    except (OSError, ValueError, AttributeError, TypeError, KeyError) as exc:
        log(str(exc))
        return summary("gate", "usage-error", EXIT_USAGE, message=str(exc))

    results = {}

    def stage(name, why, code, ok, **evidence):
        results[name] = {"ok": bool(ok), "exit": code, "reason": why, **evidence}

    brief_rc, brief_out = nova("brief", project, "--check")
    stage("brief", "valid project brief" if brief_rc == 0 else "missing or invalid brief", brief_rc, brief_rc == 0,
          errors=brief_out.get("errors", []))
    try:
        from .cmd_look import inputs
        from .cmd_shots import validate_plan
        shots_by_id, _ = inputs(shots, None)
        validate_plan(captures)
        required = {"beauty", "clay", "look-depth-ao", "look-instance", "look-material"}
        lacking = [shot["id"] for shot in shots_by_id if not required <= shot["images"].keys() or
                   any(not (shots.parent / shot["images"][key]).is_file() for key in required & shot["images"].keys())]
        expected = read_json(project / "brief.json")["shots"] if brief_rc == 0 else []
        # Avoid scoring a subset or substituting more favorable views for the authored plan.
        key = lambda shot: (shot["id"], shot["role"], shot["view"], shot.get("frame", 30))
        matching = bool(expected) and {key(shot) for shot in expected} == {key(shot) for shot in shots_by_id}
        stage("coverage", "standard diagnostics and authored views" if not lacking and matching else "missing diagnostics or shot plan differs",
              0, not lacking and matching, missing_diagnostics=lacking)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        stage("coverage", str(exc), EXIT_TARGET_MISSED, False)
    if results["coverage"]["ok"]:
        cohort = ["--cohort", opts.cohort] if opts.cohort else []
        with tempfile.TemporaryDirectory(prefix="nova-gate-") as tmp:
            rc, _ = nova("look", shots, "--brief", project / "brief.json", "--out", Path(tmp) / "look.json",
                         *cohort, *(["--strict"] if cohort else []), timeout=1200)
        stage("look", "objective image checks" if cohort else "measurement only: no calibrated cohort selected", rc, rc == 0)
    else:
        cohort = []
        stage("look", "blocked by missing coverage", EXIT_TARGET_MISSED, False)

    assets = project / "assets"
    if assets.is_dir() and collect([str(assets)]):
        rc, report = nova("asset", "doctor", assets, timeout=1200)
        stage("assets", "asset doctor requires no errors or warnings", rc, rc == 0 and report.get("errors") == report.get("warnings") == 0,
              files=report.get("files"), errors=report.get("errors"), warnings=report.get("warnings"))
    else:
        stage("assets", "not applicable: no supported files in the assets directory", 0, True)
    review_args = ["--shots", shots, *cohort] if results["coverage"]["ok"] else []
    rc, report = nova("review", project, "--strict", f"frames={opts.frames}", *review_args, timeout=1200)
    counts = report.get("counts", {})
    ids = [r["id"] for r in report.get("findings", []) if r["severity"] in ("error", "warn")]
    stage("review", "runtime layers, visual guardrails and frame budget", rc,
          rc == 0 and report.get("ran") is True and counts.get("error") == counts.get("warn") == 0, findings=ids)
    rc, bench = nova("bench", project, "runs=3", f"frames={opts.frames}", timeout=3600)
    stage("benchmark", "configured benchmark limits", rc, rc == 0 and bench.get("frame_ms", {}).get("p50", 0) not in (None, 0),
          frame_ms=bench.get("frame_ms"), vram_mb=bench.get("vram_mb"), exceeded=bench.get("exceeded", []))
    failed = [name for name, detail in results.items() if not detail["ok"]]
    for name in failed:
        log(f"gate {name}: {results[name]['reason']}")
    code = EXIT_ENV if any(r["exit"] == EXIT_ENV for r in results.values()) else EXIT_TARGET_MISSED if failed else 0
    return summary("gate", "failed" if failed else "ok", code, failed=failed, stages=results)
