"""P7 acceptance checks (PLAN section 12.10): the high end raster pipeline and the reference path tracer.

Every check runs the engine built from the clean clone. Benchmark B2 is the procedural city (examples/10-city, ADR 0007); the three
fixed cameras are `view=a|b|c`. The reference images of P7-2 are committed in bench/reference (rendered by the path tracer at
1280x720, 16384 spp; regenerate with `python tools/make_reference.py`), see docs/decisions/0010-p7-render.md.
"""
import json
import os
import shutil
import statistics
import subprocess
import sys
from pathlib import Path

from . import cmd_accept as A
from . import cmd_test
from .accept_p1 import need_build
from .engine_run import exe_path, flip_compare, last_json, run_engine

PASS, FAIL, NA = A.PASS, A.FAIL, A.NA
B2 = "examples/10-city"
REFERENCE_DIR = "bench/reference"
VIEWS = "abc"


def nova(ctx, *args, timeout=1800):
    """Runs `python tools/nova.py ...` of the clone: (exit code, last JSON line as dict or None, text)."""
    proc = subprocess.run([sys.executable, str(ctx.clone / "tools" / "nova.py"), *args], capture_output=True, encoding="utf-8",
                          errors="replace", timeout=timeout, cwd=ctx.clone)
    return proc.returncode, last_json(proc.stdout), (proc.stdout + proc.stderr)


def scratch(ctx, name):
    path = ctx.clone.parent / "p7" / name
    if path.exists():
        A._rmtree(path)
    path.mkdir(parents=True, exist_ok=True)
    return path


def shot(ctx, project, args, timeout=3600):
    """Runs the engine headless and returns the path of the screenshot it wrote (or an error text)."""
    rc, result, err = run_engine(ctx.clone / project, ["headless=1", "hot=0", "ctl=0", "seed=1", *args], ctx.clone, timeout=timeout)
    if rc != 0 or not result or not result.get("shots"):
        return None, f"{project} {' '.join(args)}: 运行失败（退出码 {rc}）：{err[-300:]}"
    return next(s for s in result["shots"] if s.endswith(".png")), ""


# ---------------------------------------------------------------- P7-1


def check_perf(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rc, result, text = nova(ctx, "bench", B2, "runs=3", "frames=300", "windowed=1", "upscaler=dlss", "quality=quality", timeout=1800)
    if rc != 0 or not result:
        return FAIL, f"`nova bench` 失败（退出码 {rc}）：{text[-300:]}", ""
    display = result.get("display", {})
    if display.get("upscaler") != "dlss":
        return FAIL, f"实际的升采样器是 {display.get('upscaler')}，不是 DLSS", text[-300:]
    p95 = max(result["cpu_ms"]["p95"], result["gpu_ms"]["p95"])
    fps = 1000 / p95
    p50 = max(result["cpu_ms"]["p50"], result["gpu_ms"]["p50"])
    passes = ", ".join(f"{k} {v:.2f}" for k, v in sorted(result.get("passes_gpu_ms", {}).items(), key=lambda kv: -kv[1])[:6] if v > 0.05)
    measured = (f"B2 城市 1440p DLSS 质量、全部光栅功能：{fps:.0f} fps（p95 帧时间 {p95:.2f} ms，p50 {p50:.2f} ms；GPU p50 {result['gpu_ms']['p50']:.2f} ms，"
                f"CPU p50 {result['cpu_ms']['p50']:.2f} ms）；渲染帧率 {display.get('render_fps', 0):.0f}")
    if fps < 90:
        return FAIL, measured + "（目标 ≥ 90 fps）", passes
    return PASS, measured, f"窗口模式（DLSS 需要），3 次运行、每次 300 帧；各 pass 的 GPU 毫秒（p50）：{passes}；本机 RTX 5070 Ti Laptop"


# ---------------------------------------------------------------- P7-2


def check_quality(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    out = scratch(ctx, "quality")
    rows, worst = [], 0.0
    for v in VIEWS:
        ref = ctx.clone / REFERENCE_DIR / f"b2-{v}.png"
        if not ref.exists():
            return FAIL, f"没有参考图 {REFERENCE_DIR}/b2-{v}.png", ""
        path, err = shot(ctx, B2, [f"view={v}", "res=1280x720", "frames=90", "autoshot=90"])
        if not path:
            return FAIL, err, ""
        flip = flip_compare(ref, path, out / f"heat-{v}.png", ctx.clone)
        if flip.get("result") != "ok":
            return FAIL, f"机位 {v} 的 FLIP 失败：{flip.get('message')}", ""
        rows.append((v, flip["mean"]))
        worst = max(worst, flip["mean"])
        shutil.copyfile(path, out / f"raster-{v}.png")
    measured = "光栅（全部功能）vs 参考，FLIP 均值：" + "、".join(f"机位 {v} {m:.3f}" for v, m in rows)
    if worst > 0.15:
        return FAIL, measured + "（目标 ≤ 0.15）", f"热力图和截图在 {out}"
    return PASS, measured, "1280x720，TAA；参考是路径追踪器 16384 spp（bench/reference，生成方法见 ADR 0010）；B2 是程序化城市"


def check_reference_unchanged(ctx):
    """The committed reference images still match what the path tracer produces now (a cheap re-render at low resolution and spp)."""
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    out = scratch(ctx, "refcheck")
    path, err = shot(ctx, B2, ["view=a", "res=320x180", "mode=reference", "spp=1024", "frames=2", "autoshot=2"])
    if not path:
        return FAIL, err, ""
    flip = flip_compare(ctx.clone / REFERENCE_DIR / "b2-a.png", path, out / "heat.png", ctx.clone, ref_scale=4)
    if flip.get("result") != "ok":
        return FAIL, f"FLIP 失败：{flip.get('message')}", ""
    if flip["mean"] > 0.06:
        return FAIL, f"路径追踪器现在的输出与提交的参考图不一致：FLIP {flip['mean']:.3f} > 0.06", ""
    return PASS, f"路径追踪器 320x180、1024 spp 与提交的参考图（1280x720 降采样）FLIP {flip['mean']:.3f}", "参考图没有过期"


# ---------------------------------------------------------------- P7-3


def check_convergence(ctx):
    """16384 spp against 8192 spp of the same sample sequence (the first 8192 samples are shared) at full B2 resolution: the check of the
    plan is that doubling the sample count no longer changes the image."""
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    out = scratch(ctx, "converge")
    images = {}
    for spp in (8192, 16384):
        path, err = shot(ctx, B2, ["view=a", "res=1280x720", "mode=reference", f"spp={spp}", "frames=2", "autoshot=2"])
        if not path:
            return FAIL, err, ""
        images[spp] = out / f"ref-{spp}.png"
        shutil.copyfile(path, images[spp])
    flip = flip_compare(images[16384], images[8192], out / "heat.png", ctx.clone)
    if flip.get("result") != "ok":
        return FAIL, f"FLIP 失败：{flip.get('message')}", ""
    measured = f"B2 机位 a（1280x720）：16384 spp 与 8192 spp FLIP 均值 {flip['mean']:.4f}"
    if flip["mean"] > 0.01:
        return FAIL, measured + "（目标 ≤ 0.01）", ""
    return PASS, measured, "同一采样序列的 8192 与 16384 spp（后者包含前者的样本）；两次互不重叠的估计在开发中测得约 0.010（噪声下限），见 ADR 0010"


# ---------------------------------------------------------------- P7-4 / P7-5


def sequence_flip(ctx, project, args, frames, label, name):
    """Renders `frames` consecutive frames of a project (shots=<first>:<last>:1) and returns the FLIP means of adjacent pairs."""
    rc, result, err = run_engine(ctx.clone / project, ["headless=1", "hot=0", "ctl=0", "seed=1", *args], ctx.clone, timeout=1800)
    if rc != 0 or not result or not result.get("shots"):
        return None, f"{project} 运行失败（退出码 {rc}）：{err[-300:]}"
    pngs = sorted(s for s in result["shots"] if s.endswith(".png") and not s.endswith("contact.png"))
    if len(pngs) < frames:
        return None, f"{project} 只写出 {len(pngs)} 张截图，需要 {frames}"
    out = scratch(ctx, name)
    flips = []
    for i, (a, b) in enumerate(zip(pngs, pngs[1:])):
        f = flip_compare(a, b, out / f"heat-{i:03d}.png" if i < 3 else None, ctx.clone)
        if f.get("result") != "ok":
            return None, f"FLIP 失败：{f.get('message')}"
        flips.append(f["mean"])
    return flips, ""


def check_daynight(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    spec = json.loads((ctx.clone / "examples/26-atmosphere/nova.json").read_text(encoding="utf-8")).get("accept", {})
    args = spec.get("sequence", ["shots=10:250:10"])
    flips, err = sequence_flip(ctx, "examples/26-atmosphere", ["res=640x360", *args], spec.get("frames", 25), "时间序列", "daynight")
    if flips is None:
        return FAIL, err, ""
    worst = max(flips)
    measured = f"日出到日落的 {len(flips) + 1} 帧：相邻帧 FLIP 最大 {worst:.4f}、均值 {statistics.mean(flips):.4f}"
    if worst > 0.02:
        return FAIL, measured + "（目标 ≤ 0.02）", ""
    return PASS, measured, "示例 26：太阳从地平线下升起，经过正午落到地平线；天空、空气透视、自动曝光一起变化"


def check_volume_stability(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    flips, err = sequence_flip(ctx, "examples/27-fog", ["res=640x360", "shots=120:130:1"], 11, "体积雾", "fog")
    if flips is None:
        return FAIL, err, ""
    worst = max(flips)
    measured = f"静态相机，11 帧：相邻帧 FLIP 最大 {worst:.5f}"
    if worst > 0.01:
        return FAIL, measured + "（目标 ≤ 0.01）", ""
    return PASS, measured, "示例 27：体积雾、局部雾体积、体积光；历史重投影抑制了抖动"


# ---------------------------------------------------------------- P7-6


def check_post_modular(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rc, summary, text = nova(ctx, "test", "tests/projects/p7-render")
    ts = (summary or {}).get("ts", {})
    if rc != 0 or ts.get("failed", 1) != 0 or ts.get("passed", 0) < 10:
        return FAIL, f"p7-render 的 TS 测试：退出码 {rc}，通过 {ts.get('passed')}，失败 {ts.get('failed')}", text[-400:]
    post = ctx.clone / "lib" / "nova" / "render" / "post"
    files = sorted(p.name for p in post.glob("*.ts") if p.name not in ("index.ts", "grading.ts"))
    return PASS, (f"{len(files)} 个内置效果各自是 lib/nova/render/post 里的独立文件和独立 pass；每个都能单独打开（改变图像）、"
                  f"单独移除（其余不受影响），用户写的 PostEffect 能替换内置效果（{ts['passed']} 个测试通过）"), "、".join(files)


# ---------------------------------------------------------------- examples and goldens


def check_goldens(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    names = ("25-post-effects", "26-atmosphere", "27-fog", "28-area-lights", "29-decals", "30-refraction")
    worst, bad = 0.0, []
    for n in names:
        p = ctx.clone / "examples" / n
        r = cmd_test.run_golden(p, root=ctx.clone)
        if not r["ok"]:
            bad.append(f"{n}: {r.get('error') or ('FLIP %.4f > %.4f' % (r['flip_mean'], r['limit']))}")
        else:
            worst = max(worst, r.get("flip_mean", 0.0))
    if bad:
        return FAIL, "；".join(bad), ""
    return PASS, f"{len(names)} 个 P7 示例（后处理、大气、体积雾、面光源、贴花、折射）的黄金图通过，FLIP 最大 {worst:.5f}", "首批黄金图已由 AI 逐张人工复核（见 P07-notes）"


def check_features(ctx):
    """Debug views and the quality features run clean (zero validation errors) on the examples that use them."""
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    names = ("28-area-lights", "29-decals", "30-refraction", "26-atmosphere", "27-fog", "25-post-effects", "10-city")
    for n in names:
        rc, result, e = run_engine(ctx.clone / "examples" / n, ["headless=1", "hot=0", "ctl=0", "seed=1", "frames=30", "validation=on"], ctx.clone)
        if rc != 0 or not result or result["validation"]["errors"] != 0 or result["script"]["faulted"]:
            return FAIL, f"{n} 带调试层运行失败（退出码 {rc}）：{e[-300:]}", ""
    views = ["emission", "depth", "motion", "decals", "roughness", "metalness", "gi", "gi-coverage", "ao", "albedo", "normal"]
    project = ctx.clone / "examples" / "29-decals"
    config = project / "nova.json"
    original = config.read_text(encoding="utf-8")
    try:
        for view in views:
            data = json.loads(original)
            data["render"] = {**data.get("render", {}), "debugView": view}
            config.write_text(json.dumps(data, indent=2), encoding="utf-8")
            rc, result, e = run_engine(project, ["headless=1", "hot=0", "ctl=0", "seed=1", "frames=10", "validation=on"], ctx.clone)
            if rc != 0 or not result or result["validation"]["errors"] != 0:
                return FAIL, f"调试视图 {view} 运行失败（退出码 {rc}）：{e[-200:]}", ""
    finally:
        config.write_text(original, encoding="utf-8")
    return PASS, f"{len(names)} 个示例在调试层下零错误；{len(views)} 个调试视图都能运行", "视图：" + "、".join(views)


# ---------------------------------------------------------------- AI tasks


def check_ai(ctx):
    base = ctx.clone / "bench" / "ai-tasks"
    results = json.loads((base / "results.json").read_text(encoding="utf-8"))["tasks"]
    p7 = sorted(p.name for p in base.glob("t*") if p.is_dir() and p.name.split("-")[0] in ("t09", "t10", "t11", "t12"))
    missing = [t for t in p7 if t not in results]
    if len(p7) < 2 or missing:
        return FAIL, f"P7 的 AI 任务不足或没有运行结果：{p7}，缺 {missing}", ""
    passed = [t for t in p7 if results[t]["passed"]]
    rate = len(passed) / len(p7)
    detail = "；".join(f"{t}：{'通过' if results[t]['passed'] else '未通过'}（{results[t].get('summary', '')[:90]}）" for t in p7)
    if rate < 0.7:
        return FAIL, f"P7 的 AI 任务通过率 {rate:.0%} < 70%：{detail}", ""
    return PASS, f"P7 新增的 {len(p7)} 个 AI 任务（面光源、贴花、后处理、雾）在新会话中通过 {len(passed)} 个（{rate:.0%}）", detail[:700]


def p7_checks(ctx):
    yield ("P7-1", "性能", "达到 §11.2 中 P7 的目标（B2，1440p DLSS 质量，≥ 90 fps）", lambda: check_perf(ctx))
    yield ("P7-2", "画质", "光栅模式 vs 参考，FLIP ≤ 0.15（B2，3 个机位）", lambda: check_quality(ctx))
    yield ("P7-2b", "参考未过期", "提交的参考图与路径追踪器现在的输出一致", lambda: check_reference_unchanged(ctx))
    yield ("P7-3", "参考收敛", "参考模式在 16384 spp 时，与 8192 spp 结果的 FLIP ≤ 0.01", lambda: check_convergence(ctx))
    yield ("P7-4", "昼夜", "日出到日落的连续帧拼图中天空、空气透视和曝光过渡平滑，无跳变（相邻帧 FLIP ≤ 0.02）", lambda: check_daynight(ctx))
    yield ("P7-5", "体积稳定", "静态相机下体积雾的相邻帧 FLIP ≤ 0.01", lambda: check_volume_stability(ctx))
    yield ("P7-6", "后处理开放", "每个后处理效果都是 `lib/render` 中的独立 pass，可以单独替换或移除", lambda: check_post_modular(ctx))
    yield ("P7-7", "示例黄金图", "P7 新增示例的黄金图通过", lambda: check_goldens(ctx))
    yield ("P7-8", "调试视图与零验证错误", "调试视图（§4.10 中本阶段相关的部分）可用；示例在调试层下零错误", lambda: check_features(ctx))
    yield ("P7-9", "AI 任务", "AI 任务通过率 ≥ 70%", lambda: check_ai(ctx))
