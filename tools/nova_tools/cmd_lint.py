"""nova lint: validate engineering contracts and changed C++ code."""
import json
import os
from pathlib import Path
import re
import sys
import zipfile
from urllib.parse import unquote, urlsplit

from .clang_checks import check_cpp
from .cmd_audit import source_components, source_inventory
from .cmd_fetch import _joined_sha256
from .common import EXIT_CHECK_FAILED, EXIT_OK, REPO, log, repo_files, run, summary
from .project_inputs import file_digest

INCLUDE_RE = re.compile(r'^\s*#\s*include\s*[<"]nova/(\w+)/', re.MULTILINE)
LINK_TARGET_RE = re.compile(r"\bnova_(\w+)\b")
CPP_SUFFIXES = {".h", ".hpp", ".cpp", ".cc", ".cxx", ".inl"}


def load_modules(root):
    data = json.loads((root / "native" / "modules.json").read_text(encoding="utf-8"))
    return {m["name"]: m["layer"] for m in data["modules"]}


def check_modules(root, layers, findings):
    engine = root / "native"
    on_disk = {p.name for p in engine.iterdir() if p.is_dir()}
    for name in sorted(on_disk - set(layers)):
        findings.append(("module-table", f"native/{name} is not listed in native/modules.json"))
    for name in sorted(set(layers) - on_disk):
        findings.append(("module-table", f"native/modules.json lists '{name}' but native/{name}/ does not exist"))


def check_dependencies(root, layers, findings):
    """A module may only use modules with a strictly lower layer."""
    engine = root / "native"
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


UPSTREAM = tuple(f'third_party/src/{key}/' for key in source_components().values())


def check_current_docs(root, findings):
    allowed = {"README.md", "AGENTS.md", "sdk/AGENTS.md", "DEVELOPMENT-ROADMAP.md", "ENGINE-GUIDE.md"}
    root = root.resolve()
    tracked = repo_files(root)
    for required in sorted(allowed):
        if not (root / required).is_file():
            findings.append(("current-docs", f"missing required document {required}"))
    if (root / "docs").exists():
        findings.append(("current-docs", "docs/: remove the scattered documentation tree"))
    paths = []
    documentation_suffixes = {".md", ".markdown", ".mdx", ".rst", ".adoc", ".txt"}
    for path in tracked:
        if path.suffix.lower() not in documentation_suffixes or not path.is_file():
            continue
        rel = path.relative_to(root).as_posix()
        if rel.startswith(UPSTREAM) or path.name.upper().startswith(("LICENSE", "LICENCE", "NOTICE", "COPYING")):
            continue
        if path.name.lower() == "cmakelists.txt":
            continue
        if rel not in allowed:
            findings.append(("current-docs", f"{rel}: unexpected document, maintained files are {sorted(allowed)}"))
        else:
            paths.append(path)
    retired = re.compile(r"(?:decisions/0\d{3}|\bADR\s+0\d{3}|\bPLAN\s+(?:section|§|[DPQ]\d)|(?m:^#{1,4} +v[0-9]+[.]))")
    link = re.compile(r'\[[^\]\n]+\]\(([^\s)]+)(?:\s+"[^"\n]*")?\)')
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


def check_api_text(root, findings):
    # These comments become compiler hints and retrieval documents. Limit to engine
    # contracts: punctuation and placeholder text in creative projects remain unrestricted.
    for path in repo_files(root):
        rel = path.relative_to(root).as_posix()
        if not (rel.startswith(('engine/',)) and rel.endswith('.ts') and path.is_file()):
            continue
        data = path.read_bytes()
        for block in re.finditer(rb'/\*\*.*?\*/', data, re.DOTALL):
            bad = re.search(rb'\?{3,}|\xef\xbf\xbd', block[0])
            if bad:
                line = data.count(b'\n', 0, block.start() + bad.start()) + 1
                findings.append(('api-text', f'{rel}:{line}: possible character loss in API description'))


def check_hygiene(root, findings):
    """UTF-8 without BOM; LF line endings except .cmd/.bat."""
    for path in repo_files(root):
        if not path.is_file() or path.suffix.lower() in {".png", ".jpg", ".exr", ".ktx2", ".glb", ".wav", ".ogg",
                                                       ".ttf", ".otf", ".ico", ".dll", ".exe", ".mp4", ".bmp", ".bin"}:
            continue
        rel = path.relative_to(root).as_posix()
        if rel.startswith(UPSTREAM + ("third_party/vendor/",)) or rel == "third_party/models/potion/zh-en.nvec":
            continue  # pinned binary payloads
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


def check_source_layout(root, reject):
    # Check the index even if the worktree no longer contains the staged paths.
    directories = tuple(sorted(f"third_party/src/{name}/" for name in source_components().values()))
    if (root / ".gitmodules").exists() or (root / ".gitmodules").is_symlink():
        reject(".gitmodules: nested repositories are forbidden")
    for directory in directories:
        for marker in (".git", ".gitmodules"):
            path = root / directory / marker
            if path.exists() or path.is_symlink():
                reject(f"{directory}{marker}: nested repositories are forbidden")
    rc, output = run(["git", "ls-files", "--stage", "-z"], cwd=root)
    if rc:
        reject(f"cannot inspect Git index: {output.strip()}")
        return
    tracked = set()
    for record in output.split("\0"):
        header, _, rel = record.partition("\t")
        if header.startswith(("160000 ", "120000 ")) or rel.startswith("runtime/") or rel == "SDK.json":
            reject(f"{rel}: nested repository, link or delivery artifact")
        tracked.add(rel)
    vendor = root / 'third_party/vendor'
    if vendor.is_dir():
        for path in vendor.iterdir():
            if path.relative_to(root).as_posix() not in tracked:
                reject(f'{path.name}: missing from Git dependency snapshot')
    for directory in directories:
        if not any(rel.startswith(directory) for rel in tracked):
            reject(f"{directory}: missing tracked sources")
        for base, _, names in os.walk(root / directory):
            for name in names:
                rel = (Path(base) / name).relative_to(root).as_posix()
                if rel not in tracked and rel != 'third_party/src/nrd/Shaders/NRDConfig.hlsli':
                    reject(f"{rel}: untracked dependency source")


BOOTSTRAP_ARCHIVES = {"kit", "python", "analysis", "git", "msvc", "clang", "crt"}


def read_manifest(path, reject, expected=dict):
    try:
        data = json.loads(path.read_bytes())
        if not isinstance(data, expected):
            raise ValueError(f"expected {expected.__name__}")
        return data
    except (OSError, ValueError) as exc:
        reject(f"third_party/{path.name}: {exc}")
        return expected()


def read_downloads(third, reject):
    data = read_manifest(third / "downloads.json", reject)
    entries = data.get("downloads")
    if not isinstance(entries, list):
        entries = []
    downloads = {e["name"]: e for e in entries if isinstance(e, dict) and isinstance(e.get("name"), str)}
    if set(data) - {"downloads", "_comment"} or downloads.keys() != DOWNLOADS or len(entries) != len(DOWNLOADS):
        reject("third_party/downloads.json: only pinned toolchain/runtime dependencies are allowed")
    return downloads


def check_archives(root, reject):
    third = root / "third_party"
    vendor = third / "vendor"
    locks = read_manifest(third / "bootstrap.json", reject)
    if locks.keys() - {"sources"} != BOOTSTRAP_ARCHIVES:
        reject(f"third_party/bootstrap.json: missing or unexpected archives {sorted(BOOTSTRAP_ARCHIVES ^ (locks.keys() - {'sources'}))}")
    try:
        source_inventory(third, locks.get("sources"))
    except (OSError, ValueError, zipfile.BadZipFile) as exc:
        reject(f"third_party: {exc}")

    downloads = read_downloads(third, reject)
    # The joined digest covers every byte, including the final part. Enumerate the
    # actual directory as well as Git paths so ignored extras cannot shadow a ZIP.
    listed = set()
    for name in sorted(BOOTSTRAP_ARCHIVES | DOWNLOADS):
        entry = downloads.get(name) if name in DOWNLOADS else locks.get(name)
        if not isinstance(entry, dict):
            reject(f"third_party/vendor/{name}.zip: missing archive lock")
            continue
        digest = entry.get("vendor_sha256" if name in DOWNLOADS else "sha256")
        archive = vendor / f"{name}.zip"
        parts = sorted(vendor.glob(f"{name}.zip.part*"))
        if parts:
            if name == "python" or len(parts) < 2 or any(p.name != f"{name}.zip.part{i:03d}" for i, p in enumerate(parts)):
                reject(f"{archive.name}: expected consecutive parts starting at part000")
                continue
        else:
            parts = [archive]
        listed.update(p.name for p in parts)
        try:
            if (any(not p.is_file() or p.resolve() != p.absolute() or not p.stat().st_size for p in parts)
                    or (name not in DOWNLOADS and sum(p.stat().st_size for p in parts) != entry.get("bytes"))
                    or _joined_sha256(parts) != digest):
                reject(f"third_party/vendor/{archive.name}: missing or differs from pinned offline input")
        except OSError as exc:
            reject(f"{archive.name}: {exc}")
    return listed


def check_content_boundary(root, findings):
    """Enforce structure here; semantic review still applies to code and instructions."""
    def reject(item):
        findings.append(("base-content", item))

    for rel in ("examples", "demos", "bench", "templates", "docs/look", "tests/fixtures", "tests/data/manifest.json",
                "tools/nova_tools/test_data.py", "tools/nova_tools/openpbr_ref.py", "tools/nova_tools/cmd_lookbench.py", "tools/gen_test_character.py", "tools/asset_gen", "tests/projects/three-compat", "engine/quality.ts"):
        if (root / rel).exists() or (root / rel).is_symlink():
            reject(f"{rel}: retired content or restoration path")
    # Test vectors are individually reviewed; a new source asset requires an explicit decision.
    vectors = {"tests/projects/lib-tests/" + name for name in ("tone48k.ogg", "assets/ext-textures.gltf", "assets/transmission.gltf")}
    branding = {'.github/assets/nova.svg', '.github/assets/social.png', 'native/app/nova.ico'}
    media = set(".ico .png .tga .jpg .jpeg .gif .bmp .webp .exr .dds .hdr .ktx .ktx2 .svg .glb .gltf .fbx .obj .blend .nwm .nvg .nvt .ogg .flac .wav .mp3 .mp4 .mov .webm .zip .pak".split())
    check_source_layout(root, reject)
    archives = check_archives(root, reject)
    vendor = root / "third_party/vendor"
    present = {p.name for p in vendor.iterdir()} if vendor.is_dir() else set()
    for path in repo_files(root):
        rel = path.relative_to(root).as_posix()
        if rel.startswith("third_party/vendor/"):
            present.add(rel.removeprefix("third_party/vendor/"))
        elif path.name.casefold() == ".gitmodules" and (rel != ".gitmodules" or not path.exists()):
            reject(f"{rel}: nested repositories are forbidden")
        elif (path.suffix.lower() in media or ".zip.part" in path.name.lower()) and rel not in vectors and rel not in branding:
            reject(f"{rel}: project media does not belong in the engine")
    for extra in sorted(present - archives):
        reject(f"third_party/vendor/{extra}: unlisted dependency archive")
    allowed_suffixes = CPP_SUFFIXES | {".ts", ".js", ".slang", ".hlsl", ".txt", ".md", ".json", ".manifest", ".def"}
    retired = re.compile(r"\b(loadDefaultFonts|withDefaultStyle|starField|starBrightness|suggestedExposure|MoonLightOptions|CustomToneMapping|detectQuality|applyQuality|qualityPresets|causticsScale|shoreFoamDepth|applyWeather|surfaceWeather|weatherfx|applyAutomaticDetail|surfaceDetail|applyInstanceTint|instanceVariationSeed|densityLayer|procBricks|procWear|createHumanoid|createCape|createSkyTexture|createIrisTexture|createEyeballGeometry|createTearMeniscus|wearMask|synthPresets|vgBakeProcedural|vgRaySource|vgProxyMesh|vtProceduralImage|residentMaterial|makeProceduralMesh|generateProceduralMaterial)\b")
    external = re.compile(r'''(?:from\s*|import\s*\(?\s*|require\s*\(\s*|#include\s*)["'<](?:\.\.?/)*(?:examples|demos|bench|templates|tests|tools)/''')
    for folder in ("native", "engine", "shaders"):
        for path in (root / folder).rglob("*"):
            rel = path.relative_to(root).as_posix()
            if path.is_symlink() or path.resolve() != path.absolute():
                reject(f"{rel}: linked runtime input")
            elif path.is_file() and path.name != ".gitkeep":
                if rel == "native/app/nova.ico":
                    continue
                if (path.suffix.lower() not in allowed_suffixes and rel != "native/app/nova.rc.in") or path.name == "nova.json":
                    reject(f"{rel}: runtime accepts source and configuration, not project content")
                    continue
                text = path.read_text(encoding="utf-8", errors="replace")
                if "\0" in text or retired.search(text) or external.search(text):
                    reject(f"{rel}: embedded data, retired generator or dependency on non-runtime sources")


def check_typescript(root, skipped):
    """Type check the library and its in-tree consumers together with the portable tsc."""
    from .cmd_check import run_tsc
    if not (root / "engine" / "tsconfig.json").exists():
        skipped.append("tsc: engine/tsconfig.json does not exist")
        return []
    try:
        diagnostics = run_tsc(root / "engine" / "tsconfig.json", root / "engine")
    except RuntimeError as exc:
        skipped.append(f"tsc: {exc}")
        return []
    findings = [("tsc", f"{d['file']}:{d['line']}:{d['column']}: {d['code']}: {d['message']}") for d in diagnostics]
    return findings


def check_bindings(root):
    """The generated bindings and nova-native.d.ts must match the annotated C++ headers."""
    rc, out = run([sys.executable, str(root / "tools" / "bindgen" / "bindgen.py"), "--check"], cwd=root)
    if rc == 0:
        return []
    stale = out.strip().splitlines()[-1] if out.strip() else ""
    return [("bindings", f"generated bindings are out of date ({stale}): run `python tools/bindgen/bindgen.py`")]


# Files that may use the private host interface: the public API modules wrap it, the render library never does.
PIPELINE_DIRS = ("engine/render/", "shaders/nova/")
SHADER_HOMES = ("shaders/", "tests/", "third_party/", "build/")


def check_open_pipeline(root, findings):
    """The built-in render pipeline is open: it lives in engine/render and shaders/nova, uses only the public API
    (no `nova-native` import) and no shader exists in engine C++ code."""
    for path in repo_files(root):
        rel = path.relative_to(root).as_posix()
        if rel.startswith("third_party/vendor/"):
            continue   # vendored binary archives (zip and .partNNN pieces)
        if not path.is_file():
            continue  # An unstaged deletion is still listed in the index.
        if rel.startswith("engine/render/") and path.suffix == ".ts":
            if re.search(r"from\s+[\"']nova-native[\"']", path.read_text(encoding="utf-8", errors="replace")):
                findings.append(("open-pipeline", f"{rel} imports nova-native; render code must use the public API only"))
        if path.suffix in (".slang", ".hlsl") and not rel.startswith(SHADER_HOMES):
            findings.append(("open-pipeline", f"{rel}: shaders belong in shaders (engine), or technical tests"))
        if rel.startswith("native/") and path.suffix in CPP_SUFFIXES and not rel.startswith(("native/gpu/", "native/script/")):
            if re.search(r'"[\w/]+\.slang"', path.read_text(encoding="utf-8", errors="replace")):
                findings.append(("open-pipeline", f"{rel} names a shader file; render passes are written in engine/render, not in C++"))


# Each binary dependency must agree with its download pins.
BINARY_ROWS = {
    "V8": ("v8", "v8-redist"), "Slang": ("slang",), "DirectX Shader Compiler": ("dxc",), "esbuild": ("esbuild",),
    "Node.js（便携）": ("node",), "TypeScript": ("typescript",), "DirectStorage": ("directstorage",),
    "D3D12 Agility SDK": ("agility",), "NVIDIA Streamline": ("streamline",), "AMD FidelityFX ffx-api": ("fidelityfx",),
}
DOWNLOADS = {name for names in BINARY_ROWS.values() for name in names}


def check_components(root, findings):
    third = root / "third_party"
    def reject(message):
        findings.append(("components", message))

    rows = read_manifest(third / "components.json", reject, list)
    manifest = read_downloads(third, reject)
    locks = read_manifest(third / "bootstrap.json", reject)
    sources = locks.get("sources")
    pins = sources.get("pins") if isinstance(sources, dict) else None
    components = source_components()
    seen = set()
    for row in rows:
        if not isinstance(row, dict) or not all(isinstance(row.get(k), str) and row[k].strip()
                                                for k in ("name", "version", "license", "pin", "source")):
            findings.append(("components", f"invalid dependency: {row}"))
            continue
        if row["name"] in seen:
            findings.append(("components", f"duplicate dependency: {row['name']}"))
        seen.add(row["name"])
        name, pinned = row["name"], row["version"]
        if name in components:
            key = components[name]
            if not isinstance(pins, dict) or row["pin"] != pins.get(key):
                reject(f"{name} disagrees with bootstrap.json sources.pins.{key}")
        entries = BINARY_ROWS.get(name)
        if not entries:
            continue
        token = pinned.replace("提交 ", "").split("（")[0].split(" ")[0].lstrip("v")
        for entry in entries:
            if entry not in manifest or token not in json.dumps(manifest[entry]):
                findings.append(("components", f"{name} {pinned} disagrees with downloads.json: {entry}"))
    model = third / "models/potion/zh-en.nvec"
    if not model.is_file() or not any(isinstance(row, dict) and row.get("file") == "third_party/models/potion/zh-en.nvec"
                                      and row.get("pin") == file_digest(model) for row in rows):
        findings.append(("components", "bundled API embedding model missing or differs from its pin"))
    for missing in sorted((BINARY_ROWS.keys() | components.keys()) - seen):
        findings.append(("components", f"missing dependency: {missing}"))


def lint(root=None, report=None, **options):
    """Returns (findings, skipped). findings is a list of (rule, message)."""
    root = root or REPO
    cpp = check_cpp(root, report if report is not None else {}, **options)
    check_api_text(root, cpp)
    if options.get("staged"):
        check_components(root, cpp)
        check_current_docs(root, cpp)
        check_content_boundary(root, cpp)  # working tree; acceptance checks a clean snapshot
        return cpp, []
    findings, skipped = [], []
    layers = load_modules(root)
    check_modules(root, layers, findings)
    check_dependencies(root, layers, findings)
    from .cmd_docs import error_catalog
    try:
        error_catalog(root)
    except ValueError as exc:
        findings.append(("error-codes", str(exc)))
    check_open_pipeline(root, findings)
    check_components(root, findings)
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
