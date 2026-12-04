"""Checker of task t01: the player moves 200 px/s with the arrow keys, and the square is drawn where `player` says."""
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tools"))
from nova_tools.accept_p1 import decode_png  # noqa: E402
from nova_tools.engine_run import RunningEngine  # noqa: E402

REPLAY = {"version": 1, "seed": 1, "events": [{"frame": 5, "type": "key", "key": "Right", "down": True},
                                              {"frame": 65, "type": "key", "key": "Right", "down": False}], "checks": []}


def orange_center(png):
    w, h, ch, rows = decode_png(png)
    xs, ys = [], []
    for y in range(h):
        row = rows[y]
        for x in range(w):
            r, g, b = row[x * ch], row[x * ch + 1], row[x * ch + 2]
            if r > 200 and 80 < g < 190 and b < 90:
                xs.append(x)
                ys.append(y)
    return ((min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2, max(xs) - min(xs) + 1) if xs else None


def main(workdir):
    work = Path(workdir)
    if not (work / "nova.json").exists():
        return False, "no nova.json in the work directory"
    replay = work / ".nova" / "check-replay.json"
    replay.parent.mkdir(parents=True, exist_ok=True)
    replay.write_text(json.dumps(REPLAY), encoding="utf-8")
    try:
        engine = RunningEngine(work, ["headless=1", "hot=0", "fps=60"])
    except Exception as e:
        return False, f"the engine did not start: {e}"
    try:
        c = engine.ctl
        time.sleep(0.6)
        start = c.call("eval", {"code": "[player.x, player.y]"})
        shot0 = c.call("screenshot", {"path": ".nova/shots/check0"})["path"]
        c.call("input.replay", {"file": str(replay)})
        time.sleep(2.0)
        end = c.call("eval", {"code": "[player.x, player.y]"})
        shot1 = c.call("screenshot", {"path": ".nova/shots/check1"})["path"]
    except Exception as e:
        return False, f"ctl failed: {e}"
    finally:
        engine.finish()
    moved = end[0] - start[0]
    if abs(moved - 200) > 12 or abs(end[1] - start[1]) > 1:
        return False, f"player moved {moved:.1f} px in x (expected 200 for 60 frames of Right) and {end[1] - start[1]:.1f} in y; start {start}, end {end}"
    c0, c1 = orange_center(shot0), orange_center(shot1)
    if not c0 or not c1:
        return False, "no orange square found in the screenshots"
    if abs(c1[0] - end[0]) > 6 or abs(c1[1] - end[1]) > 6 or abs(c0[0] - start[0]) > 6 or abs(c0[1] - start[1]) > 6:
        return False, f"drawn square centre {c0[:2]} -> {c1[:2]} does not match player {start} -> {end}"
    if not 90 <= c1[2] <= 110:
        return False, f"square width {c1[2]} px, expected about 100"
    return True, f"player moved {moved:.1f} px, the drawn square followed ({c0[:2]} -> {c1[:2]}), width {c1[2]} px"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
