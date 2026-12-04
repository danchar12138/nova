"""Checker of task t02: a full-screen colour driven by the params color.r/g/b."""
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tools"))
from nova_tools.accept_p1 import decode_png, pixel  # noqa: E402
from nova_tools.engine_run import RunningEngine  # noqa: E402


def samples(png):
    d = decode_png(png)
    return pixel(d, d[0] // 2, d[1] // 2)[:3], pixel(d, 5, 5)[:3], pixel(d, d[0] - 6, d[1] - 6)[:3]


def near(a, b, tol=4):
    return all(abs(x - y) <= tol for x, y in zip(a, b))


def main(workdir):
    work = Path(workdir)
    if not (work / "nova.json").exists():
        return False, "no nova.json in the work directory"
    try:
        engine = RunningEngine(work, ["headless=1", "hot=0", "fps=60"])
    except Exception as e:
        return False, f"the engine did not start: {e}"
    try:
        c = engine.ctl
        time.sleep(0.6)
        params = {p["name"]: p for p in c.call("param.list")}
        for name, default in (("color.r", 0.2), ("color.g", 0.4), ("color.b", 0.8)):
            p = params.get(name)
            if not p or abs(p["value"] - default) > 1e-6 or p.get("min") != 0 or p.get("max") != 1:
                return False, f"param {name} missing or wrong (default {default}, range 0..1): {p}"
        first = samples(c.call("screenshot", {"path": ".nova/shots/c0"})["path"])
        for k, v in (("color.r", 1), ("color.g", 0), ("color.b", 0)):
            c.call("param.set", {"key": k, "value": v})
        time.sleep(0.3)
        second = samples(c.call("screenshot", {"path": ".nova/shots/c1"})["path"])
        got = [c.call("param.get", {"key": k}) for k in ("color.r", "color.g", "color.b")]
    except Exception as e:
        return False, f"ctl failed: {e}"
    finally:
        engine.finish()
    if not (near(first[0], (51, 102, 204)) and near(first[1], first[0]) and near(first[2], first[0])):
        return False, f"default colour should be a uniform (51,102,204), got centre/corners {first}"
    if not (near(second[0], (255, 0, 0)) and near(second[1], second[0]) and near(second[2], second[0])):
        return False, f"after param.set the screen should be uniform (255,0,0), got {second}"
    return True, f"default colour {first[0]}, after param.set {second[0]}, param.get {got}"


if __name__ == "__main__":
    ok, message = main(sys.argv[1])
    print(json.dumps({"passed": ok, "message": message}))
    sys.exit(0 if ok else 2)
