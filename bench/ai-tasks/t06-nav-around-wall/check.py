"""Checker of task t06: an agent walks around a wall (x -10..6, z -0.5..0.5) from (-8, -8) to (-8, 8) and never goes through it."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tools"))
from nova_tools.engine_run import run_engine  # noqa: E402

CHECKS = [{"frame": 5, "eval": "agent.arrived === false", "equals": True}]
# Never inside the wall's footprint (with a margin of the agent radius it must stay outside x < 6 when |z| < 0.4).
for f in range(30, 2100, 30):
    CHECKS.append({"frame": f, "eval": "!(Math.abs(agent.z) < 0.4 && agent.x < 5.6 && agent.x > -10.2)", "equals": True})
# It has to pass through the gap (x > 6 around z = 0) and arrive within 35 s (the way is about 44 m long at 3 m/s: 15 s).
CHECKS.append({"frame": 2100, "eval": "agent.arrived === true && Math.hypot(agent.x + 8, agent.z - 8) < 0.8", "equals": True})


def main(workdir):
    work = Path(workdir)
    if not (work / "nova.json").exists():
        return False, "no nova.json in the work directory"
    replay = work / ".nova" / "check-replay.json"
    replay.parent.mkdir(parents=True, exist_ok=True)
    replay.write_text(json.dumps({"version": 1, "seed": 1, "events": [], "checks": CHECKS}), encoding="utf-8")
    rc, result, err = run_engine(work, ["headless=1", "hot=0", "ctl=0", f"input={replay}", "frames=2110", "speed=max"], timeout=180)
    if rc != 0 or not result:
        return False, f"the engine run failed (exit {rc}): {err[-300:]}"
    if result.get("script", {}).get("faulted"):
        return False, "the script faulted"
    bad = [r for r in result["replay"]["results"] if not r["ok"]]
    if bad:
        return False, "; ".join(f"frame {r['frame']}: `{r['eval']}` was {r['actual']}" for r in bad[:3])
    return True, f"{len(CHECKS)} checks passed: never inside the wall, arrived at (-8, 8)"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
