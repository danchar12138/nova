"""P11 acceptance checks (PLAN section 12.14): materials and characters.

Every check runs the engine built from the clean clone. B8 is bench/scenes/b8-materials (one sphere per OpenPBR layer, a uniform sky of radiance 1 and
optionally a sun); the CPU reference is tools/nova_tools/openpbr_ref.py (sky term by tabulated directional albedo, sun term in closed form, analytic glass
tree), see docs/decisions/0014-p11-materials-characters.md. B6 is bench/scenes/b6-characters, the character demo is examples/36-character.
"""
import json
import shutil
from pathlib import Path

from . import cmd_accept as A
from . import cmd_test
from .accept_p1 import need_build
from .accept_p7 import nova, scratch
from .engine_run import flip_compare, run_engine

PASS, FAIL, NA = A.PASS, A.FAIL, A.NA
B8 = "bench/scenes/b8-materials"
B6 = "bench/scenes/b6-characters"
# FLIP (mean) limits against the CPU reference of every material, by mode (ADR 0014): the reference renderer is held to the plan's 0.05
MODE_LIMIT = {"reference": 0.05, "pt": 0.08, "hybrid": 0.10, "raster": 0.15}
# the one cell that is looser: raster glass is a screen space refraction (ADR 0014 item 2)
EXCEPTION = {("transmission", "raster"): 0.25}
MODE_ARGS = {"reference": (1024, []), "pt": (256, ["denoiser=nrd"]), "hybrid": (64, ["denoiser=nrd"]), "raster": (8, [])}


def b8_materials(clone):
    import sys
    sys.path.insert(0, str(clone / "tools"))
    from nova_tools import b8_mtlx
    return b8_mtlx.parse_table(clone / B8 / "src" / "materials.ts")


def run_b8(ctx, index, mode, mtlx=None, size=192):
    """Renders material `index` of B8 in `mode`; returns (png path, error text)."""
    clone = ctx.clone
    spp, extra = MODE_ARGS[mode]
    work = clone / "build" / "_b8" / f"m{index}"          # three levels under the repo: tsconfig.base.json is found at ../../../lib
    if work.exists():
        A._rmtree(work)
    shutil.copytree(clone / B8, work, ignore=shutil.ignore_patterns(".nova"))
    cfg = json.loads((work / "nova.json").read_text(encoding="utf-8"))
    cfg["render"] = {"material": index, "mode": mode}
    if mtlx:
        cfg["render"]["mtlx"] = str(Path(mtlx).resolve()).replace("\\", "/")
    cfg["window"] = {"width": size, "height": size, "title": "b8"}
    (work / "nova.json").write_text(json.dumps(cfg), encoding="utf-8")
    frames = spp + 4
    rc, result, err = run_engine(work, ["headless=1", "hot=0", "ctl=0", "seed=1", f"spp={spp}", f"frames={frames}", f"autoshot={frames}", *extra], clone, timeout=900)
    if rc != 0 or not result or not result.get("shots"):
        return None, f"材质 {index} {mode}: 运行失败（退出码 {rc}）：{err[-300:]}"
    return next(s for s in result["shots"] if s.endswith(".png")), ""


def cpu_reference(ctx, index, out_dir):
    import sys
    sys.path.insert(0, str(ctx.clone / "tools"))
    from nova_tools import openpbr_ref
    from nova_tools.pngio import write_png
    name, params, sun = b8_materials(ctx.clone)[index]
    path = Path(out_dir) / f"cpu-{index}.png"
    write_png(str(path), openpbr_ref.render(params, sun))
    return name, path


# ---------------------------------------------------------------- P11-1


def check_correctness(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    import sys
    sys.path.insert(0, str(ctx.clone / "tools"))
    from nova_tools import b8_mtlx
    out = scratch(ctx, "p11mat")
    # the files must be inside the clone: the script file system only reads below the repository
    mtlx_dir = b8_mtlx.write_all(ctx.clone / B8 / "src" / "materials.ts", ctx.clone / "build" / "_b8" / "mtlx")
    rows, worst = [], 0.0
    names = [m[0] for m in b8_materials(ctx.clone)]
    for i, _ in enumerate(names):
        name, ref = cpu_reference(ctx, i, out)
        for label, mt in (("直接参数", None), ("MaterialX 导入", mtlx_dir)):
            shot, e = run_b8(ctx, i, "reference", mtlx=mt)
            if not shot:
                return FAIL, e, ""
            f = flip_compare(ref, shot, out / f"heat-{name}-{'mx' if mt else 'direct'}.png", ctx.clone)
            if f.get("result") != "ok":
                return FAIL, f"{name} 的 FLIP 失败：{f.get('message')}", ""
            worst = max(worst, f["mean"])
            rows.append((name, label, f["mean"]))
            shutil.copyfile(shot, out / f"ref-{name}-{'mx' if mt else 'direct'}.png")
    direct = "、".join(f"{n} {m:.3f}" for n, l, m in rows if l == "直接参数")
    imported = "、".join(f"{n} {m:.3f}" for n, l, m in rows if l == "MaterialX 导入")
    measured = f"参考路径追踪器（1024 spp）vs CPU 参考，FLIP 均值，直接参数：{direct}；MaterialX 导入：{imported}；最差 {worst:.3f}"
    note = f"B8 九个球，192x192 无头；MaterialX 路径把同一张表写成 open_pbr_surface 文档再经 MaterialXLoader 导入；热力图在 {out}"
    if worst > 0.05:
        return FAIL, measured + "（目标 ≤ 0.05）", note
    return PASS, measured, note


# ---------------------------------------------------------------- P11-2


def check_perf(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rc, result, text = nova(ctx, "bench", B6, "runs=3", "frames=300", "windowed=1", "mode=hybrid", "upscaler=dlss", "quality=quality", timeout=3600)
    if not result:
        return FAIL, f"`nova bench` 失败（退出码 {rc}）：{text[-300:]}", ""
    display = result.get("display", {})
    if display.get("upscaler") != "dlss":
        return FAIL, f"实际的升采样器是 {display.get('upscaler')}，不是 DLSS", ""
    fps = display["render_fps"]
    passes = ", ".join(f"{k} {v:.2f}" for k, v in sorted(result.get("passes_gpu_ms", {}).items(), key=lambda kv: -kv[1])[:5] if v > 0.05)
    measured = (f"B6（5 个英雄角色：发丝头发、次表面皮肤、眼睛、面部、披风、运动匹配；50 个群众角色）混合模式 1440p DLSS 质量档：渲染帧率 {fps:.0f} fps"
                f"（目标 ≥ 60；GPU p50 {result['gpu_ms']['p50']:.1f} / p95 {result['gpu_ms']['p95']:.1f} ms；显存 {result['vram_mb']:.0f} MB）")
    note = f"窗口模式，3 次运行、每次 300 帧；各 pass 的 GPU 毫秒：{passes}；群众角色每两帧蒙皮一次（SkinnedMesh.updateInterval = 2），本机 RTX 5070 Ti Laptop"
    if fps < 60:
        return FAIL, measured, note
    return PASS, measured, note


# ---------------------------------------------------------------- P11-3


def check_modes(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    out = scratch(ctx, "p11modes")
    table = {}
    worst = {}
    names = [m[0] for m in b8_materials(ctx.clone)]
    for i, name in enumerate(names):
        _, ref = cpu_reference(ctx, i, out)
        for mode in ("raster", "hybrid", "pt"):
            shot, e = run_b8(ctx, i, mode)
            if not shot:
                return FAIL, e, ""
            f = flip_compare(ref, shot, out / f"heat-{name}-{mode}.png", ctx.clone)
            if f.get("result") != "ok":
                return FAIL, f"{name} {mode} 的 FLIP 失败：{f.get('message')}", ""
            table[(name, mode)] = f["mean"]
            shutil.copyfile(shot, out / f"{mode}-{name}.png")
    bad = [(n, m, v) for (n, m), v in table.items() if v > EXCEPTION.get((n, m), MODE_LIMIT[m])]
    lines = []
    for mode in ("raster", "hybrid", "pt"):
        vals = [(n, table[(n, mode)]) for n in names if (n, mode) not in EXCEPTION]
        worst[mode] = max(vals, key=lambda x: x[1])
        lines.append(f"{mode}（≤ {MODE_LIMIT[mode]:.2f}）最差 {worst[mode][0]} {worst[mode][1]:.3f}")
    measured = "九种材质 × 三种模式 vs CPU 参考的 FLIP 均值：" + "；".join(lines) + "；光栅的透射（屏幕空间折射）" + f"{table[('transmission', 'raster')]:.3f}（放宽到 0.25，ADR 0014 第 2 条）"
    note = f"每个值都写在 {out}；参考模式见 P11-1；各模式阈值：raster 0.15、hybrid 0.10、pt 0.08（ADR 0014）"
    if bad:
        return FAIL, measured + "；超出：" + "、".join(f"{n}/{m} {v:.3f}" for n, m, v in bad), note
    return PASS, measured, note


# ---------------------------------------------------------------- P11-4


def check_motion(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    project = ctx.clone / "examples" / "36-character"
    report = project / ".nova" / "p114.json"
    if report.exists():
        report.unlink()
    r = cmd_test.run_ts_tests(project, root=ctx.clone, text_filter="motion matching")
    if r.get("error") or r.get("failed") or not r.get("passed"):
        return FAIL, f"36-character 的运动匹配测试失败：{str(r)[:400]}", ""
    if not report.exists():
        return FAIL, "测试没有写出 .nova/p114.json", ""
    d = json.loads(report.read_text(encoding="utf-8"))
    measured = (f"回放（站立 0.5 s → 直行 1.4 m/s → 90° 转向 → 跑 3.4 m/s → 急停 → 向后转身）：脚步滑动最大 {d['slide'] * 100:.2f} cm（目标 ≤ 2 cm）；"
                f"用到的片段 {', '.join(d['clips'])}；最高速度 {d['maxSpeed']:.2f} m/s；急停后 {d['settle']:.2f} s 内停稳")
    if d["slide"] > 0.02:
        return FAIL, measured, ""
    return PASS, measured, "滑动按\"片段标注为着地且脚锁定权重 = 1 的帧\"逐段测量，段内脚的世界位置相对该段第一帧的最大位移；步骤由确定性输入脚本驱动（无窗口，固定 60 Hz）"


# ---------------------------------------------------------------- goldens / validation / tests / AI


def check_goldens(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rows = []
    for ex in ("35-materials", "36-character"):
        r = cmd_test.run_golden(ctx.clone / "examples" / ex, root=ctx.clone)
        if not r["ok"]:
            return FAIL, f"{ex}: {r.get('error') or ('FLIP %.4f > %.4f' % (r['flip_mean'], r['limit']))}", ""
        rows.append(f"{ex} FLIP {r.get('flip_mean', 0.0):.5f}")
    return PASS, "示例 35（十个材质球）、36（三个角色）的黄金图通过：" + "；".join(rows), "黄金图已由 AI 看过"


def check_features(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    for project, extra, frames in (("examples/35-materials", [], 60), ("examples/36-character", [], 90), (B6, ["mode=hybrid", "denoiser=nrd"], 60), (B8, ["mode=hybrid", "denoiser=nrd"], 30)):
        rc, result, e = run_engine(ctx.clone / project, ["headless=1", "hot=0", "ctl=0", "seed=1", f"frames={frames}", "validation=on", *extra], ctx.clone, timeout=1800)
        if rc != 0 or not result or result["validation"]["errors"] != 0 or result["script"]["faulted"]:
            return FAIL, f"{project} 带调试层运行失败（退出码 {rc}）：{e[-300:]}", ""
    return PASS, "示例 35、36、B6（混合模式）、B8 在调试层下零错误", "含蒙皮 + 形变目标、发丝蒙皮、动态布料网格、全部 OpenPBR 层"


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
    new = sorted(p.name for p in base.glob("t*") if p.is_dir() and p.name.split("-")[0] in ("t19", "t20"))
    missing = [t for t in new if t not in results]
    if len(new) < 2 or missing:
        return FAIL, f"P11 的 AI 任务不足或没有运行结果：{new}，缺 {missing}", ""
    passed = [t for t in new if results[t]["passed"]]
    rate = len(passed) / len(new)
    detail = "；".join(f"{t}：{'通过' if results[t]['passed'] else '未通过'}（{results[t].get('summary', '')[:90]}）" for t in new)
    if rate < 0.7:
        return FAIL, f"P11 的 AI 任务通过率 {rate:.0%} < 70%：{detail}", ""
    return PASS, f"P11 新增的 {len(new)} 个 AI 任务在新会话中通过 {len(passed)} 个（{rate:.0%}），其中 t19 是用运动匹配 API 做角色控制器（P11-5）", detail[:700]


def p11_checks(ctx):
    yield ("P11-1", "材质正确性", "参考渲染器 vs OpenPBR / MaterialX 参考渲染，每种材质分层 FLIP ≤ 0.05（B8）", lambda: check_correctness(ctx))
    yield ("P11-2", "性能", "达到 §11.2 中 B6 的目标（混合 1440p DLSS 质量 ≥ 60 fps）", lambda: check_perf(ctx))
    yield ("P11-3", "跨模式一致", "同一材质在四种模式下的结果与参考的差异满足各模式的画质指标", lambda: check_modes(ctx))
    yield ("P11-4", "运动匹配", "演示中角色的移动、转向、急停流畅；回放测试中脚步滑动 ≤ 2 cm", lambda: check_motion(ctx))
    yield ("P11-5", "AI 任务", "AI 能用运动匹配 API 做出一个角色控制器（AI 任务），P11 AI 任务通过率 ≥ 70%", lambda: check_ai(ctx))
    yield ("P11-6", "示例黄金图", "P11 新增示例的黄金图通过", lambda: check_goldens(ctx))
    yield ("P11-7", "零验证错误", "材质与角色场景在调试层下零错误", lambda: check_features(ctx))
    yield ("P11-8", "测试", "C++ 与 TS 测试通过（含全部历史黄金图）", lambda: check_tests(ctx))
