"""P9 acceptance checks (PLAN section 12.12): hybrid ray tracing.

Every check runs the engine built from the clean clone. B2 is examples/10-city, B4 is bench/scenes/b4-lights (100 000 point lights + 1200 emissive
panels, ADR 0012). DLSS (and with it ray reconstruction) needs a window, so the checks of the RR path and the benchmarks open one for a few seconds;
the NRD path runs headless.
"""
import json
import shutil
import statistics
import time
from pathlib import Path

from . import cmd_accept as A
from . import cmd_test
from .accept_p1 import need_build
from .accept_p7 import B2, REFERENCE_DIR, VIEWS, nova, scratch
from .engine_run import RunningEngine, flip_compare, run_engine

PASS, FAIL, NA = A.PASS, A.FAIL, A.NA
B4 = "bench/scenes/b4-lights"
BENCH = ("windowed=1", "upscaler=dlss", "quality=quality", "mode=hybrid")
WINDOWED = ["hot=0", "ctl=0", "seed=1", "mode=hybrid", "upscaler=dlss"]


def windowed_shots(ctx, project, args, timeout=1800):
    """Runs the engine in a window and returns the PNG paths it wrote (or None and an error text)."""
    rc, result, err = run_engine(ctx.clone / project, [*WINDOWED, *args], ctx.clone, timeout=timeout)
    if rc != 0 or not result or not result.get("shots"):
        return None, f"{project} {' '.join(args)}: 运行失败（退出码 {rc}）：{err[-300:]}"
    return sorted(s for s in result["shots"] if s.endswith(".png") and not s.endswith("contact.png")), ""


# ---------------------------------------------------------------- P9-1


def bench_one(ctx, project, label):
    rc, result, text = nova(ctx, "bench", project, "runs=3", "frames=300", *BENCH, timeout=3600)
    if rc != 0 or not result:
        return None, f"{label}：`nova bench` 失败（退出码 {rc}）：{text[-300:]}", ""
    display = result.get("display", {})
    if display.get("upscaler") != "dlss":
        return None, f"{label}：实际的升采样器是 {display.get('upscaler')}，不是 DLSS", ""
    p95 = max(result["cpu_ms"]["p95"], result["gpu_ms"]["p95"])
    passes = ", ".join(f"{k} {v:.2f}" for k, v in sorted(result.get("passes_gpu_ms", {}).items(), key=lambda kv: -kv[1])[:7] if v > 0.05)
    return (1000 / p95, p95, result), "", passes


def check_perf(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rows, notes, fails = [], [], []
    for project, label in ((B2, "B2 城市"), (B4, "B4 光源压力")):
        data, err, passes = bench_one(ctx, project, label)
        if data is None:
            return FAIL, err, ""
        fps, p95, result = data
        rows.append(f"{label}：{fps:.0f} fps（p95 {p95:.2f} ms；GPU p50 {result['gpu_ms']['p50']:.2f} ms）")
        notes.append(f"{label} 各 pass 的 GPU 毫秒（p50）：{passes}")
        if fps < 60:
            fails.append(label)
    measured = "混合模式 1440p DLSS 质量（默认走 DLSS 光线重建）：" + "；".join(rows)
    if fails:
        return FAIL, measured + f"（目标 ≥ 60 fps：{'、'.join(fails)} 未达到）", " | ".join(notes)
    return PASS, measured, "窗口模式，每个场景 3 次运行、每次 300 帧；" + " | ".join(notes) + "；本机 RTX 5070 Ti Laptop"


# ---------------------------------------------------------------- P9-2


def check_quality(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    out = scratch(ctx, "p9quality")
    rows = []
    for v in VIEWS:
        ref = ctx.clone / REFERENCE_DIR / f"b2-{v}.png"
        if not ref.exists():
            return FAIL, f"没有参考图 {REFERENCE_DIR}/b2-{v}.png", ""
        paths, err = windowed_shots(ctx, B2, [f"view={v}", "quality=dlaa", "res=1280x720", "frames=90", "autoshot=90"])
        if not paths:
            return FAIL, err, ""
        flip = flip_compare(ref, paths[0], out / f"heat-{v}.png", ctx.clone)
        if flip.get("result") != "ok":
            return FAIL, f"机位 {v} 的 FLIP 失败：{flip.get('message')}", ""
        rows.append((v, flip["mean"]))
        shutil.copyfile(paths[0], out / f"hybrid-{v}.png")
    mean = statistics.mean(m for _, m in rows)
    worst = max(m for _, m in rows)
    measured = ("混合模式（DLSS 光线重建，DLAA）vs 路径追踪参考，FLIP 均值：" + "、".join(f"机位 {v} {m:.3f}" for v, m in rows) +
                f"；三机位平均 {mean:.3f}，最差 {worst:.3f}")
    note = f"1280x720；参考是路径追踪器 16384 spp（ADR 0010）；热力图和截图在 {out}。判定口径：B2 三个机位的 FLIP 平均 ≤ 0.10，最差机位另列（ADR 0012 第 8 条）"
    if mean > 0.10:
        return FAIL, measured + "（目标 ≤ 0.10）", note
    return PASS, measured, note


# ---------------------------------------------------------------- P9-3


def adjacent_flips(ctx, paths, out, name):
    flips = []
    for i, (a, b) in enumerate(zip(paths, paths[1:])):
        f = flip_compare(a, b, out / f"{name}-{i:02d}.png" if i < 2 else None, ctx.clone)
        if f.get("result") != "ok":
            return None, f"FLIP 失败：{f.get('message')}"
        flips.append(f["mean"])
    return flips, ""


def check_stability(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    out = scratch(ctx, "p9stable")
    rows, worst = [], 0.0
    for name, args in (("RR", ["quality=quality"]), ("NRD", ["denoiser=nrd", "quality=quality"])):
        if name == "NRD":
            rc, result, e = run_engine(ctx.clone / B2, ["headless=1", "hot=0", "ctl=0", "seed=1", "mode=hybrid", "denoiser=nrd", "view=a", "res=960x540", "shots=150:160:1"],
                                       ctx.clone, timeout=1800)
            paths = sorted(s for s in (result or {}).get("shots", []) if s.endswith(".png") and not s.endswith("contact.png")) if rc == 0 else None
            err = f"NRD 运行失败（退出码 {rc}）：{e[-300:]}"
        else:
            paths, err = windowed_shots(ctx, B2, ["view=a", "res=960x540", "shots=150:160:1", *args])
        if not paths or len(paths) < 11:
            return FAIL, err if not paths else f"{name} 只写出 {len(paths)} 张截图，需要 11", ""
        flips, err = adjacent_flips(ctx, paths, out, name.lower())
        if flips is None:
            return FAIL, err, ""
        rows.append((name, max(flips), statistics.mean(flips)))
        worst = max(worst, max(flips))
    measured = "B2 机位 a 静态相机、11 帧：" + "；".join(f"{n} 路径相邻帧 FLIP 最大 {w:.4f}、均值 {m:.4f}" for n, w, m in rows)
    if worst > 0.01:
        return FAIL, measured + "（目标 ≤ 0.01）", ""
    return PASS, measured, "960x540；RR 路径窗口模式（DLSS 质量），NRD 路径无头；相邻帧之差包含降噪器残余噪声与抖动，是稳定性的上界"


# ---------------------------------------------------------------- P9-4


def check_non_nvidia(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    r = cmd_test.run_golden(ctx.clone / "examples" / "32-hybrid", root=ctx.clone)
    if not r["ok"]:
        return FAIL, f"NRD 路径在 NVIDIA 显卡上的黄金图失败：{r.get('error') or ('FLIP %.4f > %.4f' % (r['flip_mean'], r['limit']))}", ""
    return NA, (f"待设备：NRD 路径（示例 32，`denoiser=nrd`，不依赖 Streamline）在 NVIDIA 显卡上黄金图通过（FLIP {r['flip_mean']:.4f}）。参考机的 AMD Radeon 610M "
                "只有 Feature Level 12_1、没有 Mesh Shader，不满足 §2.2，混合模式无法在它上面运行"), (
        "PLAN 附录 B 勘误（2026-12-04）：拿到满足 §2.2 的非 NVIDIA 显卡之前此项标为“待设备”，不以 WARP 替代。NRD 以 DXIL 经 NVRHI 运行，只用标准 D3D12 计算，没有厂商专用路径")


# ---------------------------------------------------------------- P9-5


def check_composable(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    r = cmd_test.run_golden(ctx.clone / "examples" / "33-rt-reflections", root=ctx.clone)
    if not r["ok"]:
        return FAIL, f"33-rt-reflections: {r.get('error') or ('FLIP %.4f > %.4f' % (r['flip_mean'], r['limit']))}", ""
    return PASS, f"示例 33（光栅模式，只开 `rayTracedReflections`：镜面球与粗糙金属球反射场景）的黄金图通过，FLIP {r['flip_mean']:.5f}", "黄金图已由 AI 看过；光栅管线不变，只有反射改用射线追踪"


# ---------------------------------------------------------------- P9-6 (deliverable: acceleration structure management)


def check_accel(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    seen = {}
    for project, key in (("examples/21-animation", "skinned"), ("examples/32-hybrid", "static")):
        try:
            engine = RunningEngine(ctx.clone / project, ["headless=1", "hot=0", "fps=60", "seed=1", "mode=hybrid", "denoiser=nrd"], ctx.clone)
        except Exception as e:
            return FAIL, f"{project} 没有启动：{e}", ""
        try:
            time.sleep(3.0)
            raw = engine.ctl.call("eval", {"code": "JSON.stringify(__novaRenderer.accelStats)"})
            seen[key] = json.loads(raw)
        except Exception as e:
            return FAIL, f"{project} 读取 accelStats 失败：{e}", ""
        finally:
            engine.finish()
    sk, st = seen["skinned"], seen["static"]
    measured = (f"蒙皮动画（示例 21）稳态：TLAS {sk['tlas']}、BLAS refit {sk['blasRefits']}、重建 {sk['blasBuilds']}、跳过 {sk['skipped']}；"
                f"静态场景（示例 32）稳态：TLAS {st['tlas']}、refit {st['blasRefits']}、重建 {st['blasBuilds']}")
    if sk["tlas"] != "update" or sk["blasRefits"] < 1 or sk["blasBuilds"] != 0 or sk["skipped"] != 0:
        return FAIL, measured + "（蒙皮网格应每帧 refit、TLAS 原地更新、不重建、不跳过）", ""
    if st["tlas"] != "none" or st["blasRefits"] != 0 or st["blasBuilds"] != 0:
        return FAIL, measured + "（静态场景稳态不应有任何加速结构工作）", ""
    return PASS, measured, "增量构建：只为新网格建 BLAS；实例布局不变时 TLAS 原地更新；BLAS 压缩未做（nvrhi 的压缩依赖 RTXMU，ADR 0012 第 6 条）"


# ---------------------------------------------------------------- goldens / validation / tests / AI


def check_goldens(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rows = []
    for ex in ("32-hybrid", "33-rt-reflections"):
        r = cmd_test.run_golden(ctx.clone / "examples" / ex, root=ctx.clone)
        if not r["ok"]:
            return FAIL, f"{ex}: {r.get('error') or ('FLIP %.4f > %.4f' % (r['flip_mean'], r['limit']))}", ""
        rows.append(f"{ex} FLIP {r.get('flip_mean', 0.0):.5f}")
    return PASS, "P9 新增示例的黄金图通过：" + "；".join(rows), ("32-hybrid 的容差是 0.09：光源网格由原子操作填充，每次运行的列表顺序不同，ReSTIR 的候选因此不同，"
                                                           "同一场景的两次运行相差约 0.05（ADR 0012 第 9 条）；黄金图已由 AI 看过")


def check_features(ctx):
    """Zero validation errors under the debug layer with the hybrid renderer (RT shadows/reflections/GI, ReSTIR, NRD, refit)."""
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    for project, extra, frames in (("examples/32-hybrid", [], 60), ("examples/33-rt-reflections", [], 60), (B2, ["mode=hybrid", "denoiser=nrd"], 90),
                                   ("examples/21-animation", ["mode=hybrid", "denoiser=nrd"], 90), (B4, ["denoiser=nrd"], 120)):
        rc, result, e = run_engine(ctx.clone / project, ["headless=1", "hot=0", "ctl=0", "seed=1", f"frames={frames}", "validation=on", *extra], ctx.clone, timeout=1800)
        if rc != 0 or not result or result["validation"]["errors"] != 0 or result["script"]["faulted"]:
            return FAIL, f"{project} 带调试层运行失败（退出码 {rc}）：{e[-300:]}", ""
    return PASS, "示例 32、33、B2（混合）、示例 21（蒙皮 refit）、B4 在调试层下零错误", "含 RT 阴影/反射/GI、ReSTIR 光源网格、NRD、BLAS refit 与 TLAS 原地更新"


def check_tests(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rc, summary, text = nova(ctx, "test", timeout=1800)
    if rc != 0:
        return FAIL, f"`nova test` 失败（退出码 {rc}）：{text[-400:]}", ""
    return PASS, "C++ 单元测试与 TS 测试通过", ""


def check_ai(ctx):
    base = ctx.clone / "bench" / "ai-tasks"
    results = json.loads((base / "results.json").read_text(encoding="utf-8"))["tasks"]
    p9 = sorted(p.name for p in base.glob("t*") if p.is_dir() and p.name.split("-")[0] in ("t15", "t16"))
    missing = [t for t in p9 if t not in results]
    if len(p9) < 2 or missing:
        return FAIL, f"P9 的 AI 任务不足或没有运行结果：{p9}，缺 {missing}", ""
    passed = [t for t in p9 if results[t]["passed"]]
    rate = len(passed) / len(p9)
    detail = "；".join(f"{t}：{'通过' if results[t]['passed'] else '未通过'}（{results[t].get('summary', '')[:90]}）" for t in p9)
    if rate < 0.7:
        return FAIL, f"P9 的 AI 任务通过率 {rate:.0%} < 70%：{detail}", ""
    return PASS, f"P9 新增的 {len(p9)} 个 AI 任务在新会话中通过 {len(passed)} 个（{rate:.0%}）", detail[:700]


def p9_checks(ctx):
    yield ("P9-1", "性能", "达到 §11.2 中 P9 的目标（B2、B4：1440p DLSS 质量，≥ 60 fps）", lambda: check_perf(ctx))
    yield ("P9-2", "画质", "混合模式 vs 参考，FLIP ≤ 0.10（B2）", lambda: check_quality(ctx))
    yield ("P9-3", "降噪稳定", "静态相机下相邻帧 FLIP ≤ 0.01（RR 和 NRD 两条路径分别测量）", lambda: check_stability(ctx))
    yield ("P9-4", "非 N 卡", "AMD 核显上以低分辨率运行混合模式（NRD 路径），结果正确（黄金图），不要求性能", lambda: check_non_nvidia(ctx))
    yield ("P9-5", "可组合", "在光栅模式上只开启 RT 反射的组合能正常工作（示例 + 黄金图）", lambda: check_composable(ctx))
    yield ("P9-6", "加速结构管理", "增量构建、实例化、蒙皮模型 refit（交付物）：蒙皮场景稳态每帧 refit + TLAS 更新，静态场景零开销", lambda: check_accel(ctx))
    yield ("P9-7", "示例黄金图", "P9 新增示例的黄金图通过", lambda: check_goldens(ctx))
    yield ("P9-8", "零验证错误", "混合模式场景在调试层下零错误", lambda: check_features(ctx))
    yield ("P9-9", "测试", "C++ 与 TS 测试通过", lambda: check_tests(ctx))
    yield ("P9-10", "AI 任务", "AI 任务通过率 ≥ 70%", lambda: check_ai(ctx))
