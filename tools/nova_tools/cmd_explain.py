"""Return a visual diagnosis from a symptom alias or a metric printed by nova look."""
from .cmd_shots import Parser, UsageError, read_json
from .common import EXIT_ERROR, EXIT_USAGE, log, summary
from .look_brief import LOOK, normalized


def main(args):
    p = Parser(prog="nova explain", description=__doc__)
    p.add_argument("query", nargs="*")
    p.add_argument("--list", action="store_true", help="list the documented symptoms and metric IDs")
    try:
        opts = p.parse_args(args.rest)
        if opts.list == bool(opts.query):
            raise UsageError("specify one symptom/metric query or --list")
        topics = read_json(LOOK / "failures" / "index.json")["topics"]
        if opts.list:
            return summary("explain", "ok", 0, topics=[{k: t[k] for k in ("id", "title", "metrics", "aliases")} for t in topics])
        key = normalized(" ".join(opts.query).strip()).replace("-", "_")
        results = [t for t in topics if key in {normalized(a).replace("-", "_") for a in (t["id"], *t["aliases"], *t["metrics"])}]
        if not results:
            log("no exact symptom or metric match; use nova explain --list")
            return summary("explain", "not-found", EXIT_USAGE, query=key)
        for t in results:
            log(f"{t['title']}: {t['diagnosis']}")
            for action in t["actions"]:
                log(f"- {action}")
        return summary("explain", "ok", 0, findings=[{**t, "guide": str(LOOK / "failures" / "README.md")} for t in results])
    except (OSError, ValueError, KeyError) as exc:
        log(str(exc))
        return summary("explain", "error", EXIT_USAGE if isinstance(exc, UsageError) else EXIT_ERROR, message=str(exc))
