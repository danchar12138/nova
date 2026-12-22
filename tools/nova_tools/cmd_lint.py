"""nova lint: validate engineering contracts and changed C++ code."""
import json
import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

from .clang_checks import check_cpp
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
    """A module may only use modules with a strictly lower layer."""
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


def check_current_docs(root, findings):
    """Local navigation must resolve, generated inventories must match and retired plans stay removed."""
    from .cmd_docs import render_api_index
    root = Path(root).resolve()
    paths = [*root.glob("*.md"), *(root / "docs").rglob("*.md"), *(root / "engine").glob("*/README.md")]
    retired = re.compile(r"(?:decisions/0(?!165)\d{3}|\bADR\s+0(?!165)\d{3}|\bPLAN\s+(?:section|§|[DPQ]\d)|(?m:^#{1,4} +v[0-9]+[.]))")
    link = re.compile(r'(?<!!)\[[^\]\n]+\]\(([^\s)]+)(?:\s+"[^"\n]*")?\)')
    for path in paths:
        text = path.read_text(encoding="utf-8")
        rel = path.relative_to(root).as_posix()
        if retired.search(text):
            findings.append(("current-docs", f"{rel}: retired decision or historical phase instruction"))
        for match in link.finditer(text):
            url = urlsplit(match[1])
            if url.scheme or url.netloc or not url.path:
                continue
            raw = unquote(url.path)
            target = root / raw.lstrip("/") if raw.startswith("/") else path.parent / raw
            if not target.exists():
                findings.append(("doc-link", f"{rel}: unresolved local link {match[1]}"))
    if (root / "docs/PLAN.md").exists():
        findings.append(("current-docs", "docs/PLAN.md: consolidate current contracts in AGENTS and the creation boundary"))
    decisions = root / "docs/decisions"
    for path in decisions.glob("*.md"):
        if path.name != "0165-creation-boundary.md":
            findings.append(("current-docs", f"{path.relative_to(root).as_posix()}: keep current contracts in place, not another history entry"))
    api = root / "docs/api/index.md"
    if (root / "lib/nova").is_dir() and (not api.is_file() or api.read_text(encoding="utf-8") != render_api_index(root)):
        findings.append(("api-index", "docs/api/index.md is out of date; run nova docs"))


def check_hygiene(root, findings):
    """UTF-8 without BOM; LF line endings except .cmd/.bat."""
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
    """ADR 0165: enforce structure here; semantic review still applies to code and instructions."""
    def reject(item):
        findings.append(("base-content", item))

    for rel in ("examples", "demos", "bench", "templates", "docs/look", "tests/fixtures", "tests/data/manifest.json",
                "tools/nova_tools/test_data.py", "tools/nova_tools/openpbr_ref.py", "tools/nova_tools/cmd_lookbench.py", "tools/gen_test_character.py", "tools/asset_gen", "tests/projects/three-compat", "lib/nova/quality.ts"):
        if (root / rel).exists() or (root / rel).is_symlink():
            reject(f"{rel}: retired content or restoration path")
    # Test vectors are individually reviewed; a new source asset requires an explicit decision.
    vectors = {"tests/projects/lib-tests/" + name for name in ("tone48k.ogg", "assets/ext-textures.gltf", "assets/transmission.gltf")}
    media = set(".png .tga .jpg .jpeg .gif .bmp .webp .exr .dds .hdr .ktx .ktx2 .svg .glb .gltf .fbx .obj .blend .nwm .nvg .nvt .ogg .flac .wav .mp3 .mp4 .mov .webm .zip .pak".split())
    allowed = {name for names in BINARY_ROWS.values() for name in names}
    archives = {f"third_party/vendor/{name}.zip" for name in allowed if name != "streamline"}
    archives.update({"third_party/vendor/streamline.zip.part000", "third_party/vendor/streamline.zip.part001"})
    for path in repo_files(root):
        rel = path.relative_to(root).as_posix()
        if rel.startswith("third_party/vendor/"):
            if rel not in archives:
                reject(f"{rel}: unlisted dependency archive")
        elif path.suffix.lower() in media and rel not in vectors:
            reject(f"{rel}: project media does not belong in the engine")
    manifest = root / "third_party/downloads.json"
    if manifest.is_file():
        data = json.loads(manifest.read_text(encoding="utf-8"))
        names = [entry.get("name") for entry in data["downloads"]]
        if set(data) - {"downloads", "_comment"} or set(names) != allowed or len(names) != len(allowed):
            reject("third_party/downloads.json: only pinned toolchain/runtime dependencies are allowed")
    allowed_suffixes = CPP_SUFFIXES | {".ts", ".js", ".slang", ".hlsl", ".txt", ".md", ".json", ".manifest", ".def"}
    retired = re.compile(r"\b(loadDefaultFonts|withDefaultStyle|starField|starBrightness|suggestedExposure|MoonLightOptions|CustomToneMapping|detectQuality|applyQuality|qualityPresets|causticsScale|shoreFoamDepth|applyWeather|surfaceWeather|weatherfx|applyAutomaticDetail|surfaceDetail|applyInstanceTint|instanceVariationSeed|densityLayer|procBricks|procWear|createHumanoid|createCape|createSkyTexture|createIrisTexture|createEyeballGeometry|createTearMeniscus|wearMask|synthPresets|vgBakeProcedural|vgRaySource|vgProxyMesh|vtProceduralImage|residentMaterial|makeProceduralMesh|generateProceduralMaterial)\b")
    external = re.compile(r'''(?:from\s*|import\s*\(?\s*|require\s*\(\s*|#include\s*)["'<](?:\.\.?/)*(?:examples|demos|bench|templates|tests|tools)/''')
    for folder in ("engine", "lib", "types"):
        for path in (root / folder).rglob("*"):
            rel = path.relative_to(root).as_posix()
            if path.is_symlink() or path.resolve() != path.absolute():
                reject(f"{rel}: linked runtime input")
            elif path.is_file() and path.name != ".gitkeep":
                if path.suffix.lower() not in allowed_suffixes or path.name == "nova.json":
                    reject(f"{rel}: runtime accepts source and configuration, not project content")
                    continue
                text = path.read_text(encoding="utf-8", errors="replace")
                if "\0" in text or retired.search(text) or external.search(text):
                    reject(f"{rel}: embedded data, retired generator or dependency on non-runtime sources")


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
    """The generated bindings and nova-native.d.ts must match the annotated C++ headers."""
    rc, out = run([sys.executable, str(root / "tools" / "bindgen" / "bindgen.py"), "--check"], cwd=root)
    if rc == 0:
        return []
    stale = out.strip().splitlines()[-1] if out.strip() else ""
    return [("bindings", f"generated bindings are out of date ({stale}): run `python tools/bindgen/bindgen.py`")]


# Files that may use the private host interface: the public API modules wrap it, the render library never does.
PIPELINE_DIRS = ("lib/nova/render/", "lib/shaders/nova/")
SHADER_HOMES = ("lib/shaders/", "tests/", "third_party/", "build/")


def check_open_pipeline(root, findings):
    """The built-in render pipeline is open: it lives in lib/nova/render and lib/shaders/nova, uses only the public API
    (no `nova-native` import) and no shader exists in engine C++ code."""
    for path in repo_files(root):
        rel = path.relative_to(root).as_posix()
        if rel.startswith("third_party/vendor/"):
            continue   # vendored binary archives (zip and .partNNN pieces)
        if rel.startswith("lib/nova/render/") and path.suffix == ".ts":
            if re.search(r"from\s+[\"']nova-native[\"']", path.read_text(encoding="utf-8", errors="replace")):
                findings.append(("open-pipeline", f"{rel} imports nova-native; render code must use the public API only"))
        if path.suffix in (".slang", ".hlsl") and not rel.startswith(SHADER_HOMES):
            findings.append(("open-pipeline", f"{rel}: shaders belong in lib/shaders (engine), or technical tests"))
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


def lint(root=None, report=None, **options):
    """Returns (findings, skipped). findings is a list of (rule, message)."""
    root = root or REPO
    cpp = check_cpp(root, report if report is not None else {}, **options)
    if options.get("staged"):
        check_content_boundary(root, cpp)  # working tree; acceptance checks a clean snapshot
        return cpp, []
    findings, skipped = [], []
    layers = load_modules(root)
    check_modules(root, layers, findings)
    check_dependencies(root, layers, findings)
    check_error_table(root, findings)
    check_open_pipeline(root, findings)
    check_third_party_docs(root, findings)
    check_hygiene(root, findings)
    check_current_docs(root, findings)
    check_content_boundary(root, findings)
    from .version import source_version
    try:
        source_version(root)
    except (OSError, ValueError) as exc:
        findings.append(("version", str(exc)))
    findings.extend(cpp)
    findings.extend(check_typescript(root, skipped))
    findings.extend(check_bindings(root))
    return findings, skipped


def main(args):
    report = {}
    findings, skipped = lint(report=report, base=args.base, fix=args.fix, all_files=args.all,
                             full_tidy=args.full_tidy, staged=args.staged)
    findings.extend(("required-check", reason) for reason in skipped)
    for rule, message in findings:
        log(f"[{rule}] {message}")
    for item in skipped:
        log(f"[skipped] {item}")
    if findings:
        return summary("lint", "failed", EXIT_CHECK_FAILED, findings=[{"rule": r, "message": m} for r, m in findings],
                       skipped=skipped, cpp=report)
    return summary("lint", "ok", EXIT_OK, findings=[], skipped=skipped, cpp=report)
