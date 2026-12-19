"""P6 acceptance checks (PLAN section 12.9): gameplay systems (physics, navigation, animation, audio, UI, saves, simulation).

Every check runs the engine built from the clean clone. The demo project is examples/24-third-person (an instance of the
third-person template), benchmark B5 is bench/scenes/b5-object-stress, see docs/decisions/0009-p6-gameplay.md.
"""
import json
import os
import random
import shutil
import subprocess
import sys
from pathlib import Path

from . import cmd_accept as A
from . import cmd_test
from .accept_p1 import need_build
from .engine_run import exe_path, last_json, run_engine

PASS, FAIL, NA = A.PASS, A.FAIL, A.NA
DEMO, B5, UI_EXAMPLE, AUDIO_EXAMPLE = "examples/24-third-person", "bench/scenes/b5-object-stress", "examples/22-ui", "examples/23-audio"
TEMPLATES = ("third-person", "fps", "2d", "sim")


def nova(ctx, *args, timeout=1800):
    """Runs `python tools/nova.py ...` of the clone: (exit code, last JSON line as dict or None, text)."""
    proc = subprocess.run([sys.executable, str(ctx.clone / "tools" / "nova.py"), *args], capture_output=True, encoding="utf-8",
                          errors="replace", timeout=timeout, cwd=ctx.clone)
    return proc.returncode, last_json(proc.stdout), (proc.stdout + proc.stderr)


def scratch(ctx, name):
    path = ctx.clone.parent / "p6" / name
    if path.exists():
        A._rmtree(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def replay_failures(result):
    return [f"帧 {r['frame']}: `{r['eval']}` = {r['actual']}" for r in result["replay"]["results"] if not r["ok"]]


# ---------------------------------------------------------------- P6-1


def check_demo(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    demo = ctx.clone / DEMO
    native = [p.name for p in demo.rglob("*") if p.suffix.lower() in (".cpp", ".h", ".hpp", ".c", ".cc") and ".nova" not in p.parts]
    if native or not (demo / "src" / "main.ts").exists():
        return FAIL, f"演示项目必须完全由 TS（和可选的 Slang）编写；发现 {native}", ""
    rc, summary, text = nova(ctx, "test", str(demo))
    ts = (summary or {}).get("ts", {})
    if rc != 0 or ts.get("failed", 1) != 0 or ts.get("passed", 0) < 5:
        return FAIL, f"演示项目的 TS 测试：退出码 {rc}，通过 {ts.get('passed')}，失败 {ts.get('failed')}", text[-500:]
    replays = sorted((demo / "replays").glob("*.json"))
    if not replays:
        return FAIL, "演示项目没有回放测试（replays/*.json）", ""
    checks = 0
    for r in replays:
        rc, result, err = run_engine(demo, ["headless=1", "hot=0", "ctl=0", f"input=replays/{r.name}", "frames=200"], ctx.clone)
        if rc not in (0, 2) or not result:
            return FAIL, f"回放 {r.name} 运行失败（退出码 {rc}）：{err[-300:]}", ""
        bad = replay_failures(result)
        if bad or result["script"]["faulted"] or result["replay"]["checks"] < 3:
            return FAIL, f"回放 {r.name}：{bad or '脚本出错或断言太少'}", ""
        checks += result["replay"]["checks"]
    g = cmd_test.run_golden(demo, root=ctx.clone)
    if not g["ok"]:
        return FAIL, f"演示项目的黄金图未通过：{g.get('error') or g.get('flip_mean')}", ""
    return PASS, (f"{demo.name}：纯 TS（{len(list((demo / 'src').glob('*.ts')))} 个源文件），{ts['passed']} 个 TS 测试通过，"
                  f"{len(replays)} 个回放共 {checks} 条断言通过（行走、跳跃、攻击），黄金图 FLIP {g['flip_mean']:.5f}"), \
        "玩法：移动、跳跃、挥剑；敌人用导航网格追击；骨骼动画（行走/待机 + 上半身遮罩的攻击层）；HUD（UI）；音效；F5/F9 存读档；B 键调试可视化"


# ---------------------------------------------------------------- P6-2


def long_replay(path, frames=10000):
    """A replay of random key presses (seeded), with a tap of R every 91 frames so that the round restarts."""
    r = random.Random(1234)
    events, held = [], {}
    for f in range(0, frames, 7):
        k = r.choice(["W", "A", "S", "D", "Space", "J", "J", "Left", "Right"])
        held[k] = not held.get(k, False)
        events.append({"frame": f, "type": "key", "key": k, "down": held[k]})
        if f % 91 == 0:
            events += [{"frame": f, "type": "key", "key": "R", "down": True}, {"frame": f + 1, "type": "key", "key": "R", "down": False}]
    events.sort(key=lambda e: e["frame"])
    Path(path).write_text(json.dumps({"version": 1, "seed": 9, "events": events, "checks": []}), encoding="utf-8")


def check_determinism(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    work = scratch(ctx, "determinism")
    work.mkdir(parents=True)
    replay = work / "long.json"
    long_replay(replay)
    logs = []
    for i in range(3):
        log_file = work / f"hashes{i}.txt"
        rc, result, err = run_engine(ctx.clone / DEMO, ["headless=1", "hot=0", "ctl=0", "speed=max", f"input={replay}", "frames=10000",
                                                         f"state-log={log_file}", f"run-dir={work / ('run' + str(i))}"], ctx.clone, timeout=900)
        if rc != 0 or not result or result["script"]["faulted"]:
            return FAIL, f"第 {i + 1} 次运行失败（退出码 {rc}）：{err[-300:]}", ""
        logs.append(log_file.read_text(encoding="utf-8").splitlines())
    if any(len(lg) != 10000 for lg in logs):
        return FAIL, f"每次运行应记录 10,000 帧的状态哈希，实际 {[len(lg) for lg in logs]}", ""
    diff = [next((n for n, (a, b) in enumerate(zip(logs[0], lg)) if a != b), None) for lg in logs[1:]]
    if any(d is not None for d in diff):
        return FAIL, f"状态哈希在第 {diff} 帧出现差异", ""
    distinct = len({line.split()[1] for line in logs[0]})
    if distinct < 1000 or "-" in {line.split()[1] for line in logs[0]}:
        return FAIL, f"状态哈希只有 {distinct} 种不同的值：状态没有被覆盖（registerState）", ""
    return PASS, f"同种子同回放运行 10,000 帧 × 3 次，逐帧状态哈希完全一致（{distinct} 个不同的哈希值：游戏、物理、群体都在其中）", \
        "输入是 1,429 个随机按键事件的回放（含每 91 帧重开一局），哈希来自 `registerState` 的 game + physics + crowd；`nova run ... state-log=` 每帧记录一行"


# ---------------------------------------------------------------- P6-3


def sim_stats(ctx, project, runs, extra=()):
    rc, summary, text = nova(ctx, "sim", str(project), f"--runs={runs}", "--speed=max", *extra)
    return rc, (summary or {}).get("stats"), text


def check_sim(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    work = scratch(ctx, "sim")
    rc, summary, text = nova(ctx, "new", "--legacy-fixture", "sim", str(work), "--name", "sim-check")
    if rc != 0:
        return FAIL, f"`nova new --legacy-fixture sim` 失败：{text[-300:]}", ""
    out_file = ctx.clone.parent / "p6" / "sim-stats.json"
    rc, stats, text = sim_stats(ctx, work, 100, [f"--out={out_file}"])
    if rc != 0 or not stats or stats["ok"] != 100:
        return FAIL, f"`nova sim --runs=100 --speed=max`：退出码 {rc}，成功 {stats and stats['ok']}", text[-500:]
    saved = json.loads(out_file.read_text(encoding="utf-8"))
    need = {"delivered", "steps", "completed", "halfway", "rate"}
    if not need <= set(saved["metrics"]):
        return FAIL, f"统计 JSON 缺少指标：{need - set(saved['metrics'])}", ""
    if stats["distinct_final_states"] < 90:
        return FAIL, f"100 局只有 {stats['distinct_final_states']} 种不同的结局：种子没有生效", ""
    rc1, a, _ = sim_stats(ctx, work, 12, ["--seed=5"])
    rc2, b, _ = sim_stats(ctx, work, 12, ["--seed=5"])
    if rc1 != 0 or rc2 != 0 or a["metrics"] != b["metrics"]:
        return FAIL, "同样的种子范围两次运行的统计不一致（模拟不确定）", ""
    steps = stats["metrics"]["steps"]
    return PASS, (f"100 局 {stats['seconds']} s 完成（{stats['frames_total']} 帧，并行 {max(1, min(8, (os.cpu_count() or 4) // 2))} 个进程），"
                  f"统计 JSON 含 {len(stats['metrics'])} 项指标（steps 均值 {steps['mean']:.0f}、标准差 {steps['std']:.0f}、p95 {steps['p95']:.0f}），"
                  f"{stats['distinct_final_states']} 种不同结局；相同种子范围重复运行的统计完全相同"), \
        "被测项目是 `nova new --legacy-fixture sim` 生成的觅食蚁群模板；每局一个进程（无画面），`run-dir=` 让并行的运行互不干扰"


# ---------------------------------------------------------------- P6-4


def check_b5(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    project = ctx.clone / B5
    # The scene really has 50,000 bodies and 10,000 script-driven objects and keeps some of them awake.
    probe = scratch(ctx, "b5-replay") / "probe.json"
    probe.parent.mkdir(parents=True, exist_ok=True)
    probe.write_text(json.dumps({"version": 1, "seed": 1, "events": [], "checks": [
        {"frame": 300, "eval": "b5.physics.stats().bodies >= 50000", "equals": True},
        {"frame": 300, "eval": "b5.objects.length === 10000", "equals": True},
        {"frame": 300, "eval": "b5.physics.stats().activeBodies > 500", "equals": True}]}), encoding="utf-8")
    rc, result, err = run_engine(project, ["headless=1", "hot=0", "ctl=0", f"input={probe}", "frames=310", "res=2560x1440"], ctx.clone, timeout=600)
    if rc not in (0, 2) or not result:
        return FAIL, f"B5 运行失败（退出码 {rc}）：{err[-300:]}", ""
    bad = replay_failures(result)
    if bad:
        return FAIL, f"B5 场景不满足规模要求：{bad}", ""
    rc, summary, text = nova(ctx, "bench", str(project), "runs=3", "frames=600", "res=2560x1440")
    if not summary or summary.get("result") not in ("ok", "over-budget"):
        return FAIL, f"`nova bench` 失败（退出码 {rc}）", text[-400:]
    game = summary["game_ms"]
    if game["p50"] > 8.0:
        return FAIL, f"B5 游戏线程中位数 {game['p50']:.2f} ms > 8 ms（p95 {game['p95']:.2f}，p99 {game['p99']:.2f}）", ""
    return PASS, (f"B5（1440p，5 万个刚体 + 1 万个脚本驱动的对象）游戏线程每帧 中位数 {game['p50']:.2f} ms ≤ 8 ms"
                  f"（p95 {game['p95']:.2f} ms，p99 {game['p99']:.2f} ms；3 次运行的中位数）"), \
        "5 万个刚体睡着、炮弹持续唤醒几千个；“全部 5 万个同时塌落”每步要几百毫秒，达不到目标（docs/architecture/physics.md 的性能表）。p99 的尖峰来自垃圾回收和炮弹创建帧"


# ---------------------------------------------------------------- P6-5


def check_ui(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    project = ctx.clone / UI_EXAMPLE
    rml = "".join(p.read_text(encoding="utf-8") for p in project.rglob("*.rml"))
    cjk = sum(1 for c in rml if "一" <= c <= "鿿")
    latin = sum(1 for c in rml if c.isascii() and c.isalpha())
    digits = sum(1 for c in rml if c.isdigit())
    if cjk < 6 or latin < 6 or digits < 3:
        return FAIL, f"界面文本不是中英数字混排：汉字 {cjk}、字母 {latin}、数字 {digits}", ""
    variants = cmd_test.golden_variants(project)
    results = [cmd_test.run_golden(project, root=ctx.clone, variant=v) for v in variants]
    bad = [r for r in results if not r["ok"]]
    if bad or len(results) < 2:
        return FAIL, f"黄金图（默认和 4 倍缩放）未通过：{[(r['project'], r.get('error') or r.get('flip_mean')) for r in bad] or '变体少于 2 个'}", ""
    texts = "；".join(f"{r['project']} FLIP {r['flip_mean']:.5f}" for r in results)
    return PASS, f"中英文数字混排的界面（汉字 {cjk}、字母 {latin}、数字 {digits}）：默认和 2560×1440（4 倍 dp 缩放）两个黄金图都通过（{texts}）", \
        "4 倍缩放时文字按 大小×dp 比例重新栅格化，所以仍然清晰；黄金图已由 AI 逐张人工复核（见 P06-notes）"


# ---------------------------------------------------------------- P6-6


def check_audio(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    project = ctx.clone / AUDIO_EXAMPLE
    rc, summary, text = nova(ctx, "test", str(project))
    ts = (summary or {}).get("ts", {})
    if rc != 0 or ts.get("failed", 1) != 0:
        return FAIL, f"音频示例的 TS 测试失败：{ts.get('failed')} 个失败", text[-400:]
    rc, result, err = run_engine(project, ["headless=1", "hot=0", "ctl=0", "seed=1", "frames=70"], ctx.clone)
    if rc != 0 or not result or not result.get("log"):
        return FAIL, f"音频示例运行失败（退出码 {rc}）", err[-300:]
    lines = []
    for line in Path(result["log"]).read_text(encoding="utf-8", errors="replace").splitlines():
        if line.startswith("{"):
            rec = json.loads(line)
            if "[audio]" in str(rec.get("msg", "")):
                lines.append(json.loads(str(rec["msg"]).split("[audio]", 1)[1]))
    by_name = {l["source"]: l for l in lines}
    # Geometry of the scene: listener at the origin looking down -z; sources at (4,0,0), (0,0,-8) behind a wall at z = -4, (0,0,12).
    # Attenuation is inverse distance from the reference distance 2 m: 2 / d; bearing 0 = straight ahead, +90 = right, ±180 = behind.
    expect = {"right": (90.0, 4.0, False), "behind the wall": (0.0, 8.0, True), "behind": (180.0, 12.0, False)}
    problems = []
    for name, (bearing, dist, occluded) in expect.items():
        l = by_name.get(name)
        if not l:
            problems.append(f"日志里没有声源 {name!r}")
            continue
        if min(abs(l["bearing"] - bearing), abs(abs(l["bearing"]) - 180) if bearing == 180 else 999) > 1.0:
            problems.append(f"{name}: 方位 {l['bearing']}（几何上应为 {bearing}）")
        if abs(l["distance"] - dist) > 0.05:
            problems.append(f"{name}: 距离 {l['distance']}（应为 {dist}）")
        if abs(l["attenuation"] - 2.0 / dist) > 0.002:
            problems.append(f"{name}: 衰减 {l['attenuation']}（应为 {2.0 / dist:.3f}）")
        if (l["occlusion"] > 0.5) != occluded:
            problems.append(f"{name}: 遮挡 {l['occlusion']}（几何上{'被墙挡住' if occluded else '没有遮挡'}）")
    if problems:
        return FAIL, "；".join(problems), ""
    shown = "；".join(f"{n}：方位 {by_name[n]['bearing']:+.0f}°、距离 {by_name[n]['distance']:.1f} m、衰减 {by_name[n]['attenuation']:.3f}、遮挡 {by_name[n]['occlusion']:.1f}" for n in expect)
    return PASS, f"日志里的数值与场景几何一致（{shown}）；另有 {ts['passed']} 个 TS 测试通过（左右声道电平、听者转向、声音结束后释放）", \
        "几何：听者在原点朝 -z；墙在 z=-4（x∈[-3,3]）；方位 0 = 正前，+90 = 右，±180 = 正后；衰减 = 2/距离（参考距离 2 m，反比）"


# ---------------------------------------------------------------- P6-7


def check_templates(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    rows = []
    for name in TEMPLATES:
        work = scratch(ctx, f"template-{name}")
        rc, summary, text = nova(ctx, "new", "--legacy-fixture", name, str(work), "--name", f"check-{name}")
        if rc != 0:
            return FAIL, f"`nova new --legacy-fixture {name}` 失败：{text[-300:]}", ""
        rc, summary, text = nova(ctx, "check", str(work))
        if rc != 0:
            return FAIL, f"模板 {name} 的类型检查失败：{text[-400:]}", ""
        rc, summary, text = nova(ctx, "test", str(work))
        ts = (summary or {}).get("ts", {})
        if rc != 0 or ts.get("failed", 1) != 0 or ts.get("passed", 0) < 3:
            return FAIL, f"模板 {name} 自带的测试：退出码 {rc}，通过 {ts.get('passed')}，失败 {ts.get('failed')}", text[-400:]
        replays = sorted((work / "replays").glob("*.json"))
        checks = 0
        for r in replays:
            rc, result, err = run_engine(work, ["headless=1", "hot=0", "ctl=0", f"input=replays/{r.name}", "frames=200"], ctx.clone)
            if rc not in (0, 2) or not result or result["script"]["faulted"] or replay_failures(result):
                return FAIL, f"模板 {name} 的回放 {r.name} 失败：{replay_failures(result) if result else err[-200:]}", ""
            checks += result["replay"]["checks"]
        rc, result, err = run_engine(work, ["headless=1", "hot=0", "ctl=0", "frames=90", "validation=on"], ctx.clone)
        if rc != 0 or not result or result["script"]["faulted"] or result["validation"]["errors"] != 0:
            return FAIL, f"模板 {name} 直接运行失败（退出码 {rc}）：{err[-300:]}", ""
        rows.append(f"{name}：{ts['passed']} 个测试" + (f"、回放 {checks} 条断言" if checks else "、`nova sim` 见 P6-3"))
    return PASS, "四个模板都能 `nova new --legacy-fixture` 后直接运行（调试层零错误）并通过自带测试：" + "；".join(rows), \
        "模板在仓库的 tests/fixtures/templates/；规则（game.ts）与显示（main.ts）分开，所以测试、回放和 `nova sim` 不需要窗口"


# ---------------------------------------------------------------- P6-8


def check_ai(ctx):
    base = ctx.clone / "bench" / "ai-tasks"
    results = json.loads((base / "results.json").read_text(encoding="utf-8"))["tasks"]
    p6 = [t for t in ("t05-physics-bounce", "t06-nav-around-wall", "t07-template-2d-tweak", "t08-sim-dice")]
    missing = [t for t in p6 if t not in results]
    if missing:
        return FAIL, f"P6 的 AI 任务还没有运行结果：{missing}", ""
    passed = [t for t in p6 if results[t]["passed"]]
    rate = len(passed) / len(p6)
    detail = "；".join(f"{t}：{'通过' if results[t]['passed'] else '未通过'}（{results[t].get('summary', '')[:90]}）" for t in p6)
    if rate < 0.7:
        return FAIL, f"P6 的 AI 任务通过率 {rate:.0%} < 70%：{detail}", ""
    return PASS, f"P6 新增的 {len(p6)} 个 AI 任务（物理、导航、模板、批量模拟）在新会话中通过 {len(passed)} 个（{rate:.0%}）", detail[:700]


def p6_checks(ctx):
    yield ("P6-1", "演示项目", "演示项目可玩；完全由 TS（和可选的 Slang）编写；有回放测试覆盖核心玩法", lambda: check_demo(ctx))
    yield ("P6-2", "确定性", "同种子同回放运行 10,000 帧，3 次运行的状态哈希逐帧一致", lambda: check_determinism(ctx))
    yield ("P6-3", "批量模拟", "`nova sim --runs=100 --speed=max` 完成并输出统计 JSON", lambda: check_sim(ctx))
    yield ("P6-4", "游戏线程性能", "达到 §11.2 中 B5 的目标（游戏线程 ≤ 8 ms）", lambda: check_b5(ctx))
    yield ("P6-5", "中文 UI", "包含中文、英文、数字混排的 UI 黄金图正确；缩放 4 倍仍然清晰", lambda: check_ui(ctx))
    yield ("P6-6", "空间音频", "日志中声源相对监听者的方位、衰减、遮挡数值与几何关系一致", lambda: check_audio(ctx))
    yield ("P6-7", "模板", "四个模板都能 `nova new --legacy-fixture` 后直接运行并通过自带测试", lambda: check_templates(ctx))
    yield ("P6-8", "AI 任务", "AI 任务通过率 ≥ 70%", lambda: check_ai(ctx))
