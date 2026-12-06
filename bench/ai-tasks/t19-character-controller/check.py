"""Checker of task t19: a motion matched humanoid that WASD moves, stops smoothly and whose controller is `globalThis.player`."""
import json
import math
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tools"))
from nova_tools.accept_p1 import decode_png, pixel  # noqa: E402
from nova_tools.engine_run import RunningEngine  # noqa: E402


def replay(work, name, keys, hold_frames):
    events = []
    for k in keys:
        events.append({"frame": 3, "type": "key", "key": k, "down": True})
        events.append({"frame": 3 + hold_frames, "type": "key", "key": k, "down": False})
    path = Path(work) / ".nova" / f"check-replay-{name}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"version": 1, "seed": 1, "events": events, "checks": []}), encoding="utf-8")
    return str(path)


def main(workdir):
    work = Path(workdir)
    if not (work / "nova.json").exists():
        return False, "no nova.json in the work directory"
    try:
        engine = RunningEngine(work, ["headless=1", "hot=0", "fps=60", "seed=1"])
    except Exception as e:
        return False, f"the engine did not start: {e}"
    moved = []
    try:
        c = engine.ctl
        time.sleep(2.0)
        if not c.call("eval", {"code": "typeof globalThis.player === 'object' && globalThis.player !== null && Array.isArray(globalThis.player.position)"}):
            return False, "globalThis.player is not a controller with a `position` [x, z] (use the engine's CharacterController)"
        if not c.call("eval", {"code": "!!globalThis.player.humanoid && globalThis.player.humanoid.meshes.length > 0"}):
            return False, "globalThis.player.humanoid has no skinned meshes"
        for name, keys, want in (("W", ["W"], (0, -1)), ("D", ["D"], (1, 0)), ("S", ["S"], (0, 1)), ("A", ["A"], (-1, 0))):
            before = c.call("eval", {"code": "[globalThis.player.position[0], globalThis.player.position[1]]"})
            c.call("input.replay", {"file": replay(work, name, keys, 90)})
            time.sleep(4.5)
            after = c.call("eval", {"code": "[globalThis.player.position[0], globalThis.player.position[1], globalThis.player.speed]"})
            dx, dz = after[0] - before[0], after[1] - before[1]
            dist = math.hypot(dx, dz)
            along = (dx * want[0] + dz * want[1]) / max(dist, 1e-6)
            moved.append((name, round(dist, 2), round(along, 2), round(after[2], 3)))
            if dist < 1.0:
                return False, f"key {name} moved the character only {dist:.2f} m"
            if along < 0.8:
                return False, f"key {name} moved the character in the wrong direction (displacement ({dx:.2f}, {dz:.2f}))"
            if after[2] > 0.1:
                return False, f"after releasing {name} the character is still moving at {after[2]:.2f} m/s"
        # two keys: a diagonal
        before = c.call("eval", {"code": "[globalThis.player.position[0], globalThis.player.position[1]]"})
        c.call("input.replay", {"file": replay(work, "diag", ["W", "D"], 90)})
        time.sleep(4.5)
        after = c.call("eval", {"code": "[globalThis.player.position[0], globalThis.player.position[1]]"})
        dx, dz = after[0] - before[0], after[1] - before[1]
        if not (dx > 0.6 and dz < -0.6):
            return False, f"W + D did not move diagonally (displacement ({dx:.2f}, {dz:.2f}))"
        shot = c.call("screenshot", {"path": ".nova/shots/t19"})["path"]
    except Exception as e:
        return False, f"ctl failed: {e}"
    finally:
        engine.finish()
    d = decode_png(shot)
    lum = [sum(pixel(d, x, y)[:3]) for x in range(100, d[0], 200) for y in range(100, d[1], 150)]
    if max(lum) < 60:
        return False, "the final image is black"
    return True, "WASD walk the motion matched humanoid in the right directions and it stops: " + ", ".join(f"{n} {dist} m (dir {a})" for n, dist, a, _ in moved)


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
