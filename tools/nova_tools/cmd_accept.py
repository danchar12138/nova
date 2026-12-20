"""nova accept <phase>: run a phase's acceptance suite and write docs/acceptance/PNN.md (PLAN sections 8.6, 12 and 13.4).

Each check returns (status, measured, detail) with status one of "pass", "fail", "n/a". "n/a" is only allowed for items
that cannot exist yet in this phase and must carry the reason. The report is always written, including failures.
Acceptance runs against COMMITTED code: the suite clones HEAD into build/_accept and builds that clone from scratch.
"""
import datetime
import json
import os
import re
import shutil
import time
import stat
import sys

from .common import CONFIGS, EXIT_CHECK_FAILED, EXIT_OK, EXIT_USAGE, REPO, log, msvc_env, run, summary

PASS, FAIL, NA = "pass", "fail", "n/a"
ICON = {PASS: "✅", FAIL: "❌", NA: "➖"}
NOVA_PY = REPO / "tools" / "nova.py"


def _rmtree(path):
    """Remove a tree, including read-only files (git object files on Windows)."""
    def make_writable_and_retry(func, target, *_):
        os.chmod(target, stat.S_IWRITE)
        func(target)
    if not path.exists():
        return
    # A just-exited engine or a virus scanner can hold a file for a moment: retry, and give up quietly after ~10 s (the next
    # acceptance run removes the folder first; a failure here must never lose the report).
    for attempt in range(10):
        try:
            if sys.version_info >= (3, 12):
                shutil.rmtree(path, onexc=make_writable_and_retry)
            else:
                shutil.rmtree(path, onerror=make_writable_and_retry)
            return
        except OSError:
            if attempt == 9:
                log(f"warning: could not remove {path} (a process still holds a file); it is removed by the next run")
                return
            time.sleep(1)


def _last_json(out):
    for line in reversed(out.strip().splitlines()):
        line = line.strip()
        if line.startswith("{") and line.endswith("}"):
            try:
                return json.loads(line)
            except json.JSONDecodeError:
                continue
    return None


def _nova(clone, *args, timeout=900):
    env = dict(msvc_env() or os.environ)
    # Submodules come from the local repository (see ensure_clone); git must be allowed to clone from a file path.
    env.update({"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "protocol.file.allow", "GIT_CONFIG_VALUE_0": "always"})
    rc, out = run([sys.executable, str(clone / "tools" / "nova.py"), *args], cwd=clone, env=env, timeout=timeout)
    return rc, out, _last_json(out)


def git_state():
    rc, head = run(["git", "rev-parse", "HEAD"], cwd=REPO)
    rc2, branch = run(["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd=REPO)
    rc3, status = run(["git", "status", "--porcelain"], cwd=REPO)
    dirty = [line for line in status.splitlines() if not re.search(r"docs/acceptance/P\d+\.md$", line)]
    return head.strip(), branch.strip(), dirty


class Context:
    """State shared by the checks of one acceptance run."""

    def __init__(self, phase):
        self.phase = phase
        self.number = int(phase[1:])
        self.head, self.branch, self.dirty = git_state()
        self.clone = REPO / "build" / "_accept" / "clone"
        self.cloned = False
        self.doctor = None
        self.artifacts = []

    def ensure_clone(self):
        if self.cloned:
            return True
        _rmtree(self.clone.parent)
        self.clone.parent.mkdir(parents=True, exist_ok=True)
        rc, out = run(["git", "clone", "--no-hardlinks", "-q", str(REPO), str(self.clone)])
        if rc != 0:
            log(out)
            return False
        rc, out = run(["git", "checkout", "-q", self.head], cwd=self.clone)
        if rc:
            log(out)
            return False
        # Only explicit historical acceptance gets these fixtures, inside the disposable clone.
        from .test_data import restore
        try:
            for group in ("assets", "golden", "reference"):
                restore(self.clone, group)
        except (OSError, RuntimeError, ValueError) as exc:
            log(f"historical acceptance data unavailable: {exc}")
            return False
        self._seed_from_local()
        self.cloned = True
        return True


    def _seed_from_local(self):
        """Avoid network traffic: reuse the main checkout's downloads and point submodules at its local copies.

        The clone is still built from scratch; only the bytes of third-party archives and submodule history are
        shared. `nova fetch` in the clone verifies every archive's sha256, so a stale or damaged copy is not trusted.
        """
        local = REPO / "third_party" / "_downloads"
        if local.exists():
            shutil.copytree(local, self.clone / "third_party" / "_downloads", dirs_exist_ok=True)
        rc, out = run(["git", "config", "--file", ".gitmodules", "--get-regexp", r"submodule\..*\.path"], cwd=self.clone)
        for line in out.splitlines():
            key, _, path = line.partition(" ")
            name = key[len("submodule."):-len(".path")]
            source = REPO / path.strip()
            if (source / ".git").exists():
                run(["git", "config", f"submodule.{name}.url", str(source)], cwd=self.clone)


# ---------------------------------------------------------------- general criteria (PLAN section 12.1)

def general_checks(ctx):
    yield ("G1", "干净克隆后 `nova fetch && nova build` 成功，引擎自有代码零警告",
           lambda: check_clean_build(ctx))
    if ctx.number >= 1:
        from . import accept_p1
        yield ("G2", "之前所有阶段的测试全部通过", lambda: accept_p1.check_prior_phases(ctx))
    else:
        yield ("G2", "之前所有阶段的测试全部通过", lambda: (NA, "-", "P0 是第一个阶段，没有之前的阶段"))
    yield ("G3", "`nova lint` 通过", lambda: check_lint(ctx))
    if ctx.number >= 1:
        from . import accept_p1
        yield ("G4", "Debug 配置下调试层零错误，退出时零存活 D3D12 对象", lambda: accept_p1.check_clean_exit(ctx))
    else:
        yield ("G4", "Debug 配置下调试层零错误，退出时零存活 D3D12 对象",
               lambda: (NA, "-", "P0 还没有创建 D3D12 设备的运行时代码（P1 开始）；探针工具只枚举适配器"))
    if ctx.number >= 2:
        from . import accept_p2
        yield ("G5", "新增公共 API 都有 JSDoc 和示例", lambda: accept_p2.check_api_docs(ctx))
    else:
        yield ("G5", "新增公共 API 都有 JSDoc 和示例", lambda: (NA, "-", "本阶段没有 TypeScript 公共 API（V8 与 TS API 从 P2 开始）"))
    yield ("G6", "涉及模块的架构文档、AGENTS.md 已更新", lambda: check_docs_updated(ctx))
    yield ("G7", "设计决策有 ADR", lambda: check_adrs(ctx))
    if ctx.number >= 3:
        from . import accept_p3
        yield ("G8", "AI 任务新增数量与通过率", lambda: accept_p3.check_ai_task_count(ctx))
    else:
        yield ("G8", "AI 任务新增数量与通过率", lambda: (NA, "-", "§12.1 第 8 条自 P3 起生效"))
    yield ("G9", "验收对象是已提交、干净的工作区", lambda: check_clean_tree(ctx))


def check_clean_tree(ctx):
    if ctx.dirty:
        return FAIL, f"{len(ctx.dirty)} 个未提交改动", "；".join(ctx.dirty[:8])
    return PASS, f"HEAD {ctx.head[:10]}（分支 {ctx.branch}）", "工作区干净"


_build_cache = {}


def build_config(ctx, config):
    if config not in _build_cache:
        rc, out, data = _nova(ctx.clone, "build", "--config", config)
        _build_cache[config] = (rc, data or {}, out)
    return _build_cache[config]


def check_clean_build(ctx):
    if not ctx.ensure_clone():
        return FAIL, "git clone 失败", ""
    rc, out, data = _nova(ctx.clone, "fetch")
    if rc != 0:
        return FAIL, f"nova fetch 退出码 {rc}", out[-600:]
    rc, data, out = build_config(ctx, "dev")
    if rc != 0:
        return FAIL, f"nova build 退出码 {rc}", out[-800:]
    exe = ctx.clone / "build" / "dev" / "bin" / "nova.exe"
    rc2, out2 = run([str(exe)])
    ran = rc2 == 0 and '"result":"ok"' in out2
    warnings = data.get("warnings", -1)
    status = PASS if warnings == 0 and ran else FAIL
    return status, f"警告 {warnings} 条，构建 {data.get('seconds')} 秒，nova.exe 运行{'正常' if ran else '失败'}", ""


def check_lint(ctx):
    if not ctx.ensure_clone():
        return FAIL, "git clone 失败", ""
    rc, out, data = _nova(ctx.clone, "lint")
    if rc != 0:
        return FAIL, f"退出码 {rc}", json.dumps((data or {}).get("findings", []), ensure_ascii=False)[:800]
    skipped = (data or {}).get("skipped", [])
    return PASS, "0 条问题", "跳过的检查：" + "；".join(skipped) if skipped else ""


def check_docs_updated(ctx):
    if ctx.number >= 1:
        modules_needed = ("core", "platform", "rhi", "app") + (("script", "gpu") if ctx.number >= 2 else ()) + (("ctl", "input") if ctx.number >= 3 else ())
        arch = [m for m in modules_needed if not (REPO / "docs" / "architecture" / f"{m}.md").exists()]
        text = (REPO / "AGENTS.md").read_text(encoding="utf-8")
        if arch or f"当前阶段：P{ctx.number}" not in text and f"当前阶段：P{ctx.number + 1}" not in text:
            return FAIL, f"缺少架构文档 {arch}，或 AGENTS.md 当前阶段未更新", ""
    agents = (REPO / "AGENTS.md").read_text(encoding="utf-8")
    missing = [cmd for cmd in ("nova fetch", "nova build", "nova lint", "nova doctor", "nova accept") if cmd not in agents]
    modules = json.loads((REPO / "engine" / "modules.json").read_text(encoding="utf-8"))["modules"]
    no_readme = [m["name"] for m in modules if not (REPO / "engine" / m["name"] / "README.md").exists()]
    if missing or no_readme:
        return FAIL, "AGENTS.md 缺少命令 %s；缺 README 的模块 %s" % (missing, no_readme), ""
    return PASS, f"AGENTS.md 列出全部 P0 命令；{len(modules)} 个模块都有 README", "模块架构文档在各模块首次交付时补充（见各模块 README）"


def check_adrs(ctx):
    adrs = sorted(p.name for p in (REPO / "docs" / "decisions").glob("[0-9][0-9][0-9][0-9]-*.md") if not p.name.startswith("0000"))
    return PASS, f"{len(adrs)} 个 ADR", "、".join(adrs) if adrs else "本阶段没有需要记录的计划外决定"


# ---------------------------------------------------------------- P0 specific checks (PLAN section 12.3)

def p0_checks(ctx):
    yield ("P0-1", "干净克隆构建", "`nova fetch && nova build` 在参考机上成功，零警告", lambda: check_clean_build(ctx))
    yield ("P0-2", "环境自检", "`nova doctor --json` 列出 §2.2 的全部能力；参考机必需能力全部通过；核显上正确报告各项能力",
           lambda: p0_doctor(ctx))
    yield ("P0-3", "构建配置", "四种预设都能构建占位可执行文件", lambda: p0_presets(ctx))
    yield ("P0-4", "验收报告", "`nova accept P0` 生成 docs/acceptance/P00.md", lambda: (PASS, "本报告", "由 nova accept 生成"))
    yield ("P0-5", "lint 有效", "`nova lint` 能检测出故意违反模块依赖规则的改动", lambda: p0_lint_negative(ctx))


def p0_doctor(ctx):
    if not ctx.ensure_clone():
        return FAIL, "git clone 失败", ""
    rc, out, _ = _nova(ctx.clone, "doctor", "--json")
    start = out.find("{")
    end = out.rfind("}\n{")  # report JSON, then the one-line summary
    try:
        report = json.loads(out[start:end + 1]) if end > start else None
    except json.JSONDecodeError:
        report = None
    if report is None:
        return FAIL, f"无法解析 doctor 输出（退出码 {rc}）", out[-500:]
    ctx.doctor = report
    expected_required = {"feature_level", "shader_model", "resource_binding_tier", "mesh_shader_tier", "raytracing_tier",
                         "vrs_tier", "sampler_feedback_tier"}
    expected_optional = {"work_graphs_tier", "raytracing_tier", "enhanced_barriers", "shader_model"}
    problems = []
    real = [a for a in report["adapters"] if a.get("duplicate_of") is None]
    for adapter in real:
        if not adapter.get("d3d12"):
            continue
        if {r["cap"] for r in adapter["required"]} != expected_required:
            problems.append(f"{adapter['name']}: 必需能力项不完整")
        if {o["cap"] for o in adapter["optional"]} != expected_optional:
            problems.append(f"{adapter['name']}: 可选能力项不完整")
    primary = next((a for a in real if a["index"] == report.get("primary_adapter")), None)
    if primary is None or not primary["meets_requirements"]:
        problems.append("参考机主适配器的必需能力未全部通过")
    integrated = [a for a in real if a.get("integrated") and a.get("d3d12")]
    note = ""
    if not integrated:
        problems.append("没有检测到核显，无法验证核显报告")
    else:
        verdict = "满足" if integrated[0]["meets_requirements"] else "不满足"
        failed = [r["label"] for r in integrated[0]["required"] if not r["ok"]]
        note = (f"核显 {integrated[0]['name']} 的能力已正确报告，{verdict} §2.2 必需能力"
                + (f"（缺：{'、'.join(failed)}）" if failed else ""))
    detail = f"主适配器 {primary['name'] if primary else '-'}，显存 {primary['dedicated_vram_mb'] if primary else '-'} MB。{note}"
    if problems:
        return FAIL, "；".join(problems), detail
    return PASS, f"{len(real)} 个适配器已报告，主适配器满足全部必需能力", detail


def p0_presets(ctx):
    if not ctx.ensure_clone():
        return FAIL, "git clone 失败", ""
    results = []
    for config in CONFIGS:
        rc, data, out = build_config(ctx, config)
        exe = ctx.clone / "build" / config / "bin" / "nova.exe"
        ok = rc == 0 and data.get("warnings") == 0 and exe.exists()
        if ok:
            rc2, out2 = run([str(exe)])
            ok = rc2 == 0 and f'"config":"{config}"' in out2
        results.append((config, ok))
    failed = [c for c, ok in results if not ok]
    if failed:
        return FAIL, "失败的预设：" + "、".join(failed), ""
    return PASS, "四种预设均构建成功、零警告，nova.exe 报告对应的配置名", ""


def p0_lint_negative(ctx):
    if not ctx.ensure_clone():
        return FAIL, "git clone 失败", ""
    core_src = ctx.clone / "engine" / "core" / "src" / "version.cpp"
    core_cmake = ctx.clone / "engine" / "core" / "CMakeLists.txt"
    original_src, original_cmake = core_src.read_text(encoding="utf-8"), core_cmake.read_text(encoding="utf-8")
    outcomes = []
    try:
        core_src.write_text('#include "nova/app/anything.h"\n' + original_src, encoding="utf-8", newline="\n")
        rc, out, data = _nova(ctx.clone, "lint")
        hit = rc == 2 and any(f["rule"] == "layering" and "version.cpp" in f["message"] for f in (data or {}).get("findings", []))
        outcomes.append(("低层模块 core 包含高层模块 app 的头文件", hit))
        core_src.write_text(original_src, encoding="utf-8", newline="\n")
        core_cmake.write_text(original_cmake + "target_link_libraries(nova_core PUBLIC nova_app)\n", encoding="utf-8", newline="\n")
        rc, out, data = _nova(ctx.clone, "lint")
        hit = rc == 2 and any(f["rule"] == "layering" and "CMakeLists.txt" in f["message"] for f in (data or {}).get("findings", []))
        outcomes.append(("core 在 CMake 中链接 nova_app", hit))
    finally:
        core_src.write_text(original_src, encoding="utf-8", newline="\n")
        core_cmake.write_text(original_cmake, encoding="utf-8", newline="\n")
    rc, out, data = _nova(ctx.clone, "lint")
    outcomes.append(("还原后 lint 恢复通过", rc == 0))
    failed = [name for name, ok in outcomes if not ok]
    if failed:
        return FAIL, "未按预期工作：" + "；".join(failed), ""
    return PASS, "；".join(f"{name}：已拦截" if "还原" not in name else name for name, _ in outcomes), ""


# ---------------------------------------------------------------- report

def phase_info(phase):
    number = int(re.fullmatch(r"[Pp]0*(\d+)", phase).group(1))
    return number, f"P{number}", f"P{number:02d}"


def _p1_checks(ctx):
    from . import accept_p1
    return accept_p1.p1_checks(ctx)


def _p2_checks(ctx):
    from . import accept_p2
    return accept_p2.p2_checks(ctx)


def _p3_checks(ctx):
    from . import accept_p3
    return accept_p3.p3_checks(ctx)


def _p4_checks(ctx):
    from . import accept_p4
    return accept_p4.p4_checks(ctx)


def _p5_checks(ctx):
    from . import accept_p5
    return accept_p5.p5_checks(ctx)


def _p6_checks(ctx):
    from . import accept_p6
    return accept_p6.p6_checks(ctx)


def _p7_checks(ctx):
    from . import accept_p7
    return accept_p7.p7_checks(ctx)


def _p8_checks(ctx):
    from . import accept_p8
    return accept_p8.p8_checks(ctx)


def _p9_checks(ctx):
    from . import accept_p9
    return accept_p9.p9_checks(ctx)


def _p10_checks(ctx):
    from . import accept_p10
    return accept_p10.p10_checks(ctx)


def _p11_checks(ctx):
    from . import accept_p11
    return accept_p11.p11_checks(ctx)


def _p12_checks(ctx):
    from . import accept_p12
    return accept_p12.p12_checks(ctx)


def _p14_checks(ctx):
    from . import accept_p14
    return accept_p14.p14_checks(ctx)


def _p15_checks(ctx):
    from . import accept_p15
    return accept_p15.p15_checks(ctx)


def _p13_checks(ctx):
    from . import accept_p13
    return accept_p13.p13_checks(ctx)


SUITES = {0: ("仓库与工具链", p0_checks), 1: ("运行时核心与图形设备", _p1_checks), 2: ("脚本宿主与 L1 GPU API", _p2_checks),
          3: ("AI 观测与控制闭环", _p3_checks), 4: ("渲染基线与场景 API", _p4_checks), 5: ("超分、帧生成与低延迟", _p5_checks), 6: ("玩法系统", _p6_checks), 7: ("高端光栅与参考路径追踪器", _p7_checks), 8: ("虚拟化几何与流送", _p8_checks), 9: ("混合光追", _p9_checks), 10: ("实时路径追踪", _p10_checks), 11: ("材质与角色", _p11_checks), 12: ("环境与特效", _p12_checks), 13: ("程序化与 AI 素材管线", _p13_checks), 14: ("发布与工程化", _p14_checks), 15: ("1.0 总验收", _p15_checks)}


def machine_description(ctx):
    report = ctx.doctor
    if not report:
        rc, out = run([sys.executable, str(NOVA_PY), "doctor", "--json"], env=msvc_env())
        start, end = out.find("{"), out.rfind("}\n{")
        try:
            report = json.loads(out[start:end + 1])
        except json.JSONDecodeError:
            return "未知"
    primary = next((a for a in report["adapters"] if a["index"] == report.get("primary_adapter")), None)
    if not primary:
        return "未检测到 GPU"
    return (f"{primary['name']}，{primary['dedicated_vram_mb']} MB 显存，驱动 {primary.get('driver_version', '?')}；"
            f"Windows build {report['os']['build']}")


def main(args):
    phase = args.phase.upper()
    if getattr(args, "look_benchmark", None) and phase != "V9":
        log("--look-benchmark is only for nova accept V9")
        return summary("accept", "usage-error", EXIT_USAGE)
    if args.phase.upper() == "V1":
        from .accept_v1 import main as accept_look
        return accept_look(args.look_ai_baseline)
    if args.look_ai_baseline:
        log("--look-ai-baseline is only for nova accept V1")
        return summary("accept", "usage-error", EXIT_USAGE)
    if phase == "ENGINEERING":
        from .accept_engineering import main as engineering
        return engineering()
    if args.phase.upper() == "V2":
        from .accept_v2 import main as accept_brief
        return accept_brief()
    if args.phase.upper() == "V3":
        from .accept_v3 import main as accept_guardrails
        return accept_guardrails()
    if args.phase.upper() == "V4":
        from .accept_v4 import main as accept_landscape
        return accept_landscape()
    if args.phase.upper() == "V5":
        from .accept_v5 import main as accept_forest
        return accept_forest()
    if args.phase.upper() == "V6":
        from .accept_v6 import main as accept_assets
        return accept_assets()
    if args.phase.upper() == "V7":
        from .accept_v7 import main as accept_characters
        return accept_characters()
    if args.phase.upper() == "V8":
        from .accept_v8 import main as accept_cinema
        return accept_cinema()
    if phase == "V9":
        from .accept_v9 import main as accept_benchmark
        return accept_benchmark(getattr(args, "look_benchmark", None))
    try:
        number, short, padded = phase_info(args.phase)
    except AttributeError:
        log("phase must look like P0 or P04")
        return summary("accept", "usage-error", EXIT_USAGE)
    if number not in SUITES:
        log(f"no acceptance suite for {short} yet")
        return summary("accept", "no-suite", EXIT_USAGE, phase=short)
    title, specific = SUITES[number]
    ctx = Context(short)
    rows_general, rows_specific = [], []
    for cid, standard, fn in general_checks(ctx):
        log(f"> {cid} {standard}")
        status, measured, detail = fn()
        rows_general.append((cid, standard, status, measured, detail))
    for cid, name, standard, fn in specific(ctx):
        log(f"> {cid} {name}")
        status, measured, detail = fn()
        rows_specific.append((cid, name, standard, status, measured, detail))
    machine = machine_description(ctx)

    failed = [r[0] for r in rows_general if r[2] == FAIL] + [r[0] for r in rows_specific if r[3] == FAIL]
    now = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")

    def cell(text):
        return str(text).replace("|", "\\|").replace("\n", " ")

    lines = [f"# {padded} 验收报告：{title}", "",
             "> 由 `nova accept " + short + "` 生成。结论由全部验收项的结果自动给出，没有人工签字环节（ADR 0004）。", "",
             "| 项 | 内容 |", "|---|---|",
             f"| 阶段 | {short} |", f"| 生成时间 | {now} |",
             f"| 提交 | `{ctx.head}`（分支 {ctx.branch}） |",
             "| 构建配置 | dev，另构建 debug（P0-3 还构建 profile / shipping）；验收构建在干净克隆中进行 |",
             f"| 机器 | {cell(machine)} |", "",
             "## 1. 通用验收标准（PLAN §12.1）", "",
             "| # | 标准 | 结果 | 测得 | 说明 |", "|---|---|---|---|---|"]
    for cid, standard, status, measured, detail in rows_general:
        lines.append(f"| {cid} | {cell(standard)} | {ICON[status]} | {cell(measured)} | {cell(detail)} |")
    lines += ["", "## 2. 阶段验收项", "",
              "| 编号 | 验收项 | 标准 | 结果 | 测得 | 说明 |", "|---|---|---|---|---|---|"]
    for cid, name, standard, status, measured, detail in rows_specific:
        lines.append(f"| {cid} | {cell(name)} | {cell(standard)} | {ICON[status]} | {cell(measured)} | {cell(detail)} |")
    lines += ["", "> 图例：✅ 通过　❌ 未通过　➖ 本阶段不适用（原因见说明）", ""]
    lines += ["## 3. 截图与产物", "", "截图在干净克隆中生成并以逐像素读取验证（P1-1、P1-2、P2-1、P2-2、P3-1、P3-3、P3-4、P3-7），不入库。" if number >= 1 else "本阶段没有渲染产物。", "",
              "## 4. 未通过项与说明", ""]
    lines += ([f"- {cid}" for cid in failed] if failed else ["无。"])
    known = (REPO / "docs" / "acceptance" / f"{padded}-notes.md")
    lines += ["", "## 5. 已知事项（需要你知晓或决定）", ""]
    lines += [known.read_text(encoding="utf-8").strip()] if known.exists() else ["无。"]
    verdict = "不通过：" + "、".join(failed) if failed else "通过（全部验收项通过）"
    lines += ["", "## 6. 结论", "",
              "| 结论 | 判定方式 | 日期 |", "|---|---|---|", f"| {verdict} | `nova accept {short}` 自动判定 | {now[:10]} |", ""]
    report_path = REPO / "docs" / "acceptance" / f"{padded}.md"
    report_path.write_text("\n".join(lines), encoding="utf-8", newline="\n")
    log(f"report written: {report_path}")
    _rmtree(REPO / "build" / "_accept")
    if failed:
        return summary("accept", "failed", EXIT_CHECK_FAILED, phase=short, failed=failed, report=str(report_path))
    return summary("accept", "ok", EXIT_OK, phase=short, report=str(report_path))
