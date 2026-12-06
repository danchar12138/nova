"""P12 acceptance checks (PLAN section 12.15): environment and effects.

Every check runs the engine built from the clean clone. B7 is bench/scenes/b7-world (a 16 km^2 island: terrain with level of detail, forests,
FFT ocean, volumetric clouds, day-night sky; the camera flies a loop over it), the particle bench is bench/scenes/p12-particles (one million GPU
particles), the effect demos are examples 37 to 42. Deviations from the plan text are in docs/decisions/0015-p12-environment-fx.md.
"""
import json
import shutil
import statistics

from . import cmd_accept as A
from . import cmd_test
from .accept_p1 import need_build
from .accept_p7 import nova, scratch
from .engine_run import flip_compare, run_engine

PASS, FAIL, NA = A.PASS, A.FAIL, A.NA
B7 = "bench/scenes/b7-world"
PARTICLES = "bench/scenes/p12-particles"
BENCH = ["windowed=1", "mode=hybrid", "upscaler=dlss", "quality=quality"]
EXAMPLES = ("37-particles", "38-weather", "39-ocean", "40-terrain", "41-volumes", "42-destruction")


def bench(ctx, scene, runs, frames):
    rc, result, text = nova(ctx, "bench", scene, f"runs={runs}", f"frames={frames}", *BENCH, timeout=3600)
    if not result:
        return None, f"`nova bench` 失败（退出码 {rc}）：{text[-300:]}"
    if result.get("display", {}).get("upscaler") != "dlss":
        return None, f"实际的升采样器是 {result.get('display', {}).get('upscaler')}，不是 DLSS"
    return result, ""


# ---------------------------------------------------------------- P12-1


def check_b7(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    result, e = bench(ctx, B7, 2, 1200)
    if not result:
        return FAIL, e, ""
    fps = result["display"]["render_fps"]
    frame = result["frame_ms"]
    passes = ", ".join(f"{k} {v:.2f}" for k, v in sorted(result.get("passes_gpu_ms", {}).items(), key=lambda kv: -kv[1])[:6] if v > 0.05)
    measured = (f"B7（4096 m 岛屿：分级地形、约 3.5 万棵植被实例、FFT 海洋、体积云、昼夜天空）混合模式 1440p DLSS 质量档：渲染帧率 {fps:.0f} fps"
                f"（目标 ≥ 60）；帧间隔 p99 {frame['p99']:.1f} ms、最长 {frame['max']:.1f} ms（目标：没有超过 33 ms 的帧）；GPU p50 {result['gpu_ms']['p50']:.1f} / p95 {result['gpu_ms']['p95']:.1f} ms")
    note = f"窗口模式，2 次运行、每次 1200 帧（相机以约 40 m/s 绕岛一圈）；各 pass 的 GPU 毫秒：{passes}；植被不进入光线追踪结构（Mesh.traced = false，ADR 0015）；本机 RTX 5070 Ti Laptop"
    if fps < 60 or frame["max"] > 33:
        return FAIL, measured, note
    return PASS, measured, note


# ---------------------------------------------------------------- P12-2


def check_particles(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    report = ctx.clone / PARTICLES / ".nova" / "p122.json"
    if report.exists():
        report.unlink()
    result, e = bench(ctx, PARTICLES, 2, 600)
    if not result:
        return FAIL, e, ""
    fps = result["display"]["render_fps"]
    if not report.exists():
        return FAIL, "场景没有写出 .nova/p122.json（粒子数回读）", ""
    d = json.loads(report.read_text(encoding="utf-8"))
    measured = (f"100 万个 GPU 粒子（池容量 {d['capacity']}，每秒发射 25 万、寿命 4 s、湍流 + 风 + 深度碰撞）混合模式 1440p DLSS 质量档：渲染帧率 {fps:.0f} fps（目标 ≥ 60）；"
                f"第 {d['frame']} 帧回读存活 {d['alive']} 个；GPU p50 {result['gpu_ms']['p50']:.1f} / p95 {result['gpu_ms']['p95']:.1f} ms；帧间隔最长 {result['frame_ms']['max']:.1f} ms")
    note = "窗口模式；粒子池在 GPU 上（发射、更新、渲染各一个 Slang 模块），不经过 CPU"
    if d["alive"] < 950_000:
        return FAIL, measured + "（存活粒子数应 ≥ 95 万，否则不是满载测试）", note
    if fps < 60:
        return FAIL, measured, note
    return PASS, measured, note


# ---------------------------------------------------------------- P12-3


def check_goldens(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    worst, bad = 0.0, []
    for n in EXAMPLES:
        r = cmd_test.run_golden(ctx.clone / "examples" / n, root=ctx.clone)
        if not r["ok"]:
            bad.append(f"{n}: {r.get('error') or ('FLIP %.4f > %.4f' % (r['flip_mean'], r['limit']))}")
        else:
            worst = max(worst, r.get("flip_mean", 0.0))
    if bad:
        return FAIL, "；".join(bad), ""
    return PASS, f"{len(EXAMPLES)} 个示例（粒子、天气、海洋、地形与植被、体积烟火、破坏）的黄金图通过，FLIP 最大 {worst:.5f}", "黄金图已由 AI 看过"


# ---------------------------------------------------------------- P12-4


def check_transition(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    project = ctx.clone / "examples" / "38-weather"
    report = project / ".nova" / "p124.json"
    if report.exists():
        report.unlink()
    out = scratch(ctx, "p12rain")
    rc, result, e = run_engine(project, ["headless=1", "hot=0", "ctl=0", "seed=1", "res=640x360", "shots=0:840:30"], ctx.clone, timeout=1800)
    if rc != 0 or not result or not result.get("shots"):
        return FAIL, f"示例 38 运行失败（退出码 {rc}）：{e[-300:]}", ""
    pngs = sorted(s for s in result["shots"] if s.endswith(".png") and not s.endswith("contact.png"))
    if len(pngs) < 28 or not report.exists():
        return FAIL, f"示例 38 只写出 {len(pngs)} 张截图或没有曲线文件 p124.json", ""
    sheet = next((s for s in result["shots"] if s.endswith("contact.png")), None)
    if sheet:
        shutil.copyfile(sheet, out / "montage.png")
    flips = []
    for i, (a, b) in enumerate(zip(pngs, pngs[1:])):
        f = flip_compare(a, b, out / f"heat-{i:03d}.png" if i < 3 else None, ctx.clone)
        if f.get("result") != "ok":
            return FAIL, f"FLIP 失败：{f.get('message')}", ""
        flips.append(f["mean"])
    d = json.loads(report.read_text(encoding="utf-8"))["curve"]
    problems, parts = [], []
    for key, direction in (("coverage", 1), ("sunlight", -1), ("rain", 1), ("fog", 1), ("wetness", 1), ("exposure", 1)):
        v = d[key]
        span = max(v) - min(v)
        if span < 1e-9:
            problems.append(f"{key} 没有变化")
            continue
        steps = [b - a for a, b in zip(v, v[1:])]
        jump = max(abs(s) for s in steps) / span
        parts.append(f"{key} {v[0]:.3g}→{v[-1]:.3g}（最大单帧变化 {jump:.4f} 的总幅度）")
        if jump > 0.01:
            problems.append(f"{key} 单帧跳变 {jump:.4f} 的总幅度（> 0.01）")
        if key != "exposure" and any(direction * s < -span * 1e-4 for s in steps):
            problems.append(f"{key} 不单调")
    worst = max(flips)
    measured = (f"晴天→雨（12 s 过渡，共 840 帧）：{len(pngs)} 张截图相邻（0.5 s）FLIP 最大 {worst:.4f}、均值 {statistics.mean(flips):.4f}（目标 ≤ 0.12）；"
                + "；".join(parts))
    note = f"云量、日照、雨量、雾、地面湿润度逐帧曲线连续且单调（曝光仅要求连续）；蒙太奇 {out / 'montage.png'}"
    if worst > 0.12 or problems:
        return FAIL, measured + ("；问题：" + "、".join(problems) if problems else "（FLIP 目标 ≤ 0.12）"), note
    return PASS, measured, note


# ---------------------------------------------------------------- P12-5


def check_replaceable(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    project = ctx.clone / "examples" / "37-particles"
    report = project / ".nova" / "p125.json"
    if report.exists():
        report.unlink()
    rc, result, e = run_engine(project, ["headless=1", "hot=0", "ctl=0", "seed=1", "frames=200", "validation=on"], ctx.clone, timeout=1800)
    if rc != 0 or not result or result["validation"]["errors"] != 0 or result["script"]["faulted"]:
        return FAIL, f"示例 37 运行失败（退出码 {rc}）：{e[-300:]}", ""
    if not report.exists():
        return FAIL, "示例 37 没有写出 .nova/p125.json", ""
    d = json.loads(report.read_text(encoding="utf-8"))
    swarm, ring, sparks = d["swarm"], d["ring"], d["sparks"]
    problems = []
    # swirl_update.slang keeps the swarm on a shell of radius ~2.2 m around its center; the built-in update would let it drift far off (spread 180, no pull).
    if swarm["alive"] < 1000 or abs(swarm["meanRadius"] - 2.2) > 0.6:
        problems.append(f"替换了更新模块的粒子群没有表现出自定义行为（存活 {swarm['alive']}，平均半径 {swarm['meanRadius']:.2f}，应约 2.2）")
    # ring_emit.slang places the particles on a horizontal ring of radius 3: the mean distance to the axis is 3 and the heights are all equal.
    if ring["alive"] < 1000 or abs(ring["meanRadius"] - 3.0) > 0.2 or ring["stdY"] > 0.05:
        problems.append(f"替换了发射模块的圆环没有表现出自定义行为（存活 {ring['alive']}，平均半径 {ring['meanRadius']:.2f}，高度标准差 {ring['stdY']:.3f}）")
    if sparks["alive"] < 100:
        problems.append(f"内置模块的火花不存在（存活 {sparks['alive']}）")
    measured = (f"示例 37 同时使用三种配置：内置三个模块（火花存活 {sparks['alive']}）；自定义更新模块 swirl_update.slang（粒子群存活 {swarm['alive']}，平均半径 {swarm['meanRadius']:.2f}，平均高度 {swarm['meanY']:.2f}）；"
                f"自定义发射 + 自定义渲染 ring_emit.slang / dot_render.slang（圆环存活 {ring['alive']}，平均半径 {ring['meanRadius']:.2f}，高度标准差 {ring['stdY']:.4f}）")
    note = "三个阶段（发射、更新、渲染）各是 lib/shaders/nova 里的一个 Slang 入口，共用 particledata.slang 的参数块；项目里同名参数 shaders: { emit, update, render } 换掉任意一个；调试层零错误"
    if problems:
        return FAIL, measured + "；" + "；".join(problems), note
    return PASS, measured, note


# ---------------------------------------------------------------- validation / tests / AI


def check_features(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    runs = [(f"examples/{n}", [], 90) for n in EXAMPLES] + [(B7, ["mode=hybrid", "denoiser=nrd"], 120), (PARTICLES, ["mode=hybrid", "denoiser=nrd"], 60)]
    for project, extra, frames in runs:
        rc, result, e = run_engine(ctx.clone / project, ["headless=1", "hot=0", "ctl=0", "seed=1", f"frames={frames}", "validation=on", *extra], ctx.clone, timeout=1800)
        if rc != 0 or not result or result["validation"]["errors"] != 0 or result["script"]["faulted"]:
            return FAIL, f"{project} 带调试层运行失败（退出码 {rc}）：{e[-300:]}", ""
    return PASS, "示例 37–42、B7（混合模式）、100 万粒子场景在调试层下零错误", "含体积云、FFT 海洋、地形分块、植被实例、气体模拟、粒子深度碰撞、体素破坏"


def check_tests(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rc, summary, text = nova(ctx, "test", timeout=3600)
    if rc != 0:
        return FAIL, f"`nova test` 失败（退出码 {rc}）：{text[-400:]}", ""
    return PASS, "C++ 单元测试、全部 TS 测试和黄金图通过", ""


def check_ai(ctx):
    base = ctx.clone / "bench" / "ai-tasks"
    results = json.loads((base / "results.json").read_text(encoding="utf-8"))["tasks"]
    new = sorted(p.name for p in base.glob("t*") if p.is_dir() and p.name.split("-")[0] in ("t21", "t22"))
    missing = [t for t in new if t not in results]
    if len(new) < 2 or missing:
        return FAIL, f"P12 的 AI 任务不足或没有运行结果：{new}，缺 {missing}", ""
    passed = [t for t in new if results[t]["passed"]]
    rate = len(passed) / len(new)
    detail = "；".join(f"{t}：{'通过' if results[t]['passed'] else '未通过'}（{results[t].get('summary', '')[:90]}）" for t in new)
    if rate < 0.7:
        return FAIL, f"P12 的 AI 任务通过率 {rate:.0%} < 70%：{detail}", ""
    return PASS, f"P12 新增的 {len(new)} 个 AI 任务在新会话中通过 {len(passed)} 个（{rate:.0%}）", detail[:700]


def p12_checks(ctx):
    yield ("P12-1", "B7 性能", "达到 §11.2 中 B7 的目标（混合 1440p DLSS 质量 ≥ 60 fps，飞越没有卡顿）", lambda: check_b7(ctx))
    yield ("P12-2", "百万粒子", "100 万 GPU 粒子在混合模式下 ≥ 60 fps", lambda: check_particles(ctx))
    yield ("P12-3", "特效黄金图", "天气、海洋、地形、体积烟火、破坏、粒子示例的黄金图通过", lambda: check_goldens(ctx))
    yield ("P12-4", "晴雨过渡", "晴天到下雨的过渡序列平滑（湿润度、云、光照连续）", lambda: check_transition(ctx))
    yield ("P12-5", "可替换模块", "粒子发射/更新/渲染模块可被自定义 Slang 模块替换（示例）", lambda: check_replaceable(ctx))
    yield ("P12-6", "AI 任务", "P12 AI 任务通过率 ≥ 70%", lambda: check_ai(ctx))
    yield ("P12-7", "零验证错误", "环境与特效场景在调试层下零错误", lambda: check_features(ctx))
    yield ("P12-8", "测试", "C++ 与 TS 测试通过（含全部历史黄金图）", lambda: check_tests(ctx))
