"""Create a content-free workspace from a closed set of text files."""
import json
import re
from pathlib import Path

from .common import LOCAL_TOOLS, EXIT_ERROR, EXIT_USAGE, REPO, log, summary

# There is no source directory to copy, overlay or restore. These are the entire starter.
ENTRY = 'import { onFrame } from "nova";\n\nonFrame(() => {});\n'

def instantiate(template, target, name=None, *, engine=REPO, paired=False):
    if template != "blank":
        raise ValueError("only blank projects are supported")
    target = Path(target).resolve()
    if target.exists() and any(target.iterdir()):
        raise FileExistsError(f"{target} exists and is not empty")
    name = name or re.sub(r"[^\w.-]+", "-", target.name) or "project"
    guide = (engine.parent / "project" if LOCAL_TOOLS and engine == REPO else engine) / "ENGINE-GUIDE.md"
    if not guide.is_absolute():
        guide = target / guide
    pending = {
        "nova.json": json.dumps({"name": name, "entry": "src/main.ts"}, ensure_ascii=False, indent=2) + "\n",
        "tsconfig.json": json.dumps({"extends": (engine / "engine/tsconfig.base.json").as_posix(),
                                     "include": ["src", "tests"]}, indent=2) + "\n",
        "src/main.ts": ENTRY,
        "ENGINE-GUIDE.md": guide.read_text(encoding="utf-8"),
    }
    # A workspace places the SDK rules one level above its paired project.
    if not paired:
        from .release import GAME_RULES
        source = guide.parent
        rules = source / ('AGENTS.md' if (source / 'SDK.json').is_file() else GAME_RULES)
        if LOCAL_TOOLS and engine == REPO:
            rules = engine.parent / 'AGENTS.md'
        pending['AGENTS.md'] = rules.read_text(encoding='utf-8')
    for dest, text in pending.items():
        out = target / dest
        out.parent.mkdir(parents=True, exist_ok=True)
        with out.open("x", encoding="utf-8", newline="\n") as stream:
            stream.write(text)
    return list(pending)


def command_parser():
    from .contracts import Parser
    p = Parser(prog='nova new')
    p.add_argument('directory')
    p.add_argument('--name')
    if LOCAL_TOOLS:
        p.add_argument('--export', action='store_true', help='移交整个可编辑工作区。Write a complete portable ZIP including workspace Git, project, runtime and offline inputs')
    else:
        p.add_argument('--workspace', action='store_true', help='创建可移交给另一台电脑继续编辑和运行的独立工作区。Create from a verified SDK or clean checkout. With verified Dev, build missing Shipping runtime targets automatically')
        p.add_argument('--no-build', action='store_true', help='require existing verified builds for --workspace')
        p.add_argument('--from-workspace', metavar='OLD', help='copy project and non-overlapping engine source edits, leave OLD untouched')
        p.add_argument('--restore', action='store_true', help='restore missing offline inputs in a matching workspace from this SDK')
        p.add_argument('--preview', action='store_true', help='check and report edits without building or publishing')
    return p


def main(args):
    rest = list(args.rest)
    if rest[:1] == ['blank'] and len(rest) > 1:
        rest.pop(0)
    try:
        opts = command_parser().parse_args(rest)
    except ValueError as exc:
        log(str(exc))
        return summary('new', 'usage-error', EXIT_USAGE, message=str(exc))
    if getattr(opts, 'export', False):
        from .release import export_workspace
        return summary('new', 'ok', 0, **export_workspace(REPO.parent, Path(opts.directory).resolve()))
    if getattr(opts, 'restore', False):
        if opts.workspace or opts.from_workspace or opts.preview or opts.no_build or opts.name:
            raise ValueError('--restore only takes an existing workspace path')
        from .release import repair
        return summary('new', 'ok', 0, restored=repair(REPO, Path(opts.directory).resolve()))
    if getattr(opts, 'workspace', False):
        from .cmd_workspace import main as workspace
        return workspace(opts)
    if any(getattr(opts,k,None) for k in ('from_workspace','preview','no_build')):
        return summary('new','usage-error',EXIT_USAGE,message='--from-workspace, --preview and --no-build require --workspace')
    template, target, name = 'blank', opts.directory, opts.name
    try:
        created = instantiate(template, target, name)
    except (OSError, ValueError) as exc:
        log(str(exc))
        return summary("new", "error", EXIT_ERROR, message=str(exc))
    target = Path(target).resolve()
    log(f"created {target} as a blank project with the Nova guide ({len(created)} files)")
    log(f'next: nova check "{target}"; nova run "{target}"')
    from .onboarding import entry_points
    return summary("new", "ok", 0, template=template, path=str(target), files=created, guide=str(target / "ENGINE-GUIDE.md"),
                   **entry_points(), source=str(REPO / "engine/index.ts"))
