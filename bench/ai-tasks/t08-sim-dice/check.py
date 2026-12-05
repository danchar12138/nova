"""Checker of task t08: `nova sim` over a two-player dice race to 20: winner and rolls are reported, with plausible statistics."""
import json
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO / "tools"))
from nova_tools.engine_run import last_json  # noqa: E402


def main(workdir):
    work = Path(workdir)
    if not (work / "nova.json").exists():
        return False, "no nova.json in the work directory"
    proc = subprocess.run([sys.executable, str(REPO / "tools" / "nova.py"), "sim", str(work), "--runs=40", "--speed=max"], capture_output=True,
                          encoding="utf-8", errors="replace", timeout=600)
    summary = last_json(proc.stdout) or {}
    stats = summary.get("stats", {})
    if proc.returncode != 0 or stats.get("ok") != 40:
        return False, f"nova sim: exit {proc.returncode}, ok {stats.get('ok')} of 40, failures {stats.get('failures')}"
    metrics = stats.get("metrics", {})
    winner, rolls = metrics.get("winner"), metrics.get("rolls")
    if not winner or not rolls:
        return False, f"the statistics have no winner/rolls (metrics: {list(metrics)})"
    counts = winner.get("counts", {})
    won = {str(int(float(k))): v for k, v in counts.items()}
    if set(won) != {"1", "2"} or min(won.values()) < 5:
        return False, f"winner counts {counts}: both players should win some of 40 games"
    if rolls.get("type") != "number" or not 4.5 <= rolls["mean"] <= 7.5 or rolls["min"] < 3:
        return False, f"rolls statistics {rolls}: the winner of a race to 20 needs about 6 rolls"
    if stats.get("distinct_final_states", 0) < 10:
        return False, f"only {stats.get('distinct_final_states')} different games in 40 runs: the dice are not seeded per run"
    return True, f"40 runs: winners {won}, rolls mean {rolls['mean']:.2f} (min {rolls['min']}, max {rolls['max']})"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
