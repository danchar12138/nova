"""Evidence and reporting shared by the final look roadmap suites."""
import os
import sys

from .common import EXIT_CHECK_FAILED, EXIT_USAGE, REPO, log, run, summary
from .engine_run import last_json


def nova(*args, timeout=300):
    env = {**os.environ, "PYTHONUTF8": "1"}
    code, text = run([sys.executable, str(REPO / "tools/nova.py"), *map(str, args)], cwd=REPO, env=env, timeout=timeout)
    if code:
        log(text[-1800:])
    return code, last_json(text) or {}


class LookAcceptance:
    def __init__(self, phase, title):
        self.phase = phase
        self.title = title
        self.rows = []
        self.failed = []
        code, revision = run(["git", "rev-parse", "HEAD"], cwd=REPO)
        status, dirty = run(["git", "status", "--porcelain"], cwd=REPO)
        self.revision = revision.strip() if not (code or status or dirty.strip()) else None

    def dirty(self):
        return summary("accept", "dirty-worktree", EXIT_USAGE, phase=self.phase)

    def check(self, name, ok, detail):
        outcome = "通过" if ok else "未通过"
        self.rows.append(f"| {name} | {outcome} | {detail.replace('|', '&#124;')} |")
        log(f"{self.phase} {name} {outcome}，{detail}")
        if not ok:
            self.failed.append(name)

    def finish(self):
        report = REPO / f"docs/acceptance/{self.phase}.md"
        report.write_text("\n".join([f"# {self.phase} 验收 · {self.title}", "",
            f"验收提交 `{self.revision}`，运行前工作区干净。", "",
            "| 门禁 | 结果 | 证据 |", "|---|---|---|", *self.rows, ""]), encoding="utf-8", newline="\n")
        return summary("accept", "failed" if self.failed else "ok", EXIT_CHECK_FAILED if self.failed else 0,
                       phase=self.phase, failed=self.failed, report=str(report))
