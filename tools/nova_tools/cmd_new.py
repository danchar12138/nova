"""Create a content-free workspace from a closed set of text files."""
import json
import re
from pathlib import Path

from .common import EXIT_ERROR, EXIT_USAGE, REPO, log, summary

# There is no source directory to copy, overlay or restore. These are the entire starter.
ENTRY = 'import { onFrame } from "nova";\n\nonFrame(() => {});\n'
GUIDE = """# 开放创作

项目拥有所有内容与设计。保留用户原话，明确区分假设、实现、证据与限制。

引擎命令：`{{engine}}/nova.cmd`。接口索引：`{{engine}}/docs/api/index.md`；先用 `nova api 名称` 或 `nova api 类名.成员` 按需查询真实签名、JSDoc、来源与单位，再用 `nova capabilities` 定位相关能力。

成品质量由工作模型结合用户原话与实际音画、交互和完整流程自主审查。所有检查、`review`、`trial` 与 `package` 仅提供技术和工程诊断，`ok`、`passed` 不证明成品满足需求。按项目需要使用录制、回放和状态观测，披露未观察范围，自审与独立外部评审分开。创作内容与审美由项目决定。

- `nova brief . "用户原话"` 可选，`nova brief . --check` 只验证结构。
- `nova asset inspect 文件 --report .nova/structure.json` 查静态结构。`nova check .`，`nova run .`，运行时 `nova inspect graphics .`、`nova inspect scene .`。
- `nova test .`；按需求自定机位、输入与断言。`nova record . frames=60 audio=1` 录制音画，`probe=1:60:5` 可选帧，`input=文件` 复用项目回放。只使用引擎内部截图。
- `nova trial . --status`、`nova trial . --audit` 核对首轮与交付；`nova package . --verify` 检查发行启动，`--verify-replay 文件` 复验项目输入和断言。自测不是独立评审。
"""


def instantiate(template, target, name=None, *, engine=REPO):
    if template != "blank":
        raise ValueError("only blank projects are supported")
    target = Path(target).resolve()
    if target.exists() and any(target.iterdir()):
        raise FileExistsError(f"{target} exists and is not empty")
    name = name or re.sub(r"[^A-Za-z0-9_.-]+", "-", target.name) or "project"
    pending = {
        "nova.json": json.dumps({"name": name, "entry": "src/main.ts"}, ensure_ascii=False, indent=2) + "\n",
        "tsconfig.json": json.dumps({"extends": (engine / "lib/tsconfig.base.json").as_posix(),
                                     "include": ["src", "tests"]}, indent=2) + "\n",
        "src/main.ts": ENTRY,
        "AGENTS.md": GUIDE.replace("{{engine}}", engine.as_posix()),
    }
    for dest, text in pending.items():
        out = target / dest
        out.parent.mkdir(parents=True, exist_ok=True)
        with out.open("x", encoding="utf-8", newline="\n") as stream:
            stream.write(text)
    return list(pending)


def main(args):
    rest = list(args.rest)
    name = None
    positional = []
    i = 0
    while i < len(rest):
        if rest[i] == "--name" and i + 1 < len(rest):
            name = rest[i + 1]
            i += 2
        elif rest[i].startswith("--name="):
            name = rest[i].split("=", 1)[1]
            i += 1
        else:
            positional.append(rest[i])
            i += 1
    if len(positional) == 1 and positional[0] != "blank" and not positional[0].startswith("-"):
        template, target = "blank", positional[0]
    elif len(positional) == 2 and positional[0] == "blank" and not positional[1].startswith("-"):
        template, target = positional
    else:
        log("usage: nova new [blank] <dir> [--name NAME]")
        return summary("new", "usage-error", EXIT_USAGE)
    try:
        created = instantiate(template, target, name)
    except (OSError, ValueError) as exc:
        log(str(exc))
        return summary("new", "error", EXIT_ERROR, message=str(exc))
    target = Path(target).resolve()
    log(f"created {target} as an empty project ({len(created)} files)")
    log(f'next: nova check "{target}"; nova run "{target}"')
    return summary("new", "ok", 0, template=template, path=str(target), files=created)
