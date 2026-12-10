"""V1 acceptance: run from a clean committed worktree after restoring docs/acceptance."""
import json
import sys
import tempfile
from pathlib import Path

from .cmd_look import CALIBRATION
from .common import EXIT_CHECK_FAILED, EXIT_ENV, EXIT_USAGE, REPO, log, run, summary
from .engine_run import exe_path, last_json

COHORT = "north-american-nature-sdr"


def main(ai_baseline=None):
    rc, rev = run(["git", "rev-parse", "HEAD"], cwd=REPO)
    status_rc, dirty = run(["git", "status", "--porcelain"], cwd=REPO)
    if rc or status_rc or dirty.strip():
        log("commit the worktree and run git checkout -- docs/acceptance before nova accept V1")
        return summary("accept", "dirty-worktree", EXIT_USAGE, phase="V1")
    if not exe_path().is_file():
        log("nova accept V1 needs the current dev build: nova build")
        return summary("accept", "not-built", EXIT_ENV, phase="V1")

    rows = []

    def check(name, ok, detail):
        rows.append((name, bool(ok), detail))
        log(f"V1 {name}: {'pass' if ok else 'fail'}; {detail}")

    def nova(*args, timeout=240):
        rc, text = run([sys.executable, str(REPO / "tools" / "nova.py"), *map(str, args)], cwd=REPO, timeout=timeout)
        return rc, last_json(text) or {}, text

    rc, text = run([sys.executable, "-m", "unittest", "tools.nova_tools.test_look"], cwd=REPO, timeout=120)
    check("CPU metrics", rc == 0, text.strip() if rc else "Constant/clipped, localized tile, invalid box and 2 Hz flow.")
    project = REPO / "bench" / "scenes" / "v1-look"
    rc, _, text = nova("check", project)
    check("TypeScript", rc == 0, text[-1200:].strip() if rc else "V1 diagnostic scene type-checks.")

    stats = json.loads(CALIBRATION.read_text(encoding="utf-8"))
    limits = stats["limits"]
    upper = limits["repeat_score"][1]
    holdout = [s for s in stats["samples"] if s["split"] == "holdout"]
    check("Public photo calibration", len(holdout) >= 2 and all(s["metrics"]["repeat_score"] <= upper for s in holdout),
          f"{len(stats['samples']) - len(holdout)} calibration, {len(holdout)} held out; repeat upper {upper:.6f}.")
    holdout_misses = []
    for s in holdout:
        missed = [k for k, (lo, hi) in limits.items() if (lo is not None and s["metrics"][k] < lo) or
                  (hi is not None and s["metrics"][k] > hi)]
        log(f"V1 holdout {s['id']}: outside cohort: {', '.join(missed) or 'none'}")
        holdout_misses.append(len(missed))

    with tempfile.TemporaryDirectory(prefix="nova-v1-accept-") as directory:
        folder = Path(directory)
        rc, shot, text = nova("shots", project, "--res", "640x360", "--out", folder, timeout=900)
        check("Standard shots", rc == 0 and shot.get("shots") == 7, "7 fixed views; beauty, clay, diagnostics and density." if rc == 0 else text[-1200:].strip())
        if rc == 0:
            target = folder / "look.json"
            rc, result, text = nova("look", shot["manifest"], "--cohort", COHORT, "--strict", "--out", target)
            check("Strict summary", rc == 3 and result.get("result") == "target-missed",
                  f"exit {rc}, cohort misses {result.get('cohort_misses')} for the deliberately broken scene.")
            if target.is_file():
                shots = {s["id"]: s for s in json.loads(target.read_text(encoding="utf-8"))["shots"]}
                tile, path = shots["tiles"], shots["path"]
                repeated = tile["metrics"]["repetition"]
                clone = next((c for c in path["geometry"]["clones"] if c["tapered_pair"]), None)
                scale = path["geometry"]["scale"][0]
                # The known ground fills the top-down tile shot; the selected crown in the left row is at x=0.33,y=0.44.
                check("Tiled ground", repeated["repeat_score"] > upper and repeated["offset_px"] is not None,
                      f"Score {repeated['repeat_score']:.6f} at {repeated['box']}; offset {repeated['offset_px']} px.")
                check("Cone silhouettes", clone is not None and any(b[0] < .33 < b[2] and b[1] < .44 < b[3] for c in path["geometry"]["clones"]
                      if c["tapered_pair"] for b in c["boxes"]), f"Best tapered pair: {clone}.")
                check("Scene buffers", bool(path["geometry"]["depth"] and path["geometry"]["material"] and path["geometry"]["contact"]) and
                      scale["height_m"] is not None and abs(scale["relative_error"]) < .12,
                      f"Depth, material and contact evidence; 2.8 m crown observed as {scale['height_m']} m (12% projective test tolerance).")
                check("Clay removes albedo repeat", tile["clay_metrics"]["repeat_score"] < repeated["repeat_score"],
                      f"Beauty {repeated['repeat_score']:.6f}; clay {tile['clay_metrics']['repeat_score']:.6f}.")
                png = Path(shot["manifest"]).parent / path["images"]["instance-density"]
                check("Density heat map", png.is_file(), "Per 32x32 screen tile: distinct visible raster instance IDs.")
            else:
                check("Look report", False, text[-1200:].strip())
        ai = Path(ai_baseline).resolve() if ai_baseline else REPO / "demos" / "ai-game" / "golden" / "default.png"
        target = folder / "ai.json"
        rc, ai_out, text = nova("look", ai, "--cohort", COHORT, "--out", target)
        if ai_baseline and rc == 0:
            from .cmd_shots import ROLES
            images = json.loads(target.read_text(encoding="utf-8"))["shots"]
            complete = {s["role"] for s in images} == ROLES and sum(s["role"] == "hero" for s in images) >= 2
            misses = [sum(r["status"] != "within-cohort" for r in s["self_assessment"] if r["metric"] in limits) for s in images]
            check("Original AI trial vs photographs", complete and bool(holdout_misses) and min(misses) > max(holdout_misses),
                  f"All roles: {complete}. AI misses per shot: {misses}; held-out photo misses: {holdout_misses}. "
                  "Requires non-overlapping ranges on this matched test set.")
        elif ai_baseline:
            check("Original AI trial vs photographs", False, text[-1200:].strip())
        else:
            check("Original AI trial vs photographs", False,
                  "The roadmap's original first-pass AI images/plan are not present. "
                  f"The distinct P15 AI demo golden returned exit {rc}, {ai_out.get('cohort_misses', 'unavailable')} cohort misses; "
                  "that is not a matched AI test set or clear separation from the photo holdouts.")

    def cell(s):
        return str(s).replace("|", "\\|").replace("\n", " ")

    report = REPO / "docs" / "acceptance" / "V1.md"
    lines = ["# V1 acceptance: measurement first", "", f"Commit: `{rev.strip()}` (dev, clean worktree).",
             "", "| Gate | Result | Evidence |", "|---|---|---|"]
    lines.extend(f"| {name} | {'pass' if ok else 'fail'} | {cell(detail)} |" for name, ok, detail in rows)
    lines.extend(["", "The cohort is a small outdoor reference, not a photorealism classifier. The held-out Oregon photo misses the spectrum interval; the December meadow misses the three detail lows. No thresholds were relaxed.", ""])
    report.write_text("\n".join(lines), encoding="utf-8", newline="\n")
    failed = [name for name, ok, _ in rows if not ok]
    return summary("accept", "failed" if failed else "ok", EXIT_CHECK_FAILED if failed else 0, phase="V1", failed=failed, report=str(report))
