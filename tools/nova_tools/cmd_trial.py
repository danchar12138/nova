"""Run an authored input replay and retain local first-candidate and delivery evidence."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import time
import tempfile

from .cmd_shots import Parser, UsageError, read_json
from .common import EXIT_ENV, EXIT_ERROR, EXIT_USAGE, summary
from .engine_run import exe_path, run_engine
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
    paths = {project / name for name in ("nova.json", "brief.json", "tsconfig.json") if (project / name).is_file()}
    entry = (project / read_json(project / "nova.json").get("entry", "src/main.ts")).resolve()
    if not entry.is_relative_to(project) or ".nova" in entry.relative_to(project).parts:
        raise UsageError("trial needs a project-local entry file")
    paths.add(entry)
    paths.add(replay)
    for name in ("src", "shaders"):
        paths.update(p for p in (project / name).rglob("*") if p.is_file())
    hashes = {}
    for path in sorted(paths):
        if not path.resolve().is_relative_to(project):
            raise UsageError("source snapshot cannot follow a link outside the project")
        key = path.relative_to(project).as_posix()
        data = path.read_bytes()
        hashes[key] = digest(data)
        if folder:
            destination = folder / key
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(data)
    return hashes


def history(root, key, replay_hash, version):
    """Incomplete staging folders never acquire an attempt number."""
    reports = []
    for path in sorted(root.iterdir()):
        if not path.name.isdigit():
            continue
        index = len(reports) + 1
        if path.name != f"{index:06d}" or path.resolve() != path:
            raise UsageError("inconsistent trial history numbering or linked directory")
        row = read_json(path / "report.json")
        if (not isinstance(row, dict) or row.get("attempt") != index or row.get("request_sha256") != key
                or row.get("version") != version or row.get("replay_sha256") != replay_hash):
            raise UsageError("inconsistent history or changed input replay, restore the original comparison inputs")
        if row["runnable"]:
            if digest((path / "capture.png").read_bytes()) != row["capture_sha256"]:
                raise UsageError("previous capture has changed")
            source = path / "source"
            for name, expected in row["source"].items():
                saved = (source / name).resolve()
                if not saved.is_relative_to(source) or digest(saved.read_bytes()) != expected:
                    raise UsageError("previous source snapshot has changed")
        reports.append(row)
    return reports


def main(args):
    parser = Parser(prog="nova trial", description=__doc__)
    parser.add_argument("project", type=Path)
    parser.add_argument("--replay", required=True, type=Path, help="project-relative input replay with assertions")
    parser.add_argument("--final", action="store_true", help="record delivery only after a runnable candidate and complete successful checks")
    try:
        opts = parser.parse_args(args.rest)
        project = opts.project.resolve()
        replay = (project / opts.replay).resolve()
        if not replay.is_relative_to(project) or replay.suffix.lower() != ".json" or ".nova" in replay.relative_to(project).parts:
            raise UsageError("select a JSON replay inside the project, outside .nova")
        brief = read_json(project / "brief.json")
        errors = validate_task(brief)
        if errors:
            raise UsageError("invalid open brief: " + "; ".join(errors))
        data = replay.read_bytes()
        replay_hash = digest(data)
        plan = json.loads(data.decode("utf-8-sig"))
        frames = replay_frames(plan)
        version = source_version()
        if not exe_path().is_file():
            return summary("trial", "not-built", EXIT_ENV)
        binary = json.loads(subprocess.check_output([str(exe_path()), "version"], timeout=15))
        if binary.get("version") != version:
            return summary("trial", "rebuild-required", EXIT_ENV, source=version, binary=binary.get("version"))
        key = digest(brief["request"].encode("utf-8"))
        root = project / ".nova" / "trials" / version / key
        if root.resolve() != root:
            raise UsageError("trial output must be a local project directory")
        root.mkdir(parents=True, exist_ok=True)
        reports = history(root, key, replay_hash, version)
        first = next((item for item in reports if item["runnable"]), None)
        if opts.final and not first:
            raise UsageError("record a runnable candidate before --final")
        attempt = len(reports) + 1
        destination = root / f"{attempt:06d}"
        start = time.monotonic()
        folder = Path(tempfile.mkdtemp(prefix="pending-", dir=root))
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
            stable = sources == snapshot(project, replay)
        except (OSError, ValueError):
            stable = False
        runnable = (code in (0, 2) and result.get("frames") == frames and result.get("script", {}).get("faulted") is False
                    and shot.is_file() and shot.stat().st_size > 0 and stable)
        passed = (runnable and code == 0 and result.get("exit") == 0 and result.get("result") == "ok"
                  and result.get("deterministic") is True and result.get("validation", {}).get("errors") == 0
                  and coverage(plan, result))
        delivered = passed and opts.final
        record = {"version": version, "attempt": attempt, "request_sha256": key, "source": sources,
                  "replay_sha256": sources[replay.relative_to(project).as_posix()], "flags": flags, "engine_exit": code,
                  "stable_inputs": stable, "runnable": runnable, "passed": passed, "delivery": delivered,
                  "first_runnable": first["attempt"] if first else attempt if runnable else None,
                  "capture_sha256": digest(shot.read_bytes()) if shot.exists() else None, "result": result,
                  "elapsed_s": round(time.monotonic() - start, 4), "model_cost": None, "scope": "local gameplay replay"}
        report = folder / "report.json"
        report.write_bytes((json.dumps(record, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode("utf-8"))
        folder.rename(destination)
        return summary("trial", "ok" if passed else "failed", 0 if passed else 2, report=str(destination / report.name),
                       first_runnable=record["first_runnable"], attempt=attempt, delivery=delivered,
                       expected_checks=len(plan["checks"]), executed_checks=result.get("replay", {}).get("checks", 0),
                       total_elapsed_s=round(sum(t["elapsed_s"] for t in [*reports, record]), 4))
    except UsageError as exc:
        return summary("trial", "usage-error", EXIT_USAGE, message=str(exc))
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError) as exc:
        return summary("trial", "error", EXIT_ERROR, message=str(exc))
