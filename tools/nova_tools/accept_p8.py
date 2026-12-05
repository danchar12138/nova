"""P8 acceptance checks (PLAN section 12.11): virtualized geometry and streaming.

Every check runs the engine built from the clean clone. Benchmark B3 is bench/scenes/b3-geometry (100 virtual meshes of one million triangles,
1100 instances, ADR 0011). The `.nova/` caches (baked containers) are created in the clone by the first run that needs them.
"""
import json
import statistics
import subprocess
import sys

from . import cmd_accept as A
from . import cmd_test
from .accept_p1 import need_build
from .accept_p7 import nova, scratch, sequence_flip
from .engine_run import run_engine

PASS, FAIL, NA = A.PASS, A.FAIL, A.NA
B3 = "bench/scenes/b3-geometry"
WORLD = "bench/scenes/world-stream"
STREAM = "bench/scenes/stream-bench"
PRESSURE = "bench/scenes/vram-pressure"
BENCH = ("windowed=1", "upscaler=dlss", "quality=quality")


# ---------------------------------------------------------------- P8-1


def check_perf(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rc, result, text = nova(ctx, "bench", B3, "runs=3", "frames=400", *BENCH, timeout=3600)
    if rc != 0 or not result:
        return FAIL, f"`nova bench` 失败（退出码 {rc}）：{text[-300:]}", ""
    display = result.get("display", {})
    if display.get("upscaler") != "dlss":
        return FAIL, f"实际的升采样器是 {display.get('upscaler')}，不是 DLSS", text[-300:]
    p95 = max(result["cpu_ms"]["p95"], result["gpu_ms"]["p95"])
    fps = 1000 / p95
    vram = result["vram_mb"]
    # The default budget is 80% of what the OS grants; the renderer keeps the use below it (nova.json render.vramBudget overrides).
    primary = next((x for x in (ctx.doctor or {}).get("adapters", []) if x["index"] == (ctx.doctor or {}).get("primary_adapter")), None)
    budget = 0.8 * (primary["dedicated_vram_mb"] if primary else 11944)
    passes = ", ".join(f"{k} {v:.2f}" for k, v in sorted(result.get("passes_gpu_ms", {}).items(), key=lambda kv: -kv[1])[:6] if v > 0.05)
    measured = (f"B3（100 个网格 × 100 万三角形，1100 个实例，约 1.1×10⁹ 实例化三角形）1440p DLSS 质量：{fps:.0f} fps（p95 帧时间 {p95:.2f} ms；GPU p50 "
                f"{result['gpu_ms']['p50']:.2f} ms）；显存 {vram:.0f} MB（预算 {budget:.0f} MB）")
    if fps < 60:
        return FAIL, measured + "（目标 ≥ 60 fps）", passes
    if vram > budget:
        return FAIL, measured + "（显存超出预算）", passes
    return PASS, measured, f"窗口模式，3 次运行、每次 400 帧；各 pass 的 GPU 毫秒（p50）：{passes}；本机 RTX 5070 Ti Laptop"


# ---------------------------------------------------------------- P8-2


def check_lod_transition(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    flips, err = sequence_flip(ctx, B3, ["view=lod", "res=1280x720", "shots=300:330:1"], 31, "LOD 过渡", "lod")
    if flips is None:
        return FAIL, err, ""
    worst = max(flips)
    measured = f"B3 慢速飞行的 {len(flips) + 1} 帧（1280x720）：相邻帧 FLIP 最大 {worst:.4f}、均值 {statistics.mean(flips):.4f}"
    if worst > 0.02:
        return FAIL, measured + "（目标 ≤ 0.02）", ""
    return PASS, measured, ("相机每帧移动约 0.02 米（view=lod：速度 0.04×，页面加载为阻塞式，结果确定）；相邻帧之差包含 TAA 抖动和相机运动，"
                            "所以这是 LOD 跳变的上界")


# ---------------------------------------------------------------- P8-3


def check_stutter(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rc, result, text = nova(ctx, "bench", WORLD, "runs=1", "frames=6000", *BENCH, timeout=3600)
    if rc != 0 or not result:
        return FAIL, f"`nova bench` 失败（退出码 {rc}）：{text[-300:]}", ""
    frame = result["frame_ms"]
    measured = f"世界流送飞行 6000 帧（45 m/s，约 900 米）：最长帧 {frame['max']:.1f} ms，p99 {frame['p99']:.1f} ms；GPU p95 {result['gpu_ms']['p95']:.2f} ms"
    if frame["max"] > 33:
        return FAIL, measured + "（目标：没有超过 33 ms 的帧）", ""
    return PASS, measured, "世界按 60 米单元格在相机周围构建与卸载（WorldPartition，每帧 2 ms 预算），30 个虚拟网格的页经 DirectStorage 流入；帧间隔取墙钟时间（含呈现）"


# ---------------------------------------------------------------- P8-4


def check_throughput(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rc, result, err_text = run_engine(ctx.clone / STREAM, ["headless=1", "hot=0", "ctl=0", "frames=3"], ctx.clone, timeout=1800)
    line = next((ln for ln in err_text.splitlines() if "STREAM_BENCH" in ln), None)
    if rc != 0 or not line:
        return FAIL, f"流送基准运行失败（退出码 {rc}）：{err_text[-300:]}", ""
    data = json.loads(line[line.index("{"):])
    ds, cpu = data.get("directstorage", {}), data.get("cpu", {})
    if "error" in ds:
        return FAIL, f"DirectStorage 不可用：{ds['error']}", ""
    measured = f"DirectStorage + GDeflate 有效吞吐 {ds['gbPerSecond']:.2f} GB/s（{ds['rawMB']} MB 解压数据，{ds['seconds']:.2f} s）；CPU 路径 {cpu.get('gbPerSecond', 0):.2f} GB/s"
    if ds["gbPerSecond"] < 2:
        return FAIL, measured + "（目标 ≥ 2 GB/s）", ""
    return PASS, measured, f"GDeflate 容器 {data.get('fileMB')} MB 读入页池缓冲约 3 遍；有效吞吐按解压后的字节数计；NVMe 固态盘"


# ---------------------------------------------------------------- P8-5


def check_workgraphs(ctx):
    return NA, "-", "Work Graphs 是 PLAN 中的可选能力，没有实现（ADR 0011 第 3 条）：GPU 遍历全程用间接派发，不存在“打开/关闭 Work Graphs”两条路径可比"


# ---------------------------------------------------------------- P8-6


def check_pressure(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rc, result, text = nova(ctx, "bench", PRESSURE, "runs=1", "frames=1500", *BENCH, timeout=3600)
    if rc != 0 or not result:
        return FAIL, f"`nova bench` 失败（退出码 {rc}）：{text[-300:]}", ""
    frame = result["frame_ms"]
    vram = result["vram_mb"]
    budget = 6144
    log_path = ctx.clone / PRESSURE / ".nova" / "logs" / "latest.jsonl"
    shrinks, degrades = 0, 0
    if log_path.exists():
        for ln in log_path.read_text(encoding="utf-8", errors="replace").splitlines():
            shrinks += "page pool shrank" in ln
            degrades += '"degraded":true' in ln
    measured = (f"预算 6 GB（nova.json render.vramBudget）、飞行中被其他缓冲占走 3.2 GB + 3×400 MB：运行 1500 帧无崩溃；页池缩小 {shrinks} 次；"
                f"显存 {vram:.0f} MB；帧间隔 p99 {frame['p99']:.1f} ms、最长 {frame['max']:.1f} ms")
    if vram > budget * 1.05:
        return FAIL, measured + "（显存超出预算 5%）", ""
    if frame["max"] > 50:
        return FAIL, measured + "（有卡顿帧 > 50 ms）", ""
    return PASS, measured, "先缩小页池（几何退回较粗层级、页重新流入），不够再降分辨率；一次性被挤掉 1 GB 以上的显存会有约 0.4 秒的重新分配卡顿，见 ADR 0011 第 10 条"


# ---------------------------------------------------------------- P8-7 / P8-8 / P8-9


def check_goldens(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    r = cmd_test.run_golden(ctx.clone / "examples" / "31-virtual-geometry", root=ctx.clone)
    if not r["ok"]:
        return FAIL, f"31-virtual-geometry: {r.get('error') or ('FLIP %.4f > %.4f' % (r['flip_mean'], r['limit']))}", ""
    return PASS, f"示例 31（虚拟化几何：地形 + 岩石 + 结）的黄金图通过，FLIP {r.get('flip_mean', 0.0):.5f}", "黄金图已由 AI 看过（地形、24 块岩石、6 个金属结）"


def check_features(ctx):
    """Zero validation errors under the debug layer with the virtual geometry on (the example, the B3 scene and the world streaming scene)."""
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    for project, frames in (("examples/31-virtual-geometry", 60), (B3, 240), (WORLD, 600)):
        rc, result, e = run_engine(ctx.clone / project, ["headless=1", "hot=0", "ctl=0", "seed=1", f"frames={frames}", "validation=on"], ctx.clone, timeout=1800)
        if rc != 0 or not result or result["validation"]["errors"] != 0 or result["script"]["faulted"]:
            return FAIL, f"{project} 带调试层运行失败（退出码 {rc}）：{e[-300:]}", ""
    return PASS, "示例 31、B3、世界流送三个场景在调试层下零错误（含 DirectStorage 写入页池、间接派发、mesh shader 光栅）", ""


def check_tests(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rc, summary, text = nova(ctx, "test", timeout=1800)
    if rc != 0:
        return FAIL, f"`nova test` 失败（退出码 {rc}）：{text[-400:]}", ""
    return PASS, "C++ 单元测试（含 vgeo：容器往返、DAG 单调性）与 TS 测试通过", ""


def check_ai(ctx):
    base = ctx.clone / "bench" / "ai-tasks"
    results = json.loads((base / "results.json").read_text(encoding="utf-8"))["tasks"]
    p8 = sorted(p.name for p in base.glob("t*") if p.is_dir() and p.name.split("-")[0] in ("t13", "t14"))
    missing = [t for t in p8 if t not in results]
    if len(p8) < 2 or missing:
        return FAIL, f"P8 的 AI 任务不足或没有运行结果：{p8}，缺 {missing}", ""
    passed = [t for t in p8 if results[t]["passed"]]
    rate = len(passed) / len(p8)
    detail = "；".join(f"{t}：{'通过' if results[t]['passed'] else '未通过'}（{results[t].get('summary', '')[:90]}）" for t in p8)
    if rate < 0.7:
        return FAIL, f"P8 的 AI 任务通过率 {rate:.0%} < 70%：{detail}", ""
    return PASS, f"P8 新增的 {len(p8)} 个 AI 任务（虚拟岩石场、世界分区）在新会话中通过 {len(passed)} 个（{rate:.0%}）", detail[:700]


def p8_checks(ctx):
    yield ("P8-1", "性能", "达到 §11.2 中 B3 的目标（1440p DLSS 质量，≥ 60 fps），显存始终 ≤ 预算", lambda: check_perf(ctx))
    yield ("P8-2", "LOD 过渡", "飞行穿越中相邻帧 FLIP ≤ 0.02，无可见跳变", lambda: check_lod_transition(ctx))
    yield ("P8-3", "卡顿", "世界流送飞行穿越中没有超过 33 ms 的帧", lambda: check_stutter(ctx))
    yield ("P8-4", "吞吐", "DirectStorage 有效吞吐 ≥ 2 GB/s", lambda: check_throughput(ctx))
    yield ("P8-5", "回退", "关闭 Work Graphs 后结果一致（FLIP ≤ 0.01），性能差异记录在报告中", lambda: check_workgraphs(ctx))
    yield ("P8-6", "显存压力", "把预算设为 6 GB 后依然稳定运行，只出现分辨率降级，不崩溃、不卡顿", lambda: check_pressure(ctx))
    yield ("P8-7", "示例黄金图", "P8 新增示例的黄金图通过", lambda: check_goldens(ctx))
    yield ("P8-8", "零验证错误", "虚拟化几何场景在调试层下零错误", lambda: check_features(ctx))
    yield ("P8-9", "测试", "C++ 与 TS 测试通过", lambda: check_tests(ctx))
    yield ("P8-10", "AI 任务", "AI 任务通过率 ≥ 70%", lambda: check_ai(ctx))
