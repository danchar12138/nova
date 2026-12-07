"""P15 acceptance checks (PLAN section 12.18): the 1.0 total acceptance.

P15-1 to P15-3 re-run, on this one build, the checks that measure every row of PLAN 11.2 (performance), 11.3 (image quality) and 11.4 (stability); a
composite passes only when every part passes. P15-4 AI task statistics, P15-5 the three flagship demos (they run in the three real-time modes with the
debug layer, pass their tests, package and start from the package; contact sheets of recordings go to docs/acceptance/P15-demos/), P15-6 the dependency
audit (`nova audit`), P15-7 documentation completeness, P15-8 tests. Deviations are in docs/decisions/0018-p15-release.md.
"""
import json
import re
import os
import shutil
import subprocess
from pathlib import Path

from . import accept_p1, accept_p2, accept_p4, accept_p5, accept_p6, accept_p7, accept_p8, accept_p9, accept_p10, accept_p11, accept_p12, accept_p14
from . import cmd_accept as A
from .accept_p1 import need_build
from .accept_p7 import nova
from .api_coverage import coverage
from .common import REPO
from .engine_run import run_engine

PASS, FAIL, NA = A.PASS, A.FAIL, A.NA

DEMOS = {
    "demos/open-world": {"title": "开放世界环境演示", "modes": ["raster", "hybrid", "pt"], "frames": 240},
    "demos/hero-combat": {"title": "第三人称战斗演示", "modes": ["raster", "hybrid", "pt"], "frames": 240},
    "demos/ai-game": {"title": "AI 全程序化游戏", "modes": ["raster", "hybrid"], "frames": 240},
}
OUT_DIR = REPO / "docs" / "acceptance" / "P15-demos"
_demo_report = {}


def composite(parts):
    """Runs [(label, function)] and merges the results: FAIL if any part fails, NA only if every part is NA."""
    lines, notes, statuses = [], [], []
    for label, fn in parts:
        try:
            status, measured, note = fn()
        except Exception as exc:  # a crashing check is a failing check
            status, measured, note = FAIL, f"检查本身出错：{exc!r}", ""
        statuses.append(status)
        mark = {PASS: "通过", FAIL: "未通过", NA: "不适用"}[status]
        lines.append(f"〔{label}：{mark}〕{measured}")
        if note:
            notes.append(f"{label}：{note}")
    status = FAIL if FAIL in statuses else (NA if all(s == NA for s in statuses) else PASS)
    return status, "\n".join(lines), "\n".join(notes)[:1500]


# ---------------------------------------------------------------- P15-1


def check_perf(ctx):
    return composite([
        ("B1/B2 光栅", lambda: accept_p4.check_perf(ctx)),
        ("B2 全功能 + DLSS", lambda: accept_p7.check_perf(ctx)),
        ("B3 虚拟化几何", lambda: accept_p8.check_perf(ctx)),
        ("B2/B4 混合", lambda: accept_p9.check_perf(ctx)),
        ("B2/B3 实时路径追踪与多帧生成", lambda: accept_p10.check_perf(ctx)),
        ("B5 对象压力", lambda: accept_p6.check_b5(ctx)),
        ("B6 角色", lambda: accept_p11.check_perf(ctx)),
        ("B7 开放世界", lambda: accept_p12.check_b7(ctx)),
        ("卡顿", lambda: accept_p8.check_stutter(ctx)),
        ("DirectStorage 吞吐", lambda: accept_p8.check_throughput(ctx)),
        ("显存预算", lambda: accept_p8.check_pressure(ctx)),
        ("帧生成倍率", lambda: accept_p5.check_frame_generation(ctx)),
        ("启动", lambda: accept_p1.check_startup(ctx)),
        ("TS 热重载", lambda: accept_p2.check_ts_reload(ctx)),
        ("Slang 热重载", lambda: accept_p2.check_shader_reload(ctx)),
        ("打包版着色器卡顿", lambda: accept_p14.check_hitches(ctx)),
    ])


# ---------------------------------------------------------------- P15-2


def check_quality(ctx):
    return composite([
        ("白炉", lambda: accept_p4.check_white_furnace(ctx)),
        ("B8 对 OpenPBR 参考", lambda: accept_p11.check_correctness(ctx)),
        ("光栅对参考", lambda: accept_p7.check_quality(ctx)),
        ("混合对参考", lambda: accept_p9.check_quality(ctx)),
        ("实时 PT 对参考", lambda: accept_p10.check_quality(ctx)),
        ("DLSS 对 16 倍超采样", lambda: accept_p5.check_quality(ctx)),
        ("时间稳定性", lambda: accept_p5.check_stability(ctx)),
        ("混合模式时间稳定性", lambda: accept_p9.check_stability(ctx)),
        ("LOD 过渡", lambda: accept_p8.check_lod_transition(ctx)),
        ("黄金图回归", lambda: accept_p4.check_goldens(ctx)),
    ])


# ---------------------------------------------------------------- P15-3


def check_warnings(ctx):
    problems = []
    for config in ("debug", "dev", "profile", "shipping"):
        rc, data, out = A.build_config(ctx, config)
        if rc != 0 or data.get("warnings") != 0:
            problems.append(f"{config}: 退出码 {rc}，警告 {data.get('warnings')}")
    if problems:
        return FAIL, "；".join(problems), ""
    return PASS, "Debug、Dev、Profile、Shipping 四种配置的引擎自有代码 /W4 /WX 零警告（第三方代码不计）", ""


def check_asan(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rc, data, text = nova(ctx, "build", "--config", "asan", "--target", "nova_tests", timeout=5400)
    if rc != 0 or not data or data.get("warnings") != 0:
        return FAIL, f"Asan 配置构建失败或有警告（退出码 {rc}）", text[-500:]
    exe = ctx.clone / "build" / "asan" / "bin" / "nova_tests.exe"
    env = dict(os.environ, ASAN_OPTIONS="detect_leaks=0")
    proc = subprocess.run([str(exe)], capture_output=True, encoding="utf-8", errors="replace", timeout=1800, cwd=ctx.clone, env=env)
    out = proc.stdout + proc.stderr
    m = re.search(r"test cases:\s*(\d+) \|\s*(\d+) passed \| (\d+) failed", out)
    if proc.returncode != 0 or "AddressSanitizer" in out or not m or m[3] != "0":
        return FAIL, f"AddressSanitizer 构建的单元测试未通过（退出码 {proc.returncode}）", out[-600:]
    assertions = re.search(r"assertions:\s*(\d+)", out)
    return PASS, (f"Asan 配置（Dev 优化 + /fsanitize=address，引擎与第三方静态库全部插桩）构建零警告；nova_tests {m[1]} 个测试用例"
                  f"（{assertions[1] if assertions else '?'} 条断言）全部通过，AddressSanitizer 零报告"), "运行时 clang_rt.asan_dynamic-x86_64.dll 由 CMake 复制到可执行文件旁；Windows 上 ASan 不做泄漏检测，泄漏由 D3D12 存活对象检查和 NV-LEAK 句柄检查覆盖"


def check_soak_file(ctx):
    return accept_p14.check_soak(ctx)


def check_stability(ctx):
    return composite([
        ("调试层与 GPU 验证", lambda: composite([
            ("干净退出", lambda: accept_p1.check_clean_exit(ctx)),
            ("GPU 验证", lambda: accept_p1.check_gbv(ctx)),
            ("示例零错误", lambda: accept_p2.check_validation(ctx)),
            ("退出时存活对象", lambda: accept_p5.check_clean_shutdown(ctx)),
            ("模式切换", lambda: accept_p10.check_mode_switch(ctx)),
        ])),
        ("ASan 单元测试", lambda: check_asan(ctx)),
        ("浸泡测试", lambda: check_soak_file(ctx)),
        ("编译警告", lambda: check_warnings(ctx)),
        ("脚本错误不退出", lambda: accept_p2.check_error_recovery(ctx)),
    ])


# ---------------------------------------------------------------- P15-4


def check_ai(ctx):
    base = ctx.clone / "bench" / "ai-tasks"
    results = json.loads((base / "results.json").read_text(encoding="utf-8"))["tasks"]
    tasks = sorted(p.name for p in base.iterdir() if p.is_dir() and (p / "task.md").exists() and (p / "check.py").exists())
    missing = [t for t in tasks if t not in results]
    passed = [t for t in tasks if results.get(t, {}).get("passed")]
    rate = len(passed) / len(tasks) if tasks else 0
    readme = ctx.clone / "demos" / "ai-game" / "README.md"
    if len(tasks) < 20 or missing or rate < 0.85:
        return FAIL, f"{len(tasks)} 个任务，通过 {len(passed)}（{rate:.0%}），缺运行结果 {missing}（要求 ≥ 20 个、≥ 85%）", ""
    if not readme.exists():
        return FAIL, "demos/ai-game/README.md 不存在（需要写明新会话从零制作的过程）", ""
    failed = [t for t in tasks if t not in passed]
    return PASS, f"{len(tasks)} 个 AI 任务，在没有先前上下文的新会话里通过 {len(passed)} 个（{rate:.0%}）；另有旗舰演示 3（AI 从零制作的游戏）", f"未通过：{failed or '无'}"


# ---------------------------------------------------------------- P15-5


def check_demo(ctx, project):
    spec = DEMOS[project]
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    path = ctx.clone / project
    if not (path / "nova.json").exists() or not (path / "README.md").exists():
        return FAIL, f"{project} 缺少 nova.json 或 README.md", ""
    rc, data, text = nova(ctx, "check", project, timeout=600)
    if rc != 0:
        return FAIL, f"`nova check {project}` 失败：{text[-300:]}", ""
    rows = []
    for mode in spec["modes"]:
        rc, result, e = run_engine(path, ["headless=1", "hot=0", "ctl=0", "seed=1", f"frames={spec['frames']}", "validation=on", f"mode={mode}"], ctx.clone, timeout=1800)
        if rc != 0 or not result:
            return FAIL, f"{project} 在 {mode} 模式下运行失败（退出码 {rc}）：{e[-300:]}", ""
        v = result.get("validation", {})
        if v.get("errors") != 0 or v.get("live_objects") != 0 or result.get("script", {}).get("faulted"):
            return FAIL, f"{project} 在 {mode} 模式下：验证错误 {v.get('errors')}，存活对象 {v.get('live_objects')}，脚本出错 {result.get('script', {}).get('faulted')}", ""
        rows.append(mode)
    rc, data, text = nova(ctx, "test", project, timeout=3600)
    if rc != 0:
        return FAIL, f"`nova test {project}` 失败：{text[-400:]}", ""
    report, err = accept_p14.packaged(ctx, project, "--verify")
    if err:
        return err
    v = report.get("verify", {})
    if not v.get("ok"):
        return FAIL, f"{project} 的包自检失败：{v}", ""
    recorded = record_demo(ctx, project)
    _demo_report[project] = {"title": spec["title"], "modes": rows, "size_mb": report["size_mb"], "files": report["files"], "flip": v.get("flip_mean"), "recording": recorded}
    return PASS, (f"{spec['title']}：{'、'.join(rows)} 三种/多种模式带调试层各运行 {spec['frames']} 帧零错误零存活对象；`nova test` 通过；"
                  f"打包 {report['size_mb']} MB、{report['files']} 个文件，复制到干净目录后自检通过（FLIP {v.get('flip_mean')}）；录像 {recorded}"), f"README：{project}/README.md"


def record_demo(ctx, project):
    """A contact sheet of a deterministic recording per mode, copied to docs/acceptance/P15-demos/. Returns the file names."""
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    name = Path(project).name
    made = []
    for mode in DEMOS[project]["modes"]:
        rc, data, text = nova(ctx, "record", project, "frames=240", "fps=60", f"mode={mode}", timeout=1800)
        sheet = Path((data or {}).get("contact", ""))
        if rc == 0 and sheet.exists():
            target = OUT_DIR / f"{name}-{mode}.png"
            shutil.copyfile(sheet, target)
            made.append(target.name)
            video = Path((data or {}).get("video") or "")
            if video.is_file():
                # The decoder of Media Foundation reads the file back: every recorded frame must come out.
                check = subprocess.run([str(ctx.clone / "build" / "dev" / "bin" / "nova_mp4.exe"), "--verify", str(video)], capture_output=True, text=True)
                if check.returncode == 0 and '"frames":240' in check.stdout.replace(" ", ""):
                    shutil.copyfile(video, OUT_DIR / f"{name}-{mode}.mp4")
                    made.append(f"{name}-{mode}.mp4")
    return "、".join(made) or "无"


def write_demo_report():
    lines = ["# 旗舰演示验收报告（P15-5）", "", "每个演示：`nova check`、三种实时模式（光栅、混合、实时路径追踪；AI 游戏为光栅与混合）带调试层与 GPU 验证运行、`nova test`、`nova package --verify`、"
             "确定性录像（`nova record`，240 帧：拼图给 AI 看，H.264 mp4 给人看，由 Windows Media Foundation 编码，不需要 ffmpeg）。", ""]
    for project, r in _demo_report.items():
        lines += [f"## {r['title']}（`{project}`）", "", f"- 模式：{'、'.join(r['modes'])}", f"- 包：{r['size_mb']} MB，{r['files']} 个文件，自检 FLIP {r['flip']}",
                  f"- 录像（拼图与 mp4）：{r['recording']}（`docs/acceptance/P15-demos/`）", f"- 说明：[`{project}/README.md`](../../{project}/README.md)", ""]
    (REPO / "docs" / "acceptance" / "P15-demos.md").write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")


def check_demos(ctx):
    parts = [(p, (lambda p=p: check_demo(ctx, p))) for p in DEMOS]
    result = composite(parts)
    write_demo_report()
    return result


# ---------------------------------------------------------------- P15-6


def check_audit(ctx):
    report, err = accept_p14.packaged(ctx, "demos/open-world", "--verify")
    if err:
        return err
    out = REPO / "docs" / "acceptance" / "P15-audit.md"
    rc, data, text = nova(ctx, "audit", "--package", report["out"], "--out", str(out), timeout=600)
    if rc != 0 or not data:
        return FAIL, f"`nova audit` 失败：{text[-500:]}", ""
    versions = (ctx.clone / "third_party" / "VERSIONS.md").read_text(encoding="utf-8")
    gitmodules = (ctx.clone / ".gitmodules").read_text(encoding="utf-8")
    unlisted = [p for p in re.findall(r"path = (\S+)", gitmodules) if Path(p).name not in versions and p not in versions]
    if unlisted:
        return FAIL, f"这些子模块没有记在 third_party/VERSIONS.md：{unlisted}", ""
    c = data["classes"]
    return PASS, (f"开放世界演示的包（{data['files']} 个文件）全部归类：编译自本仓库 {c.get('built', 0)}、开源预编译二进制 {c.get('prebuilt', 0)}（版本和哈希锁定）、"
                  f"§10.3 列出的闭源 {c.get('closed', 0)}、游戏数据 {c.get('data', 0)}；{data['submodules']} 个静态链接的开源依赖都有源码（子模块）"), "报告：docs/acceptance/P15-audit.md；预编译开源二进制不入库的偏离见 ADR 0018"


# ---------------------------------------------------------------- P15-7


def check_docs(ctx):
    root = ctx.clone
    problems = []
    total, no_doc, no_example = coverage(root)
    if no_doc or no_example:
        problems.append(f"{len(no_doc)} 个导出缺 JSDoc、{len(no_example)} 个函数/类/常量缺示例：{'；'.join((no_doc + no_example)[:6])}")
    modules = [m["name"] for m in json.loads((root / "engine" / "modules.json").read_text(encoding="utf-8"))["modules"]]
    no_arch = [m for m in modules if not (root / "docs" / "architecture" / f"{m}.md").exists()]
    placeholder = [m for m in modules if "占位" in (root / "engine" / m / "README.md").read_text(encoding="utf-8")]
    if no_arch or placeholder:
        problems.append(f"缺架构文档 {no_arch}；README 仍写着占位 {placeholder}")
    agents = (root / "AGENTS.md").read_text(encoding="utf-8")
    needed = ["nova fetch", "nova build", "nova run", "nova test", "nova check", "nova lint", "nova doctor", "nova accept", "nova bench", "nova package", "nova audit", "nova record", "nova ctl", "nova crash"]
    absent = [c for c in needed if c not in agents]
    if absent or "v1.0" not in agents:
        problems.append(f"AGENTS.md 缺少命令 {absent} 或没有写 v1.0")
    for demo in DEMOS:
        if not (root / demo / "README.md").exists():
            problems.append(f"{demo} 没有 README.md")
    if not list((root / "docs" / "decisions").glob("0018-*.md")):
        problems.append("没有 ADR 0018")
    if problems:
        return FAIL, "；".join(problems), ""
    return PASS, (f"lib/nova（含子目录）的 {total} 个导出全部有 JSDoc，所有函数、类、常量都有示例（在 examples/templates/bench/demos/tests 里被使用，或 JSDoc 带 @example）；"
                  f"{len(modules)} 个模块都有架构文档且 README 无占位；AGENTS.md 列出全部命令；三个演示都有 README"), ""


# ---------------------------------------------------------------- P15-8


def check_tests(ctx):
    return accept_p14.check_tests(ctx)


def p15_checks(ctx):
    yield ("P15-1", "全部性能指标", "§11.2 的全部指标在同一个构建上同时达成（每个基准重新测量）", lambda: check_perf(ctx))
    yield ("P15-2", "全部画质指标", "§11.3 的全部指标同时达成", lambda: check_quality(ctx))
    yield ("P15-3", "全部稳定性指标", "§11.4 的全部指标同时达成（含 ASan 单元测试和 2 小时浸泡）", lambda: check_stability(ctx))
    yield ("P15-4", "AI 易用性", "≥ 20 个 AI 任务，通过率 ≥ 85%", lambda: check_ai(ctx))
    yield ("P15-5", "旗舰演示", "三个演示全部可运行、可打包，有录像和验收报告", lambda: check_demos(ctx))
    yield ("P15-6", "透明度", "除 §10.3 的闭源组件外，所有运行的代码在仓库中都有源码（依赖审计报告）", lambda: check_audit(ctx))
    yield ("P15-7", "文档", "每个公共 API 有 JSDoc 和示例；每个模块有架构文档；AGENTS.md 完整", lambda: check_docs(ctx))
    yield ("P15-8", "测试", "C++ 与 TS 测试通过（含全部历史黄金图和三个演示的测试）", lambda: check_tests(ctx))
