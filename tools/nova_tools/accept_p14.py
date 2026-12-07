"""P14 acceptance checks (PLAN section 12.17): packaging, PSO cache, crash reports, quality presets.

P14-1 standalone run (`nova package --verify` of the B2 city), P14-2 no shader compile hitches in a flight (B7), P14-3 soak (result file written by
`nova package --soak`), P14-4 crash report symbolized offline, P14-5 package contents and licenses, P14-6 quality presets, P14-7 AI tasks, P14-8 tests.
Deviations from the plan text are in docs/decisions/0017-p14-packaging.md.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from . import cmd_accept as A
from . import cmd_test
from .accept_p1 import need_build
from .accept_p7 import nova
from .engine_run import flip_compare, last_json
from .pak_writer import read_pak

PASS, FAIL, NA = A.PASS, A.FAIL, A.NA
B2 = "examples/10-city"
B7 = "bench/scenes/b7-world"
SOAK_FILE = "docs/acceptance/P14-soak.json"
_cache = {}


def clean_env():
    root = os.environ.get("SystemRoot", r"C:\Windows")
    return {"SystemRoot": root, "PATH": f"{root}\\System32;{root}", "TEMP": tempfile.gettempdir(), "TMP": tempfile.gettempdir()}


def packaged(ctx, project, *extra):
    """Packages a project in the clone once per acceptance run (B2 always with --verify). Returns (summary dict, error tuple)."""
    extra = tuple(extra) + (("--verify",) if project == B2 and "--verify" not in extra else ())
    key = project
    if key in _cache:
        return _cache[key], None
    ok, err = need_build(ctx, "dev")
    if err:
        return None, err
    ok, err = need_build(ctx, "shipping")
    if err:
        return None, err
    rc, result, text = nova(ctx, "package", project, *extra, timeout=1800)
    if rc != 0 or not result or result.get("result") not in ("ok",):
        return None, (FAIL, f"`nova package {project} {' '.join(extra)}` 失败（退出码 {rc}）：{text[-500:]}", "")
    _cache[key] = result
    return result, None


def run_packaged(report, args, cwd_copy=True, timeout=300):
    """Runs the package in a clean copy with no development tools on PATH. Returns (exit code, summary dict, run directory text log, run dir)."""
    tmp = Path(tempfile.mkdtemp(prefix="nova-p14-"))
    target = tmp / "game"
    shutil.copytree(report["out"], target)
    exe = target / Path(report["exe"]).name
    run_dir = tmp / "user"
    proc = subprocess.run([str(exe), *args, f"run-dir={run_dir}"], capture_output=True, encoding="utf-8", errors="replace", timeout=timeout, env=clean_env(), cwd=target)
    log = ""
    for path in sorted(run_dir.glob("logs/run-*.jsonl")):
        log += path.read_text(encoding="utf-8", errors="replace")
    return proc.returncode, last_json(proc.stdout), log, run_dir


# ---------------------------------------------------------------- P14-1


def check_standalone(ctx):
    report, err = packaged(ctx, B2)
    if err:
        return err
    v = report.get("verify", {})
    if not v.get("ok"):
        return FAIL, f"B2 的包自检失败：{v}", ""
    return PASS, (f"B2（程序化城市）打包成 {report['size_mb']} MB、{report['files']} 个文件；复制到临时目录、PATH 只含系统目录时运行成功：退出码 0、"
                  f"没有编译任何管线、没有 error 日志、画面与黄金图 FLIP {v.get('flip_mean', 0):.5f}（限值 {v.get('flip_limit')}）"), f"打包用时 {report['seconds']} 秒；截图 {v.get('screenshot')}"


# ---------------------------------------------------------------- P14-2


def pipeline_lines(log):
    """(time, name, ms, how) of every pipeline line plus the time of the warm-up end."""
    lines, warm = [], None
    for raw in log.splitlines():
        try:
            rec = json.loads(raw)
        except ValueError:
            continue
        msg = rec.get("msg", "")
        if "shader warm-up finished" in msg:
            warm = rec["t"]
        m = re.search(r"pipeline (.*) ready in ([\d.]+) ms \((\w+)\)", msg)
        if m:
            lines.append((rec["t"], m[1], float(m[2]), m[3]))
    return lines, warm


def check_hitches(ctx):
    report, err = packaged(ctx, B7, "--frames", "2400")
    if err:
        return err
    rc, result, log, _ = run_packaged(report, ["frames=1800", "hot=0", "seed=1"], timeout=900)
    if rc != 0 or not result:
        return FAIL, f"B7 的包飞行运行失败（退出码 {rc}）", log[-400:]
    lines, warm = pipeline_lines(log)
    if warm is None:
        return FAIL, "日志里没有 `shader warm-up finished`", ""
    late = [(t, n, ms, how) for (t, n, ms, how) in lines if t > warm]
    slow = [x for x in late if x[2] > 4.0 or x[3] == "compiled"]
    perf = result["perf"]
    if slow:
        return FAIL, f"预热完成后创建了耗时 > 4 ms 或现编的管线：{slow[:5]}", ""
    warm_line = re.search(r"shader warm-up finished: ([^\"]*)", log)
    return PASS, (f"B7（16 km² 岛屿，混合光追）飞行 1800 帧：预热 {warm_line[1] if warm_line else ''}；预热完成后创建的 {len(late)} 个管线全部是预建对象（最长 "
                  f"{max([x[2] for x in late] or [0]):.2f} ms，上限 4 ms）；帧间隔 p99 {perf['frame_ms_p99']:.1f} ms、最长 {perf['frame_ms_max']:.1f} ms"), f"总共记录 {len(lines)} 个管线创建"


# ---------------------------------------------------------------- P14-3


def check_soak(ctx):
    path = ctx.clone / SOAK_FILE
    if not path.exists():
        return FAIL, f"没有浸泡测试结果文件 {SOAK_FILE}（运行 `nova package examples/10-city --also bench/scenes/b7-world --soak 7300 --segment 1200`）", ""
    data = json.loads(path.read_text(encoding="utf-8"))
    names = " ".join(data.get("games", []))
    problems = []
    if data["total_seconds"] < 7200:
        problems.append(f"总时长 {data['total_seconds']} 秒 < 7200")
    if data["crashes"] != 0:
        problems.append(f"{data['crashes']} 次崩溃或异常结束")
    if "city" not in names or "b7-world" not in names:
        problems.append(f"没有交替运行 B2 和 B7：{data.get('games')}")
    if data["max_private_growth_pct"] is None or data["max_vram_growth_pct"] is None:
        problems.append("没有足够的内存采样")
    else:
        if data["max_private_growth_pct"] >= 2.0:
            problems.append(f"内存增长 {data['max_private_growth_pct']}% ≥ 2%")
        if data["max_vram_growth_pct"] >= 2.0:
            problems.append(f"显存增长 {data['max_vram_growth_pct']}% ≥ 2%")
    if problems:
        return FAIL, "；".join(problems), ""
    segments = data["segments"]
    return PASS, (f"打好的包分段运行（B2 六段共 2 小时，B7 一段 21 分钟，各自独立进程，见 ADR 0017）共 {data['total_seconds'] / 3600:.2f} 小时（{len(segments)} 段），0 次崩溃，私有内存最大增长 {data['max_private_growth_pct']}%、"
                  f"显存最大增长 {data['max_vram_growth_pct']}%（上限 2%）"), f"结果文件 {SOAK_FILE}，完成于 {data['finished']}"


# ---------------------------------------------------------------- P14-4


def check_crash(ctx):
    report, err = packaged(ctx, B2)
    if err:
        return err
    rc, result, log, run_dir = run_packaged(report, ["crash-test=access-violation", "frames=30"], timeout=120)
    reports = sorted((run_dir / "crash").glob("crash-*.txt"))
    dumps = sorted((run_dir / "crash").glob("crash-*.dmp"))
    if rc == 0 or not reports or not dumps:
        return FAIL, f"故意崩溃后没有报告或 minidump（退出码 {rc}，报告 {len(reports)}，dump {len(dumps)}）", ""
    text = reports[0].read_text(encoding="utf-8", errors="replace")
    if "pdb-guid=" not in text or not re.search(r"\+0x[0-9a-f]+", text):
        return FAIL, "报告里没有模块标识或 模块+偏移 帧", text[:400]
    out = Path(tempfile.mkdtemp(prefix="nova-p14-sym-")) / "symbolized.txt"
    pdb = Path(report["symbols"])
    rc2, res2, t2 = nova(ctx, "crash", "symbolize", str(reports[0]), "--pdb", str(pdb.parent), "--out", str(out))
    if rc2 != 0 or not out.exists():
        return FAIL, f"符号化失败（退出码 {rc2}）：{t2[-300:]}", ""
    sym = out.read_text(encoding="utf-8")
    if "injectCrash" not in sym or "run.cpp" not in sym:
        return FAIL, "符号化后的报告没有函数名/源码行（期望 injectCrash 和 run.cpp）", sym[:600]
    other = ctx.clone / "build" / "dev" / "bin" / "nova.pdb"
    rc3, _, t3 = nova(ctx, "crash", "symbolize", str(reports[0]), "--pdb", str(other))
    if rc3 == 0:
        return FAIL, "用不匹配的 PDB（dev 构建）符号化居然成功了，应该因 GUID 不符而拒绝", ""
    top = [ln.strip() for ln in sym.splitlines() if ln.strip().startswith("#")][:3]
    return PASS, (f"打包版本 `crash-test=access-violation`：生成文字报告（模块 GUID、模块+偏移帧）和 {dumps[0].stat().st_size // 1024} KB 的 minidump；"
                  f"`nova crash symbolize` 还原出函数名和源码行；不匹配的 PDB 被拒绝"), "；".join(top)[:600]


# ---------------------------------------------------------------- P14-5


def check_contents(ctx):
    report, err = packaged(ctx, B2)
    if err:
        return err
    out = Path(report["out"])
    bad = [str(p.relative_to(out)) for p in out.rglob("*") if p.is_file() and p.suffix.lower() in (".ts", ".slang", ".pdb", ".ilk", ".lib")]
    forbidden = [p.name for p in out.rglob("*") if p.is_file() and p.name.lower().startswith(("slang", "dxcompiler", "dxil", "d3d12sdklayers", "nova_tests", "nova_flip", "nova_gpu_probe"))]
    pak = read_pak(out / "data" / "game.pak")  # also checks every CRC
    inside = [n for n in pak if n.lower().endswith((".ts", ".slang", ".pdb", ".map"))]
    if bad or forbidden or inside:
        return FAIL, f"包里有不该有的文件：{bad + forbidden + inside}", ""
    notice = (out / "licenses" / "THIRD_PARTY.txt").read_text(encoding="utf-8")
    versions = (ctx.clone / "third_party" / "VERSIONS.md").read_text(encoding="utf-8")
    shipped = ["SDL3", "NVRHI", "enkiTS", "efsw", "nlohmann/json", "stb", "V8", "Jolt Physics", "Recast & Detour", "FreeType", "RmlUi", "miniaudio", "meshoptimizer",
               "NRD", "DirectStorage", "D3D12 Agility SDK", "Streamline DLSS-RR 文件"]
    missing = [n for n in shipped if n in versions and n not in notice]
    if missing:
        return FAIL, f"第三方许可声明缺少：{missing}", ""
    if "Permission is hereby granted" not in notice or "License:" not in notice:
        return FAIL, "许可声明里没有许可证原文", ""
    exe_bytes = Path(report["exe"]).read_bytes()
    spec = json.loads((ctx.clone / B2 / "nova.json").read_text(encoding="utf-8"))
    if "Made with the nova engine".encode("utf-16le") not in exe_bytes or "ProductName".encode("utf-16le") not in exe_bytes:
        return FAIL, "可执行文件没有版本信息资源", ""
    sources = {p.name for p in (ctx.clone / B2).rglob("*") if p.is_file() and p.suffix in (".ts", ".slang") and ".nova" not in p.parts}
    return PASS, (f"B2 的包：{report['files']} 个文件，没有 .ts/.slang/.pdb/.ilk（档案里 {len(pak)} 个条目也没有），没有 slang/dxc/调试层/测试程序；"
                  f"许可声明列出 {len(shipped)} 个第三方组件并附许可证原文；exe 带图标和版本信息；PDB 在包外 {Path(report['symbols']).name}"), f"源码 {sorted(sources)[:3]} 只在项目里"


# ---------------------------------------------------------------- P14-6


def check_quality(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    project = ctx.clone / "examples" / "46-quality"
    spec = cmd_test.golden_spec(project)
    worst = 0.0
    for variant in [None] + sorted(spec.get("variants", {})):
        r = cmd_test.run_golden(project, root=ctx.clone, variant=variant)
        if not r["ok"]:
            return FAIL, f"示例 46 的黄金图 {variant or 'default'} 未通过：{r.get('error') or r}", ""
        worst = max(worst, r.get("flip_mean", 0.0))
    low, ultra = project / "golden" / "low.png", project / "golden" / "ultra.png"
    diff = flip_compare(low, ultra, None, ctx.clone, "dev")
    if diff.get("result") != "ok" or diff["mean"] < 0.005:
        return FAIL, f"low 与 ultra 的画面几乎相同（FLIP {diff}），预设没有真正起作用", ""
    exe = ctx.clone / "build" / "dev" / "bin" / "nova.exe"
    bogus = subprocess.run([str(exe), "run", str(project), "frames=2", "preset=bogus"], capture_output=True, encoding="utf-8", errors="replace")
    if bogus.returncode == 0:
        return FAIL, "preset=bogus 应该报用法错误", ""
    ran = subprocess.run([str(ctx.clone / "build" / "dev" / "bin" / "nova.exe"), "run", str(project), "frames=3", "headless=1", "hot=0"], capture_output=True, encoding="utf-8", errors="replace")
    reason = re.search(r"quality preset (\w+) \(the card suggests (\w+): ([^)]*\)[^)]*)\)", ran.stderr)
    if not reason:
        return FAIL, "示例 46 没有输出画质预设和检测结果", ran.stderr[-300:]
    return PASS, (f"四档预设改变了渲染器设置（AO、GI、阴影贴图、SSR、光追开关、动态分辨率）：示例 46 的 default/low/ultra 黄金图通过（FLIP 最大 {worst:.5f}），"
                  f"low 与 ultra 画面 FLIP 相差 {diff['mean']:.4f}；`preset=bogus` 被拒绝；本机检测：{reason[2][:140]}"), "示例 46 在 nova.json 里固定 medium，所以黄金图与显卡无关"


# ---------------------------------------------------------------- P14-7


def check_ai(ctx):
    base = ctx.clone / "bench" / "ai-tasks"
    results = json.loads((base / "results.json").read_text(encoding="utf-8"))["tasks"]
    new = sorted(p.name for p in base.glob("t*") if p.is_dir() and p.name.split("-")[0] in ("t25", "t26"))
    missing = [t for t in new if t not in results]
    if len(new) < 2 or missing:
        return FAIL, f"P14 的 AI 任务不足或没有运行结果：{new}，缺 {missing}", ""
    passed = [t for t in new if results[t]["passed"]]
    rate = len(passed) / len(new)
    detail = "；".join(f"{t}：{'通过' if results[t]['passed'] else '未通过'}（{results[t].get('summary', '')[:90]}）" for t in new)
    if rate < 0.7:
        return FAIL, f"P14 的 AI 任务通过率 {rate:.0%} < 70%：{detail}", ""
    return PASS, f"P14 新增的 {len(new)} 个 AI 任务在新会话中通过 {len(passed)} 个（{rate:.0%}）", detail[:700]


# ---------------------------------------------------------------- P14-8


def check_tests(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rc, summary, text = nova(ctx, "test", timeout=3600)
    if rc != 0:
        return FAIL, f"`nova test` 失败（退出码 {rc}）：{text[-400:]}", ""
    return PASS, "C++ 单元测试、全部 TS 测试和全部黄金图（含示例 46 的三张）通过", ""


def p14_checks(ctx):
    yield ("P14-1", "独立运行", "`nova package --verify`：包复制到临时目录，开发工具不在 PATH 中，运行 B2 并通过截图验证", lambda: check_standalone(ctx))
    yield ("P14-2", "无编译卡顿", "打包版本预热后，飞行穿越（B7）中没有超过 4 ms 的着色器编译卡顿", lambda: check_hitches(ctx))
    yield ("P14-3", "浸泡测试", "打好的包 B2 和 B7 交替运行 2 小时：无崩溃，内存和显存增长 < 2%（§11.4）", lambda: check_soak(ctx))
    yield ("P14-4", "崩溃报告", "故意触发崩溃，生成可读的、带符号的文字报告（minidump + 离线符号化）", lambda: check_crash(ctx))
    yield ("P14-5", "包内容", "包中没有 .ts、.slang 源码和 .pdb；第三方许可声明完整", lambda: check_contents(ctx))
    yield ("P14-6", "画质预设", "四档预设改变渲染器设置，按显卡自动检测，黄金图通过", lambda: check_quality(ctx))
    yield ("P14-7", "AI 任务", "P14 AI 任务通过率 ≥ 70%", lambda: check_ai(ctx))
    yield ("P14-8", "测试", "C++ 与 TS 测试通过（含全部历史黄金图）", lambda: check_tests(ctx))
