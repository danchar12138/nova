"""Run an authored input replay and retain local first-candidate and delivery evidence."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import time
import tempfile

from .assessment import technical_assessment, run_coverage
from .contracts import Parser, UsageError, read_json
from .common import EXIT_ENV, EXIT_ERROR, EXIT_USAGE, REPO, summary
from .engine_run import exe_path, run_engine
from .project_inputs import EXCLUDED_ROOTS, file_digest, inventory
from .task_brief import validate_task
from .trial_audit import audit, replay_receipt, validate_links, validate_usage
from .version import source_version


def digest(data):
    return hashlib.sha256(data).hexdigest()


def replay_frames(plan):
    if not isinstance(plan, dict) or type(plan.get("version")) is not int or plan["version"] != 1:
        raise UsageError("expected a v1 input replay")
    end = 0
    for name in ("events", "checks"):
        rows = plan.get(name)
        if not isinstance(rows, list) or not rows:
            raise UsageError(f"gameplay trial requires nonempty {name}")
        previous = 0
        for row in rows:
            frame = row.get("frame") if isinstance(row, dict) else None
            if type(frame) is not int or not 1 <= frame <= 1000000 or frame < previous:
                raise UsageError(f"{name}: ordered integer frames in 1..1000000 required")
            if name == "checks" and (not isinstance(row.get("eval"), str) or not row["eval"].strip() or "equals" not in row):
                raise UsageError("each replay check needs eval and equals")
            previous = frame
            end = max(end, frame)
    if plan["checks"][-1]["frame"] < plan["events"][-1]["frame"]:
        raise UsageError("add a check at or after the last input event")
    return end


def same_value(left, right):
    """Match JSON types recursively; the engine treats numeric 1 and 1.0 alike, but not true and 1."""
    if type(left) is not type(right):
        return type(left) in (float, int) and type(right) in (float, int) and left == right
    if isinstance(left, dict):
        return left.keys() == right.keys() and all(same_value(left[k], right[k]) for k in left)
    if isinstance(left, list):
        return len(left) == len(right) and all(same_value(a, b) for a, b in zip(left, right))
    return left == right


def coverage(plan, result):
    """Match ordered assertions, including multiple checks in one frame and typed values."""
    report = result.get("replay")
    if not isinstance(report, dict):
        return False
    actual = report.get("results")
    wanted = plan["checks"]
    if (not isinstance(actual, list) or len(actual) != len(wanted) or type(report.get("checks")) is not int
            or report["checks"] != len(wanted)):
        return False
    for row, check in zip(actual, wanted):
        if (not isinstance(row, dict) or type(row.get("frame")) is not int or row["frame"] != check["frame"] or row.get("eval") != check["eval"]
                or "expected" not in row or "actual" not in row or "evaluation_error" in row or row.get("ok") is not True
                or not same_value(row["actual"], row["expected"])
                or json.dumps(row["expected"], sort_keys=True) != json.dumps(check["equals"], sort_keys=True)):
            return False
    return type(report.get("failed")) is int and report["failed"] == 0


def snapshot(project, replay, folder=None):
    entry = (project / read_json(project / "nova.json").get("entry", "src/main.ts")).resolve()
    if not entry.is_relative_to(project) or ".nova" in entry.relative_to(project).parts:
        raise UsageError("trial needs a project-local entry file")
    hashes = inventory(project, destination=folder)
    if entry.relative_to(project).as_posix() not in hashes or replay.relative_to(project).as_posix() not in hashes:
        raise UsageError("trial entry and replay must be included project inputs")
    return hashes


def runtime_snapshot(folder=None):
    """Record the executed binary and readable engine/shader sources."""
    library = folder / "library" if folder else None
    if library is not None:
        library.mkdir(parents=True, exist_ok=True)
    files = {}
    for name in ("engine", "shaders"):
        source = REPO / name
        if not source.is_dir():
            continue
        destination = library / name if library is not None else None
        for relative, digest in inventory(source, destination=destination).items():
            files[f"{name}/{relative}"] = digest
    return {"version": source_version(), "binary_sha256": file_digest(exe_path()), "library": files}


def runtime_identity(value):
    return digest(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf8"))


def verify_saved_runtime(folder, row):
    library = folder / "runtime/library"
    if library.resolve() != library:
        raise UsageError("previous trial library snapshot cannot follow a link")
    value = row.get("runtime")
    if (not isinstance(value, dict) or value.get("version") != row["version"] or
            value.get("binary_sha256") != row.get("binary_sha256") or not isinstance(value.get("library"), dict) or
            row.get("runtime_sha256") != runtime_identity(value) or
            inventory(folder / "runtime/library") != value["library"]):
        raise UsageError("previous trial runtime provenance or library snapshot has changed")


def history(root, key, version):
    """Incomplete staging folders never acquire an attempt number."""
    reports = []
    if not root.exists():
        return reports
    for path in sorted(root.iterdir()):
        if not path.name.isdigit():
            continue
        index = len(reports) + 1
        if path.name != f"{index:06d}" or path.resolve() != path:
            raise UsageError("inconsistent trial history numbering or linked directory")
        if (path / "report.json").resolve() != path / "report.json":
            raise UsageError("trial report cannot follow a link")
        row = read_json(path / "report.json")
        if (not isinstance(row, dict) or type(row.get("attempt")) is not int or row["attempt"] != index or row.get("request_sha256") != key
                or row.get("version") != version or not isinstance(row.get("replay_sha256"), str)):
            raise UsageError("inconsistent trial history")
        schema = row.get("schema", 1)
        if type(schema) is not int or schema not in (1, 2, 3, 4, 5, 6):
            raise UsageError("unknown trial history schema")
        if row["runnable"] or schema >= 3:
            shot = path / "capture.png"
            if (shot.resolve() != shot or (file_digest(shot) if shot.exists() else None) != row.get("capture_sha256")
                    or (row["runnable"] and not shot.is_file())):
                raise UsageError("previous capture has changed")
        source = path / "source"
        if schema >= 3:
            if source.resolve() != source or inventory(source) != row["source"]:
                raise UsageError("previous source inventory has changed")
        elif row["runnable"] or schema == 2:
            for name, expected in row["source"].items():
                saved = (source / name).resolve()
                if not saved.is_relative_to(source) or file_digest(saved) != expected:
                    raise UsageError("previous source snapshot has changed")
        if schema >= 2:
            replay = row.get("replay_path")
            if not isinstance(replay, str) or row["source"].get(replay) != row["replay_sha256"]:
                raise UsageError("previous replay provenance has changed")
        if schema >= 3:
            verify_saved_runtime(path, row)
            verify_attempt(path, row, reports)
        reports.append(row)
    return reports


def dispatch_coverage(plan, result, schema):
    if schema < 5:
        return True  # Historical rows predate runtime dispatch receipts.
    report = result.get("replay")
    expected = {"protocol": 1, "events_planned": len(plan["events"]), "events_queued": len(plan["events"]),
                "checks_planned": len(plan["checks"]), "checks": len(plan["checks"])}
    if schema >= 6:
        expected["events_frame_ack"] = len(plan["events"])
    return (isinstance(report, dict) and report.get("complete") is True
            and all(type(report.get(k)) is int and report[k] == v for k, v in expected.items()))


def diagnostics(plan, result, code, frames, stable, captured, *, runtime_stable=None, schema=6):
    """Describe local execution failures without assigning visual or independent quality."""
    issues = []
    for kind, ok, actual in (
            ("engine_exit", code == 0, code),
            ("frame_count", result.get("frames") == frames, result.get("frames")),
            ("script_fault", result.get("script", {}).get("faulted") is False, result.get("script")),
            ("capture_missing", captured, None), ("inputs_changed", stable, None),
            ("engine_result", result.get("result") == "ok" and result.get("exit") == 0, result.get("result")),
            ("not_deterministic", result.get("deterministic") is True, result.get("deterministic")),
            ("validation_errors", result.get("validation", {}).get("errors") == 0, result.get("validation"))):
        if not ok:
            issues.append({"kind": kind, "actual": actual})
    if not commands_clean(result):
        issues.append({"kind": "gpu_command_errors", "actual": result["gpu_command_errors"]})
    if runtime_stable is False:
        issues.append({"kind": "runtime_inputs_changed", "actual": False})
    if not dispatch_coverage(plan, result, schema):
        issues.append({"kind": "replay_dispatch", "events_expected": len(plan["events"]), "checks_expected": len(plan["checks"]),
                       "actual": replay_receipt({"schema": schema, "result": result})})
    observed = result.get("replay", {}).get("results", [])
    if not isinstance(observed, list):
        observed = []
    for index, check in enumerate(plan["checks"]):
        row = observed[index] if index < len(observed) else None
        single = {"replay": {"checks": 1, "failed": 0, "results": [row]}}
        if not coverage({"checks": [check]}, single):
            issues.append({"kind": "replay_check", "index": index, "frame": check["frame"],
                           "eval": check["eval"], "expected": check["equals"], "observed": row})
    if not coverage(plan, result) and not any(issue["kind"] == "replay_check" for issue in issues):
        issues.append({"kind": "replay_coverage", "actual": result.get("replay")})
    return issues


def commands_clean(result):
    # Older runs did not report this counter; preserve historical outcomes, not a claim of zero errors.
    return "gpu_command_errors" not in result or (type(result["gpu_command_errors"]) is int and result["gpu_command_errors"] == 0)


def outcome(plan, result, code, frames, stable, captured, *, schema=6):
    runnable = (code in (0, 2) and commands_clean(result) and result.get("frames") == frames and result.get("script", {}).get("faulted") is False
                and captured and stable)
    passed = (runnable and code == 0 and result.get("exit") == 0 and result.get("result") == "ok"
              and result.get("deterministic") is True and result.get("validation", {}).get("errors") == 0
              and coverage(plan, result) and dispatch_coverage(plan, result, schema))
    return runnable, passed


def verify_attempt(folder, row, previous):
    """Reconcile recorded outcome and diagnostics with retained inputs; not a signature or re-execution."""
    source = folder / "source"
    brief = read_json(source / "brief.json")
    if validate_task(brief) or digest(brief["request"].encode("utf8")) != row["request_sha256"]:
        raise UsageError("previous trial brief does not match the request")
    plan = read_json(source / row["replay_path"])
    frames = replay_frames(plan)
    if not all(type(row.get(k)) is bool for k in ("stable_project_inputs", "stable_runtime_inputs")):
        raise UsageError("invalid trial stability observations")
    if row["schema"] >= 4:
        validate_links(plan, brief)
        if row["declared_usage"] is not None:
            validate_usage(row["declared_usage"], previous)
        log = folder / "engine.log"
        if log.resolve() != log or file_digest(log) != row["log_sha256"]:
            raise UsageError("previous trial log has changed")
        if type(row.get("final_requested")) is not bool or row["delivery"] != (row["passed"] and row["final_requested"]):
            raise UsageError("previous trial delivery contradicts the request")
    stable = row["stable_project_inputs"] and row["stable_runtime_inputs"]
    shot = folder / "capture.png"
    captured = shot.is_file() and shot.stat().st_size > 0
    args = (plan, row["result"], row["engine_exit"], frames, stable, captured)
    runnable, passed = outcome(*args, schema=row["schema"])
    first = next((r["attempt"] for r in previous if r["runnable"]), None)
    same_plan = [r for r in previous if r["replay_sha256"] == row["replay_sha256"]]
    same = next((r["attempt"] for r in same_plan if r["runnable"]), None)
    replay_ids = list(dict.fromkeys(r["replay_sha256"] for r in [*previous, row]))
    baseline = previous[same - 1].get("runtime_sha256") if same is not None else None
    matches = row["runtime_sha256"] == baseline if baseline else None
    if (row["runnable"] is not runnable or row["passed"] is not passed or row["stable_inputs"] is not stable
            or type(row["delivery"]) is not bool or (row["delivery"] and not passed)
            or ((row["delivery"] or row.get("final_requested")) and same is None)
            or row["runtime_matches_first_in_plan"] is not matches
            or row["plan_attempt"] != len(same_plan) + 1 or row["replay_revision"] != replay_ids.index(row["replay_sha256"]) + 1
            or row["first_runnable"] != (first or (row["attempt"] if runnable else None))
            or row["first_runnable_in_plan"] != (same or (row["attempt"] if runnable else None))
            or row["findings"] != diagnostics(*args, schema=row["schema"], runtime_stable=row["stable_runtime_inputs"])):
        raise UsageError("previous trial outcome contradicts retained evidence")


def describe_history(root, reports, replay_hash=None):
    """Summarize immutable attempts, grouping comparisons by the exact authored replay."""
    groups = {}
    for row in reports:
        key = row["replay_sha256"]
        group = groups.setdefault(key, {"revision": len(groups) + 1, "replay_sha256": key,
                                      "attempts": [], "first_runnable": None, "deliveries": [], "binary_sha256": [], "runtime_revisions": []})
        group["attempts"].append(row["attempt"])
        if row["runnable"] and group["first_runnable"] is None:
            group["first_runnable"] = row["attempt"]
        if row.get("delivery"):
            group["deliveries"].append(row["attempt"])
        binary = row.get("binary_sha256")
        if binary and binary not in group["binary_sha256"]:
            group["binary_sha256"].append(binary)
        runtime = row.get("runtime_sha256")
        revision = next((item for item in group["runtime_revisions"] if item["runtime_sha256"] == runtime), None)
        if revision is None:
            revision = {"runtime_sha256": runtime, "coverage_known": runtime is not None,
                        "attempts": [], "first_runnable": None, "deliveries": []}
            group["runtime_revisions"].append(revision)
        revision["attempts"].append(row["attempt"])
        if row["runnable"] and revision["first_runnable"] is None:
            revision["first_runnable"] = row["attempt"]
        if row.get("delivery"):
            revision["deliveries"].append(row["attempt"])
    selected = [row for row in reports if replay_hash is None or row["replay_sha256"] == replay_hash]
    latest = None
    if selected:
        row = selected[-1]
        folder = root / f'{row["attempt"]:06d}'
        latest = {key: row.get(key) for key in ("attempt", "runnable", "passed", "delivery", "replay_sha256", "binary_sha256", "runtime_sha256", "stable_project_inputs", "stable_runtime_inputs", "runtime_matches_first_in_plan")}
        latest.update(gpu_command_errors=row.get("result", {}).get("gpu_command_errors"), replay_receipt=replay_receipt(row), report=str(folder / "report.json"),
                      capture=str(folder / "capture.png") if row.get("capture_sha256") else None,
                      log=str(folder / "engine.log"), findings=row.get("findings"),
                      diagnostics_available="findings" in row)
    return {"observation_only": True, "comparison_scope": "exact replay with separate observed runtime revisions, legacy runtime coverage is unknown",
            "attempts": len(reports), "selected_attempts": len(selected),
            "first_runnable": next((row["attempt"] for row in reports if row["runnable"]), None),
            "replay_revisions": [group for key, group in groups.items() if replay_hash is None or key == replay_hash],
            "latest": latest, "independent_evaluation": False}


def audit_summary(project, root, reports, destination, results=None, release=None, ratings=None):
    view = audit(root, reports)
    if release is not None:
        from .trial_playtest import playtest
        view["playtest"] = playtest(view, release, ratings)
    if destination is not None:
        from .trial_pair import export_pair
        view["review_pair"] = export_pair(project, view, destination)
    if results is not None:
        from .trial_pair import review_results
        view["review_results"] = review_results(project, view, results)
    return summary("trial", "observed" if reports else "empty", 0, **view)


def command_parser():
    parser = Parser(prog="nova trial", description=__doc__, allow_abbrev=False)
    parser.add_argument("project", type=Path)
    parser.add_argument("--replay", type=Path, help="project-relative input replay with assertions, required for execution")
    parser.add_argument("--status", action="store_true", help="inspect recorded attempts without running the engine, optionally filter by --replay")
    parser.add_argument("--archive", action="store_true", help="with --audit, read a copied request directory instead of a project")
    parser.add_argument("--audit", action="store_true", help="compare the retained first candidate, deliveries, checks and declared usage without launching the engine (核对候选版本与交付证据)")
    review = parser.add_mutually_exclusive_group()
    review.add_argument("--playtest", type=Path, metavar="RELEASE", help="with --audit, verify a --trial-delivery package and identify the playable build")
    parser.add_argument("--ratings", type=Path, metavar="DIR", help="with --playtest, summarize submitted gameplay ratings")
    review.add_argument("--review-results", type=Path, metavar="DIR", help="with --audit, recheck a private handoff and summarize submitted still scores only")
    review.add_argument("--review-pair", type=Path, metavar="DIR", help="with --audit, export randomized first/latest PNGs outside the project; no scoring")
    parser.add_argument("--usage", type=Path, help="optional incremental usage receipt JSON for this execution; not verified billing")
    parser.add_argument("--final", action="store_true", help="record delivery only after a runnable candidate and complete successful checks")
    return parser


def main(args):
    parser = command_parser()
    try:
        opts = parser.parse_args(args.rest)
        project = opts.project.resolve()
        if (opts.playtest and not opts.audit) or (opts.ratings and not opts.playtest):
            raise UsageError("playable ratings require --audit --playtest RELEASE")
        if opts.review_results is not None and not opts.audit:
            raise UsageError("--review-results requires --audit")
        if opts.review_pair is not None and not opts.audit:
            raise UsageError("--review-pair requires --audit")
        if opts.status and opts.final:
            raise UsageError("--status cannot record --final")
        if opts.audit and (opts.status or opts.final or opts.replay or opts.usage):
            raise UsageError("--audit reads the entire request history and takes no execution or filtering options")
        if opts.archive:
            if not opts.audit:
                raise UsageError("--archive is read-only and requires --audit")
            initial = project / "000001/report.json"
            if initial.resolve() != initial or not initial.is_file():
                raise UsageError("select a retained request directory containing 000001/report.json")
            seed = read_json(initial)
            if not isinstance(seed, dict) or not all(isinstance(seed.get(k), str) for k in ("version", "request_sha256")):
                raise UsageError("invalid archived version or request identity")
            reports = history(project, seed["request_sha256"], seed["version"])
            return audit_summary(project, project, reports, opts.review_pair, opts.review_results, opts.playtest, opts.ratings)
        if opts.status and opts.usage:
            raise UsageError("--status cannot record usage")
        if not opts.audit and not opts.status and not opts.replay:
            raise UsageError("execution requires --replay")
        replay = (project / opts.replay).resolve() if opts.replay else None
        if replay and (not replay.is_relative_to(project) or replay.suffix.lower() != ".json" or ".nova" in replay.relative_to(project).parts):
            raise UsageError("select a JSON replay inside the project, outside .nova")
        brief = read_json(project / "brief.json")
        errors = validate_task(brief)
        if errors:
            raise UsageError("invalid open brief: " + "; ".join(errors))
        data = replay.read_bytes() if replay else None
        replay_hash = digest(data) if data is not None else None
        plan = json.loads(data.decode("utf-8-sig")) if data is not None else None
        frames = replay_frames(plan) if plan is not None else None
        version = source_version()
        key = digest(brief["request"].encode("utf-8"))
        root = project / ".nova" / "trials" / version / key
        if root.resolve() != root:
            raise UsageError("trial output must be a local project directory")
        reports = history(root, key, version)
        if opts.audit:
            return audit_summary(project, root, reports, opts.review_pair, opts.review_results, opts.playtest, opts.ratings)
        if opts.status:
            view = describe_history(root, reports, replay_hash)
            return summary("trial", "observed" if view["selected_attempts"] else "empty", 0, **view)
        validate_links(plan, brief)
        usage = validate_usage(read_json(opts.usage), reports) if opts.usage else None
        if not exe_path().is_file():
            return summary("trial", "not-built", EXIT_ENV)
        binary = json.loads(subprocess.check_output([str(exe_path()), "version"], timeout=15))
        if binary.get("version") != version:
            return summary("trial", "rebuild-required", EXIT_ENV, source=version, binary=binary.get("version"))
        first = next((item for item in reports if item["runnable"]), None)
        same_plan = [item for item in reports if item["replay_sha256"] == replay_hash]
        first_in_plan = next((item for item in same_plan if item["runnable"]), None)
        if opts.final and not first_in_plan:
            raise UsageError("record a runnable candidate with this replay before --final")
        root.mkdir(parents=True, exist_ok=True)
        attempt = len(reports) + 1
        destination = root / f"{attempt:06d}"
        start = time.monotonic()
        folder = Path(tempfile.mkdtemp(prefix="pending-", dir=root))
        runtime = runtime_snapshot(folder / "runtime")
        if runtime["version"] != version:
            raise UsageError("trial runtime version changed before execution")
        runtime_hash = runtime_identity(runtime)
        binary_hash = runtime["binary_sha256"]
        sources = snapshot(project, replay, folder / "source")
        if sources[replay.relative_to(project).as_posix()] != replay_hash or read_json(folder / "source/brief.json") != brief:
            raise UsageError("trial inputs changed before execution")
        flags = ["headless=1", "hot=0", "ctl=0", f"input={replay.relative_to(project).as_posix()}", f"frames={frames}", f"autoshot={frames}"]
        code, result, stderr = run_engine(project, flags, timeout=600)
        result = result or {}
        (folder / "engine.log").write_bytes(stderr.encode("utf-8"))
        images = [Path(path) for path in result.get("shots", []) if str(path).lower().endswith(".png")]
        shot = folder / "capture.png"
        if images and images[-1].is_file() and images[-1].resolve().is_relative_to(project / ".nova"):
            shutil.copyfile(images[-1], shot)
        try:
            project_stable = sources == snapshot(project, replay)
        except (OSError, ValueError):
            project_stable = False
        try:
            runtime_stable = runtime == runtime_snapshot()
        except (OSError, ValueError):
            runtime_stable = False
        stable = project_stable and runtime_stable
        execution = (plan, result, code, frames, stable, shot.is_file() and shot.stat().st_size > 0)
        runnable, passed = outcome(*execution)
        delivered = passed and opts.final
        record = {"schema": 6, "assessment": technical_assessment(), "coverage": run_coverage(result),
                  "final_requested": opts.final, "declared_usage": usage,
                  "log_sha256": file_digest(folder / "engine.log"), "source_scope": "project-owned files", "excluded_roots": list(EXCLUDED_ROOTS), "version": version, "attempt": attempt, "binary_sha256": binary_hash,
                  "runtime": runtime, "runtime_sha256": runtime_hash,
                  "runtime_scope": "executable bytes and public lib tree, installed packages, DLLs, compiler and driver are not sealed",
                  "stable_project_inputs": project_stable, "stable_runtime_inputs": runtime_stable,
                  "runtime_matches_first_in_plan": (runtime_hash == first_in_plan.get("runtime_sha256")
                                                    if first_in_plan and first_in_plan.get("runtime_sha256") else None),
                  "replay_path": replay.relative_to(project).as_posix(),
                  "plan_attempt": len(same_plan) + 1, "replay_revision": list(dict.fromkeys([item["replay_sha256"] for item in reports] + [replay_hash])).index(replay_hash) + 1, "request_sha256": key, "source": sources,
                  "replay_sha256": sources[replay.relative_to(project).as_posix()], "flags": flags, "engine_exit": code,
                  "stable_inputs": stable, "runnable": runnable, "passed": passed, "delivery": delivered,
                  "first_runnable": first["attempt"] if first else attempt if runnable else None,
                  "first_runnable_in_plan": first_in_plan["attempt"] if first_in_plan else attempt if runnable else None,
                  "findings": diagnostics(*execution, runtime_stable=runtime_stable),
                  "capture_sha256": digest(shot.read_bytes()) if shot.exists() else None, "result": result,
                  "elapsed_s": round(time.monotonic() - start, 4), "model_cost": None, "scope": "local gameplay replay"}
        report = folder / "report.json"
        report.write_bytes((json.dumps(record, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode("utf-8"))
        folder.rename(destination)
        return summary("trial", "ok" if passed else "failed", 0 if passed else 2, report=str(destination / report.name),
                       first_runnable=record["first_runnable"], first_runnable_in_plan=record["first_runnable_in_plan"],
                       replay_revision=record["replay_revision"], plan_attempt=record["plan_attempt"],
                       attempt=attempt, delivery=delivered, findings=record["findings"], coverage=record["coverage"],
                       declared_usage=usage, independent_evaluation=False, gpu_command_errors=result.get("gpu_command_errors"), replay_receipt=replay_receipt(record),
                       runtime_sha256=runtime_hash, stable_runtime_inputs=runtime_stable,
                       expected_checks=len(plan["checks"]), executed_checks=result.get("replay", {}).get("checks", 0),
                       total_elapsed_s=round(sum(t["elapsed_s"] for t in [*reports, record]), 4))
    except UsageError as exc:
        return summary("trial", "usage-error", EXIT_USAGE, message=str(exc))
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError) as exc:
        return summary("trial", "error", EXIT_ERROR, message=str(exc))
