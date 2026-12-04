"""nova docs: generate docs/errors.md from the error code table (API docs and example index arrive with later phases)."""
import re

from .common import EXIT_OK, REPO, summary

ERROR_DEF = REPO / "engine" / "core" / "include" / "nova" / "core" / "error_codes.def"
ERRORS_MD = REPO / "docs" / "errors.md"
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


def main(args):
    ERRORS_MD.write_text(render_errors_md(), encoding="utf-8", newline="\n")
    return summary("docs", "ok", EXIT_OK, written=[str(ERRORS_MD)])
