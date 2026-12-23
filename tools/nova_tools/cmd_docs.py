"""Generate error and API indices."""
import re

from .ts_exports import exported_declarations
from .common import EXIT_OK, REPO, summary

ERROR_DEF = REPO / "engine" / "core" / "include" / "nova" / "core" / "error_codes.def"
ERRORS_MD = REPO / "docs" / "errors.md"
API_INDEX_MD = REPO / "docs" / "api" / "index.md"
ENTRY_RE = re.compile(r'^NOVA_ERROR\((\w+),\s*(\d+),\s*"((?:[^"\\]|\\.)*)",\s*"((?:[^"\\]|\\.)*)"\)\s*$', re.MULTILINE)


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
    """Declaration entries; overloads grouped, each variable included, own JSDoc only."""
    return [(r["kind"], r["name"], first_sentence(r["doc"])) for r in exported_declarations([path])[path.resolve()]]


def render_api_index(root=REPO):
    """The content of docs/api/index.md: one section per lib/nova module (index files list what they re-export)."""
    lib = root / "lib" / "nova"
    out = ["# API 索引（`lib/nova`）", "",
           "> 由 `nova docs` 生成，请勿手工修改。`import { 名字 } from \"nova\"`；每一项的完整说明（含单位和示例）是源码里的 JSDoc，类型来自同一份源码。"
           "下表只列声明所在的文件和 JSDoc 的第一句。参数、单位与限制见对应源码。", ""]
    out += ["`nova api Physics.addCharacter` / `nova api NavMesh.build` \u6309\u9700\u8fd4\u56de\u7b7e\u540d\u3001\u5b8c\u6574 JSDoc \u4e0e\u6765\u6e90\u884c\u3002"
            "\u67e5\u8be2\u8303\u56f4\u4e3a `nova` \u6839\u5bfc\u51fa\uff0c\u5176\u4ed6\u6a21\u5757\u4ecd\u53ef\u4ece\u4e0b\u8868\u5b9a\u4f4d\u3002\u5bfc\u5165\u522b\u540d\u4ece\u5b9e\u9645 tsconfig \u8bfb\u53d6\u3002", ""]
    count = 0
    paths = [p for p in lib.rglob("*.ts") if not p.name.endswith(".d.ts")]
    inventory = exported_declarations(paths)
    for path in sorted(lib.rglob("*.ts"), key=lambda p: p.relative_to(lib).as_posix()):
        rel = path.relative_to(lib).as_posix()
        if path.name.endswith(".d.ts") or "tests" in path.relative_to(lib).parts:
            continue
        items = [(r["kind"], r["name"], first_sentence(r["doc"])) for r in inventory[path.resolve()]]
        if not items:
            continue
        module = "nova/" + (rel[:-9] if rel.endswith("/index.ts") else rel[:-3])
        if rel == "index.ts": module = "nova"
        out += [f"## `{module}`", f"\n声明位于 `lib/nova/{rel}`。", "", "| 名字 | 种类 | 说明 |", "|---|---|---|"]
        for kind, name, doc in items:
            out.append(f"| `{name}` | {kind} | {doc} |")
            count += 1
        out.append("")
    out[2] += f" 共 {count} 个有名顶层导出声明，重载合并、多变量逐个计数。成员方法见类定义，重导出与别名见各模块源码。本索引不声称导出均可从根模块导入。"
    return "\n".join(out) + "\n"


def main(args):
    API_INDEX_MD.parent.mkdir(parents=True, exist_ok=True)
    written = []
    for path, text in ((ERRORS_MD, render_errors_md()), (API_INDEX_MD, render_api_index())):
        path.write_text(text, encoding="utf-8", newline="\n")
        written.append(str(path))
    return summary("docs", "ok", EXIT_OK, written=written)
