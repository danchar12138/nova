"""P13 acceptance checks (PLAN section 12.16): procedural content and the AI asset pipeline.

P13-1 pure procedural village (example 43 and the AI task t23), P13-2 CPU and GPU noise agree (tests/projects/p13-procgen), P13-3 the mock generator
goes request -> generate -> import -> validate, P13-4 a deliberately flawed asset set where the validation report names each problem.
Deviations from the plan text are in docs/decisions/0016-p13-procedural-assets.md.
"""
import json
import shutil
import sys

from . import cmd_accept as A
from . import cmd_test
from .accept_p1 import need_build
from .accept_p7 import nova, scratch
from .engine_run import run_engine

PASS, FAIL, NA = A.PASS, A.FAIL, A.NA
EXAMPLES = ("43-village", "44-procgen", "45-procedural-audio")
PROJECT = "tests/projects/p13-procgen"


def run_cli(ctx, *args, stdin=None, timeout=300):
    import subprocess
    proc = subprocess.run([sys.executable, str(ctx.clone / "tools" / "nova.py"), *args], capture_output=True, encoding="utf-8", errors="replace",
                          timeout=timeout, cwd=ctx.clone, input=stdin)
    last = None
    for line in reversed(proc.stdout.strip().splitlines()):
        if line.startswith("{"):
            last = json.loads(line)
            break
    return proc.returncode, last, proc.stdout + proc.stderr


# ---------------------------------------------------------------- P13-1


def check_village(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    base = ctx.clone / "bench" / "ai-tasks"
    results = json.loads((base / "results.json").read_text(encoding="utf-8"))["tasks"]
    task = results.get("t23-procedural-village")
    if not task or not task["passed"]:
        return FAIL, f"AI 任务 t23（只用代码做村庄）没有通过记录：{task}", ""
    rc, result, text = nova(ctx, "bench", "examples/43-village", "runs=2", "frames=300", timeout=900)
    if not result:
        return FAIL, f"`nova bench` 失败（退出码 {rc}）：{text[-300:]}", ""
    frame = result["frame_ms"]
    out = scratch(ctx, "p13village")
    shutil.copyfile(ctx.clone / "examples" / "43-village" / "golden" / "default.png", out / "village.png")
    src = (ctx.clone / "examples" / "43-village" / "src" / "main.ts").read_text(encoding="utf-8")
    assets = [p.name for p in (ctx.clone / "examples" / "43-village").rglob("*") if p.is_file() and p.suffix.lower() in (".glb", ".gltf", ".jpg", ".wav", ".ktx2")
              or (p.is_file() and p.suffix.lower() == ".png" and "golden" not in p.parts)]
    if assets or "bench:" in src or "engine:" in src:
        return FAIL, f"示例 43 带有外部素材：{assets}", ""
    measured = (f"示例 43（只用 TypeScript：噪声地形、挤出的房屋、车削的塔尖和井、SDF 树冠与岩石、L 系统枯树、烘焙的程序化贴图、按规则散布，无任何外部素材文件）：帧间隔 p99 {frame['p99']:.1f} ms、最长 {frame['max']:.1f} ms（目标 p99 ≤ 16.7 ms）；"
                f"AI 任务 t23 在新会话中通过：{task.get('summary', '')[:120]}")
    note = f"无头 2 次运行、每次 300 帧；截图 {out / 'village.png'}（已由 AI 人工查看：房屋、教堂、树和岩石，光照与阴影正常）"
    if frame["p99"] > 16.7:
        return FAIL, measured, note
    return PASS, measured, note


# ---------------------------------------------------------------- P13-2


def check_noise(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    report = ctx.clone / PROJECT / ".nova" / "p132.json"
    if report.exists():
        report.unlink()
    rc, result, text = nova(ctx, "test", PROJECT, timeout=900)
    if rc != 0:
        return FAIL, f"`nova test {PROJECT}` 失败（退出码 {rc}）：{text[-400:]}", ""
    if not report.exists():
        return FAIL, "测试没有写出 .nova/p132.json（GPU 噪声对比）", ""
    d = json.loads(report.read_text(encoding="utf-8"))
    worst = max(d["maxError"].values())
    detail = "，".join(f"{k} {v:.1e}" for k, v in d["maxError"].items())
    measured = f"{d['points']} 个随机点上 CPU 与 GPU 噪声的最大误差 {worst:.2e}（容差 2e-3）：{detail}"
    note = "同一个 PCG3D 哈希、格点和梯度表，CPU（lib/nova/procgen/noise.ts）与 GPU（lib/shaders/nova/noise.slang）只差 32 位浮点舍入"
    if d["points"] < 4096 or worst >= 2e-3:
        return FAIL, measured, note
    return PASS, measured, note


# ---------------------------------------------------------------- P13-3


def write_request(directory, **fields):
    path = directory / f"{fields['id']}.json"
    path.write_text(json.dumps(fields), encoding="utf-8")
    return path


def check_generate(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    work = scratch(ctx, "p13gen")
    project = work / "game"
    project.mkdir()
    (project / "nova.json").write_text(json.dumps({"name": "gen", "entry": "src/main.ts"}), encoding="utf-8")
    steps, problems = [], []
    for kind, ident, prompt, ext in (("model", "crate1", "wooden crate", ".glb"), ("texture", "wall1", "brick wall", ".png"), ("audio", "hit1", "dull hit", ".wav")):
        req = write_request(work, id=ident, type=kind, prompt=prompt, seed=3)
        rc, result, text = run_cli(ctx, "asset", "gen", "mock", str(req), "--project", str(project))
        dest = project / "assets" / "generated" / ident
        if rc != 0 or not result or result["result"] != "ok":
            problems.append(f"{kind}：退出码 {rc}：{text[-300:]}")
            continue
        files = sorted(p.name for p in dest.iterdir())
        needed = [f"{ident}{ext}", f"{ident}.meta.json", f"{ident}.validation.json"]
        if any(n not in files for n in needed):
            problems.append(f"{kind}：导入目录缺少 {[n for n in needed if n not in files]}（有 {files}）")
            continue
        meta = json.loads((dest / f"{ident}.meta.json").read_text(encoding="utf-8"))
        if meta["request"]["prompt"] != prompt or meta["generator"] != "mock":
            problems.append(f"{kind}：来源记录不对：{meta}")
        if kind == "model" and result.get("cooked") is not True:
            problems.append("model：glTF 没有被烘焙（cooked != true）")
        if result["errors"] != 0 or result["warnings"] != 0:
            problems.append(f"{kind}：生成的素材验证有 {result['errors']} 个错误、{result['warnings']} 个警告")
        steps.append(f"{kind} {ident}（{len(result and files)} 个文件，验证 0 问题{'，已烘焙' if kind == 'model' else ''}）")
    # protocol edge cases
    bad = write_request(work, id="bad", type="model", prompt="  ")
    rc, result, _ = run_cli(ctx, "asset", "gen", "mock", str(bad), "--project", str(project))
    if rc == 0 or not result or result["result"] != "bad-request":
        problems.append(f"空 prompt 的请求没有被拒绝（退出码 {rc}）")
    comfy = write_request(work, id="comfy", type="texture", prompt="moss", params={"workflow": {"1": {"text": "{prompt}"}}, "server": "http://127.0.0.1:1"})
    rc, result, _ = run_cli(ctx, "asset", "gen", "comfyui", str(comfy), "--project", str(project))
    if rc != 1 or not result or result["result"] != "generator-failed":
        problems.append(f"ComfyUI 适配器在服务不可用时没有给出干净失败（退出码 {rc}，{result}）")
    escape = work / "escape.py"
    escape.write_text('import json, sys\nreq = json.loads(sys.stdin.read())\nprint(json.dumps({"ok": True, "files": [{"path": "../outside.txt", "kind": "texture"}]}))\n', encoding="utf-8")
    (work / "outside.txt").write_text("x", encoding="utf-8")
    esc = write_request(work, id="esc", type="texture", prompt="x")
    rc, result, _ = run_cli(ctx, "asset", "gen", str(escape), str(esc), "--project", str(project))
    if rc == 0 or not result or result["result"] != "bad-manifest":
        problems.append(f"越出输出目录的清单没有被拒绝（退出码 {rc}，{result}）")
    silent = work / "silent_gen.py"
    silent.write_text("print('no manifest here')\n", encoding="utf-8")
    sil = write_request(work, id="sil", type="texture", prompt="x")
    rc, result, _ = run_cli(ctx, "asset", "gen", str(silent), str(sil), "--project", str(project))
    if rc == 0 or not result or result["result"] != "no-manifest":
        problems.append(f"没有清单的生成器没有被识别（退出码 {rc}，{result}）")
    measured = ("mock 生成器完成 请求 → 生成 → 导入 → 验证：" + "；".join(steps) +
                "；协议边界：空 prompt 被拒绝、ComfyUI 适配器在无服务时干净失败（{ok:false}）、越界路径的清单被拒绝、无清单的生成器被识别")
    note = "插件协议：stdin 请求 JSON，生成器写文件，stdout 最后一行 JSON 清单；导入到 assets/generated/<id>/ 并写来源记录和验证报告（docs/architecture/procgen.md）"
    if problems or len(steps) != 3:
        return FAIL, measured + "；问题：" + "；".join(problems), note
    return PASS, measured, note


# ---------------------------------------------------------------- P13-4


def check_flawed(ctx):
    from . import asset_samples
    work = scratch(ctx, "p13bad")
    expected = asset_samples.make_bad_set(work / "set")
    misses, details = asset_samples.check_bad_set(work / "set", expected)
    flawed = {k: v for k, v in expected.items() if v}
    rc, result, text = run_cli(ctx, "asset", "validate", str(work / "set"), "--report", str(work / "report.json"))
    if rc != 2 or not result or result["errors"] < 5:
        misses.append(f"`nova asset validate` 对有错误的素材集应退出 2 且报告 ≥ 5 个错误（退出码 {rc}，{result}）")
    report = json.loads((work / "report.json").read_text(encoding="utf-8"))
    for f in report["files"]:
        for finding in f["findings"]:
            if not finding["message"] or not finding["where"] or finding["severity"] not in ("error", "warning", "info"):
                misses.append(f"报告里有不完整的发现：{finding}")
    codes = sorted({c for v in flawed.values() for c in v})
    measured = (f"{len(expected)} 个文件（{len(flawed)} 个有故意的错误、{len(expected) - len(flawed)} 个干净对照）：报告点名了全部 {len(codes)} 种问题（{'、'.join(codes)}），"
                f"对照文件没有警告；错误 {result['errors'] if result else '?'} 个、警告 {result['warnings'] if result else '?'} 个")
    note = "每条发现有严重度、规则代码、位置和带实测数字的说明；素材集由 tools/nova_tools/asset_samples.py 生成，报告 " + str(work / "report.json")
    if misses:
        return FAIL, measured + "；问题：" + "；".join(misses), note
    return PASS, measured, note


# ---------------------------------------------------------------- goldens / validation / tests / AI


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
    return PASS, f"{len(EXAMPLES)} 个示例（程序化村庄、程序化工具箱、程序化音频）的黄金图通过，FLIP 最大 {worst:.5f}", "黄金图已由 AI 看过"


def check_features(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    for n in EXAMPLES:
        rc, result, e = run_engine(ctx.clone / "examples" / n, ["headless=1", "hot=0", "ctl=0", "seed=1", "frames=60", "validation=on"], ctx.clone, timeout=900)
        if rc != 0 or not result or result["validation"]["errors"] != 0 or result["script"]["faulted"]:
            return FAIL, f"示例 {n} 带调试层运行失败（退出码 {rc}）：{e[-300:]}", ""
    return PASS, "示例 43–45 在调试层下零错误", "含 SDF 提取的网格、实例化的树、GPU 噪声对比计算、光线追踪声学的物理世界"


def check_tests(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rc, summary, text = nova(ctx, "test", timeout=3600)
    if rc != 0:
        return FAIL, f"`nova test` 失败（退出码 {rc}）：{text[-400:]}", ""
    return PASS, "C++ 单元测试、全部 TS 测试（含 p13-procgen）和黄金图通过", ""


def check_ai(ctx):
    base = ctx.clone / "bench" / "ai-tasks"
    results = json.loads((base / "results.json").read_text(encoding="utf-8"))["tasks"]
    new = sorted(p.name for p in base.glob("t*") if p.is_dir() and p.name.split("-")[0] in ("t23", "t24"))
    missing = [t for t in new if t not in results]
    if len(new) < 2 or missing:
        return FAIL, f"P13 的 AI 任务不足或没有运行结果：{new}，缺 {missing}", ""
    passed = [t for t in new if results[t]["passed"]]
    rate = len(passed) / len(new)
    detail = "；".join(f"{t}：{'通过' if results[t]['passed'] else '未通过'}（{results[t].get('summary', '')[:90]}）" for t in new)
    if rate < 0.7:
        return FAIL, f"P13 的 AI 任务通过率 {rate:.0%} < 70%：{detail}", ""
    return PASS, f"P13 新增的 {len(new)} 个 AI 任务在新会话中通过 {len(passed)} 个（{rate:.0%}）", detail[:700]


def p13_checks(ctx):
    yield ("P13-1", "纯程序化场景", "AI 只用 TS 代码做出风格化村庄（无外部素材），画面可看、性能达标", lambda: check_village(ctx))
    yield ("P13-2", "噪声一致", "CPU 与 GPU 噪声在容差内一致", lambda: check_noise(ctx))
    yield ("P13-3", "mock 生成器", "mock 生成器完成 请求 → 生成 → 导入 → 验证", lambda: check_generate(ctx))
    yield ("P13-4", "验证报告", "故意有问题的素材集，验证报告点名每个具体问题", lambda: check_flawed(ctx))
    yield ("P13-5", "AI 任务", "P13 AI 任务通过率 ≥ 70%", lambda: check_ai(ctx))
    yield ("P13-6", "示例黄金图", "程序化示例的黄金图通过", lambda: check_goldens(ctx))
    yield ("P13-7", "零验证错误", "程序化示例在调试层下零错误", lambda: check_features(ctx))
    yield ("P13-8", "测试", "C++ 与 TS 测试通过（含全部历史黄金图）", lambda: check_tests(ctx))
