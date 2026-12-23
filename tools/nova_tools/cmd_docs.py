"""Look up live contracts without generating manuals."""
import re

from .common import EXIT_ERROR, EXIT_OK, REPO, summary

ERROR_DEF = "engine/core/include/nova/core/error_codes.def"
ENTRY_RE = re.compile(r'^NOVA_ERROR\((\w+),\s*(\d+),\s*"((?:[^"\\]|\\.)*)",\s*"((?:[^"\\]|\\.)*)"\)\s*$', re.MULTILINE)


def error_catalog(root):
    rows = {}
    for line, text in enumerate((root / ERROR_DEF).read_text(encoding="utf-8").splitlines(), 1):
        text = text.strip()
        if not text or text.startswith("//"):
            continue
        match = ENTRY_RE.fullmatch(text)
        if not match:
            raise ValueError(f"{ERROR_DEF}:{line}: invalid error definition")
        category, number, message, hint = match.groups()
        code = f"NV-{category}-{int(number):04d}"
        if code in rows or not message or not hint:
            raise ValueError(f"{ERROR_DEF}:{line}: duplicate or incomplete {code}")
        rows[code] = dict(message=message, hint=hint, source=ERROR_DEF, line=line)
    if not rows:
        raise ValueError(f"empty {ERROR_DEF}")
    return rows


def main(args):
    query = " ".join(args.rest).strip()
    if not query:
        return summary("docs", "ok", EXIT_OK, usage="nova docs NV-... | nova api <symbol or search words>",
                       sources=[ERROR_DEF, "lib/nova/index.ts"], written=[])
    if not query.upper().startswith("NV-"):
        from .cmd_api import main as api
        return api(args)
    try:
        row = error_catalog(REPO).get(query.upper())
    except (OSError, ValueError) as exc:
        return summary("docs", "error", EXIT_ERROR, message=str(exc))
    return summary("docs", "ok" if row else "no-match", EXIT_OK if row else EXIT_ERROR,
                   code=query.upper(), **(row or {}))
