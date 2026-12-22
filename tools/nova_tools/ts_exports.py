"""Shared syntax inventory for documentation and declaration coverage."""
import json
import subprocess
from pathlib import Path
from .cmd_check import node_exe, tsc_js


def exported_declarations(paths):
    paths = [Path(p).resolve() for p in paths]
    node, tsc = node_exe(), tsc_js()
    if not node or not tsc:
        raise RuntimeError("API indexing needs the pinned Node/TypeScript toolchain; run nova fetch")
    result = subprocess.run([str(node), str(Path(__file__).with_suffix(".cjs")), str(tsc.parent.parent / "lib/typescript.js")],
                            input=json.dumps([str(p) for p in paths]), encoding="utf-8", capture_output=True, timeout=60, check=True)
    values = json.loads(result.stdout)
    return {p: values[str(p)] for p in paths}
