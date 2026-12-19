"""nova lint: module layering, error table sync, text hygiene, and (when available) clang-format and tsc.

Checks that depend on code arriving in later phases report "skipped" with the reason, never a silent pass.
"""
import json
import re
import shutil
import sys

from .common import EXIT_CHECK_FAILED, EXIT_OK, REPO, log, repo_files, run, summary

INCLUDE_RE = re.compile(r'^\s*#\s*include\s*[<"]nova/(\w+)/', re.MULTILINE)
LINK_TARGET_RE = re.compile(r"\bnova_(\w+)\b")
CPP_SUFFIXES = {".h", ".hpp", ".cpp", ".cc", ".cxx", ".inl"}


def load_modules(root):
    data = json.loads((root / "engine" / "modules.json").read_text(encoding="utf-8"))
    return {m["name"]: m["layer"] for m in data["modules"]}


def check_modules(root, layers, findings):
    engine = root / "engine"
    on_disk = {p.name for p in engine.iterdir() if p.is_dir()}
    for name in sorted(on_disk - set(layers)):
        findings.append(("module-table", f"engine/{name} is not listed in engine/modules.json"))
    for name in sorted(set(layers) - on_disk):
        findings.append(("module-table", f"engine/modules.json lists '{name}' but engine/{name}/ does not exist"))
    for name in sorted(on_disk & set(layers)):
        if not (engine / name / "README.md").exists():
            findings.append(("module-readme", f"engine/{name}/README.md is missing"))


def check_dependencies(root, layers, findings):
    """A module may only use modules with a strictly lower layer (PLAN section 3.2)."""
    engine = root / "engine"
    for module in sorted(layers):
        mod_dir = engine / module
        if not mod_dir.is_dir():
            continue
        cmake = mod_dir / "CMakeLists.txt"
        if cmake.exists():
            for line_no, line in enumerate(cmake.read_text(encoding="utf-8").splitlines(), 1):
                if "target_link_libraries" not in line:
                    continue
                for dep in LINK_TARGET_RE.findall(line):
                    if dep in layers and dep != module and layers[dep] >= layers[module]:
                        findings.append(("layering", f"{cmake.relative_to(root).as_posix()}:{line_no}: '{module}' "
                                                     f"(layer {layers[module]}) links nova_{dep} (layer {layers[dep]})"))
        for path in mod_dir.rglob("*"):
            if path.suffix not in CPP_SUFFIXES or not path.is_file():
                continue
            text = path.read_text(encoding="utf-8", errors="replace")
            for match in INCLUDE_RE.finditer(text):
                dep = match.group(1)
                line_no = text.count("\n", 0, match.start()) + 1
                where = f"{path.relative_to(root).as_posix()}:{line_no}"
                if dep not in layers:
                    findings.append(("layering", f"{where}: includes unknown module 'nova/{dep}/'"))
                elif dep != module and layers[dep] >= layers[module]:
                    findings.append(("layering", f"{where}: '{module}' (layer {layers[module]}) includes "
                                                 f"nova/{dep}/ (layer {layers[dep]})"))


def check_error_table(root, findings):
    from .cmd_docs import render_errors_md
    errors_md = root / "docs" / "errors.md"
    if not errors_md.exists() or errors_md.read_text(encoding="utf-8") != render_errors_md(root):
        findings.append(("errors-table", "docs/errors.md is out of date: run `nova docs`"))


def check_hygiene(root, findings):
    """UTF-8 without BOM; LF line endings except .cmd/.bat (PLAN section 13.1)."""
    for path in repo_files(root):
        if not path.is_file() or path.suffix.lower() in {".png", ".jpg", ".exr", ".ktx2", ".glb", ".wav", ".ogg",
                                                       ".ttf", ".otf", ".ico", ".dll", ".exe", ".mp4", ".bmp", ".bin"}:
            continue
        rel = path.relative_to(root).as_posix()
        if rel.startswith("third_party/vendor/"):
            continue   # vendored binary archives (zip and .partNNN pieces)
        data = path.read_bytes()
        if data.startswith(b"\xef\xbb\xbf"):
            findings.append(("hygiene", f"{rel}: has a UTF-8 BOM"))
        try:
            data.decode("utf-8")
        except UnicodeDecodeError:
            findings.append(("hygiene", f"{rel}: is not valid UTF-8"))
            continue
        crlf_expected = path.suffix.lower() in {".cmd", ".bat", ".ps1"}
        has_crlf = b"\r\n" in data
        if has_crlf and not crlf_expected:
            findings.append(("hygiene", f"{rel}: uses CRLF line endings (expected LF)"))
        if crlf_expected and re.search(rb"(?<!\r)\n", data):
            findings.append(("hygiene", f"{rel}: expected CRLF line endings"))


def check_content_boundary(root, findings):
    """Keep the runtime and starter distribution free of bundled image content."""
    from .test_data import SUFFIXES as suffixes
    for name in ("engine", "lib", "templates"):
        base = root / name
        for path in sorted(base.rglob("*")) if base.exists() else []:
            if path.is_file() and path.suffix.lower() in suffixes and not {".nova", "node_modules", "__pycache__"}.intersection(path.relative_to(base).parts):
                findings.append(("base-content", f"{path.relative_to(root).as_posix()}: bundled images are outside the base engine contract; use project-selected or generated resources"))


def check_clang_format(root, skipped):
    exe = shutil.which("clang-format")
    files = [p for p in (root / "engine").rglob("*") if p.suffix in CPP_SUFFIXES]
    if not exe:
        skipped.append("clang-format: not installed")
        return []
    if not files:
        skipped.append("clang-format: no C++ files")
        return []
    rc, out = run([exe, "--dry-run", "--Werror", *map(str, files)], cwd=root)
    return [] if rc == 0 else [("clang-format", out.strip()[-1500:])]


def check_typescript(root, skipped):
    """Type checks the engine's own TypeScript library (lib/nova) with the portable tsc."""
    from .cmd_check import run_tsc
    if not (root / "lib" / "tsconfig.json").exists():
        skipped.append("tsc: lib/tsconfig.json does not exist")
        return []
    try:
        rc, diagnostics, raw = run_tsc(root / "lib" / "tsconfig.json", root / "lib")
    except RuntimeError as exc:
        skipped.append(f"tsc: {exc}")
        return []
    findings = [("tsc", f"{d['file']}:{d['line']}:{d['column']}: {d['code']}: {d['message']}") for d in diagnostics]
    if rc != 0 and not findings:
        findings.append(("tsc", raw.strip()[-800:] or f"tsc exited with code {rc}"))
    return findings


def check_bindings(root):
    """The generated bindings and nova-native.d.ts must match the annotated C++ headers (PLAN P2-9)."""
    rc, out = run([sys.executable, str(root / "tools" / "bindgen" / "bindgen.py"), "--check"], cwd=root)
    if rc == 0:
        return []
    stale = out.strip().splitlines()[-1] if out.strip() else ""
    return [("bindings", f"generated bindings are out of date ({stale}): run `python tools/bindgen/bindgen.py`")]


# Files that may use the private host interface: the public API modules wrap it, the render library never does (PLAN D4, P4-6).
PIPELINE_DIRS = ("lib/nova/render/", "lib/shaders/nova/")
SHADER_HOMES = ("lib/shaders/", "examples/", "tests/", "third_party/", "build/")


def check_open_pipeline(root, findings):
    """The built-in render pipeline is open: it lives in lib/nova/render and lib/shaders/nova, uses only the public API
    (no `nova-native` import) and no shader exists in engine C++ code (PLAN P4-6, D4)."""
    for path in repo_files(root):
        rel = path.relative_to(root).as_posix()
        if rel.startswith("third_party/vendor/"):
            continue   # vendored binary archives (zip and .partNNN pieces)
        if rel.startswith("lib/nova/render/") and path.suffix == ".ts":
            if re.search(r"from\s+[\"']nova-native[\"']", path.read_text(encoding="utf-8", errors="replace")):
                findings.append(("open-pipeline", f"{rel} imports nova-native; render code must use the public API only"))
        if path.suffix in (".slang", ".hlsl") and not rel.startswith(SHADER_HOMES):
            project = re.match(r"^(bench/scenes/[^/]+|demos/[^/]+)/shaders/", rel)
            if project and (root / project[1] / "nova.json").is_file():
                continue
            findings.append(("open-pipeline", f"{rel}: shaders belong in lib/shaders (engine), the project's shaders/ or an example"))
        if rel.startswith("engine/") and path.suffix in CPP_SUFFIXES and not rel.startswith(("engine/gpu/", "engine/script/")):
            if re.search(r'"[\w/]+\.slang"', path.read_text(encoding="utf-8", errors="replace")):
                findings.append(("open-pipeline", f"{rel} names a shader file; render passes are written in lib/nova/render, not in C++"))


# VERSIONS.md rows whose binary is pinned in third_party/downloads.json: the version in the row must be the version of the pinned files.
BINARY_ROWS = {
    "V8": ("v8", "v8-redist"), "Slang": ("slang",), "DirectX Shader Compiler": ("dxc",), "esbuild": ("esbuild",),
    "Node.js": ("node",), "TypeScript": ("typescript",), "DirectStorage": ("directstorage",),
    "D3D12 Agility SDK": ("agility",), "NVIDIA Streamline": ("streamline",), "AMD FidelityFX": ("fidelityfx",),
}
DOC_MARKER_RE = re.compile(r'<!--\s*nova-third-party:\s*row="([^"]+)"\s*version="([^"]+)"\s*-->')


def versions_rows(root):
    """(name, version cell) for every dependency row of third_party/VERSIONS.md."""
    rows = []
    for line in (root / "third_party" / "VERSIONS.md").read_text(encoding="utf-8").splitlines():
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        if line.startswith("|") and len(cells) >= 3 and cells[0] not in ("名称", "") and not set(cells[0]) <= {"-"}:
            rows.append((cells[0], cells[1]))
    return rows


def check_third_party_docs(root, findings):
    """docs/third-party/*.md summarise the dependencies at the exact pinned version. Every doc carries
    `<!-- nova-third-party: row="..." version="..." -->` markers that must match third_party/VERSIONS.md, every row of
    VERSIONS.md must be covered by a doc, and a binary's version must be the one pinned in third_party/downloads.json.
    Upgrading a dependency therefore fails lint until its summary is revisited (docs/third-party/README.md)."""
    rows = versions_rows(root)
    docs_dir = root / "docs" / "third-party"
    covered = set()
    for path in sorted(docs_dir.glob("*.md")) if docs_dir.is_dir() else []:
        if path.name == "README.md":
            continue
        rel = path.relative_to(root).as_posix()
        markers = DOC_MARKER_RE.findall(path.read_text(encoding="utf-8"))
        if not markers:
            findings.append(("third-party-docs", f"{rel}: no `<!-- nova-third-party: row=\"...\" version=\"...\" -->` marker"))
        for row, version in markers:
            match = [r for r in rows if r[0].startswith(row)]
            if not match:
                findings.append(("third-party-docs", f"{rel}: marker row \"{row}\" matches no row of third_party/VERSIONS.md"))
                continue
            name, pinned = match[0]
            covered.add(name)
            if version not in pinned:
                findings.append(("third-party-docs", f"{rel}: documents {row} {version} but third_party/VERSIONS.md pins \"{pinned}\"; update the doc (see docs/third-party/README.md)"))
    for name, _ in rows:
        if name not in covered:
            findings.append(("third-party-docs", f"third_party/VERSIONS.md row \"{name}\" has no summary in docs/third-party/ (add a marker to the doc that covers it)"))
    manifest = json.loads((root / "third_party" / "downloads.json").read_text(encoding="utf-8"))["downloads"]
    for name, pinned in rows:
        entries = BINARY_ROWS.get(name)
        if not entries:
            continue
        text = json.dumps([e for e in manifest if e["name"] in entries])
        token = pinned.replace("提交 ", "").split("（")[0].split(" ")[0].lstrip("v")
        if token not in text:
            findings.append(("third-party-docs", f"third_party/VERSIONS.md says {name} {pinned} but third_party/downloads.json pins other files ({'/'.join(entries)}); the two must agree"))


def lint(root=None):
    """Returns (findings, skipped). findings is a list of (rule, message)."""
    root = root or REPO
    findings, skipped = [], []
    layers = load_modules(root)
    check_modules(root, layers, findings)
    check_dependencies(root, layers, findings)
    check_error_table(root, findings)
    check_open_pipeline(root, findings)
    check_third_party_docs(root, findings)
    check_hygiene(root, findings)
    check_content_boundary(root, findings)
    from .version import source_version
    try:
        source_version(root)
    except (OSError, ValueError) as exc:
        findings.append(("version", str(exc)))
    findings.extend(check_clang_format(root, skipped))
    findings.extend(check_typescript(root, skipped))
    findings.extend(check_bindings(root))
    return findings, skipped


def main(args):
    findings, skipped = lint()
    for rule, message in findings:
        log(f"[{rule}] {message}")
    for item in skipped:
        log(f"[skipped] {item}")
    if findings:
        return summary("lint", "failed", EXIT_CHECK_FAILED, findings=[{"rule": r, "message": m} for r, m in findings],
                       skipped=skipped)
    return summary("lint", "ok", EXIT_OK, findings=[], skipped=skipped)
