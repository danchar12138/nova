"""Runtime instrumentation checks against technical loads only."""
import json
import statistics
import time
from .engine_run import RunningEngine
from .engine_run import exe_path

PASS, FAIL = "pass", "fail"


def need_build(ctx, config):
    if not exe_path(ctx.clone, config).is_file():
        return False, (FAIL, "build missing", "")
    return True, None


def check_perf(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    engine = RunningEngine(ctx.clone / "tests" / "projects" / "compute-load", ["headless=1", "fps=60", "hot=0"], ctx.clone, "dev")
    samples, names = [], set()
    try:
        time.sleep(1.2)
        for _ in range(15):
            p = engine.ctl.call("perf.get")
            names.update(x["name"] for x in p["passes"])
            if p["gpu_ms"] > 0 and p.get("passes_available", True):
                samples.append((p["passes_gpu_ms_sum"], p["gpu_ms"], p["frame"]))
            time.sleep(0.07)
    finally:
        engine.finish()
    if not samples or not {"heavy A", "heavy B", "present"} <= names:
        return FAIL, f"perf.get 没有返回预期的 pass：{sorted(names)}", ""
    devs = [abs(s - t) / t * 100 for s, t, _ in samples]
    med = statistics.median(devs)
    if med > 10:
        return FAIL, f"pass 之和与帧 GPU 时间偏差中位数 {med:.1f}% > 10%", ""
    s, t, _ = samples[len(samples) // 2]
    return PASS, f"每个 pass 都有 GPU 耗时（{', '.join(sorted(names))}）；偏差中位数 {med:.2f}%、最大 {max(devs):.2f}%（样本 {len(samples)} 个；一帧 {t:.3f} ms，pass 之和 {s:.3f} ms）", "负载 ≥ 1 ms；空场景时每个 pass 间的计时间隙（约 5 微秒）会使相对偏差变大，见 P03-notes"


def check_graph_json(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    engine = RunningEngine(ctx.clone / "tests/projects/gpu-render", ["headless=1", "hot=0", "fps=60"], ctx.clone, "dev")
    try:
        time.sleep(1.5)
        graphs = engine.ctl.call("graph.get")
    finally:
        engine.finish()
    graph = graphs[0] if graphs else {}
    passes = graph.get("passes", [])
    missing = [p["name"] for p in passes if not isinstance(p.get("gpu_ms"), (int, float)) or p["gpu_ms"] < 0]
    total = graph.get("gpu_ms_total")
    if not passes or missing or not isinstance(total, (int, float)) or total <= 0 or not graph.get("timing_available"):
        return FAIL, f"没有完整耗时的 pass：{missing}，graph：{json.dumps(graphs)[:300]}", ""
    measured = sum(p["gpu_ms"] for p in passes)
    return PASS, f"`nova ctl graph` 输出 {len(passes)} 个 pass（{', '.join(p['name'] for p in passes)}），每个都有 gpu_ms；图内标记区间总和 {measured:.3f} ms，整帧 {graph['frame_gpu_ms']:.3f} ms，采样帧 {graph['timing_frame']}", ""
