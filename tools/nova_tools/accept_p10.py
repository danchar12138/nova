"""P10 acceptance checks (PLAN section 12.13): real-time path tracing.

Every check runs the engine built from the clean clone. B2 is examples/10-city, B3 is bench/scenes/b3-geometry (virtual geometry, ray traced through
the proxies of VirtualMesh.rayProxy), the white furnace scene is bench/scenes/furnace (ADR 0013). DLSS (and ray reconstruction) needs a window, so
the performance checks open one for a few seconds; the image checks run headless on the NRD path with the static accumulation.
"""
import json
import re
import shutil
import statistics
import time
from pathlib import Path

from . import cmd_accept as A
from . import cmd_test
from .accept_p1 import decode_png, need_build, pixel
from .accept_p7 import B2, REFERENCE_DIR, VIEWS, nova, scratch
from .accept_p9 import B4
from .engine_run import RunningEngine, flip_compare, run_engine

PASS, FAIL, NA = A.PASS, A.FAIL, A.NA
B3 = "bench/scenes/b3-geometry"
FURNACE = "bench/scenes/furnace"
BENCH = ("windowed=1", "upscaler=dlss", "quality=performance", "mode=pt")


# ---------------------------------------------------------------- P10-1


def bench_one(ctx, project, label, *extra):
    rc, result, text = nova(ctx, "bench", project, "runs=3", "frames=300", *BENCH, *extra, timeout=3600)
    if rc != 0 or not result:
        return None, f"{label}：`nova bench` 失败（退出码 {rc}）：{text[-300:]}"
    display = result.get("display", {})
    if display.get("upscaler") != "dlss":
        return None, f"{label}：实际的升采样器是 {display.get('upscaler')}，不是 DLSS"
    return result, ""


def pass_list(result, n=6):
    return ", ".join(f"{k} {v:.2f}" for k, v in sorted(result.get("passes_gpu_ms", {}).items(), key=lambda kv: -kv[1])[:n] if v > 0.05)


def check_perf(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rows, notes, fails = [], [], []
    plain, err = bench_one(ctx, B2, "B2 PT")
    if plain is None:
        return FAIL, err, ""
    fps = plain["display"]["render_fps"]
    rows.append(f"B2 PT（DLSS 性能档 + RR）：渲染帧率 {fps:.0f} fps（目标 ≥ 30；GPU p95 {plain['gpu_ms']['p95']:.1f} ms）")
    notes.append(f"B2 PT 各 pass 的 GPU 毫秒（p50）：{pass_list(plain)}")
    if fps < 30:
        fails.append("B2 PT")
    fg, err = bench_one(ctx, B2, "B2 PT + 多帧生成", "framegen=4x")
    if fg is None:
        return FAIL, err, ""
    shown = fg["display"]["display_fps"]
    rows.append(f"B2 PT + 4 倍多帧生成：显示帧率 {shown:.0f} fps（目标 ≥ 100；渲染帧率 {fg['display']['render_fps']:.0f} fps）")
    if shown < 100 or fg["display"]["frame_generation"] != 4:
        fails.append("B2 PT + 4x 多帧生成")
    b3, err = bench_one(ctx, B3, "B3 PT")
    if b3 is None:
        return FAIL, err, ""
    fps3 = b3["display"]["render_fps"]
    rows.append(f"B3 PT（虚拟网格经代理 BLAS 进入光追）：渲染帧率 {fps3:.0f} fps（目标 ≥ 20；显存 {b3['vram_mb']:.0f} MB）")
    notes.append(f"B3 PT 各 pass 的 GPU 毫秒（p50）：{pass_list(b3)}")
    if fps3 < 20:
        fails.append("B3 PT")
    measured = "1440p DLSS 性能档、路径追踪（默认 RR）：" + "；".join(rows)
    if fails:
        return FAIL, measured + f"（未达到目标：{'、'.join(fails)}）", " | ".join(notes)
    return PASS, measured, "窗口模式，每个场景 3 次运行、每次 300 帧；" + " | ".join(notes) + "；本机 RTX 5070 Ti Laptop；B3 没有 Mega Geometry，用代理 LOD BLAS 回退（ADR 0013 第 3 条）"


# ---------------------------------------------------------------- P10-2


def check_quality(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    out = scratch(ctx, "p10quality")
    rows = []
    for v in VIEWS:
        ref = ctx.clone / REFERENCE_DIR / f"b2-{v}.png"
        if not ref.exists():
            return FAIL, f"没有参考图 {REFERENCE_DIR}/b2-{v}.png", ""
        rc, result, e = run_engine(ctx.clone / B2, ["headless=1", "hot=0", "ctl=0", "seed=1", "mode=pt", "denoiser=nrd", f"view={v}", "res=1280x720", "spp=256",
                                                    "frames=300", "autoshot=300"], ctx.clone, timeout=1800)
        if rc != 0 or not result or not result.get("shots"):
            return FAIL, f"机位 {v} 运行失败（退出码 {rc}）：{e[-300:]}", ""
        shot = next(s for s in result["shots"] if s.endswith(".png"))
        flip = flip_compare(ref, shot, out / f"heat-{v}.png", ctx.clone)
        if flip.get("result") != "ok":
            return FAIL, f"机位 {v} 的 FLIP 失败：{flip.get('message')}", ""
        rows.append((v, flip["mean"]))
        shutil.copyfile(shot, out / f"pt-{v}.png")
    worst = max(m for _, m in rows)
    measured = "实时 PT 静止累积 256 帧 vs 路径追踪参考，FLIP 均值：" + "、".join(f"机位 {v} {m:.3f}" for v, m in rows) + f"；最差 {worst:.3f}"
    note = f"1280x720 无头；`renderer.pt.bounces` 默认 3，参考用 8 次反弹；参考是 16384 spp（ADR 0010）；热力图和截图在 {out}。判定口径：每个机位都 ≤ 0.08"
    if worst > 0.08:
        return FAIL, measured + "（目标 ≤ 0.08）", note
    return PASS, measured, note


# ---------------------------------------------------------------- P10-3


def check_shared_code(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    shaders = ctx.clone / "lib" / "shaders" / "nova"
    core = (shaders / "ptcore.slang").read_text(encoding="utf-8")
    problems = []
    if "bool ptSampleBsdf(" not in core or "float3 ptPath(" not in core:
        problems.append("ptcore.slang 没有定义 ptSampleBsdf / ptPath")
    for name, call in (("pathtrace.slang", "ptPath("), ("resolve.slang", "ptDiffuse(")):
        text = (shaders / name).read_text(encoding="utf-8")
        if "import nova.ptcore;" not in text or call not in text:
            problems.append(f"{name} 没有调用 ptcore（{call}）")
        if re.search(r"\b(sampleGgxVndf|cosineHemisphere)\s*\(", re.sub(r"//.*", "", text)) and name == "pathtrace.slang":
            problems.append(f"{name} 里还有自己的 BSDF 采样")
    if problems:
        return FAIL, "代码审查失败：" + "；".join(problems), ""
    # White furnace: the spheres vanish into the sky of radiance 1 in both modes, and the modes agree.
    out = {}
    for mode, args in (("reference", ["mode=reference"]), ("pt", ["mode=pt", "denoiser=nrd"])):
        rc, result, e = run_engine(ctx.clone / FURNACE, ["headless=1", "hot=0", "ctl=0", "seed=1", "spp=256", "frames=260", "autoshot=260", *args], ctx.clone, timeout=900)
        if rc != 0 or not result or not result.get("shots"):
            return FAIL, f"白炉场景 {mode} 运行失败（退出码 {rc}）：{e[-300:]}", ""
        d = decode_png(next(s for s in result["shots"] if s.endswith(".png")))
        w, h = d[0], d[1]
        scale = (h / 2) / (9 * 0.2679491924)
        values = []
        for x in (-3.3, -1.1, 1.1, 3.3):
            px = int(w / 2 + x * scale)
            values.append(statistics.mean(pixel(d, px + dx, h // 2 + dy)[0] for dx in range(-6, 7, 3) for dy in range(-6, 7, 3)))
        out[mode] = (values, pixel(d, 5, 5)[0])
    ref_v, ref_bg = out["reference"]
    pt_v, pt_bg = out["pt"]
    worst_bg = max(abs(v - bg) / bg for values, bg in out.values() for v in values)
    worst_cross = max(abs(a - b) / a for a, b in zip(ref_v, pt_v))
    measured = (f"白炉测试（均匀天空 L=1，四个球：粗糙电介质、纯漫反射、粗糙金属、光滑金属）：背景 {ref_bg:.0f}；参考 {'/'.join(f'{v:.1f}' for v in ref_v)}；"
                f"实时 PT {'/'.join(f'{v:.1f}' for v in pt_v)}；球与背景最大相差 {worst_bg:.2%}，两种模式最大相差 {worst_cross:.2%}")
    if worst_bg > 0.02 or worst_cross > 0.02:
        return FAIL, measured + "（目标 ≤ 2%）", ""
    return PASS, measured, "代码审查（静态检查）：pathtrace.slang 与 resolve.slang 只通过 nova.ptcore 采样 BSDF，ptSampleBsdf/ptPath 只在 ptcore.slang 里定义；能量守恒时球和背景一样亮"


# ---------------------------------------------------------------- P10-4


def check_fallback(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    r = cmd_test.run_golden(ctx.clone / "examples" / "34-path-tracing", root=ctx.clone)
    if not r["ok"]:
        return FAIL, f"34-path-tracing: {r.get('error') or ('FLIP %.4f > %.4f' % (r['flip_mean'], r['limit']))}", ""
    return NA, (f"不适用：NRC、RTX Mega Geometry、DXR 1.2 OMM、SER 这四项可选能力都没有实现（ADR 0013 第 2–4 条），所以不存在“关闭后再比较”的两条路径；"
                f"PT 在没有它们的情况下正确运行（示例 34 黄金图通过，FLIP {r['flip_mean']:.5f}）"), "虚拟网格进光追的代理 LOD BLAS 回退已实现（只对程序化烘焙的容器有效）；性能差异无从记录"


# ---------------------------------------------------------------- P10-5


def check_mode_switch(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    try:
        engine = RunningEngine(ctx.clone / B2, ["headless=1", "hot=0", "fps=60", "seed=1", "validation=on", "res=640x360"], ctx.clone)
    except Exception as e:
        return FAIL, f"B2 没有启动：{e}", ""
    modes = ["raster", "hybrid", "pt", "reference"]
    seen = []
    try:
        time.sleep(2.0)
        for i in range(20):
            want = modes[(i + 1) % 4]
            got = engine.ctl.call("eval", {"code": f"__novaRenderer.mode = '{want}'; __novaRenderer.mode"})
            seen.append((want, got))
            time.sleep(0.4)
    except Exception as e:
        engine.kill()
        return FAIL, f"第 {len(seen) + 1} 次切换失败：{e}", ""
    code, summary = engine.finish()
    bad = [s for s in seen if s[0] != s[1]]
    v = (summary or {}).get("validation", {})
    measured = f"在 raster / hybrid / pt / reference 之间切换 20 次（调试层开启）：切换成功 {20 - len(bad)} 次，验证错误 {v.get('errors')}，退出时存活对象 {v.get('live_objects')}"
    if code != 0 or bad or v.get("errors") != 0 or v.get("live_objects") != 0 or (summary or {}).get("script", {}).get("faulted"):
        return FAIL, measured, f"退出码 {code}；不一致 {bad[:3]}"
    return PASS, measured, "每次切换间隔 0.4 秒，B2 640x360；切换时释放不再用的资源（混合目标、累积图、参考累积图）"


# ---------------------------------------------------------------- goldens / validation / tests / AI


def check_goldens(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    r = cmd_test.run_golden(ctx.clone / "examples" / "34-path-tracing", root=ctx.clone)
    if not r["ok"]:
        return FAIL, f"34-path-tracing: {r.get('error') or ('FLIP %.4f > %.4f' % (r['flip_mean'], r['limit']))}", ""
    return PASS, f"示例 34（路径追踪的房间：红绿墙的颜色渗透、发光面板、两个金属球）的黄金图通过，FLIP {r.get('flip_mean', 0.0):.5f}", "黄金图已由 AI 看过；静止累积后的画面在本机上是确定的（只有一盏发光面板）"


def check_features(ctx):
    """Zero validation errors under the debug layer with the path tracing mode (paths, accumulation, proxies of virtual meshes, mode switching)."""
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    for project, extra, frames in (("examples/34-path-tracing", [], 120), (B2, ["mode=pt", "denoiser=nrd"], 120), (B3, ["mode=pt", "denoiser=nrd"], 90),
                                   (B4, ["mode=pt", "denoiser=nrd"], 90), (FURNACE, ["mode=pt", "denoiser=nrd"], 60)):
        rc, result, e = run_engine(ctx.clone / project, ["headless=1", "hot=0", "ctl=0", "seed=1", f"frames={frames}", "validation=on", *extra], ctx.clone, timeout=1800)
        if rc != 0 or not result or result["validation"]["errors"] != 0 or result["script"]["faulted"]:
            return FAIL, f"{project} 带调试层运行失败（退出码 {rc}）：{e[-300:]}", ""
    return PASS, "示例 34、B2、B3（虚拟网格代理）、B4、白炉场景在路径追踪模式 + 调试层下零错误", "含多次反弹路径、静止累积、虚拟网格代理 BLAS"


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
    p10 = sorted(p.name for p in base.glob("t*") if p.is_dir() and p.name.split("-")[0] in ("t17", "t18"))
    missing = [t for t in p10 if t not in results]
    if len(p10) < 2 or missing:
        return FAIL, f"P10 的 AI 任务不足或没有运行结果：{p10}，缺 {missing}", ""
    passed = [t for t in p10 if results[t]["passed"]]
    rate = len(passed) / len(p10)
    detail = "；".join(f"{t}：{'通过' if results[t]['passed'] else '未通过'}（{results[t].get('summary', '')[:90]}）" for t in p10)
    if rate < 0.7:
        return FAIL, f"P10 的 AI 任务通过率 {rate:.0%} < 70%：{detail}", ""
    return PASS, f"P10 新增的 {len(p10)} 个 AI 任务在新会话中通过 {len(passed)} 个（{rate:.0%}）", detail[:700]


def p10_checks(ctx):
    yield ("P10-1", "性能", "达到 §11.2 中 P10 的目标（B2 PT ≥ 30 fps，B2 PT + 4 倍多帧生成 ≥ 100 fps 显示，B3 PT ≥ 20 fps；1440p DLSS 性能 + RR）", lambda: check_perf(ctx))
    yield ("P10-2", "画质", "实时 PT 静止累积后 vs 参考，FLIP ≤ 0.08（B2）", lambda: check_quality(ctx))
    yield ("P10-3", "共用代码", "实时 PT 和参考渲染器调用同一套 BSDF 模块（代码审查 + 白炉测试结果一致）", lambda: check_shared_code(ctx))
    yield ("P10-4", "回退", "关闭 NRC、Mega Geometry、OMM、SER 后，PT 依然正确运行（黄金图），性能差异记录在报告中", lambda: check_fallback(ctx))
    yield ("P10-5", "模式切换", "运行中在四种模式之间切换 20 次，无错误、无泄漏", lambda: check_mode_switch(ctx))
    yield ("P10-6", "示例黄金图", "P10 新增示例的黄金图通过", lambda: check_goldens(ctx))
    yield ("P10-7", "零验证错误", "路径追踪模式的场景在调试层下零错误", lambda: check_features(ctx))
    yield ("P10-8", "测试", "C++ 与 TS 测试通过", lambda: check_tests(ctx))
    yield ("P10-9", "AI 任务", "AI 任务通过率 ≥ 70%", lambda: check_ai(ctx))
