"""Measure V3 guardrails and compare with the existing golden references."""
import sys
import tempfile
from pathlib import Path

from .common import EXIT_CHECK_FAILED, EXIT_ENV, EXIT_USAGE, REPO, log, run, summary
from .engine_run import exe_path, last_json


def main():
    rev_rc, rev = run(["git", "rev-parse", "HEAD"], cwd=REPO)
    status_rc, dirty = run(["git", "status", "--porcelain"], cwd=REPO)
    if rev_rc or status_rc or dirty.strip():
        log("commit the worktree and run git checkout -- docs/acceptance before nova accept V3")
        return summary("accept", "dirty-worktree", EXIT_USAGE, phase="V3")
    if not exe_path().is_file():
        log("nova accept V3 needs the current dev build: nova build")
        return summary("accept", "not-built", EXIT_ENV, phase="V3")

    rows, failed = [], []

    def check(ident, ok, evidence):
        outcome = "通过" if ok else "未通过"
        rows.append(f"| {ident} | {outcome} | {evidence} |")
        if not ok:
            failed.append(ident)
        log(f"V3 {ident}: {outcome}; {evidence}")

    def nova(*args, timeout=240):
        rc, text = run([sys.executable, str(REPO / "tools" / "nova.py"), *map(str, args)], cwd=REPO, timeout=timeout)
        return rc, last_json(text) or {}

    rc, text = run([sys.executable, "-m", "unittest", "tools.nova_tools.test_visual_review", "tools.nova_tools.test_asset_doctor"],
                   cwd=REPO, timeout=240)
    check("V3-规则夹具", rc == 0, "NR-V101–112 的已知测试缺陷触发，包含运行态采样、简报、SDR 和深度图；资产体检同时验证。"
          if rc == 0 else "规则或资产夹具失败，见控制台。")
    if rc:
        log(text)
    for demo in ("ai-game", "hero-combat", "open-world"):
        rc, obj = nova("review", "demos/" + demo, "frames=30", "res=320x180", "mode=raster")
        findings = [f["id"] for f in obj.get("findings", []) if f["id"].startswith("NR-V")]
        check("review " + demo, rc == 0 and bool(obj.get("ran")) and not findings,
              f"退出 {rc}，场景已运行 {bool(obj.get('ran'))}，NR-V {', '.join(findings) or '无'}。采用运行态检查；照片域规则需另行提供适用语料。")
    for project in ("examples/40-terrain", "tests/projects/p4-render"):
        args = ["--filter", "white furnace"] if project.endswith("p4-render") else []
        rc, obj = nova("test", project, *args)
        n = obj.get("ts", {}).get("passed", 0)
        check("test " + project, rc == 0 and n > 0, f"退出 {rc}，{n} 项通过。")
    with tempfile.TemporaryDirectory(prefix="nova-v3-accept-") as folder:
        project = Path(folder) / "starter"
        create_rc, _ = nova("new", "--legacy-fixture", "3d", project)
        type_rc, _ = nova("check", project)
        shot_rc, shots = nova("shots", project, "--res", "320x180", "--diagnostic", "look-depth-ao", "--out", folder, timeout=900)
        count = shots.get("shots", 0)
        check("V3-模板", create_rc == type_rc == shot_rc == 0 and count == 7,
              f"new/check/shots 退出 {create_rc}/{type_rc}/{shot_rc}，{count}/7 个标准机位。")
    for project in (None, "demos/ai-game", "demos/hero-combat", "demos/open-world"):
        rc, obj = nova("test", *([project] if project else []), "--golden", timeout=1800)
        goldens = obj.get("golden", [])
        failures = [f"{r['project']} {r['flip_mean']:.5f} > {r['limit']:.5f}" if "flip_mean" in r else r["project"]
                    for r in goldens if not r["ok"]]
        check("golden " + (project or "examples"), rc == 0 and bool(goldens),
              f"退出 {rc}，{len(goldens) - len(failures)}/{len(goldens)} 通过。" + ("失败 " + "、".join(failures) + "。" if failures else ""))
    check("V3-原 AI 项目", False, "缺原始 first-pass AI 项目、固定机位及可配对的引擎版本。合成夹具和 P15 的 ai-game 无法验证这一条。")

    report = REPO / "docs" / "acceptance" / "V3.md"
    report.write_text("\n".join(["# V3 验收：视觉默认值与护栏", "", f"验收提交 `{rev.strip()}`，运行前工作区干净。", "",
                                 "| 门禁 | 结果 | 证据 |", "|---|---|---|", *rows, ""]), encoding="utf-8", newline="\n")
    return summary("accept", "failed" if failed else "ok", EXIT_CHECK_FAILED if failed else 0, phase="V3", failed=failed, report=str(report))
