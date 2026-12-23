"""Return compact API details directly from TypeScript declarations and JSDoc."""
import json
from pathlib import Path
import subprocess

from .cmd_check import node_exe, tsc_js
from .common import EXIT_ERROR, EXIT_USAGE, REPO, summary


def lookup(query):
    node, tsc = node_exe(), tsc_js()
    if not node or not tsc:
        raise ValueError("local Node and TypeScript are required for API lookup")
    library = REPO / "lib" / "nova"
    payload = json.dumps({"query": query, "entry": str((library / "index.ts").resolve()),
                          "tsconfig": str((REPO / "lib" / "tsconfig.base.json").resolve()),
                          "repoRoot": str(REPO.resolve())})
    script = Path(__file__).with_name("api_lookup.cjs")
    result = subprocess.run([str(node), str(script), str(tsc.parent.parent / "lib" / "typescript.js")],
                            input=payload, encoding="utf-8", capture_output=True, timeout=60)
    if result.returncode:
        raise ValueError(result.stderr.strip() or f"TypeScript API lookup exited {result.returncode}")
    return json.loads(result.stdout)


def main(args):
    rest = list(args.rest)
    if not rest or rest[0] in ("-h", "--help"):
        print("usage: nova api <symbol | Class.member | search words>\nExact symbols return signature, source and full JSDoc. Other text returns up to 20 matches.")
        return 0 if rest else summary("api", "usage-error", EXIT_USAGE)
    query = " ".join(rest).strip()
    if not query:
        print("usage: nova api <symbol | Class.member | search words>")
        return summary("api", "usage-error", EXIT_USAGE)
    try:
        result = lookup(query)
        return summary("api", "ok" if result["matches"] else "no-match", 0,
                       **result)
    except (OSError, ValueError, KeyError, json.JSONDecodeError, subprocess.SubprocessError) as exc:
        return summary("api", "error", EXIT_ERROR, message=str(exc))
