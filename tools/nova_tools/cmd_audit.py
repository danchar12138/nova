"""nova package audit [--package <dir>] [--out FILE]: the dependency and transparency audit.

Every file of a package (the folder `nova package` made) is assigned to a class:
  built      compiled from this repository's source (engine/);
  prebuilt   open source upstream, shipped as a prebuilt binary whose version and hash are pinned (third_party/downloads.json); the upstream source is public
             and the binary archive itself is kept in the repository ;
  closed     closed source: only pinned redistributables (DLSS models, platform layer: D3D12 Agility SDK, DirectStorage, VC runtime);
  data       the game's own data (data/game.pak) and the license notice.
A file that fits no class fails the audit. The report is Markdown (build/audit.md by default); the last stdout line is the JSON summary.
"""
import fnmatch
import json
import re
import zipfile
from pathlib import Path

from .common import EXIT_ERROR, EXIT_USAGE, REPO, log, summary
from .project_inputs import file_digest

# (glob on the file name, class, component, license/basis). First match wins.
RULES = [
    ("data/game.pak", "data", "the game's archive (project data, baked models, shader cache, bundled script)", "the project's own"),
    ("licenses/*", "data", "license notice", "-"),
    ("*.exe", "built", "the engine executable (engine/, this repository)", "this repository"),
    ("v8*.dll", "prebuilt", "V8 13.0.245.25", "BSD-3-Clause; NuGet package sha256 in third_party/downloads.json"),
    ("icuuc.dll", "prebuilt", "ICU (V8 redistributable)", "Unicode license; part of the V8 package"),
    ("third_party_icu_*.dll", "prebuilt", "ICU (V8 redistributable)", "Unicode license; part of the V8 package"),
    ("third_party_abseil-cpp_*.dll", "prebuilt", "Abseil (V8 redistributable)", "Apache-2.0; part of the V8 package"),
    ("third_party_zlib.dll", "prebuilt", "zlib (V8 redistributable)", "zlib license; part of the V8 package"),
    ("icudtl.dat", "prebuilt", "ICU data (V8 redistributable)", "Unicode license; part of the V8 package"),
    ("amd_fidelityfx_*.dll", "prebuilt", "AMD FidelityFX ffx-api (FSR 3.1)", "MIT; pinned by commit and sha256 "),
    ("sl.*.dll", "prebuilt", "NVIDIA Streamline 2.14.16", "MIT (source public); pinned by sha256 "),
    ("nvngx_dlss*.dll", "closed", "NVIDIA DLSS models (super resolution, ray reconstruction, frame generation)", "NVIDIA license; pinned dependency list list; fallback: own TAA, FSR 3.1, NRD"),
    ("D3D12/D3D12Core.dll", "closed", "D3D12 Agility SDK 1.621.0", "Microsoft redistributable terms; runtime redistribution"),
    *((name, "closed", "Microsoft Visual C++ Runtime", "Microsoft redistributable terms; third_party/vendor/crt.zip")
      for name in ("msvcp140.dll", "msvcp140_atomic_wait.dll", "vcruntime140.dll", "vcruntime140_1.dll")),
    ("dstorage*.dll", "closed", "DirectStorage 1.4.0", "Microsoft redistributable terms; runtime redistribution"),
]

DEV_ONLY = ["slang*.dll", "dxcompiler.dll", "dxil.dll", "d3d12SDKLayers.dll", "*.pdb"]


def classify(rel):
    for pattern, kind, component, basis in RULES:
        if fnmatch.fnmatch(rel, pattern) or fnmatch.fnmatch(Path(rel).name, pattern):
            return kind, component, basis
    return None


def source_components():
    from .cmd_package import LICENSE_DIRS
    # The archive also contains development dependencies omitted from game notices.
    return {**LICENSE_DIRS, "Tracy": "tracy", "doctest": "doctest", "MathLib": "mathlib", "ShaderMake": "shadermake"}


def source_inventory(third, sources):
    """Count locked inputs without depending on editable expansions or a Git checkout."""
    names = set(source_components().values())
    for key in ("pins", "roots", "urls"):
        table = sources.get(key) if isinstance(sources, dict) else None
        if not isinstance(table, dict) or table.keys() != names:
            diff = names.symmetric_difference(table if isinstance(table, dict) else {})
            raise ValueError(f"bootstrap.json sources.{key}: unexpected or missing dependencies {sorted(diff)}")
    pins, roots, urls = sources["pins"], sources["roots"], sources["urls"]
    for name in sorted(names):
        if not isinstance(pins[name], str) or not re.fullmatch(r"[0-9a-f]{40}", pins[name]):
            raise ValueError(f"bootstrap.json sources.pins.{name}: expected a full commit ID")
        if not isinstance(urls[name], str) or not re.fullmatch(r"https://github[.]com/[\w.-]+/[\w.-]+[.]git", urls[name]):
            raise ValueError(f"bootstrap.json sources.urls.{name}: invalid upstream URL")
        if (not isinstance(roots[name], list) or not all(isinstance(d, str) for d in roots[name])
                or len(set(roots[name])) != len(roots[name])):
            raise ValueError(f"bootstrap.json sources.roots.{name}: expected unique directory names")

    path = third / "vendor/sources.zip"
    if (not path.is_file() or path.resolve() != path.absolute() or path.stat().st_size != sources.get("bytes")
            or file_digest(path) != sources.get("sha256")):
        raise ValueError("third_party/vendor/sources.zip: missing or differs from pinned offline input")
    counts = dict.fromkeys(names, 0)
    directories = {name: set() for name in names}
    seen = set()
    with zipfile.ZipFile(path) as archive:
        for item in archive.infolist():
            member = item.filename.removesuffix("/")
            parts = member.split("/")
            name = parts[0]
            if (name not in names or "\\" in member or ":" in member or item.external_attr >> 28 == 10
                    or any(p.casefold() in ("", ".", "..", ".git", ".gitmodules") for p in parts)
                    or member.casefold() in seen or (len(parts) == 1 and not item.is_dir())):
                raise ValueError(f"sources.zip: unexpected or duplicate entry {item.filename}")
            seen.add(member.casefold())
            if not item.is_dir():
                counts[name] += 1
                if len(parts) > 2:
                    directories[name].add(parts[1])
    for name in sorted(names):
        if not counts[name] or directories[name] != set(roots[name]):
            raise ValueError(f"sources.zip: missing files or inconsistent sources.roots for {name}")
    return [(name, urls[name], pins[name], counts[name]) for name in sorted(names)]


def audit(package, out):
    package = Path(package)
    rows, unclassified, forbidden = [], [], []
    for path in sorted(package.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(package).as_posix()
        if any(fnmatch.fnmatch(path.name, pattern) for pattern in DEV_ONLY):
            forbidden.append(rel)
        hit = classify(rel)
        if hit is None:
            unclassified.append(rel)
            continue
        rows.append((rel, path.stat().st_size, *hit))
    sources, source_errors = [], []
    third = REPO / "third_party"
    try:
        locks = json.loads((third / "bootstrap.json").read_bytes())
        sources = source_inventory(third, locks.get("sources") if isinstance(locks, dict) else None)
    except (OSError, ValueError, zipfile.BadZipFile) as exc:
        source_errors.append(f"third_party/bootstrap.json / sources.zip: {exc}")
    counts = {}
    for r in rows:
        counts[r[2]] = counts.get(r[2], 0) + 1
    lines = ["# 依赖审计报告", "", f"审计对象：`{package}`（{len(rows) + len(unclassified)} 个文件）。分类见 `tools/nova_tools/cmd_audit.py`。", "",
             "## 汇总", "", "| 类别 | 含义 | 文件数 |", "|---|---|---|",
             f"| built | 由本仓库源码编译（engine/） | {counts.get('built', 0)} |",
             f"| prebuilt | 开源上游的预编译二进制，版本与哈希锁定，上游源码公开，二进制压缩包放在仓库的 third_party/vendor | {counts.get('prebuilt', 0)} |",
             f"| closed | 闭源，且已锁定清单列出的（DLSS 模型、D3D12 Agility SDK、DirectStorage、Microsoft Visual C++ 运行库） | {counts.get('closed', 0)} |",
             f"| data | 游戏数据与许可声明 | {counts.get('data', 0)} |", "", "## 逐文件", "", "| 文件 | 大小 | 类别 | 组件 | 许可/依据 |", "|---|---|---|---|---|"]
    for rel, size, kind, component, basis in rows:
        lines.append(f"| `{rel}` | {size / 1e6:.2f} MB | {kind} | {component} | {basis} |")
    lines += ["", "## 锁定的源码依赖", "", "依据 `third_party/bootstrap.json` 与 `third_party/vendor/sources.zip`。文件数按归档统计，包含开发依赖，不代表本次链接清单。",
              "", "| 源码目录 | 上游 | 固定提交 | 归档文件数 |", "|---|---|---|---|"]
    for name, url, pin, count in sources:
        lines.append(f"| `third_party/{name}` | {url} | `{pin}` | {count} |")
    if source_errors:
        lines += ["", "## 源码归档检查失败", ""] + [f"- {error}" for error in source_errors]
    lines += ["", "## 开发工具与运行库", "", "MSVC 编译器、Slang、DXC、esbuild、Node、TypeScript、Git 和 Clang 仅用于开发和打包。游戏随附的 Microsoft Visual C++ 运行库按闭源文件逐项列出。"]
    if forbidden:
        lines += ["", "## 禁止分发的文件（审计失败）", ""] + [f"- `{item}`" for item in forbidden]
    if unclassified:
        lines += ["", "## 未分类（审计失败）", ""] + [f"- `{u}`" for u in unclassified]
    Path(out).parent.mkdir(parents=True, exist_ok=True)
    Path(out).write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    return {"files": len(rows), "classes": counts, "unclassified": unclassified, "forbidden": forbidden,
            "sources": len(sources), "source_errors": source_errors}


def command_parser():
    from .contracts import Parser
    p = Parser(prog='nova package audit')
    p.add_argument('--package', required=True)
    p.add_argument('--out')
    return p


def main(args):
    opts = command_parser().parse_args(args.rest)
    package, out = opts.package, opts.out
    if not package or not Path(package).is_dir():
        log("usage: nova package audit --package <package folder> [--out FILE]")
        return summary("audit", "usage-error", EXIT_USAGE)
    result = audit(package, out or REPO / "build" / "audit.md")
    ok = not result["unclassified"] and not result["source_errors"] and not result["forbidden"]
    return summary("audit", "ok" if ok else "failed", 0 if ok else EXIT_ERROR, **result)
