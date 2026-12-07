"""nova new <template> <dir> [--name NAME]: creates a game project from a template (PLAN section 8.1).

Templates live in templates/<name>/ of the engine repository: blank, 3d, third-person, fps, 2d, sim. The new project can be anywhere;
its tsconfig.json points back at this repository's lib/tsconfig.base.json. `{{name}}`, `{{engine}}` and `{{template}}` in text files are
replaced. Every project also gets an AGENTS.md (layout, commands, how to look up the API) from templates/AGENTS.md unless the template
has its own. Then: nova check <dir>, nova test <dir>, nova run <dir>.
"""
import re
import shutil
from pathlib import Path

from .common import EXIT_ERROR, EXIT_USAGE, REPO, log, summary

TEMPLATES = REPO / "templates"
TEXT_SUFFIXES = {".json", ".ts", ".md", ".rml", ".rcss", ".slang", ".txt"}


def available():
    return sorted(p.name for p in TEMPLATES.iterdir() if p.is_dir()) if TEMPLATES.exists() else []


def fill(text, name, engine, template):
    return text.replace("{{name}}", name).replace("{{engine}}", engine).replace("{{template}}", template)


def instantiate(template, target, name=None):
    """Copies a template into `target` (must not exist or be empty). Returns the list of created files (relative paths)."""
    source = TEMPLATES / template
    target = Path(target).resolve()
    name = name or re.sub(r"[^A-Za-z0-9_.-]+", "-", target.name) or template
    if target.exists() and any(target.iterdir()):
        raise FileExistsError(f"{target} exists and is not empty")
    engine = REPO.as_posix()
    created = []
    for path in sorted(source.rglob("*")):
        if path.is_dir() or ".nova" in path.parts:
            continue
        rel = path.relative_to(source)
        out = target / rel
        out.parent.mkdir(parents=True, exist_ok=True)
        if path.suffix.lower() in TEXT_SUFFIXES:
            out.write_text(fill(path.read_text(encoding="utf-8"), name, engine, template), encoding="utf-8", newline="\n")
        else:
            shutil.copyfile(path, out)
        created.append(rel.as_posix())
    guide = TEMPLATES / "AGENTS.md"
    if "AGENTS.md" not in created and guide.exists():
        (target / "AGENTS.md").write_text(fill(guide.read_text(encoding="utf-8"), name, engine, template), encoding="utf-8", newline="\n")
        created.append("AGENTS.md")
    return created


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
    if len(positional) != 2:
        log("usage: nova new <template> <dir> [--name NAME]")
        log("templates: " + ", ".join(available()))
        return summary("new", "usage-error", EXIT_USAGE, templates=available())
    template, target = positional
    if template not in available():
        log(f"unknown template '{template}'. Templates: {', '.join(available())}")
        return summary("new", "usage-error", EXIT_USAGE, templates=available())
    try:
        created = instantiate(template, target, name)
    except FileExistsError as exc:
        log(str(exc))
        return summary("new", "error", EXIT_ERROR, message=str(exc))
    target = Path(target).resolve()
    log(f"created {target} from template '{template}' ({len(created)} files)")
    log(f"next: nova check {target} && nova test {target} && nova run {target}")
    return summary("new", "ok", 0, template=template, path=str(target), files=created)
