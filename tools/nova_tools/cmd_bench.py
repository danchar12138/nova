"""nova bench <project> [runs=3] [frames=300] [key=value ...]: frame time distribution, pass times and VRAM (PLAN section 8.1).

Each run is a headless, uncapped run of `frames` frames (the first 8 are warm-up and not counted). The result is the
median over the runs; every result is appended to <project>/.nova/bench/history.jsonl. Extra key=value arguments are
passed to `nova run` (res=, validation=, ...). Exit code 3 when a limit from nova.json "bench": {"gpu_ms_p95": X} is exceeded.
"""
import json
import statistics
import time
from pathlib import Path

from .common import EXIT_ENV, EXIT_ERROR, EXIT_USAGE, REPO, log, summary
from .engine_run import exe_path, run_engine

EXIT_BENCH = 3


def main(args):
    rest = list(args.rest)
    if not rest or "=" in rest[0]:
        log("usage: nova bench <project> [runs=3] [frames=300] [key=value ...]")
        return summary("bench", "usage-error", EXIT_USAGE)
    project = Path(rest.pop(0)).resolve()
    runs, frames, passthrough = 3, 300, []
    for a in rest:
        if a.startswith("runs="):
            runs = int(a.split("=", 1)[1])
        elif a.startswith("frames="):
            frames = int(a.split("=", 1)[1])
        else:
            passthrough.append(a)
    if not exe_path(REPO).exists():
        log("build the engine first: nova build")
        return summary("bench", "not-built", EXIT_ENV)
    results = []
    for i in range(runs):
        rc, result, err = run_engine(project, ["headless=1", "hot=0", "ctl=0", "seed=1", f"frames={frames}", *passthrough])
        if rc != 0 or not result:
            log(f"run {i + 1} failed (exit {rc}): {err[-400:]}")
            return summary("bench", "error", EXIT_ERROR, exit_code=rc)
        results.append(result)
        p = result["perf"]
        log(f"run {i + 1}/{runs}: cpu p50 {p['cpu_ms_p50']:.3f} ms, gpu p50 {p['gpu_ms_p50']:.3f} ms, gpu p95 {p['gpu_ms_p95']:.3f} ms")

    def med(key):
        return statistics.median(r["perf"][key] for r in results)

    passes = {}
    for r in results:
        for p in r["perf"].get("passes", []):
            passes.setdefault(p["name"], []).append(p["gpu_ms"])
    out = {
        "project": project.name, "runs": runs, "frames": frames,
        "cpu_ms": {"p50": med("cpu_ms_p50"), "p95": med("cpu_ms_p95"), "p99": med("cpu_ms_p99")},
        "gpu_ms": {"p50": med("gpu_ms_p50"), "p95": med("gpu_ms_p95"), "p99": med("gpu_ms_p99")},
        "passes_gpu_ms": {name: statistics.median(v) for name, v in passes.items()},
        "vram_mb": med("vram_mb"),
        "adapter": results[0].get("adapter", ""),
    }
    history = project / ".nova" / "bench"
    history.mkdir(parents=True, exist_ok=True)
    with open(history / "history.jsonl", "a", encoding="utf-8") as f:
        f.write(json.dumps({"unix": int(time.time()), **out}) + "\n")
    limits = {}
    try:
        limits = json.loads((project / "nova.json").read_text(encoding="utf-8")).get("bench", {})
    except (OSError, ValueError):
        pass
    exceeded = [k for k, v in limits.items() if k.startswith("gpu_ms_") and out["gpu_ms"].get(k[len("gpu_ms_"):], 0) > v]
    if exceeded:
        log("limits exceeded: " + ", ".join(exceeded))
        return summary("bench", "over-budget", EXIT_BENCH, **out, exceeded=exceeded)
    return summary("bench", "ok", 0, **out)
