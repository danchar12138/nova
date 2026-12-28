"""nova bench <project> [runs=3] [frames=300] [key=value ...]: frame time distribution, pass times and VRAM.

Each run is a headless, uncapped run of `frames` frames (the first 8 are warm-up and not counted). The result is the
median over the runs; every result is appended to <project>/.nova/bench/history.jsonl. Extra key=value arguments are
passed to `nova run` (res=, validation=, upscaler=, quality=, framegen=, reflex=, ...). `windowed=1` runs in a real window instead
of headless: only then there is a swap chain, so the result also reports the render rate, the display rate (frame generation) and
the Reflex latency. Exit code 3 when a limit from nova.json "bench": {"gpu_ms_p95": X, "game_ms_p50": Y} is exceeded (game_ms = the game thread's
time per frame: script, physics and building the command list).
"""
import json
import statistics
import time
from pathlib import Path

from .contracts import read_json
from .common import EXIT_ENV, EXIT_ERROR, EXIT_USAGE, REPO, log, summary
from .engine_run import default_seed, exe_path, run_engine
from .contracts import native_options

EXIT_BENCH = 3


RESERVED = {'pixel', 'headless', 'hot', 'ctl', 'set-at'}
EXTRA = {'branch': native_options()['set-at'], 'prefix': 'full|signals', 'runs': 'uint:1..', 'windowed': '0|1|true|false|on|off'}
BINDINGS = {'branch': dict(
    description='同输入对照。Supply frames=N. Change one parameter before the specified tick. For multiple values '
                '(多值试验) use a JSON array, e.g. branch=12:render.reflectionSamples=[2,4,8]. Values share the opening '
                'and closing baselines. Each run starts at frame 1 in a fresh copy including saves, excluding .git and .nova. '
                'Checks state hashes, SDR PNGs and available stereo mix in .nova/bench. Costs include capture '
                'from the change frame onward. For long runs see prefix=signals. Use ctl param.list for keys.',
    requires=['frames'], lookup_args=['run', 'set-at', '-h', '--json']),
    'prefix': dict(description='长序列对照。Default full captures every PNG. signals still runs every frame and checks '
                   'state and available mix throughout, but captures PNGs only from the frame before the change. '
                   'Success covers observed signals only. Earlier pixels and full exactness remain unknown.',
                   requires=['branch'], lookup_args=['bench', 'branch', '-h', '--json'])}
HELP = ('Defaults to three runs of 300 frames each. branch=' + EXTRA['branch'] + ' selects isolated replays. '
        'See nova bench branch -h before capturing one sequence per value plus two controls.')


def main(args):
    rest = list(args.rest)
    if not rest or ("=" in rest[0] and not Path(rest[0]).is_dir()):
        log("usage: nova bench <project> [runs=3] [frames=300] [key=value ...]")
        return summary("bench", "usage-error", EXIT_USAGE)
    project = Path(rest.pop(0)).resolve()
    if any(a.startswith('branch=') for a in rest):
        from .bench_branch import branch
        return branch(project, rest)
    if any(a.startswith('prefix=') for a in rest):
        return summary('bench', 'usage-error', EXIT_USAGE, message='prefix requires branch')
    runs, frames, passthrough, windowed = 3, 300, [], False
    for a in rest:
        if a.startswith(("runs=", "frames=")):
            try:
                value = int(a.split("=", 1)[1])
            except ValueError:
                return summary("bench", "usage-error", EXIT_USAGE, message="runs and frames must be integers")
            if a.startswith("runs="):
                runs = value
            else:
                frames = value
        elif a.startswith("windowed="):
            if a.split("=", 1)[1] not in ("0", "false", "off", "1", "true", "on"):
                return summary("bench", "usage-error", EXIT_USAGE, message="windowed needs 0 or 1")
            windowed = a.split("=", 1)[1] not in ("0", "false", "off")
        else:
            passthrough.append(a)
    if runs < 1 or frames < 1:
        return summary("bench", "usage-error", EXIT_USAGE, message="runs and frames must be positive")
    if not exe_path(REPO).exists():
        log("build the engine first: nova build")
        return summary("bench", "not-built", EXIT_ENV)
    results = []
    for i in range(runs):
        rc, result, err = run_engine(project, [*([] if windowed else ["headless=1"]), "hot=0", "ctl=0", *default_seed(passthrough), f"frames={frames}", *passthrough])
        if rc or not result or result.get("result") != "ok" or result.get("exit") != 0 or result.get("script", {}).get("faulted"):
            log(f"run {i + 1} failed (exit {rc}): {err[-400:]}")
            reason = result or {}
            if reason.get("script", {}).get("faulted"):
                reason = {"error": "script.faulted", "message": "script failure; no median recorded"}
            return summary("bench", "environment" if rc == EXIT_ENV else "error", EXIT_ENV if rc == EXIT_ENV else EXIT_ERROR,
                           engine_exit=rc, error=reason.get("error"), message=reason.get("message"), run=i + 1)
        if result.get("frames") != frames:
            return summary("bench", "incomplete", EXIT_ERROR, run=i + 1, expected=frames, actual=result.get("frames"))
        if any(a.startswith("input=") for a in passthrough) and (result.get("replay") or {}).get("complete") is not True:
            return summary("bench", "incomplete", EXIT_ERROR, run=i + 1, replay=result.get("replay"),
                           message="input replay unfinished; increase frames before benchmarking")
        if results and any(result.get(k) != results[0].get(k) for k in ("adapter", "upscaling")):
            return summary("bench", "profile-mismatch", EXIT_ERROR, run=i + 1,
                           message="adapter or engine upscaling configuration changed; no median recorded")
        results.append(result)
        p = result["perf"]
        if result.get("display"):
            d = result["display"]
            log(f"  render {d.get('render_fps', 0):.0f} fps, display {d.get('display_fps', 0):.0f} fps (OS present {d.get('os_present_fps', 0):.0f})")
        log(f"run {i + 1}/{runs}: game thread p50 {p.get('game_ms_p50', 0):.3f} ms, render thread cpu p50 {p['cpu_ms_p50']:.3f} ms, gpu p50 {p['gpu_ms_p50']:.3f} ms, gpu p95 {p['gpu_ms_p95']:.3f} ms")

    def med(key):
        return statistics.median(r["perf"][key] for r in results)

    passes = {}
    for r in results:
        for p in r["perf"].get("passes", []):
            passes.setdefault(p["name"], []).append(p["gpu_ms"])
    out = {
        "project": project.name, "runs": runs, "frames": frames,
        "game_ms": {"p50": med("game_ms_p50"), "p95": med("game_ms_p95"), "p99": med("game_ms_p99")},
        "cpu_ms": {"p50": med("cpu_ms_p50"), "p95": med("cpu_ms_p95"), "p99": med("cpu_ms_p99")},
        "gpu_ms": {"p50": med("gpu_ms_p50"), "p95": med("gpu_ms_p95"), "p99": med("gpu_ms_p99")},
        "passes_gpu_ms": {name: statistics.median(v) for name, v in passes.items()},
        "frame_ms": {"p50": med("frame_ms_p50") if all("frame_ms_p50" in r["perf"] for r in results) else None,
                     "p99": med("frame_ms_p99"), "max": max(r["perf"].get("frame_ms_max", 0) for r in results)},
        "vram_mb": med("vram_mb"),
        "adapter": results[0].get("adapter", ""),
        "engine_upscaling": results[0].get("upscaling"),
        "input": results[0].get("input"),
    }
    displays = [r["display"] for r in results if r.get("display")]
    if displays:
        def dmed(key):
            values = [d[key] for d in displays if d.get(key) is not None]
            return statistics.median(values) if values else None
        out["display"] = {"upscaler": displays[0].get("upscaler"), "upscaler_scope": displays[0].get("upscaler_scope"),
                          "frame_generation": displays[0].get("frame_generation"),
                          "reflex": displays[0].get("reflex"), "render_fps": dmed("render_fps"), "display_fps": dmed("display_fps"),
                          "os_present_fps": dmed("os_present_fps")}
        latency = {}
        for key in ("sim_to_gpu_end", "render_submit", "gpu_frame"):
            values = [d["latency_ms"][key] for d in displays if d.get("latency_ms") and key in d["latency_ms"]]
            if values:
                latency[key] = statistics.median(values)
        if latency:
            out["latency_ms"] = latency
    history = project / ".nova" / "bench"
    history.mkdir(parents=True, exist_ok=True)
    with open(history / "history.jsonl", "a", encoding="utf-8") as f:
        f.write(json.dumps({"unix": int(time.time()), **out}) + "\n")
    limits = {}
    try:
        limits = read_json(project / 'nova.json').get("bench", {})
    except (OSError, ValueError):
        pass
    exceeded = [k for k, v in limits.items() if k.startswith("gpu_ms_") and out["gpu_ms"].get(k[len("gpu_ms_"):], 0) > v]
    exceeded += [k for k, v in limits.items() if k.startswith("game_ms_") and out["game_ms"].get(k[len("game_ms_"):], 0) > v]
    if exceeded:
        log("limits exceeded: " + ", ".join(exceeded))
        return summary("bench", "over-budget", EXIT_BENCH, **out, exceeded=exceeded)
    return summary("bench", "ok", 0, **out)
