"""Exercise the brief workflow end to end and record ten prompt coverage checks."""
import json
import sys
import tempfile
from pathlib import Path

from .cmd_shots import read_json, read_plan
from .common import EXIT_CHECK_FAILED, EXIT_USAGE, REPO, log, run, summary
from .engine_run import last_json


def main():
    rev_rc, rev = run(["git", "rev-parse", "HEAD"], cwd=REPO)
    status_rc, dirty = run(["git", "status", "--porcelain"], cwd=REPO)
    if rev_rc or status_rc or dirty.strip():
        log("commit the worktree and run git checkout -- docs/acceptance before nova accept V2")
        return summary("accept", "dirty-worktree", EXIT_USAGE, phase="V2")

    def nova(*args):
        rc, output = run([sys.executable, str(REPO / "tools" / "nova.py"), *map(str, args)], cwd=REPO, timeout=30)
        return rc, last_json(output) or {}

    def fmt(values):
        return ", ".join(sorted(values)) or "-"

    rows, failed = [], []

    def add(ident, ok, text):
        rows.append(f"| {ident} | {'pass' if ok else 'fail'} | {text} |")
        if not ok:
            failed.append(ident)
        log(f"V2 {ident}: {'pass' if ok else 'fail'}; {text}")

    cases = read_json(REPO / "bench" / "visual-brief" / "v2-cases.json")
    with tempfile.TemporaryDirectory(prefix="nova-v2-accept-") as tmp:
        root = Path(tmp)
        shared = {"reference-features", "clay-composition", "exposure-lock"}
        for case in cases:
            project = root / case["id"]
            rc, result = nova("new", "--legacy-fixture", "3d", project)
            if rc:
                add(case["id"], False, f"nova new returned {rc}: {result}")
                continue
            request = root / f"{case['id']}.txt"
            request.write_text(case["request"], encoding="utf-8", newline="\n")
            rc, result = nova("brief", project, "--input-file", request)
            if rc:
                add(case["id"], False, f"nova brief returned {rc}: {result}")
                continue
            target = project / "brief.json"
            b = read_json(target)
            rows_of_steps = {s["requirement"] for layer in b["layers"] for s in layer["steps"]}
            mandatory = {r["id"] for r in b["requirements"] if r["tier"] == "must"}
            expected = set(case["must"]) | shared
            missing = expected - (mandatory & rows_of_steps)
            unexpected = set(case.get("omit", [])) & mandatory
            valid_rc, _ = nova("brief", project, "--check")
            compatible = len(read_plan(target)) >= 7
            weather = b["lighting"]
            profile = (set(case["domains"]) == set(b["domains"]) and case["moment"] == weather["moment"] and
                       case.get("after_rain", False) == weather["after_rain"])
            add(case["id"], not missing and not unexpected and profile and valid_rc == 0 and compatible and b["request"] == case["request"],
                f"{len(expected)-len(missing)}/{len(expected)} reviewed required anchors; missing: {fmt(missing)}; unexpected: {fmt(unexpected)}; "
                f"domains {fmt(b['domains'])}, {weather['moment']}, solar elevation {weather['sun_elevation_deg']} deg.")

        demo = root / cases[0]["id"]
        target = demo / "brief.json"
        if target.is_file():
            content = target.read_bytes()
            refusal, _ = nova("brief", demo, "An unrelated room")
            check_rc, _ = nova("brief", demo, "--check")
            add("write protection", refusal == 5 and check_rc == 0 and target.read_bytes() == content,
                "Existing draft is refused and check leaves it byte-identical.")
            b = json.loads(content)
            b["lighting"]["sun_elevation_deg"] = -45
            b["shots"][0]["subject_height_m"] = 1000
            b["requirements"] = [r for r in b["requirements"] if r["id"] != "forest-strata"]
            for layer in b["layers"]:
                layer["steps"] = [s for s in layer["steps"] if s["requirement"] != "forest-strata"]
            target.write_text(json.dumps(b, ensure_ascii=False), encoding="utf-8", newline="\n")
            rc, report = nova("brief", demo, "--check")
            errors = report.get("errors", [])
            add("invalid brief", rc == 3 and all(any(k in e for e in errors) for k in ("expected", "sun_elevation_deg", "cannot fit", "forest-strata")),
                "Rejects contradictory sun and framing plus removal of required strata and its construction step.")
            guide = (demo / "AGENTS.md").read_text(encoding="utf-8")
            add("template guide", "nova brief" in guide and "nova explain" in guide and "{{engine}}" not in guide,
                "A fresh project points at the workflow and resolved documentation.")
        rc, explain = nova("explain", "repeat_score")
        alias_rc, alias = nova("explain", "\u5e73\u94fa")
        add("explain", rc == alias_rc == 0 and bool(explain.get("findings")) and explain["findings"][0]["id"] == "tiling" and
            explain["findings"] == alias.get("findings"), "The V1 metric repeat_score and its Chinese alias return the same repair.")

    report = REPO / "docs" / "acceptance" / "V2.md"
    report.write_text("\n".join(["# V2 acceptance: visual briefs", "", f"Commit: `{rev.strip()}` (clean worktree).", "",
                                 "| Case | Result | Evidence |", "|---|---|---|", *rows, "",
                                 "Expectations were selected by reading the ten requests and then checked against the real command output. "
                                 "This is a repeatable coverage check; it does not certify that a human independently reviewed the resulting scenes or briefs.", ""]),
                      encoding="utf-8", newline="\n")
    return summary("accept", "failed" if failed else "ok", EXIT_CHECK_FAILED if failed else 0, phase="V2", failed=failed, report=str(report))
