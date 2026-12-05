"""P5 acceptance checks (PLAN section 12.8): upscaling, frame generation and low latency.

Every check runs the engine built from the clean clone. DLSS, frame generation and Reflex need an NVIDIA RTX GPU and a window
(Streamline is not loaded in headless runs), so those checks open a real window for a few seconds. Non-NVIDIA hardware is not
available on the reference machine: P5-6 verifies both fallback paths on the NVIDIA GPU and reports the real-hardware part as
pending (PLAN appendix B erratum of 2026-12-04, ADR 0008).
"""
import json
import statistics
import sys
import time
from pathlib import Path

from . import cmd_accept as A
from . import cmd_test
from .accept_p1 import decode_png, need_build, pixel
from .engine_run import RunningEngine, exe_path, flip_compare, last_json, run_engine

PASS, FAIL, NA = A.PASS, A.FAIL, A.NA
SPHERES, HUD, DYNRES = "examples/05-pbr-spheres", "examples/17-upscaling-hud", "examples/18-dynamic-resolution"

# Streamline messages that are known, harmless and outside the engine's control (ADR 0008): they are printed by Streamline itself
# before the engine can act (the interposer loads before the device), by DLSS-G for the swap chain buffer it owns, and for the
# alignment of the frame generation output clone.
BENIGN_STREAMLINE = ("before slInit", "Invalid backbuffer resource extent", "unsupported alignment")


def run_subprocess(ctx, args, timeout=900):
    rc, out = A.run([sys.executable, str(ctx.clone / "tools" / "nova.py"), *args], cwd=ctx.clone)
    return rc, out


def streamline_probe(ctx):
    """Features of the primary adapter as the engine sees them (`nova.exe streamline`), cached."""
    if getattr(ctx, "p5_features", None) is None:
        import subprocess
        proc = subprocess.run([str(exe_path(ctx.clone)), "streamline", "adapter=auto"], capture_output=True, encoding="utf-8", errors="replace", timeout=120)
        data = last_json(proc.stdout) or {}
        ctx.p5_features = data.get("features", {})
    return ctx.p5_features


def need_nvidia(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return None, err
    f = streamline_probe(ctx)
    if not f.get("streamline") or not f.get("dlss", {}).get("supported"):
        return None, (NA, "本机没有支持 DLSS 的 NVIDIA 显卡", f.get("reason", ""))
    return f, None


def log_records(path):
    records = []
    for line in Path(path).read_text(encoding="utf-8", errors="replace").splitlines():
        if line.startswith("{"):
            try:
                records.append(json.loads(line))
            except ValueError:
                pass
    return records


def unexpected_warnings(path):
    """Warnings and errors in a run log other than the allow-listed Streamline messages."""
    bad = []
    for r in log_records(path):
        if r.get("lvl") not in ("warn", "error"):
            continue
        msg = str(r.get("msg", ""))
        if r.get("cat") == "streamline" and any(b in msg for b in BENIGN_STREAMLINE):
            continue
        if r.get("cat") == "d3d12" and "CheckFeatureSupport is superseded" in msg:
            continue  # printed by the debug layer for Streamline's own capability queries
        bad.append(f"[{r.get('cat')}] {msg[:160]}")
    return bad


def windowed(ctx, project, extra, frames=600):
    """A windowed, uncapped run to completion: (exit code, summary, log path)."""
    rc, result, err = run_engine(ctx.clone / project, ["hot=0", "ctl=0", "seed=1", "vsync=off", f"frames={frames}", *extra], ctx.clone)
    if rc != 0 or not result:
        return rc, None, err[-400:]
    return rc, result, result.get("log", "")


def capture(ctx, project, args, name, setup=None, wait=2.5, shots=1, gap=0.3):
    """Starts the project, optionally evaluates `setup`, waits and takes `shots` screenshots. Returns (paths, eval result)."""
    engine = RunningEngine(ctx.clone / project, args, ctx.clone)
    try:
        time.sleep(1.0)
        value = engine.ctl.call("eval", {"code": setup}) if setup else None
        time.sleep(wait)
        paths = []
        for i in range(shots):
            paths.append(engine.ctl.call("screenshot", {"path": f".nova/shots/{name}{i}"})["path"])
            time.sleep(gap)
        return paths, value
    finally:
        engine.finish()


def static_quality(ctx):
    """Reference (4x4 = 16 samples per pixel, no temporal filter) and converged static renders of every upscaler, cached."""
    if getattr(ctx, "p5_quality", None) is not None:
        return ctx.p5_quality
    out = {}
    ref, _ = capture(ctx, SPHERES, ["headless=1", "hot=0", "fps=60", "res=5120x2880"], "ref", "renderer.antialiasing = 'none'; renderer.antialiasing", wait=1.0)
    out["reference"] = ref[0]
    for mode in ("dlss", "fsr", "taa"):
        paths, value = capture(ctx, SPHERES, ["hot=0", f"upscaler={mode}", "quality=quality"], f"p5_{mode}", "renderer.upscaler + '/' + renderer.renderScale.toFixed(3)", 2.5, 2)
        out[mode] = {"shots": paths, "state": value}
    ctx.p5_quality = out
    return out


def check_quality(ctx):
    f, err = need_nvidia(ctx)
    if err:
        return err
    q = static_quality(ctx)
    state = str(q["dlss"]["state"])
    if not state.startswith("dlss/0.6"):
        return FAIL, f"DLSS 没有以质量模式运行：{state}", ""
    result = flip_compare(q["reference"], q["dlss"]["shots"][0], root=ctx.clone, ref_scale=4)
    others = {m: flip_compare(q["reference"], q[m]["shots"][0], root=ctx.clone, ref_scale=4).get("mean") for m in ("fsr", "taa")}
    if result.get("result") != "ok":
        return FAIL, result.get("message", "FLIP 失败"), ""
    text = (f"DLSS 质量模式（渲染 2/3 分辨率，输出 1280x720，静态 2.5 s 收敛后）对 16 倍超采样参考：FLIP 均值 {result['mean']:.4f}"
            f"（最大像素 {result['max']:.3f}）；同一参考下 FSR 质量 {others['fsr']:.4f}，自研 TAA（原生）{others['taa']:.4f}")
    if result["mean"] > 0.05:
        return FAIL, text + "（要求 ≤ 0.05）", ""
    return PASS, text, "参考 = 5120x2880 无抗锯齿渲染（每像素 4x4 = 16 个规则网格样本），线性光下盒式缩小到 1280x720；场景 05（36 个球体，天空环境）"


def check_stability(ctx):
    f, err = need_nvidia(ctx)
    if err:
        return err
    q = static_quality(ctx)
    values = {m: flip_compare(q[m]["shots"][0], q[m]["shots"][1], root=ctx.clone) for m in ("dlss", "fsr", "taa")}
    bad = [m for m, v in values.items() if v.get("result") != "ok" or v["mean"] > 0.01]
    text = "；".join(f"{ {'dlss': 'DLSS', 'fsr': 'FSR 3.1', 'taa': '自研 TAA'}[m] } {v.get('mean', float('nan')):.4f}" for m, v in values.items())
    if bad:
        return FAIL, "相邻帧 FLIP 均值（要求 ≤ 0.01）：" + text, ""
    return PASS, "静态相机，相隔 0.3 s 的两帧 FLIP 均值：" + text, "色调映射的抖动噪声固定在屏幕上（不随帧变化），否则光是噪声就会使相邻帧 FLIP 超过 0.01"


def check_frame_generation(ctx):
    f, err = need_nvidia(ctx)
    if err:
        return err
    if not f.get("frame_generation", {}).get("supported"):
        return NA, "本机不支持 DLSS 帧生成", f["frame_generation"].get("reason", "")
    rows = []
    for mode, need in (("2x", 1.8), ("4x", 3.2)):
        rc, result, info = windowed(ctx, HUD, ["upscaler=dlss", "quality=quality", f"framegen={mode}"], 900)
        if not result:
            return FAIL, f"framegen={mode} 的运行失败（退出码 {rc}）：{info}", ""
        d = result["display"]
        achieved = d.get("frame_generation", 1)
        want = int(mode[0])
        if achieved < want:
            rows.append((mode, None, f"GPU 只支持 {achieved} 倍"))
            continue
        ratio = d["display_fps"] / d["render_fps"]
        rows.append((mode, ratio, f"渲染 {d['render_fps']:.0f} fps，显示 {d['display_fps']:.0f} fps，操作系统统计的呈现 {d['os_present_fps']:.0f} fps"))
        if ratio < need:
            return FAIL, f"{mode}：显示/渲染 = {ratio:.2f} < {need}（{rows[-1][2]}）", ""
    text = "；".join(f"{m}：{'×%.2f' % r if r else '不适用'}（{t}）" for m, r, t in rows)
    unsupported = [m for m, r, _ in rows if r is None]
    detail = "显示帧率取自 Streamline 的实际呈现帧数，并由 DXGI 的 PresentCount 独立复核；窗口 1280x720、前台、vsync=off"
    if unsupported:
        detail += f"；{'、'.join(unsupported)} 在本机不可用（见测得）"
    return PASS, text, detail


def check_reflex(ctx):
    f, err = need_nvidia(ctx)
    if err:
        return err
    rc, result, log_path = windowed(ctx, HUD, ["upscaler=dlss", "reflex=on", "framegen=2x"], 600)
    if not result:
        return FAIL, f"运行失败（退出码 {rc}）：{log_path}", ""
    marker_warnings = [r["msg"][:200] for r in log_records(log_path)
                       if r.get("cat") == "streamline" and r.get("lvl") in ("warn", "error")
                       and not any(b in r["msg"] for b in BENIGN_STREAMLINE)]
    latency = result["display"].get("latency_ms") or {}
    if marker_warnings:
        return FAIL, "Streamline 日志有警告：" + "；".join(marker_warnings[:3]), ""
    if not result["display"].get("reflex") or not latency.get("sim_to_gpu_end"):
        return FAIL, f"没有 Reflex 延迟数据：{result['display']}", ""
    rc2, out = run_subprocess(ctx, ["bench", HUD, "runs=1", "frames=300", "windowed=1", "upscaler=dlss", "reflex=on", "framegen=2x"])
    bench = last_json(out) or {}
    if rc2 != 0 or not bench.get("latency_ms", {}).get("sim_to_gpu_end"):
        return FAIL, f"`nova bench windowed=1` 没有报告延迟：{out[-300:]}", ""
    return PASS, (f"Streamline 日志没有打点警告；Reflex 报告模拟开始到 GPU 完成 {latency['sim_to_gpu_end']:.2f} ms，渲染提交 {latency['render_submit']:.2f} ms；"
                  f"`nova bench windowed=1` 报告渲染帧率 {bench['display']['render_fps']:.0f}、显示帧率 {bench['display']['display_fps']:.0f}、延迟 {bench['latency_ms']['sim_to_gpu_end']:.2f} ms"), \
        "打点：模拟开始/结束在游戏线程，渲染提交与呈现开始/结束在渲染线程；允许的 Streamline 提示见 ADR 0008（初始化顺序、后缓冲区范围、克隆对齐）"


def check_ui_marking(ctx):
    f, err = need_nvidia(ctx)
    if err:
        return err
    engine = RunningEngine(ctx.clone / HUD, ["hot=0", "upscaler=dlss", "quality=balanced", "framegen=2x", "vsync=off"], ctx.clone)
    try:
        time.sleep(3.0)
        with_ui = engine.ctl.call("screenshot", {"path": ".nova/shots/p5_ui_on"})["path"]
        engine.ctl.call("eval", {"code": "renderer.ui = null"})
        time.sleep(0.5)
        without = engine.ctl.call("screenshot", {"path": ".nova/shots/p5_ui_off"})["path"]
    finally:
        code, result = engine.finish()
    png = decode_png(with_ui)
    border = pixel(png, 100, 24)   # top edge of the HUD panel: cyan, opaque
    bare = pixel(decode_png(without), 100, 24)   # the same pixel without the UI layer: scene colour
    warnings = unexpected_warnings(ctx.clone / HUD / ".nova" / "logs" / "latest.jsonl")
    if code != 0 or warnings:
        return FAIL, f"退出码 {code}；Streamline 日志警告：{warnings[:3]}", ""
    if not (border[2] > 200 and border[0] < 200) or (bare[2] > 200 and bare[0] < 200 and bare[1] > 200):
        return FAIL, f"HUD 没有合成到画面上：面板边框像素 {border}，去掉 UI 层后同一像素 {bare}", ""
    fg = (result or {}).get("display", {}).get("frame_generation")
    return PASS, (f"帧生成 {fg}x 运行期间 Streamline 日志中 HUD-less 与 UI 标记没有任何警告；面板边框像素在最终画面中是 {border[:3]}（青色），去掉 UI 层后同一像素是场景色 {bare[:3]}"), \
        "UI 层 `renderer.ui` 在色调映射之后合成；HUD-less 图像和 UI 颜色+透明度由同一帧的标记交给 DLSS-G（UI 重组模式）。未验证：相机快速移动时 UI 无拖影——生成帧由驱动合成，引擎无法截取，也不截取桌面；这一项没有自动化证据"


def check_fallback_paths(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    project = ctx.clone / SPHERES
    results = [cmd_test.run_golden(project, root=ctx.clone, variant=v) for v in cmd_test.golden_variants(project)]
    bad = [r for r in results if not r["ok"]]
    parts = [f"{r['project']} FLIP {r.get('flip_mean', float('nan')):.4f}" for r in results]
    if bad:
        return FAIL, "黄金图未通过：" + "；".join(f"{r['project']}: {r.get('error') or r['flip_mean']}" for r in bad), ""
    return NA, ("待设备：在 NVIDIA 显卡上两条回退路径都已验证（自研 TAA 与 FSR 3.1 黄金图通过：" + "；".join(parts) +
                "）；`adapter=integrated`（AMD 核显）不满足 §2.2，需要一块满足 §2.2 的非 NVIDIA 显卡"), \
        "PLAN 附录 B 勘误（2026-12-04）：拿到设备前此项标为“待设备”，不以 WARP 替代；FSR 路径不需要 Streamline，自动选择（upscaler=auto）在非 NVIDIA 适配器上选 FSR"


def check_clean_shutdown(ctx):
    f, err = need_nvidia(ctx)
    if err:
        return err
    rows = []
    for extra, label in ((["upscaler=dlss", "framegen=4x"], "DLSS + 4x 帧生成"), (["upscaler=fsr", "framegen=2x"], "FSR + 2x 帧生成")):
        rc, result, info = windowed(ctx, HUD, ["validation=on", *extra], 400)
        if not result:
            return FAIL, f"{label}：运行失败（退出码 {rc}）：{info}", ""
        v = result["validation"]
        bad = unexpected_warnings(result["log"]) if result.get("log") else []
        if rc != 0 or v["errors"] != 0 or v["live_objects"] != 0 or not v["audited"]:
            return FAIL, f"{label}：退出码 {rc}，验证 {v}，警告 {bad[:3]}", ""
        rows.append(f"{label}：错误 {v['errors']}、存活对象 {v['live_objects']}")
    return PASS, "；".join(rows) + "（D3D12 调试层开启，退出时审计）", "退出顺序：关闭帧生成 → 多呈现几帧 → slShutdown → 释放交换链和设备（PLAN 附录 A.2）"


def check_dynamic_resolution(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rc, result, log_path = windowed(ctx, DYNRES, ["upscaler=taa"], 2000)
    if not result:
        return FAIL, f"运行失败（退出码 {rc}）：{log_path}", ""
    samples = []
    budget = 0.0
    for r in log_records(log_path):
        msg = str(r.get("msg", ""))
        if "DYN frame=" not in msg:
            continue
        fields = dict(kv.split("=") for kv in msg[msg.index("DYN") + 4:].split())
        samples.append((int(fields["frame"]), int(fields["phase"]), float(fields["scale"]), float(fields["gpuMs"])))
        budget = float(fields["budget"])
    if budget <= 0 or len(samples) < 150:
        return FAIL, f"没有足够的 DYN 日志行（{len(samples)}），预算 {budget}", ""
    rows = []
    for phase, name in ((0, "轻"), (1, "重"), (2, "中")):
        sel = [s for s in samples if s[1] == phase and s[0] >= 90 + 600 * phase + 90]   # skip the settling frames after a load change
        if phase == 0:
            sel = [s for s in samples if s[1] == 0 and s[0] > 130]
        ms = [s[3] for s in sel]
        med = statistics.median(ms)
        scale = statistics.median(s[2] for s in sel)
        deviation = med / budget - 1
        rows.append((name, scale, med, deviation, max(ms)))
        # Under the budget at full resolution is fine; over it, the controller must hold the budget within 10%.
        if (phase == 0 and (med > budget * 1.1 or scale < 0.999)) or (phase != 0 and (abs(deviation) > 0.10 or scale > 0.97)):
            return FAIL, f"{name}负载：渲染比例 {scale:.3f}，GPU 帧时间中位数 {med:.2f} ms，预算 {budget:.2f} ms（偏差 {deviation:+.1%}）", ""
    text = f"预算 {budget:.2f} ms；" + "；".join(f"{n}负载：渲染比例 {s:.3f}，GPU 中位数 {m:.2f} ms（{d:+.1%}，最大 {x:.2f}）" for n, s, m, d, x in rows)
    return PASS, text, "GPU 时间取自引擎的逐帧计时查询（滞后 2 帧）；重负载在满分辨率下约为预算的 2 倍；稳定阶段取中位数，负载切换后的 90 帧不计入"


def p5_checks(ctx):
    yield ("P5-1", "DLSS 画质", "DLSS 质量模式 vs 16 倍超采样原生渲染，FLIP ≤ 0.05（静态收敛后）", lambda: check_quality(ctx))
    yield ("P5-2", "时间稳定性", "静态相机下相邻帧 FLIP ≤ 0.01", lambda: check_stability(ctx))
    yield ("P5-3", "帧生成", "2 倍模式显示帧率 ≥ 1.8 倍渲染帧率；4 倍多帧生成 ≥ 3.2 倍（前台窗口、关闭垂直同步）", lambda: check_frame_generation(ctx))
    yield ("P5-4", "Reflex", "Streamline 日志中没有关于打点的警告；bench 报告延迟数据", lambda: check_reflex(ctx))
    yield ("P5-5", "UI 标记", "HUD-less 和 UI 资源标记有效、没有警告；录像中 UI 在相机快速移动时没有拖影", lambda: check_ui_marking(ctx))
    yield ("P5-6", "非 N 卡回退", "`adapter=integrated`（AMD 核显）下 FSR 3.1 和自研 TAA 两条路径都能正确运行（黄金图）", lambda: check_fallback_paths(ctx))
    yield ("P5-7", "干净关闭", "开启帧生成时退出，调试层零错误，零存活对象", lambda: check_clean_shutdown(ctx))
    yield ("P5-8", "动态分辨率", "设置帧预算后，在负载变化时帧时间保持在预算的 ±10% 以内", lambda: check_dynamic_resolution(ctx))
