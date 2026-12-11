"""Measure resident GPU placement and performance at two forest scales."""
from PIL import Image

from .common import EXIT_CHECK_FAILED, EXIT_ENV, EXIT_USAGE, REPO, log, run, summary
from .engine_run import RunningEngine, exe_path, run_engine, wait_for


def main():
    rev_rc, rev = run(["git", "rev-parse", "HEAD"], cwd=REPO)
    status_rc, dirty = run(["git", "status", "--porcelain"], cwd=REPO)
    if rev_rc or status_rc or dirty.strip():
        log("commit the worktree and run git checkout -- docs/acceptance before nova accept V5")
        return summary("accept", "dirty-worktree", EXIT_USAGE, phase="V5")
    if not exe_path().is_file():
        return summary("accept", "not-built", EXIT_ENV, phase="V5")
    rows, failed = [], []

    def check(gate, ok, detail):
        outcome = "通过" if ok else "未通过"
        rows.append(f"| {gate} | {outcome} | {detail} |")
        if not ok:
            failed.append(gate)
        log(f"V5 {gate}: {outcome}; {detail}")

    project = REPO / "bench/scenes/v5-forest"
    for view, expected, capacity in (("million", 1_000_000, 120_000), ("traverse", 10_000_000, 1_000_000)):
        perf_code, perf_result, perf_error = run_engine(
            project, ["headless=1", "seed=1", "res=2560x1440", f"view={view}", "frames=180"], timeout=180)
        perf_result = perf_result or {}
        perf = perf_result.get("perf", {})
        gpu, p99, peak, vram = (perf.get(key) for key in ("gpu_ms_p95", "frame_ms_p99", "frame_ms_max", "vram_mb"))
        perf_ok = (perf_code == 0 and perf_result.get("frames") == 180 and perf_result.get("script", {}).get("faulted") is False and
                   all(x is not None for x in (gpu, p99, peak, vram)) and gpu <= 16.6 and peak <= 33)
        if perf_code != 0:
            log(f"{view} 无截图性能运行失败（退出 {perf_code}）：{perf_error[-1200:]}")

        engine = None
        try:
            engine = RunningEngine(project, ["headless=1", "seed=1", "res=2560x1440", f"view={view}"])
            ctl = engine.ctl
            ready = wait_for(lambda: ctl.call("time.get").get("frame", 0) >= 180, timeout=120)
            counts = ctl.call("eval", {"code": "globalThis.__forestStats"}) if ready else {}
            counts = counts or {}
            capture = ctl.call("screenshot", {"path": f".nova/shots/v5-{view}"}) if counts else {}
            code, result = engine.finish()
            engine = None
            result = result or {}
            quality = False
            if capture.get("path"):
                with Image.open(capture["path"]) as image:
                    colors = image.convert("RGB").getcolors(4096)
                    quality = image.size == (2560, 1440) and (colors is None or len(colors) > 24)
            near, far = counts.get("near", 0), counts.get("far", 0)
            has_frame = code == 0 and result.get("script", {}).get("faulted") is False and quality
            check(view + " 规模与绘制", has_frame and counts.get("generated") == expected and 0 < near <= capacity and 0 < far <= capacity,
                  f"16 km²，GPU 生成 {counts.get('generated', 0)}，可见近/远 {near}/{far}，每档容量 {capacity}，1440p 图像有几何 {quality}。")
            check(view + " 帧时", perf_ok,
                  f"无截图 180 帧运行：GPU p95 {gpu} ms，帧时 p99 {p99} ms、最大值 {peak} ms，VRAM {vram} MB。GPU p95 ≤16.6 ms，最大帧 ≤33 ms。")
        except Exception as exc:
            log(str(exc))
            check(view + " 运行", False, "读取 GPU 计数或捕获截图失败。")
        finally:
            if engine:
                engine.finish()
    check("森林机位 FLIP", False, "独立 GPU 森林尚未接入参考追踪器，没有可与固定机位正确对齐的参考图或 FLIP 结果。")
    check("完整混合场景", False, "当前实测为专用光栅目标，尚无完整 B7 中的 Hi-Z、森林光追代理、同场景帧时与显存证据。")
    report = REPO / "docs/acceptance/V5.md"
    report.write_text("\n".join(["# V5 验收：GPU 驱动植被和规模", "", f"验收提交 `{rev.strip()}`，运行前工作区干净。", "",
                                "| 门禁 | 结果 | 证据 |", "|---|---|---|", *rows, ""]), encoding="utf-8", newline="\n")
    return summary("accept", "failed" if failed else "ok", EXIT_CHECK_FAILED if failed else 0, phase="V5", failed=failed, report=str(report))
