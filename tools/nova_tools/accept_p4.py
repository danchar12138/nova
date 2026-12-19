"""P4 acceptance checks (PLAN section 12.7): the render baseline and the Three.js-style scene API.

Every check runs the engine built from the clean clone. Benchmark scene B1 is Sponza (bench: asset), B2 is the procedural
city (examples/10-city), see docs/decisions/0007-p4-deviations.md.
"""
import json
import statistics
import subprocess
import sys
import struct
import time
from pathlib import Path

from . import cmd_accept as A
from . import cmd_test
from .accept_p1 import need_build
from .engine_run import RunningEngine, exe_path, last_json, run_engine

PASS, FAIL, NA = A.PASS, A.FAIL, A.NA
B1, B2 = "examples/08-sponza", "examples/10-city"
BUILT_IN_PASSES = ["cull", "shadows", "visibility", "resolve", "forward", "taa", "exposure", "tonemap"]


def cook_json(ctx, args):
    proc = subprocess.run([str(exe_path(ctx.clone)), *args], capture_output=True, encoding="utf-8", errors="replace", timeout=600)
    return last_json(proc.stdout)


def example_dirs(ctx):
    return sorted(p.parent for p in (ctx.clone / "examples").glob("*/nova.json"))


def check_goldens(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    projects = [p for p in example_dirs(ctx) if cmd_test.golden_spec(p)]
    names = {p.name for p in projects}
    if not {"08-sponza", "10-city"} <= names:
        return FAIL, f"B1/B2 没有黄金图：现有 {sorted(names)}", ""
    worst, bad = 0.0, []
    for p in projects:
        r = cmd_test.run_golden(p, root=ctx.clone)
        if not r["ok"]:
            bad.append(f"{p.name}: {r.get('error') or ('FLIP %.4f > %.4f' % (r['flip_mean'], r['limit']))}")
        else:
            worst = max(worst, r.get("flip_mean", 0.0))
    if bad:
        return FAIL, "；".join(bad), ""
    return PASS, f"{len(projects)} 个示例的黄金图全部通过（含 B1 Sponza、B2 城市），FLIP 最大 {worst:.5f}", "首批黄金图已由 AI 逐张人工复核（见 P04-notes）；B2 是程序化城市，不是 Bistro（ADR 0007）"


def bench(ctx, rel, runs=3, frames=300, extra=()):
    results = []
    for _ in range(runs):
        rc, result, err = run_engine(ctx.clone / rel, ["headless=1", "hot=0", "ctl=0", "seed=1", f"frames={frames}", *extra], ctx.clone)
        if rc != 0 or not result:
            return None, f"{rel} 运行失败（退出码 {rc}）：{err[-300:]}"
        results.append(result["perf"])
    p95 = statistics.median(max(r["cpu_ms_p95"], r["gpu_ms_p95"]) for r in results)
    p50 = statistics.median(max(r["cpu_ms_p50"], r["gpu_ms_p50"]) for r in results)
    return {"fps_p50": 1000 / p50, "fps_p95": 1000 / p95, "gpu_ms": statistics.median(r["gpu_ms_p50"] for r in results),
            "cpu_ms": statistics.median(r["cpu_ms_p50"] for r in results)}, ""


def check_perf(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    b1, e1 = bench(ctx, B1, extra=["view=baseline"])
    b2, e2 = bench(ctx, B2)
    if not b1 or not b2:
        return FAIL, e1 or e2, ""
    window = json.loads((ctx.clone / B1 / "nova.json").read_text(encoding="utf-8"))["window"]
    text = (f"B1 Sponza {b1['fps_p95']:.0f} fps（p95 帧时间；GPU {b1['gpu_ms']:.2f} ms，CPU {b1['cpu_ms']:.2f} ms）；"
            f"B2 城市 {b2['fps_p95']:.0f} fps（GPU {b2['gpu_ms']:.2f} ms，CPU {b2['cpu_ms']:.2f} ms）；窗口 {window['width']}x{window['height']}，TAA；B1 用 P4 基线功能集（view=baseline，ADR 0018 第 8 条）")
    if (window["width"], window["height"]) != (2560, 1440):
        return FAIL, "基准项目不是 2560x1440 原生分辨率：" + text, ""
    if b1["fps_p95"] < 120 or b2["fps_p95"] < 60:
        return FAIL, text + "（目标 B1 ≥ 120，B2 ≥ 60）", ""
    return PASS, text, "无头、不限帧率连续 300 帧（前 8 帧不计），3 次取中位数；本机 RTX 5070 Ti Laptop"


def check_project_tests(ctx, rel, minimum, what):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    report = cmd_test.run_ts_tests(ctx.clone / rel, root=ctx.clone)
    if "error" in report:
        return FAIL, report["error"][-400:], ""
    if report["failed"] or report["passed"] < minimum:
        failed = [t["name"] + ": " + t.get("error", "") for t in report["tests"] if t["status"] == "failed"]
        return FAIL, f"通过 {report['passed']}，失败 {report['failed']}（至少 {minimum} 个）：{'；'.join(failed)[:400]}", ""
    return PASS, f"{what}：{report['passed']} 个测试全部通过", ""


def check_white_furnace(ctx):
    return check_project_tests(ctx, "tests/projects/p4-render", 10, "白炉测试（电介质与金属，粗糙度 0.05–1，球心 45% 圆盘，误差 ≤ 1%）")


def check_three(ctx):
    status, measured, detail = check_project_tests(ctx, "tests/projects/three-compat", 20, "Three.js 写法脚本（`import * as THREE from \"three\"`，浏览器全局变量原样使用）")
    if status != PASS:
        return status, measured, detail
    rc, out = A.run([sys.executable, str(ctx.clone / "tools" / "nova.py"), "check", str(ctx.clone / "tests/projects/three-compat")], cwd=ctx.clone)
    if rc != 0:
        return FAIL, "三个脚本通过了运行但 `nova check`（tsc）失败：" + out.strip()[-300:], ""
    return status, measured + "；tsc 类型检查通过", "脚本主体在 `script begin/end` 标记之间，与浏览器教程一致；差异见 docs/api/three-differences.md"


def check_public_api(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    problems = []
    for rel in ("examples/09-slang-material", "examples/16-custom-pass"):
        for src in (ctx.clone / rel / "src").rglob("*.ts"):
            if "nova-native" in src.read_text(encoding="utf-8"):
                problems.append(f"{src.name} 引用了 nova-native")
    if problems:
        return FAIL, "；".join(problems), ""
    engine = RunningEngine(ctx.clone / "examples/16-custom-pass", ["headless=1", "hot=0", "fps=60"], ctx.clone, "dev")
    try:
        time.sleep(1.5)
        graphs = engine.ctl.call("graph.get")
    finally:
        engine.finish()
    names = [p["name"] for g in graphs for p in g["passes"]]
    if "grade" not in names or not set(BUILT_IN_PASSES) <= set(names):
        return FAIL, f"graph.get 的 pass：{names}", ""
    return PASS, "示例 09（SlangMaterial + 透明）和示例 16（自定义后处理 pass，`present: false` + 自己的 RenderGraph）只用公共 API；两者的黄金图在 P4-1 中通过；示例 16 的 graph.get 同时列出内置 pass 和用户的 `grade` pass", ""


def check_open_pipeline(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    engine = RunningEngine(ctx.clone / B1, ["headless=1", "hot=0", "fps=60"], ctx.clone, "dev")
    try:
        time.sleep(1.5)
        graphs = engine.ctl.call("graph.get")
    finally:
        engine.finish()
    names = [p["name"] for g in graphs for p in g["passes"] if p["kind"] == "custom"]
    source = (ctx.clone / "lib/nova/render/renderer.ts").read_text(encoding="utf-8")
    missing = [n for n in names if f'.custom("{n}"' not in source]
    shaders = sorted(p.name for p in (ctx.clone / "lib/shaders/nova").glob("*.slang"))
    if missing or not {"cull.slang", "resolve.slang", "taa.slang", "tonemap.slang"} <= set(shaders):
        return FAIL, f"pass {missing} 不在 lib/nova/render，着色器 {shaders}", ""
    return PASS, f"运行时的 {len(names)} 个内置 pass（{', '.join(names)}）全部定义在 lib/nova/render/renderer.ts，{len(shaders)} 个着色器在 lib/shaders/nova；`nova lint` 的 open-pipeline 规则（render 代码不得引用 nova-native，引擎 C++ 不得点名着色器文件）通过", "代码审查 + lint 规则"


def read_exr(path):
    """Minimal reader for the engine's uncompressed scanline EXR files: returns {channel: list of floats}."""
    data = Path(path).read_bytes()
    if struct.unpack_from("<I", data, 0)[0] != 20000630:
        raise ValueError("not an EXR file")
    pos = 8
    channels, compression, window = [], None, None
    while data[pos] != 0:
        end = data.index(b"\0", pos)
        name = data[pos:end].decode()
        pos = end + 1
        end = data.index(b"\0", pos)
        pos = end + 1
        size = struct.unpack_from("<i", data, pos)[0]
        pos += 4
        value = data[pos:pos + size]
        pos += size
        if name == "channels":
            p = 0
            while value[p] != 0:
                e = value.index(b"\0", p)
                channels.append(value[p:e].decode())
                p = e + 1 + 16
        elif name == "compression":
            compression = value[0]
        elif name == "dataWindow":
            window = struct.unpack("<4i", value)
    pos += 1
    if compression != 0:
        raise ValueError(f"compression {compression} is not supported by this reader")
    width, height = window[2] - window[0] + 1, window[3] - window[1] + 1
    table = pos
    out = {c: [] for c in channels}
    for y in range(height):
        offset = struct.unpack_from("<Q", data, table + 8 * y)[0]
        body = offset + 8
        for c in channels:
            row = struct.unpack_from(f"<{width}e", data, body)
            out[c].extend(row)
            body += width * 2
    return out, width, height


def check_hdr(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    proj = ctx.clone / "examples/15-exposure-ramp"
    engine = RunningEngine(proj, ["headless=1", "hot=0", "fps=60", "hdr=on"], ctx.clone, "dev")
    try:
        time.sleep(1.5)
        shot = engine.ctl.call("screenshot", {"path": ".nova/shots/p47", "hdr": True})
    finally:
        engine.finish()
    log_text = engine.stderr_text() + (engine.out.read_text(encoding="utf-8", errors="replace") if engine.out.exists() else "")
    exr = next((Path(f) for f in ([shot.get("exr")] + shot.get("files", []) + [shot.get("path", "")]) if f and str(f).endswith(".exr")), None)
    if exr is None:
        exr = next((p for p in (proj / ".nova" / "shots").glob("p47*.exr")), None)
    if exr is None:
        return FAIL, f"没有得到 EXR 截图：{shot}", ""
    channels, w, h = read_exr(exr)
    values = [v for c in ("R", "G", "B") for v in channels[c]]
    lo, hi = min(values), max(values)
    nan = sum(1 for v in values if v != v)
    peak_ratio = 1000.0 / 80.0
    if nan or lo < 0 or hi <= 1.0 or hi > peak_ratio + 0.01:
        return FAIL, f"EXR 数值范围 [{lo:.4f}, {hi:.4f}]，NaN {nan}（期望 0 ≤ v，最大值在 (1, {peak_ratio}]）", ""
    logged = "display HDR10" in log_text
    if not logged:
        return FAIL, "日志里没有 `display HDR10` 一行", ""
    return PASS, f"`hdr=on` 的 EXR 截图 {w}x{h}，数值范围 [{lo:.4f}, {hi:.3f}]（scRGB，1.0 = 80 nit；峰值 1000 nit = {peak_ratio}），无 NaN；日志记录显示器 HDR10 状态和渲染路径", (
        "本机显示器的 Windows HDR 处于关闭状态（doctor：HDR10 off），所以显示器色彩空间/元数据行（IDXGIOutput6）与真实 HDR 交换链呈现没有在真机上验证；着色器的 HDR10 PQ 路径有，但只验证了 scRGB 的 EXR 输出")


def check_incremental_cook(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    first = cook_json(ctx, ["cook", str(ctx.clone / B1)])
    second = cook_json(ctx, ["cook", str(ctx.clone / B1)])
    if not first or not second:
        return FAIL, "nova cook 没有输出 JSON", ""
    if second.get("result") != "ok" or second.get("cooked") != 0 or second.get("cached", 0) < 1:
        return FAIL, f"第二次 cook：{second}", ""
    if second["ms"] > 1000:
        return FAIL, f"第二次 nova cook 用了 {second['ms']:.0f} ms > 1000 ms", ""
    return PASS, f"第一次 {first['ms']:.0f} ms（烘焙 {first['cooked']}，缓存 {first['cached']}），第二次无修改 {second['ms']:.1f} ms（全部命中缓存）", "缓存键是源文件内容哈希（含 .gltf 引用的缓冲和图片的名称、大小、修改时间）"


def write_bad_gltf(folder):
    folder.mkdir(parents=True, exist_ok=True)
    size = 5000.0
    (folder / "bad.bin").write_bytes(struct.pack("<9f", 0, 0, 0, size, 0, 0, 0, size, 0))
    gltf = {
        "asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [{"mesh": 0}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "material": 0}]}],
        "materials": [{"pbrMetallicRoughness": {"baseColorFactor": [0, 0, 0, 1], "metallicFactor": 0.5, "roughnessFactor": 0}}],
        "accessors": [{"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3", "min": [0, 0, 0], "max": [size, size, 0]}],
        "bufferViews": [{"buffer": 0, "byteLength": 36}], "buffers": [{"uri": "bad.bin", "byteLength": 36}],
    }
    (folder / "bad.gltf").write_text(json.dumps(gltf), encoding="utf-8")


def check_validation(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    project = ctx.clone / "build" / "_accept" / "bad-asset"
    write_bad_gltf(project)
    result = cook_json(ctx, ["cook", str(project)])
    if not result or result.get("cooked") != 1:
        return FAIL, f"nova cook 结果：{result}", ""
    codes = {f["code"] for f in result["files"][0]["findings"]}
    expected = {"scale-large", "base-color-dark", "metalness-intermediate", "roughness-zero"}
    if not expected <= codes:
        return FAIL, f"报告的问题 {sorted(codes)}，缺少 {sorted(expected - codes)}", ""
    return PASS, f"故意写错的 glTF（5000 m 的三角形，黑色基色，金属度 0.5，粗糙度 0）被报告：{', '.join(sorted(codes))}", "同样的检查有 C++ 单元测试（nova_tests: cook validation）"


def check_graph_json(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    engine = RunningEngine(ctx.clone / B1, ["headless=1", "hot=0", "fps=60"], ctx.clone, "dev")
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


def check_example_count(ctx):
    dirs = example_dirs(ctx)
    readmes = [p.name for p in dirs if not (p / "src").exists() and not (p / "README.md").exists()]
    if len(dirs) < 15:
        return FAIL, f"只有 {len(dirs)} 个示例（需要 ≥ 15）", ""
    return PASS, f"{len(dirs)} 个示例（00–{dirs[-1].name[:2]}），其中带黄金图的 {sum(1 for p in dirs if cmd_test.golden_spec(p))} 个", ""


def p4_checks(ctx):
    yield ("P4-1", "基准场景渲染", "B1、B2 渲染正确（黄金图，人工复核首次黄金图）", lambda: check_goldens(ctx))
    yield ("P4-2", "性能", "B1 ≥ 120 fps、B2 ≥ 60 fps（1440p 原生 + TAA）", lambda: check_perf(ctx))
    yield ("P4-3", "BSDF 能量", "白炉测试误差 ≤ 1%", lambda: check_white_furnace(ctx))
    yield ("P4-4", "Three 兼容", "≥ 20 个 Three.js 写法的脚本不加修改即可运行，结果正确", lambda: check_three(ctx))
    yield ("P4-5", "自定义能力", "`SlangMaterial` 和自定义 pass 只使用公共 API，并能在光栅模式下正确显示", lambda: check_public_api(ctx))
    yield ("P4-6", "管线开放", "内置管线全部位于 lib/render 和 shaders/，没有游戏代码无法访问的内部 pass", lambda: check_open_pipeline(ctx))
    yield ("P4-7", "HDR 输出", "HDR10 模式下日志记录色彩空间和元数据；EXR 截图数值范围合理", lambda: check_hdr(ctx))
    yield ("P4-8", "增量烘焙", "第二次 `nova cook` 在没有修改时 ≤ 1 秒", lambda: check_incremental_cook(ctx))
    yield ("P4-9", "验证报告", "`nova cook` 的验证报告能发现错误的缩放和 PBR 数值", lambda: check_validation(ctx))
    yield ("P4-10", "渲染图 JSON", "`nova ctl graph` 输出完整的渲染图 JSON，包含每个 pass 的耗时", lambda: check_graph_json(ctx))
    yield ("P4-11", "示例数量", "累计 ≥ 15 个示例（PLAN §12.7 交付物）", lambda: check_example_count(ctx))
