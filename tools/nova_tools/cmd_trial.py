"""Run an authored input replay and retain local first-candidate and delivery evidence."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import time
import tempfile

from .cmd_shots import Parser, UsageError, read_json
from .common import EXIT_ENV, EXIT_ERROR, EXIT_USAGE, REPO, summary
from .engine_run import exe_path, run_engine
from .project_inputs import EXCLUDED_ROOTS, file_digest, inventory
from .task_brief import validate_task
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


def coverage(plan, result):
    """Match ordered assertions, including multiple checks in one frame and typed values."""
    report = result.get("replay")
    if not isinstance(report, dict):
        return False
    actual = report.get("results")
    wanted = plan["checks"]
    if not isinstance(actual, list) or len(actual) != len(wanted) or report.get("checks") != len(wanted):
        return False
    for row, check in zip(actual, wanted):
        if (not isinstance(row, dict) or row.get("frame") != check["frame"] or row.get("eval") != check["eval"]
                or "expected" not in row or "actual" not in row or row.get("ok") is not True
                or json.dumps(row["expected"], sort_keys=True) != json.dumps(check["equals"], sort_keys=True)):
            return False
    return report.get("failed") == 0


def snapshot(project, replay, folder=None):
    entry = (project / read_json(project / "nova.json").get("entry", "src/main.ts")).resolve()
    if not entry.is_relative_to(project) or ".nova" in entry.relative_to(project).parts:
        raise UsageError("trial needs a project-local entry file")
    hashes = inventory(project, destination=folder)
    if entry.relative_to(project).as_posix() not in hashes or replay.relative_to(project).as_posix() not in hashes:
        raise UsageError("trial entry and replay must be included project inputs")
    return hashes


def runtime_snapshot(folder=None):
    """Record the executed binary and public TS/shader library, optionally retaining its readable source."""
    return {"version": source_version(), "binary_sha256": file_digest(exe_path()),
            "library": inventory(REPO / "lib", destination=folder / "library" if folder else None)}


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
        row = read_json(path / "report.json")
        if (not isinstance(row, dict) or row.get("attempt") != index or row.get("request_sha256") != key
                or row.get("version") != version or not isinstance(row.get("replay_sha256"), str)):
            raise UsageError("inconsistent trial history")
        if row["runnable"]:
            if digest((path / "capture.png").read_bytes()) != row["capture_sha256"]:
                raise UsageError("previous capture has changed")
        if row["runnable"] or row.get("schema") in (2, 3):
            source = path / "source"
            for name, expected in row["source"].items():
                saved = (source / name).resolve()
                if not saved.is_relative_to(source) or file_digest(saved) != expected:
                    raise UsageError("previous source snapshot has changed")
        if row.get("schema") in (2, 3):
            replay = row.get("replay_path")
            if not isinstance(replay, str) or row["source"].get(replay) != row["replay_sha256"]:
                raise UsageError("previous replay provenance has changed")
        if row.get("schema") == 3:
            verify_saved_runtime(path, row)
        reports.append(row)
    return reports


def diagnostics(plan, result, code, frames, stable, captured, *, runtime_stable=None):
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
    if runtime_stable is False:
        issues.append({"kind": "runtime_inputs_changed", "actual": False})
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
        latest.update(report=str(folder / "report.json"),
                      capture=str(folder / "capture.png") if row.get("capture_sha256") else None,
                      log=str(folder / "engine.log"), findings=row.get("findings"),
                      diagnostics_available="findings" in row)
    return {"observation_only": True, "comparison_scope": "exact replay with separate observed runtime revisions, legacy runtime coverage is unknown",
            "attempts": len(reports), "selected_attempts": len(selected),
            "first_runnable": next((row["attempt"] for row in reports if row["runnable"]), None),
            "replay_revisions": [group for key, group in groups.items() if replay_hash is None or key == replay_hash],
            "latest": latest, "independent_evaluation": False}

def main(args):
    parser = Parser(prog="nova trial", description=__doc__)
    parser.add_argument("project", type=Path)
    parser.add_argument("--replay", type=Path, help="project-relative input replay with assertions, required for execution")
    parser.add_argument("--status", action="store_true", help="inspect recorded attempts without running the engine, optionally filter by --replay")
    parser.add_argument("--final", action="store_true", help="record delivery only after a runnable candidate and complete successful checks")
    try:
        opts = parser.parse_args(args.rest)
        project = opts.project.resolve()
        if opts.status and opts.final:
            raise UsageError("--status cannot record --final")
        if not opts.status and not opts.replay:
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
        if opts.status:
            view = describe_history(root, reports, replay_hash)
            return summary("trial", "observed" if view["selected_attempts"] else "empty", 0, **view)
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
        runnable = (code in (0, 2) and result.get("frames") == frames and result.get("script", {}).get("faulted") is False
                    and shot.is_file() and shot.stat().st_size > 0 and stable)
        passed = (runnable and code == 0 and result.get("exit") == 0 and result.get("result") == "ok"
                  and result.get("deterministic") is True and result.get("validation", {}).get("errors") == 0
                  and coverage(plan, result))
        delivered = passed and opts.final
        record = {"schema": 3, "source_scope": "project-owned files", "excluded_roots": list(EXCLUDED_ROOTS), "version": version, "attempt": attempt, "binary_sha256": binary_hash,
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
                  "findings": diagnostics(plan, result, code, frames, stable, shot.is_file() and shot.stat().st_size > 0, runtime_stable=runtime_stable),
                  "capture_sha256": digest(shot.read_bytes()) if shot.exists() else None, "result": result,
                  "elapsed_s": round(time.monotonic() - start, 4), "model_cost": None, "scope": "local gameplay replay"}
        report = folder / "report.json"
        report.write_bytes((json.dumps(record, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode("utf-8"))
        folder.rename(destination)
        return summary("trial", "ok" if passed else "failed", 0 if passed else 2, report=str(destination / report.name),
                       first_runnable=record["first_runnable"], first_runnable_in_plan=record["first_runnable_in_plan"],
                       replay_revision=record["replay_revision"], plan_attempt=record["plan_attempt"],
                       attempt=attempt, delivery=delivered, findings=record["findings"],
                       runtime_sha256=runtime_hash, stable_runtime_inputs=runtime_stable,
                       expected_checks=len(plan["checks"]), executed_checks=result.get("replay", {}).get("checks", 0),
                       total_elapsed_s=round(sum(t["elapsed_s"] for t in [*reports, record]), 4))
    except UsageError as exc:
        return summary("trial", "usage-error", EXIT_USAGE, message=str(exc))
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError) as exc:
        return summary("trial", "error", EXIT_ERROR, message=str(exc))
