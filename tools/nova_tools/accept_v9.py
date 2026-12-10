"""V9 has an independent benchmark evidence path and separately labelled tooling controls."""
from pathlib import Path
import shutil
import tempfile

from .cmd_lookbench import cases, read_json, tally, verified_score, write_json
from .common import REPO
from .look_acceptance import LookAcceptance, nova


def boundary_control(tasks):
    """Synthetic threshold boundary tests, never accepted as scene or blind-review evidence."""
    key = {"version": 1, "packet": "synthetic-threshold-control", "sessions": ["creator"], "pairs": {}, "measurements": {}}
    for task in tasks:
        key["measurements"][task] = {"objective": {"within": 1, "total": 1}, "performance": {"ok": True}}
        for view in range(7):
            key["pairs"][f"{task}-{view}"] = {"case": task, "candidate": "A" if view % 2 == 0 else "B"}

    def evaluate(short, detailed):
        scores = {}
        for pair, item in key["pairs"].items():
            score = short if tasks[item["case"]]["variant"] == "short" else detailed
            scores[pair] = {"A": score if item["candidate"] == "A" else 8, "B": score if item["candidate"] == "B" else 8}
        return tally(key, {"version": 1, "packet": key["packet"], "reviewers": [{"id": "synthetic-reviewer", "kind": "human", "blinded": True, "scores": scores}]})

    return (evaluate(7.5, 7.5)["ok"] and not evaluate(7.49, 7.49)["ok"] and not evaluate(7.5, 8.5)["ok"]
            and evaluate(7.5, 8.49)["ok"])


def control(suite, root):
    tasks = cases()
    prompts = root / "prompts"
    code, result = nova("lookbench", "prompts", "--out", prompts)
    matches = sum((prompts / task / "task.txt").is_file() and (prompts / task / "task.txt").read_text(encoding="utf-8").strip() == entry["prompt"]
                  for task, entry in tasks.items())
    suite.check("题包与计分边界", code == 0 and result.get("cases") == matches == 14 and boundary_control(tasks),
                f"独立题包 {matches}/14。合成控件只测试 7.5 均分边界与分差严格小于 1，未计入盲评。")
    project = root / "negative-control"
    fixture = REPO / "bench/scenes/v1-look"
    shutil.copytree(fixture, project, ignore=shutil.ignore_patterns(".nova"))
    rc, _ = nova("brief", project, "Make a rainy forest clearing with low fog")
    if rc == 0:
        brief_path = project / "brief.json"
        brief = read_json(brief_path)
        views = {shot["role"]: shot["view"] for shot in read_json(fixture / "shots.json")["shots"] if shot["role"] != "hero"}
        heroes = iter(("path", "hill"))
        for shot in brief["shots"]:
            shot["view"] = next(heroes) if shot["role"] == "hero" else views[shot["role"]]
            shot["frame"] = 4
        write_json(brief_path, brief)
    capture_code, capture = (nova("shots", project, "--plan", project / "brief.json", "--res", "320x180", "--diagnostic", "look-depth-ao",
                                  "--diagnostic", "look-instance", "--diagnostic", "look-material", timeout=1200) if rc == 0 else (rc, {}))
    gate_code, actual = nova("gate", project, "--shots", capture["manifest"], "--cohort", "north-american-nature-sdr", "--frames", "60",
                             timeout=1200) if capture_code == 0 else (capture_code, {})
    stages = actual.get("stages", {})
    suite.check("工作流负对照", capture_code == 0 and capture.get("shots") == 7 and gate_code == 3
                and all(stages.get(k, {}).get("ok") for k in ("brief", "coverage", "benchmark"))
                and "NR-V109" in stages.get("review", {}).get("findings", []),
                f"V1 已知缺陷场景，不是 V9 样本：截图退出 {capture_code}（{capture.get('shots', 0)} 机位），gate 退出 {gate_code}，"
                f"拒绝项 {actual.get('failed', [])}，运行态规则 {stages.get('review', {}).get('findings', [])}。")


def main(evidence=None):
    suite = LookAcceptance("V9", "开放式基准总验收")
    if not suite.revision:
        return suite.dirty()
    with tempfile.TemporaryDirectory(prefix="nova-v9-") as temporary:
        control(suite, Path(temporary))
    result = None
    if evidence:
        try:
            result = verified_score(Path(evidence).resolve())
        except (OSError, ValueError, KeyError, TypeError, AttributeError, ImportError) as exc:
            suite.check("独立样本及评审材料核验", False, str(exc).replace("\n", " "))
    if result is None:
        suite.check("14 次无先前上下文的创作", False, "没有可核验的 14 份独立会话交付。工具的负对照不计入。")
        suite.check("同域标定区间内比例", False, "无正式截图及 look 报告；仅自然域有已固化的照片统计区间，不能套给其他类别。")
        suite.check("盲评均分 ≥ 7.5、版本分差 < 1", False, "无正式参考配对及独立评审分，两个结果均不可计算。")
        suite.check("14 题帧时间和显存", False, "无正式候选项目，不能把控制场景性能替代为各题结果。")
    else:
        suite.check("14 次无先前上下文的创作", True, "14 个不同会话的来源声明、原题哈希、项目、7 机位和参考图分别通过材料一致性核验。")
        suite.check("同域标定区间内比例", result["calibrated"], "每题明细见下方。无标定的类别不可冒用自然域阈值。")
        suite.check("盲评均分 ≥ 7.5、版本分差 < 1", result["average"] >= 7.5 and result["gap"] < 1,
                    f"平均 {result['average']:.4f}，详细版/一句话版 {result['means']['detailed']:.4f}/{result['means']['short']:.4f}，差 {result['gap']:.4f}。")
        suite.check("14 题帧时间和显存", result["performance"], "固定 1080p 混合、DLSS 质量，60 渲染 fps 和 7 GiB；每题明细见下方。")
        for task, row in result["cases"].items():
            obj, perf = row["objective"], row["performance"]
            ratio = f"{obj['within']}/{obj['total']} ({obj['within']/obj['total']:.1%})" if obj and obj["total"] else "未标定"
            suite.rows.append(f"| {task} | 观测 | 区间内 {ratio}；候选/参考 {row['candidate']:.3f}/{row['reference']:.3f}；"
                              f"p50/p99/max (ms) {perf['frame_ms']}；显存 {perf['vram_mb']} MB；{perf['render_fps']} fps。 |")
    return suite.finish()
