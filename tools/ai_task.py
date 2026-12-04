"""AI task helper (bench/ai-tasks, PLAN section 11.5).

    python tools/ai_task.py list
    python tools/ai_task.py prompt <task> <workdir>   print the prompt for a fresh AI session
    python tools/ai_task.py check <task> <workdir>    run the checker and record the result in bench/ai-tasks/results.json
"""
import datetime
import json
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
BASE = REPO / "bench" / "ai-tasks"
HEADER = (
    "你在一个全新的会话里，没有任何之前的上下文。nova 是一个 Windows 游戏引擎，源码仓库在 {repo}。\n"
    "先读 {repo}\\AGENTS.md，再按需读 docs/ 和 examples/。引擎已经编译好（build\\dev\\bin\\nova.exe），不要重新编译、不要修改引擎仓库。\n"
    "用 python {repo}\\tools\\nova.py 运行命令（不要用 nova.cmd）。把你创建的项目放在工作目录里，并自己运行验证。\n"
    "不要创建对话框，不要截取桌面。做完后用一两句话说明你做了什么。\n\n---\n\n"
)


def tasks():
    return sorted(p.name for p in BASE.iterdir() if p.is_dir() and (p / "task.md").exists())


def prompt(task, workdir):
    text = (BASE / task / "task.md").read_text(encoding="utf-8")
    return HEADER.format(repo=REPO) + text.replace("{repo}", str(REPO)).replace("{workdir}", str(workdir))


def check(task, workdir):
    proc = subprocess.run([sys.executable, str(BASE / task / "check.py"), str(workdir)], capture_output=True, encoding="utf-8",
                          errors="replace", timeout=300)
    line = next((ln for ln in reversed(proc.stdout.strip().splitlines()) if ln.startswith("{")), "{}")
    result = json.loads(line)
    passed = proc.returncode == 0 and result.get("passed", False)
    head = subprocess.run(["git", "-C", str(REPO), "rev-parse", "--short", "HEAD"], capture_output=True, text=True).stdout.strip()
    store = BASE / "results.json"
    data = json.loads(store.read_text(encoding="utf-8")) if store.exists() else {"tasks": {}}
    data["tasks"][task] = {"passed": passed, "summary": result.get("message", proc.stderr[-300:]),
                           "date": datetime.date.today().isoformat(), "commit": head}
    store.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    print(json.dumps({"task": task, "passed": passed, "message": result.get("message", "")}, ensure_ascii=False))
    return 0 if passed else 2


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "list":
        print("\n".join(tasks()))
    elif cmd == "prompt" and len(sys.argv) == 4:
        sys.stdout.reconfigure(encoding="utf-8")
        print(prompt(sys.argv[2], sys.argv[3]))
    elif cmd == "check" and len(sys.argv) == 4:
        sys.exit(check(sys.argv[2], sys.argv[3]))
    else:
        print(__doc__)
        sys.exit(5)
