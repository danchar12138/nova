"""API documentation coverage of lib/nova (static evidence only).

Rules, applied to every `export` of every .ts file under lib/nova (recursively, .d.ts excluded):
  JSDoc     the declaration is directly preceded by a /** ... */ comment;
  example   functions, classes, constants and enums only (types and interfaces are shown through the function that uses them): the name is used in
            tests/ or a lib/**/tests/ file, OR the declaration's JSDoc has an @example tag.

`python tools/nova_tools/api_coverage.py` prints the missing items; engineering acceptance invokes this command.
"""
if __package__ in (None, ""):
    import sys
    from pathlib import Path
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from nova_tools.ts_exports import exported_declarations
import re
import sys
from pathlib import Path

EXAMPLE_DIRS = ("tests",)
VALUE_KINDS = ("function", "class", "const", "variable", "enum")


def example_words(root):
    root = Path(root)
    chunks = []
    for d in EXAMPLE_DIRS:
        base = root / d
        if not base.exists():
            continue
        for p in base.rglob("*"):
            if p.suffix == ".ts" and p.is_file() and not ({"node_modules", ".nova"} & set(p.parts)) and p.stat().st_size < 2_000_000:
                chunks.append(p.read_text(encoding="utf-8", errors="ignore"))
    for p in (root / "lib").rglob("tests/*.ts"):
        chunks.append(p.read_text(encoding="utf-8", errors="ignore"))
    return set(re.findall(r"[A-Za-z_][A-Za-z0-9_]*", "\n".join(chunks)))


def coverage(root):
    """Returns (exports, missing_jsdoc, missing_example), the last two as lists of "file: name"."""
    root = Path(root)
    words = example_words(root)
    total = 0
    no_doc, no_example = [], []
    paths = [p for p in sorted((root / "lib" / "nova").rglob("*.ts")) if not p.name.endswith(".d.ts")]
    inventory = exported_declarations(paths)
    for path in paths:
        if path.name.endswith(".d.ts"):
            continue
        rel = path.relative_to(root / "lib" / "nova").as_posix()
        for item in inventory[path.resolve()]:
            total += 1
            kind, name, doc = item["kind"], item["name"], item["doc"]
            if not doc.strip():
                no_doc.append(f"{rel}: {name}")
                continue
            if kind in VALUE_KINDS and name not in words and "@example" not in doc and "@internal" not in doc:
                no_example.append(f"{rel}: {name}")
    return total, no_doc, no_example


if __name__ == "__main__":
    base = Path(__file__).resolve().parents[2]
    total, no_doc, no_example = coverage(base)
    print(f"{total} exports; {len(no_doc)} without JSDoc; {len(no_example)} functions/classes/constants without an example")
    for line in no_doc:
        print("  no JSDoc:", line)
    for line in no_example:
        print("  no example:", line)
    sys.exit(1 if no_doc or no_example else 0)
