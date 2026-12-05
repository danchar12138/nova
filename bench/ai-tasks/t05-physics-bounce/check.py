"""Checker of task t05: a physics ball dropped from 6 m with restitution 0.7 on a floor at y = 0 (ball.y = centre height)."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tools"))
from nova_tools.engine_run import run_engine  # noqa: E402

# Free fall from 6 m to the rest height 0.5 m takes 1.06 s (about frame 64); the bounce rises to about 3.1 m (frame ~108);
# after 12 s the ball has all but stopped.
CHECKS = [
    {"frame": 30, "eval": "ball.y > 4.3 && ball.y < 5.3", "equals": True},
    {"frame": 66, "eval": "ball.y < 0.9", "equals": True},
    {"frame": 108, "eval": "ball.y > 2.2 && ball.y < 3.7", "equals": True},
    {"frame": 760, "eval": "ball.y > 0.3 && ball.y < 0.8", "equals": True},
]


def main(workdir):
    work = Path(workdir)
    if not (work / "nova.json").exists():
        return False, "no nova.json in the work directory"
    replay = work / ".nova" / "check-replay.json"
    replay.parent.mkdir(parents=True, exist_ok=True)
    replay.write_text(json.dumps({"version": 1, "seed": 1, "events": [], "checks": CHECKS}), encoding="utf-8")
    rc, result, err = run_engine(work, ["headless=1", "hot=0", "ctl=0", f"input={replay}", "frames=770"], timeout=120)
    if rc != 0 or not result:
        return False, f"the engine run failed (exit {rc}): {err[-300:]}"
    if result.get("script", {}).get("faulted"):
        return False, "the script faulted"
    bad = [r for r in result["replay"]["results"] if not r["ok"]]
    if bad:
        return False, "; ".join(f"frame {r['frame']}: `{r['eval']}` was {r['actual']}" for r in bad)
    return True, f"{len(CHECKS)} checks of ball.y passed (fall, first bounce, rest)"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
