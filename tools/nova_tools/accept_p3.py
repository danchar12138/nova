"""P3 acceptance checks (PLAN section 12.6): the AI observation and control loop.

Every check runs the engine built from the clean clone. Checks that drive a running game use the real control pipe.
"""
import json
import shutil
import statistics
import subprocess
import sys
import time
from pathlib import Path

from . import cmd_accept as A
from .accept_p1 import decode_png, need_build
from .engine_run import RunningEngine, flip_compare, run_engine

PASS, FAIL, NA = A.PASS, A.FAIL, A.NA
EXAMPLE = "examples/04-ctl-closed-loop"


def project(ctx, rel=EXAMPLE):
    return ctx.clone / rel


def orange_box(png_path):
    """Bounding box (x0, y0, x1, y1) of the orange square (255, 140, 26) in a screenshot, or None."""
    width, height, channels, rows = decode_png(png_path)
    xs, ys = [], []
    for y in range(0, height):
        row = rows[y]
        for x in range(0, width):
            r, g, b = row[x * channels], row[x * channels + 1], row[x * channels + 2]
            if r > 240 and 120 < g < 160 and b < 50:
                xs.append(x)
                ys.append(y)
    return (min(xs), min(ys), max(xs), max(ys)) if xs else None


def start(ctx, rel=EXAMPLE, extra=()):
    return RunningEngine(project(ctx, rel), ["headless=1", "fps=60", "hot=0", *extra], ctx.clone, "dev")


def check_closed_loop(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    engine = start(ctx)
    try:
        c = engine.ctl
        time.sleep(0.5)
        a = Path(c.call("screenshot", {"path": ".nova/shots/p31-before"})["path"])
        c.call("eval", {"code": "square.x = 900; square.y = 200"})
        time.sleep(0.25)
        b = Path(c.call("screenshot", {"path": ".nova/shots/p31-after"})["path"])
        box_a, box_b = orange_box(a), orange_box(b)
    finally:
        engine.finish()
    if not box_a or not box_b:
        return FAIL, f"截图中找不到橙色方块：前 {box_a}，后 {box_b}", ""
    ca = ((box_a[0] + box_a[2]) / 2, (box_a[1] + box_a[3]) / 2)
    cb = ((box_b[0] + box_b[2]) / 2, (box_b[1] + box_b[3]) / 2)
    if abs(ca[0] - 200) > 3 or abs(ca[1] - 360) > 3 or abs(cb[0] - 900) > 3 or abs(cb[1] - 200) > 3:
        return FAIL, f"方块中心 前 {ca}，后 {cb}，期望 (200,360) → (900,200)", ""
    return PASS, f"ctl eval 把方块从 {ca} 移到 {cb}，两张 ctl screenshot 的像素中心与期望一致（±3 px）", "全程通过命名管道 JSON-RPC"


def check_replay(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    proj = project(ctx)
    hashes, shots = [], []
    for i in range(3):
        rc, result, stderr = run_engine(proj, ["headless=1", "hot=0", "ctl=0", "input=replays/move-right.json", "autoshot=120"], ctx.clone)
        if rc != 0 or not result:
            return FAIL, f"第 {i + 1} 次回放失败（退出码 {rc}）", stderr[-400:]
        if result["replay"]["failed"] != 0 or result["replay"]["checks"] < 3:
            return FAIL, f"回放断言：{result['replay']}", ""
        hashes.append(result["state_hash"])
        copy = proj / ".nova" / "shots" / f"replay-{i}.png"
        shutil.copyfile(result["shots"][0], copy)
        shots.append(copy)
    if len(set(hashes)) != 1:
        return FAIL, f"状态哈希不一致：{hashes}", ""
    worst = 0.0
    for other in shots[1:]:
        r = flip_compare(shots[0], other, None, ctx.clone)
        if r.get("result") != "ok":
            return FAIL, f"FLIP 失败：{r}", ""
        worst = max(worst, r["mean"])
    if worst > 0.01:
        return FAIL, f"FLIP {worst:.4f} > 0.01", ""
    return PASS, f"3 次回放最后一帧状态哈希均为 {hashes[0]}；截图 FLIP 最大 {worst:.5f}（≤ 0.01）；回放内 3 条断言全部通过", "确定性模式：固定 1/60 s 步长 + 带种子随机数"


def check_time_control(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    engine = start(ctx)
    try:
        c = engine.ctl
        time.sleep(0.4)
        c.call("time.pause")
        time.sleep(0.2)
        f0 = c.call("time.get")["frame"]
        s1 = Path(c.call("screenshot", {"path": ".nova/shots/p33-a"})["path"])
        time.sleep(0.4)
        f1 = c.call("time.get")["frame"]
        s2 = Path(c.call("screenshot", {"path": ".nova/shots/p33-b"})["path"])
        stopped = f0 == f1 and s1.read_bytes() == s2.read_bytes()
        after = c.call("time.step", {"frames": 10})["frame"]
        still = c.call("time.get")
    finally:
        engine.finish()
    if not stopped:
        return FAIL, f"暂停后帧号 {f0} → {f1}，两张截图{'相同' if s1.read_bytes() == s2.read_bytes() else '不同'}", ""
    if after != f1 + 10 or still["frame"] != f1 + 10 or not still["paused"]:
        return FAIL, f"step 10：{f1} → {after}（再次读取 {still}）", ""
    return PASS, f"pause 后 0.4 s 内帧号保持 {f0}，两张截图逐字节相同；time.step 10：{f1} → {after}（正好 +10），之后仍处于暂停", ""


def check_contact_sheet(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    proj = project(ctx)
    rc, result, stderr = run_engine(proj, ["headless=1", "hot=0", "ctl=0", "seed=1", "shots=0:120:10"], ctx.clone)
    if rc != 0 or not result:
        return FAIL, f"运行失败（退出码 {rc}）", stderr[-400:]
    contact = Path(result["contact"] or "")
    pngs = [s for s in result["shots"] if s.endswith(".png")]
    if not contact.exists() or len(pngs) != 13:
        return FAIL, f"拼图 {contact}，帧截图 {len(pngs)} 张（期望 13）", ""
    width, height, channels, rows = decode_png(contact)
    columns, gap = 4, 4
    cell_w = (width - (columns + 1) * gap) // columns
    cell_h = (height - 4 * gap - gap) // 4
    labelled = 0
    for i in range(13):
        ox = gap + (i % columns) * (cell_w + gap)
        oy = gap + (i // columns) * (cell_h + gap)
        yellow = 0
        for y in range(oy, oy + 24):
            row = rows[y]
            for x in range(ox, ox + 90):
                if row[x * channels] > 240 and row[x * channels + 1] > 240 and row[x * channels + 2] < 40:
                    yellow += 1
        labelled += 1 if yellow > 20 else 0
    empty_cell = {tuple(rows[gap + 3 * (cell_h + gap) + 50][(gap + col * (cell_w + gap) + 50) * channels:][:3]) for col in (1, 2, 3)}
    if labelled != 13 or empty_cell != {(32, 32, 32)}:
        return FAIL, f"带标注的格子 {labelled}/13，第 14 格起为空：{empty_cell}", ""
    return PASS, f"shots=0:120:10 生成 13 张截图和 {width}x{height} 的拼图（4 列 4 行，每格左上角有黄色帧号标注，其余 3 格为空）", "帧号 0 表示第一帧"


def check_golden_failure(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    from .accept_p2 import scratch_project
    scratch = scratch_project(ctx, "golden", "examples/01-compute-pattern")
    nova = [sys.executable, str(ctx.clone / "tools" / "nova.py")]
    rc0 = subprocess.run([*nova, "test", str(scratch), "--update-golden"], capture_output=True, text=True, timeout=300).returncode
    rc1 = subprocess.run([*nova, "test", str(scratch), "--golden"], capture_output=True, text=True, timeout=300).returncode
    shader = scratch / "shaders" / "pattern.slang"
    text = shader.read_text(encoding="utf-8")
    if "0.25 + 0.5 * rings" not in text:
        return FAIL, "示例着色器已变化，验收脚本需要更新", ""
    shader.write_text(text.replace("0.25 + 0.5 * rings", "0.95 - 0.6 * rings"), encoding="utf-8", newline="\n")
    proc = subprocess.run([*nova, "test", str(scratch), "--golden"], capture_output=True, text=True, timeout=300, encoding="utf-8", errors="replace")
    heat = scratch / ".nova" / "golden" / "diff.png"
    if rc0 != 0 or rc1 != 0:
        return FAIL, f"建立参考图的退出码 {rc0}，未改动时比较的退出码 {rc1}（均应为 0）", ""
    if proc.returncode != 2 or not heat.exists():
        return FAIL, f"改变渲染后退出码 {proc.returncode}（期望 2），热力图存在：{heat.exists()}", proc.stderr[-300:]
    last = json.loads(proc.stdout.strip().splitlines()[-1])
    flip = last["golden"][0].get("flip_mean")
    return PASS, f"未改动 FLIP 0、退出码 0；改变着色器后 FLIP {flip:.3f} > 0.01、退出码 2，热力图 {heat.name}（{heat.stat().st_size} 字节）", ""


def check_perf(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    engine = RunningEngine(ctx.clone / "tests" / "projects" / "p3-load", ["headless=1", "fps=60", "hot=0"], ctx.clone, "dev")
    samples, names = [], set()
    try:
        time.sleep(1.2)
        for _ in range(15):
            p = engine.ctl.call("perf.get")
            names.update(x["name"] for x in p["passes"])
            if p["gpu_ms"] > 0 and p.get("passes_available", True):
                samples.append((p["passes_gpu_ms_sum"], p["gpu_ms"], p["frame"]))
            time.sleep(0.07)
    finally:
        engine.finish()
    if not samples or not {"heavy A", "heavy B", "present"} <= names:
        return FAIL, f"perf.get 没有返回预期的 pass：{sorted(names)}", ""
    devs = [abs(s - t) / t * 100 for s, t, _ in samples]
    med = statistics.median(devs)
    if med > 10:
        return FAIL, f"pass 之和与帧 GPU 时间偏差中位数 {med:.1f}% > 10%", ""
    s, t, _ = samples[len(samples) // 2]
    return PASS, f"每个 pass 都有 GPU 耗时（{', '.join(sorted(names))}）；偏差中位数 {med:.2f}%、最大 {max(devs):.2f}%（样本 {len(samples)} 个；一帧 {t:.3f} ms，pass 之和 {s:.3f} ms）", "负载 ≥ 1 ms；空场景时每个 pass 间的计时间隙（约 5 微秒）会使相对偏差变大，见 P03-notes"


def check_params(ctx):
    ok, err = need_build(ctx, "dev")
    if err:
        return err
    engine = start(ctx)
    try:
        c = engine.ctl
        time.sleep(0.4)
        names = [p["name"] for p in c.call("param.list")]
        before = orange_box(Path(c.call("screenshot", {"path": ".nova/shots/p37-a"})["path"]))
        c.call("param.set", {"key": "square.half", "value": 100})
        got = c.call("param.get", {"key": "square.half"})
        time.sleep(0.25)
        after = orange_box(Path(c.call("screenshot", {"path": ".nova/shots/p37-b"})["path"]))
        rejected = ""
        try:
            c.call("param.set", {"key": "square.half", "value": 9999})
        except Exception as e:
            rejected = str(e)
    finally:
        engine.finish()
    if "square.half" not in names or got != 100:
        return FAIL, f"param.list {names}，param.get {got}", ""
    wb, wa = before[2] - before[0] + 1, after[2] - after[0] + 1
    if abs(wb - 120) > 2 or abs(wa - 200) > 2:
        return FAIL, f"方块宽度 {wb} → {wa}（期望 120 → 200）", ""
    if "between" not in rejected:
        return FAIL, f"越界值没有被拒绝：{rejected!r}", ""
    return PASS, f"param.set 后下一帧生效：方块宽度 {wb} → {wa} px，param.get 读回 100；越界值被拒绝（{rejected[:60]}…）", ""


def ai_tasks_state():
    base = Path(__file__).resolve().parents[2] / "bench" / "ai-tasks"
    tasks = sorted(p.name for p in base.iterdir() if p.is_dir() and (p / "task.md").exists() and (p / "check.py").exists()) if base.exists() else []
    results = {}
    f = base / "results.json"
    if f.exists():
        results = json.loads(f.read_text(encoding="utf-8")).get("tasks", {})
    return tasks, results


def check_ai_tasks(ctx):
    tasks, results = ai_tasks_state()
    if len(tasks) < 2:
        return FAIL, f"bench/ai-tasks 里只有 {len(tasks)} 个任务（需要 ≥ 2）", ""
    missing = [t for t in tasks if t not in results]
    failed = [t for t in tasks if t in results and not results[t].get("passed")]
    if missing or failed:
        return FAIL, f"未运行的任务 {missing}，未通过的任务 {failed}", ""
    detail = "；".join(f"{t}：{results[t].get('summary', '')}" for t in tasks)
    return PASS, f"{len(tasks)} 个任务全部通过（新会话中的 AI 仅依靠仓库完成）", detail[:600]


def check_ai_task_count(ctx):
    tasks, results = ai_tasks_state()
    done = [t for t in tasks if results.get(t, {}).get("passed")]
    if len(tasks) < 2:
        return FAIL, f"本阶段新增 {len(tasks)} 个任务（需要 ≥ 2）", ""
    rate = len(done) / len(tasks)
    # PLAN 11.5: all tasks pass before P6, >= 70% from P6, >= 85% at P15
    need = 1.0 if ctx.number < 6 else (0.85 if ctx.number >= 15 else 0.7)
    return (PASS if rate >= need else FAIL), f"{len(tasks)} 个任务（累计），通过 {len(done)}（{rate:.0%}）", f"本阶段的门槛是 ≥ {need:.0%}（§11.5：P6 起 70%，P15 为 85%；P6 之前要求全部通过）"


def p3_checks(ctx):
    yield ("P3-1", "闭环演示", "脚本化流程：启动游戏 → `ctl eval` 移动一个对象 → `ctl screenshot` 的截图中对象位于新位置", lambda: check_closed_loop(ctx))
    yield ("P3-2", "回放可复现", "同一回放运行 3 次，最后一帧的状态哈希完全相同，截图 FLIP ≤ 0.01", lambda: check_replay(ctx))
    yield ("P3-3", "时间控制", "`time.pause` 后画面停止；`time.step 10` 后帧号正好增加 10", lambda: check_time_control(ctx))
    yield ("P3-4", "连续帧拼图", "`shots=0:120:10` 生成包含 13 格的拼图，每格标注帧号", lambda: check_contact_sheet(ctx))
    yield ("P3-5", "黄金图失败", "故意改变渲染结果，`nova test --golden` 退出码为 2，并输出差异热力图", lambda: check_golden_failure(ctx))
    yield ("P3-6", "性能数据", "`ctl perf` 返回每个 pass 的 GPU 耗时，总和与帧 GPU 时间的偏差 ≤ 10%", lambda: check_perf(ctx))
    yield ("P3-7", "参数读写", "`ctl param.set` 修改游戏注册的参数后立刻生效，`param.get` 读回一致", lambda: check_params(ctx))
    yield ("P3-8", "AI 任务", "新会话中的 AI 仅依靠仓库完成前 2 个 AI 任务", lambda: check_ai_tasks(ctx))
