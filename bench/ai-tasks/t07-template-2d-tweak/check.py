"""Checker of task t07: the 2d template with RUN_SPEED 9 and JUMP_SPEED 13, tests pass (and a new one exists)."""
import json
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO / "tools"))
from nova_tools.engine_run import last_json, run_engine  # noqa: E402

# 30 frames of running right from the start: 4.5 m at 9 m/s. Then a jump at 13 m/s (peak 2.8 m above the ground, at about frame 66).
REPLAY = {
    "version": 1, "seed": 1,
    "events": [
        {"frame": 5, "type": "key", "key": "D", "down": True}, {"frame": 35, "type": "key", "key": "D", "down": False},
        {"frame": 40, "type": "key", "key": "Space", "down": True}, {"frame": 42, "type": "key", "key": "Space", "down": False},
    ],
    "checks": [
        {"frame": 36, "eval": "game.x - 2.5 > 4.2 && game.x - 2.5 < 4.8", "equals": True},
        {"frame": 66, "eval": "game.y > 4.4", "equals": True},
    ],
}


def main(workdir):
    work = Path(workdir)
    if not (work / "nova.json").exists() or not (work / "src" / "game.ts").exists():
        return False, "the work directory is not a 2d template project (no nova.json / src/game.ts)"
    game = (work / "src" / "game.ts").read_text(encoding="utf-8")
    if "RUN_SPEED = 9" not in game or "JUMP_SPEED = 13" not in game:
        return False, "src/game.ts does not have RUN_SPEED = 9 and JUMP_SPEED = 13"
    tests = list((work / "tests").glob("*.ts"))
    text = "\n".join(t.read_text(encoding="utf-8") for t in tests)
    if text.count("it(") < 8:   # the template has 7 tests
        return False, f"expected a new test next to the template's 7 (found {text.count('it(')} in total)"
    proc = subprocess.run([sys.executable, str(REPO / "tools" / "nova.py"), "test", str(work)], capture_output=True, encoding="utf-8", errors="replace", timeout=300)
    summary = last_json(proc.stdout) or {}
    ts = summary.get("ts", {})
    if proc.returncode != 0 or ts.get("failed", 1) != 0 or ts.get("passed", 0) < 8:
        return False, f"nova test: exit {proc.returncode}, {ts.get('passed')} passed, {ts.get('failed')} failed"
    replay = work / ".nova" / "check-replay.json"
    replay.parent.mkdir(parents=True, exist_ok=True)
    replay.write_text(json.dumps(REPLAY), encoding="utf-8")
    rc, result, err = run_engine(work, ["headless=1", "hot=0", "ctl=0", f"input={replay}", "frames=70"], timeout=120)
    if rc != 0 or not result:
        return False, f"the engine run failed (exit {rc}): {err[-300:]}"
    bad = [r for r in result["replay"]["results"] if not r["ok"]]
    if bad:
        return False, "; ".join(f"frame {r['frame']}: `{r['eval']}` was {r['actual']}" for r in bad)
    return True, f"constants changed, {ts['passed']} tests pass, replay run 4.5 m in 0.5 s and the jump reaches 4.4 m+"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
