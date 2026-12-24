"""Create a content-free workspace from a closed set of text files."""
import json
import re
from pathlib import Path

from .common import EXIT_ERROR, EXIT_USAGE, REPO, log, summary

# There is no source directory to copy, overlay or restore. These are the entire starter.
ENTRY = 'import { onFrame } from "nova";\n\nonFrame(() => {});\n'

def instantiate(template, target, name=None, *, engine=REPO):
    if template != "blank":
        raise ValueError("only blank projects are supported")
    target = Path(target).resolve()
    if target.exists() and any(target.iterdir()):
        raise FileExistsError(f"{target} exists and is not empty")
    name = name or re.sub(r"[^\w.-]+", "-", target.name) or "project"
    guide = engine / "ENGINE-GUIDE.md"
    if not guide.is_absolute():
        guide = target / guide
    pending = {
        "nova.json": json.dumps({"name": name, "entry": "src/main.ts"}, ensure_ascii=False, indent=2) + "\n",
        "tsconfig.json": json.dumps({"extends": (engine / "lib/tsconfig.base.json").as_posix(),
                                     "include": ["src", "tests"]}, indent=2) + "\n",
        "src/main.ts": ENTRY,
        "ENGINE-GUIDE.md": guide.read_text(encoding="utf-8"),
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
    log(f"created {target} as a blank project with the Nova guide ({len(created)} files)")
    log(f'next: nova check "{target}"; nova run "{target}"')
    return summary("new", "ok", 0, template=template, path=str(target), files=created, guide="ENGINE-GUIDE.md",
                   api="nova api", discover=["--help", "--json"], source=str(REPO / "lib/nova/index.ts"))
