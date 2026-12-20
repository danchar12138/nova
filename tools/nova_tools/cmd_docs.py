"""nova docs: generates docs/errors.md (error code table), docs/api/index.md (every export of lib/nova with the first sentence of its JSDoc)
and docs/api/examples.md (what each example, demo and template is for). The two api files are what `nova new` projects are told to read
when they look up the API (templates/AGENTS.md)."""
import re

from .common import EXIT_OK, REPO, summary

ERROR_DEF = REPO / "engine" / "core" / "include" / "nova" / "core" / "error_codes.def"
ERRORS_MD = REPO / "docs" / "errors.md"
API_INDEX_MD = REPO / "docs" / "api" / "index.md"
EXAMPLES_MD = REPO / "docs" / "api" / "examples.md"
ENTRY_RE = re.compile(r'^NOVA_ERROR\((\w+),\s*(\d+),\s*"((?:[^"\\]|\\.)*)",\s*"((?:[^"\\]|\\.)*)"\)\s*$', re.MULTILINE)
EXPORT_RE = re.compile(r"^export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function|class|const|interface|type|enum)\s+(\w+)", re.MULTILINE)


def render_errors_md(root=REPO):
    """Return the expected content of docs/errors.md for the repo at `root`."""
    rows = []
    def_file = root / ERROR_DEF.relative_to(REPO)
    for category, number, message, hint in ENTRY_RE.findall(def_file.read_text(encoding="utf-8")):
        code = f"NV-{category}-{int(number):04d}"
        rows.append(f"| `{code}` | {message} | {hint} |")
    return ("# 错误码表\n\n"
            "> 由 `nova docs` 从 `engine/core/include/nova/core/error_codes.def` 生成，请勿手工修改。\n\n"
            "| 错误码 | 含义 | 修复建议 |\n|---|---|---|\n" + "\n".join(rows) + "\n")


def first_sentence(text, limit=150):
    """First sentence of a JSDoc body (tags and @example blocks dropped), on one line, at most `limit` characters."""
    lines = []
    for raw in text.splitlines():
        line = re.sub(r"^\s*\*\s?", "", raw).strip()
        if line.startswith("@"):
            break
        if not line and lines:
            break
        if line:
            lines.append(line)
    body = " ".join(lines)
    match = re.match(r"(.+?[.!?])(\s|$)", body)
    body = match.group(1) if match else body
    body = body.replace("|", "\\|")
    return body if len(body) <= limit else body[: limit - 1].rstrip() + "…"


def module_exports(path):
    """[(kind, name, first JSDoc sentence)] of the declarations exported by one .ts file, in source order, with function overloads grouped."""
    text = path.read_text(encoding="utf-8")
    found = []
    functions = {}
    for match in EXPORT_RE.finditer(text):
        before = text[: match.start()].rstrip()
        doc = ""
        if before.endswith("*/"):
            start = before.rfind("/**")
            if start >= 0:
                doc = first_sentence(before[start + 3 : -2])
        kind, name = match.group(1), match.group(2)
        if kind == "function" and name in functions:
            index = functions[name]
            if not found[index][3] and doc:
                position, old_kind, old_name, _ = found[index]
                found[index] = (position, old_kind, old_name, doc)
            continue
        if kind == "function":
            functions[name] = len(found)
        found.append((match.start(), kind, name, doc))
    return [(kind, name, doc) for _, kind, name, doc in found]


def render_api_index(root=REPO):
    """The content of docs/api/index.md: one section per lib/nova module (index files list what they re-export)."""
    lib = root / "lib" / "nova"
    out = ["# API 索引（`lib/nova`）", "",
           "> 由 `nova docs` 生成，请勿手工修改。`import { 名字 } from \"nova\"`；每一项的完整说明（含单位和示例）是源码里的 JSDoc，类型来自同一份源码。"
           "下表只列声明所在的文件和 JSDoc 的第一句。示例索引见 [examples.md](examples.md)，模块设计见 `docs/architecture/`。", ""]
    count = 0
    for path in sorted(lib.rglob("*.ts"), key=lambda p: p.relative_to(lib).as_posix()):
        rel = path.relative_to(lib).as_posix()
        if path.name.endswith(".d.ts") or "tests" in path.relative_to(lib).parts:
            continue
        items = module_exports(path)
        if not items:
            continue
        out += [f"## `{rel}`", "", "| 名字 | 种类 | 说明 |", "|---|---|---|"]
        for kind, name, doc in items:
            out.append(f"| `{name}` | {kind} | {doc} |")
            count += 1
        out.append("")
    out[2] += f" 共 {count} 个导出声明（`index.ts` 里的 `export ... from` 不重复列出，见声明所在的文件）。"
    return "\n".join(out) + "\n"


def first_comment(path, limit=200):
    """The first `//` comment line of a source file without its 'Example NN:' prefix, or ''."""
    if not path.exists():
        return ""
    for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if not stripped.startswith("//"):
            return ""
        text = stripped.lstrip("/").strip()
        text = re.sub(r"^Example\s+\d+:\s*", "", text)
        if text:
            return text.replace("|", "\\|")[:limit]
    return ""


def readme_summary(path, limit=200):
    """The first prose line of a README (after the title), or ''."""
    if not path.exists():
        return ""
    for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        stripped = line.strip()
        if stripped and not stripped.startswith(("#", ">", "|", "```", "-", "!")):
            return stripped.replace("|", "\\|")[:limit]
    return ""


def render_examples_md(root=REPO):
    """The content of docs/api/examples.md: examples, demos and templates with one line each."""
    out = ["# 示例、演示与模板索引", "",
           "> 由 `nova docs` 生成，请勿手工修改。示例用于查询接口和复验，不代表推荐实现或成品质量：`nova run examples/<名>`，`nova check examples/<名>`。", ""]
    for title, folder, summarise in (("示例（`examples/`）", "examples", None), ("演示（`demos/`）", "demos", "readme"), ("模板（`templates/`，`nova new <目录>`）", "templates", None)):
        base = root / folder
        if not base.exists():
            continue
        out += [f"## {title}", "", "| 项目 | 内容 |", "|---|---|"]
        for project in sorted(p for p in base.iterdir() if p.is_dir() and (p / "nova.json").is_file()):
            entry = project / "src" / "main.ts"
            text = (readme_summary(project / "README.md") if summarise == "readme" else "") or first_comment(entry)
            out.append(f"| `{folder}/{project.name}` | {text} |")
        out.append("")
    return "\n".join(out) + "\n"


def main(args):
    API_INDEX_MD.parent.mkdir(parents=True, exist_ok=True)
    written = []
    for path, text in ((ERRORS_MD, render_errors_md()), (API_INDEX_MD, render_api_index()), (EXAMPLES_MD, render_examples_md())):
        path.write_text(text, encoding="utf-8", newline="\n")
        written.append(str(path))
    return summary("docs", "ok", EXIT_OK, written=written)
