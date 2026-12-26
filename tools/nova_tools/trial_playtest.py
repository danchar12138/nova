"""Bind an opt-in playable release to a recorded delivery. No launch, upload or quality verdict during audit."""
import re

from .contracts import UsageError, read_json
from .cmd_trial import digest, history, runtime_identity, runtime_snapshot
from .project_inputs import file_digest, inventory
from .trial_pair import _document
from .version import source_version

AXES = ("gameplay", "controls", "visuals", "stability", "requirements")


def delivery_inputs(project):
    brief = read_json(project / "brief.json")
    request = brief.get("request") if isinstance(brief, dict) else None
    if not isinstance(request, str):
        raise UsageError("--trial-delivery requires a project brief")
    key, version = digest(request.encode("utf8")), source_version()
    root = project / ".nova/trials" / version / key
    if root.resolve() != root:
        raise UsageError("cannot follow a linked trial history")
    reports = history(root, key, version)
    row = next((r for r in reversed(reports) if r["delivery"]), None)
    if not row or row.get("schema") != 6:
        raise UsageError("record a current trial --final delivery before packaging")
    if inventory(project) != row["source"] or runtime_identity(runtime_snapshot()) != row["runtime_sha256"]:
        raise UsageError("project or development runtime differs from latest delivery; record a new trial")
    report = root / f'{row["attempt"]:06d}/report.json'
    return {"attempt": row["attempt"], "report_sha256": file_digest(report), "replay_sha256": row["replay_sha256"],
            "replay_path": row["replay_path"], "version": version, "request_sha256": key}


def playtest(view, release, ratings):
    from .cmd_package import package_inventory, reject_linked_path
    if not view["deliveries"]:
        raise UsageError("playtest requires a retained delivery")
    last = view["attempts"][view["deliveries"][-1] - 1]
    reject_linked_path(release.absolute())
    release = release.resolve()
    report = release.parent / (release.name + ".package.json")
    reject_linked_path(report)
    pkg = read_json(report)
    evidence = pkg.get("verify", {})
    linked = pkg.get("trial_delivery", {})
    files = package_inventory(release)
    package_id = runtime_identity(files)
    if (pkg.get("verification_status") != "passed" or evidence.get("ok") is not True
            or evidence.get("stable_package_inputs") is not True or pkg.get("name") != release.name
            or "data/game.pak" not in files or release.name + ".exe" not in files
            or linked.get("package_sha256") != package_id or linked.get("report_sha256") != last["report_sha256"]
            or linked.get("attempt") != last["attempt"] or linked.get("request_sha256") != view["request_sha256"]
            or linked.get("version") != view["recorded_version"] or linked.get("replay_sha256") != last["replay_sha256"]
            or not any(row.get("replay_sha256") == last["replay_sha256"] and row.get("ok") is True
                       for row in evidence.get("replays", []))):
        raise UsageError("release bytes or verified replay do not match the latest trial delivery")
    token = runtime_identity({"report": last["report_sha256"], "package": package_id})
    result = {"playtest_id": token, "package_sha256": package_id, "delivery": last["attempt"], "axes": AXES,
              "scope": "submitted playtest ratings only; no identity, independence, blinding or panel verification",
              "independent_evaluation": False, "responses": 0, "scores": None, "response_sha256": []}
    if ratings is None:
        return result
    reject_linked_path(ratings.absolute())
    ratings = ratings.resolve()
    if not ratings.is_dir() or ratings.is_relative_to(release):
        raise UsageError("select a ratings directory outside the release")
    reviewers, rubric = set(), None
    totals = dict.fromkeys(AXES, 0)
    for path in sorted(ratings.iterdir()):
        if path.resolve() != path or not path.is_file() or path.suffix.lower() != ".json":
            raise UsageError("ratings must contain only ordinary JSON responses")
        answer, sha = _document(path)
        if set(answer) != {"schema", "playtest_id", "reviewer", "rubric", "scale", "scores"} or answer["playtest_id"] != token:
            raise UsageError("incomplete response or wrong playtest")
        code, title, scale, scores = (answer[k] for k in ("reviewer", "rubric", "scale", "scores"))
        if not isinstance(code, str) or not re.fullmatch("[A-Za-z0-9_-]{1,64}", code) or code.lower() in reviewers:
            raise UsageError("use a distinct anonymous reviewer code per response")
        if (not isinstance(title, str) or not title.strip() or not title.isprintable() or len(title) > 500
                or not isinstance(scale, list) or len(scale) != 2 or not all(type(n) is int for n in scale)
                or not 0 <= scale[0] < scale[1] <= 100 or not isinstance(scores, dict) or set(scores) != set(AXES)
                or not all(type(n) is int and scale[0] <= n <= scale[1] for n in scores.values())
                or rubric is not None and rubric != (title, scale)):
            raise UsageError("use one declared rubric and scale with five separate integer ratings")
        rubric = (title, scale)
        reviewers.add(code.lower())
        result["response_sha256"].append(sha)
        for axis in AXES:
            totals[axis] += scores[axis]
    if reviewers:
        result.update(responses=len(reviewers), rubric=rubric[0], scale=rubric[1],
                      scores={k: total / len(reviewers) for k, total in totals.items()})
    return result
