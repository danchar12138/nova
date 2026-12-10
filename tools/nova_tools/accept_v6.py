"""Generate, doctor, cook and inspect each V6 asset class from a clean commit."""
import json
import shutil
import sys
import tempfile
from pathlib import Path

from .common import EXIT_CHECK_FAILED, EXIT_USAGE, REPO, log, run, summary
from .engine_run import last_json


def main():
    rc, rev = run(["git", "rev-parse", "HEAD"], cwd=REPO)
    status, dirty = run(["git", "status", "--porcelain"], cwd=REPO)
    if rc or status or dirty.strip():
        return summary("accept", "dirty-worktree", EXIT_USAGE, phase="V6")
    rows, failed = [], []

    def check(name, ok, detail):
        outcome = "通过" if ok else "未通过"
        rows.append(f"| {name} | {outcome} | {detail} |")
        log(f"V6 {name}: {outcome}; {detail}")
        if not ok:
            failed.append(name)

    def nova(*args):
        code, text = run([sys.executable, str(REPO / "tools/nova.py"), *map(str, args)], cwd=REPO, timeout=300)
        if code:
            log(text[-2400:])
        return code, last_json(text) or {}

    with tempfile.TemporaryDirectory(prefix="nova-v6-") as tmp:
        project = Path(tmp) / "gallery"
        shutil.copytree(REPO / "bench/scenes/v6-gallery", project, ignore=shutil.ignore_patterns(".nova"))
        for kind in ("tree", "rock", "surface", "building"):
            request = Path(tmp) / (kind + ".json")
            request.write_text(json.dumps({"id":kind, "type":"model", "prompt":"Procedural gallery asset", "seed":7,
                                           "params":{"grammar":kind,"rock":"sandstone"}}), encoding="utf-8")
            code, obj = nova("asset", "gen", "grammar", request, "--project", project, "--doctor")
            model = project / "assets/generated" / kind / f"{kind}.glb"
            doctor_rc, checked = nova("asset", "doctor", model) if model.is_file() else (5, {})
            obj_stats = (checked.get("findings") or [{}])[0].get("stats", {})
            check(kind, code == doctor_rc == 0 and obj.get("cooked") is True and obj.get("warnings") == 0,
                  f"生成/体检 {code}/{doctor_rc}，cook={obj.get('cooked')}，三角形 {obj_stats.get('triangles')}，体检告警 {checked.get('warnings')}。")
        req = Path(tmp) / "mock.json"
        req.write_text('{"id":"reject","type":"model","prompt":"wooden crate","seed":3}', encoding="utf-8")
        code, obj = nova("asset", "gen", "mock", req, "--project", project, "--doctor")
        check("生成器退回", code == 2 and obj.get("result") == "failed-doctor" and not (project / "assets/generated/reject").exists(),
              "缺来源与使用声明的外部生成器样本在入库前退回。")
        # Retain only the diagnostics under Git-ignored output so the shot can be visually inspected.
        for view in ("gallery", "materials"):
            code, obj = nova("run", project, "headless=1", "seed=1", "autoshot=48", "res=640x360", f"view={view}")
            shots = obj.get("shots") or []
            ok = code == 0 and bool(shots) and obj.get("script", {}).get("faulted") is False
            if ok:
                output = REPO / "bench/scenes/v6-gallery/.nova" / f"{view}.png"
                output.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(shots[0], output)
            check(view+" 渲染", ok, f"引擎退出 {code}，脚本异常 {obj.get('script', {}).get('faulted')}，截图 {len(shots)}。")
    check("资产质量盲评", False, "无独立匿名评审的资产质量分；图像生成、cook 与体检只覆盖技术链路。")
    report = REPO / "docs/acceptance/V6.md"
    report.write_text("\n".join(["# V6 验收：生成语法与资产路线", "", f"验收提交 `{rev.strip()}`，运行前工作区干净。", "",
                                "| 门禁 | 结果 | 证据 |", "|---|---|---|", *rows, ""]), encoding="utf-8", newline="\n")
    return summary("accept", "failed" if failed else "ok", EXIT_CHECK_FAILED if failed else 0, phase="V6", failed=failed, report=str(report))
