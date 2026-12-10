"""Validate V4 with fixed DEM limits, ecology checks and real engine captures."""
import json
import sys
from pathlib import Path

from .common import EXIT_CHECK_FAILED, EXIT_ENV, EXIT_USAGE, REPO, log, run, summary
from .engine_run import RunningEngine, exe_path, last_json, wait_for


def misses(statistic, limits):
    for name, (low, high) in limits.items():
        values = statistic[name]
        for i, (v, a, b) in enumerate(zip(values, low, high) if isinstance(low, list) else [(values, low, high)]):
            if not a <= v <= b:
                key = f"{name}[{i}]" if isinstance(low, list) else name
                yield f"{key}={v:.5g}，校准区间 [{a:.5g}, {b:.5g}]"


def main():
    rev_rc, rev = run(["git", "rev-parse", "HEAD"], cwd=REPO)
    status_rc, dirty = run(["git", "status", "--porcelain"], cwd=REPO)
    if rev_rc or status_rc or dirty.strip():
        log("commit the worktree and run git checkout -- docs/acceptance before nova accept V4")
        return summary("accept", "dirty-worktree", EXIT_USAGE, phase="V4")
    if not exe_path().is_file():
        log("nova accept V4 needs the current dev build: nova build")
        return summary("accept", "not-built", EXIT_ENV, phase="V4")
    rows, failed = [], []

    def check(ident, ok, evidence):
        outcome = "通过" if ok else "未通过"
        rows.append(f"| {ident} | {outcome} | {evidence} |")
        if not ok:
            failed.append(ident)
        log(f"V4 {ident}: {outcome}; {evidence}")

    def nova(*args, timeout=240):
        rc, text = run([sys.executable, str(REPO / "tools/nova.py"), *map(str, args)], cwd=REPO, timeout=timeout)
        if rc:
            log(text[-2500:])
        return rc, last_json(text) or {}

    project = REPO / "bench/scenes/v4-watershed"
    cache = project / ".nova"
    cache.mkdir(exist_ok=True)
    rc, tests = run([sys.executable, "-m", "unittest", "tools.nova_tools.test_world_bake"], cwd=REPO, timeout=120)
    if rc:
        log(tests)
    check("排水与碎屑通量", rc == 0, "检查溢口、出口流域面积守恒、无循环、热侵蚀体积守恒、遮罩和林线。")
    rc, text = run([sys.executable, str(project / "make_height.py"), str(cache / "height.npy")], cwd=REPO, timeout=120)
    if rc:
        log(text)
    if rc == 0:
        rc, baked = nova("world", "bake", cache / "height.npy", "--cell", 10, "--out", cache / "watershed.nwm", "--ecology-stats")
    else:
        baked = {}
    check("世界数据图", rc == 0 and baked.get("size") == 257, f"烘焙退出 {rc}，边长采样点数 {baked.get('size', 0)}。")
    calibration = json.loads((REPO / "docs/look/metrics/v4-dem-statistics.json").read_text(encoding="utf-8"))
    issues = list(misses(baked["statistics"], calibration["limits"])) if "statistics" in baked else ["缺少程序化地形统计"]
    check("公开 DEM 坡度与曲率", not issues, "；".join(issues) if issues else "全部分箱比例与分位数均位于固定区间。")
    for sample in calibration["samples"]:
        if sample["split"] == "held-out":
            held_out = list(misses(sample["statistics"], calibration["limits"]))
            check("DEM 留出样本 " + sample["id"], not held_out,
                  "；".join(held_out) if held_out else "全部分箱比例与分位数均位于固定区间。")
    eco = baked.get("ecology") or {}
    ratios = eco.get("pair_ratio") or []
    north, south = eco.get("north_line_m"), eco.get("south_line_m")
    ecology_ok = (len(ratios) == 4 and all(x is not None and x > 1 for x in ratios[:2]) and
                  north is not None and south is not None and north > south and eco.get("density_beyond_aspect_line") == 0)
    check("冠层配对相关与林线", ecology_ok, f"{eco.get('sample_count', 0)} 个密度图样点，配对比例 {ratios}，两坡向高程 {north}/{south} m，超线格数 {eco.get('density_beyond_aspect_line')}。")
    if baked:
        for view in ("establishing", "ground"):
            engine = None
            try:
                engine = RunningEngine(project, ["headless=1", "seed=1", "res=640x360", f"view={view}"])
                ready = wait_for(lambda: engine.ctl.call("time.get").get("frame", 0) >= 48, timeout=90)
                state = engine.ctl.call("eval", {"code": "globalThis.__v4Watershed()"}) if ready else None
                shot = engine.ctl.call("screenshot", {"path": f".nova/shots/v4-{view}"}) if state else {}
                rc, result = engine.finish()
                engine = None
                result = result or {}
                ok = (rc == 0 and bool(shot.get("path")) and bool(state) and state.get("awake") == 0 and state.get("settled") == 51 and
                      state.get("unsupported") == 0 and result.get("script", {}).get("faulted") is False)
                check("引擎机位 " + view, ok, f"退出 {rc}，有截图 {bool(shot.get('path'))}，状态 `{json.dumps(state, sort_keys=True)}`。")
            except Exception as exc:
                log(str(exc))
                check("引擎机位 " + view, False, f"引擎或截图失败，见控制台。")
            finally:
                if engine:
                    engine.finish()
    check("B7 盲评", False, "没有匿名独立评审打分。代理图像指标、单一开发会话目视或无配对机位均无法完成该门禁。")
    report = REPO / "docs/acceptance/V4.md"
    report.write_text("\n".join(["# V4 验收：地貌、水文和生态分布", "", f"验收提交 `{rev.strip()}`，运行前工作区干净。", "",
                                 "| 门禁 | 结果 | 证据 |", "|---|---|---|", *rows, ""]), encoding="utf-8", newline="\n")
    return summary("accept", "failed" if failed else "ok", EXIT_CHECK_FAILED if failed else 0, phase="V4", failed=failed, report=str(report))
