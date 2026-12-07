"""nova audit [--package <dir>] [--out FILE]: the dependency and transparency audit (PLAN P15-6, section 10.3).

Every file of a package (the folder `nova package` made) is assigned to a class:
  built      compiled from this repository's source (engine/);
  source     open source built from a git submodule of this repository (listed in third_party/VERSIONS.md, the source is in the repository);
  prebuilt   open source upstream, shipped as a prebuilt binary whose version and hash are pinned (third_party/downloads.json); the upstream source is public
             and the binary archive itself is kept in the repository (third_party/vendor, ADR 0019);
  closed     closed source: only what PLAN section 10.3 lists (DLSS models, platform layer: D3D12 Agility SDK, DirectStorage);
  data       the game's own data (data/game.pak) and the license notice.
A file that fits no class fails the audit. The report is Markdown (docs/acceptance/P15-audit.md by default); the last stdout line is the JSON summary.
"""
import fnmatch
import json
import re
import subprocess
from pathlib import Path

from .common import EXIT_ERROR, EXIT_USAGE, REPO, log, summary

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
    ("amd_fidelityfx_*.dll", "prebuilt", "AMD FidelityFX ffx-api (FSR 3.1)", "MIT; pinned by commit and sha256 (ADR 0008)"),
    ("sl.*.dll", "prebuilt", "NVIDIA Streamline 2.14.16", "MIT (source public); pinned by sha256 (ADR 0008)"),
    ("nvngx_dlss*.dll", "closed", "NVIDIA DLSS models (super resolution, ray reconstruction, frame generation)", "NVIDIA license; PLAN 10.3 closed list; fallback: own TAA, FSR 3.1, NRD"),
    ("D3D12/D3D12Core.dll", "closed", "D3D12 Agility SDK 1.621.0", "Microsoft redistributable terms; PLAN 10.3 platform layer"),
    ("dstorage*.dll", "closed", "DirectStorage 1.4.0", "Microsoft redistributable terms; PLAN 10.3 platform layer"),
]

DEV_ONLY = ["slang*.dll", "dxcompiler.dll", "dxil.dll", "d3d12SDKLayers.dll", "*.pdb"]


def classify(rel):
    for pattern, kind, component, basis in RULES:
        if fnmatch.fnmatch(rel, pattern) or fnmatch.fnmatch(Path(rel).name, pattern):
            return kind, component, basis
    return None


def submodules():
    """(path, url) of every git submodule with the number of files checked out."""
    rows = []
    text = (REPO / ".gitmodules").read_text(encoding="utf-8") if (REPO / ".gitmodules").exists() else ""
    for m in re.finditer(r"\[submodule \"([^\"]+)\"\]\s+path = (\S+)\s+url = (\S+)", text):
        path = REPO / m[2]
        count = sum(1 for p in path.rglob("*") if p.is_file() and ".git" not in p.parts) if path.exists() else 0
        rows.append((m[2], m[3], count))
    return rows


def audit(package, out):
    package = Path(package)
    rows, unclassified = [], []
    for path in sorted(package.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(package).as_posix()
        hit = classify(rel)
        if hit is None:
            unclassified.append(rel)
            continue
        rows.append((rel, path.stat().st_size, *hit))
    subs = submodules()
    empty = [s for s in subs if s[2] == 0]
    forbidden = [r[0] for r in rows if any(fnmatch.fnmatch(Path(r[0]).name, p) for p in DEV_ONLY)]
    counts = {}
    for r in rows:
        counts[r[2]] = counts.get(r[2], 0) + 1
    lines = ["# 依赖审计报告（P15-6）", "", f"审计对象：`{package}`（{len(rows)} 个文件）。分类见 `tools/nova_tools/cmd_audit.py`；偏离见 `docs/decisions/0018-p15-release.md`。", "",
             "## 汇总", "", "| 类别 | 含义 | 文件数 |", "|---|---|---|",
             f"| built | 由本仓库源码编译（engine/） | {counts.get('built', 0)} |",
             f"| prebuilt | 开源上游的预编译二进制，版本与哈希锁定，上游源码公开，二进制压缩包放在仓库的 third_party/vendor（见 ADR 0019） | {counts.get('prebuilt', 0)} |",
             f"| closed | 闭源，且正好是 PLAN §10.3 列出的（DLSS 模型、D3D12 Agility SDK、DirectStorage） | {counts.get('closed', 0)} |",
             f"| data | 游戏数据与许可声明 | {counts.get('data', 0)} |", "", "## 逐文件", "", "| 文件 | 大小 | 类别 | 组件 | 许可/依据 |", "|---|---|---|---|---|"]
    for rel, size, kind, component, basis in rows:
        lines.append(f"| `{rel}` | {size / 1e6:.2f} MB | {kind} | {component} | {basis} |")
    lines += ["", "## 静态链接的开源依赖（源码在本仓库的 git 子模块里）", "", "| 子模块 | 上游 | 已检出文件数 |", "|---|---|---|"]
    for path, url, count in subs:
        lines.append(f"| `{path}` | {url} | {count} |")
    lines += ["", "## 不在包里的开发工具", "", "Slang、DXC、esbuild、Node（便携）、TypeScript、MSVC：只在开发和打包时使用，`nova package` 不复制它们（P14-5 检查）。",
              "", "## §10.3 闭源清单对照", "", "| §10.3 条目 | 本构建 |", "|---|---|",
              "| DLSS 模型 | 在包里（nvngx_dlss*.dll），有开源回退：自研 TAA、FSR 3.1、NRD（P5/P9 验收） |",
              "| NRC 库 | 没有使用（SHaRC 推迟，ADR 0013） |", "| XeSS 运行时 | 没有使用（可选模块未交付，ADR 0017） |", "| NVAPI | 没有使用 |",
              "| Nsight Aftermath | 没有使用（崩溃报告用 minidump + 自己的符号化） |", "| D3D12 / Agility SDK / DirectStorage | 平台层，在包里 |", "| MSVC、PIX、Nsight | 开发工具，不进包 |"]
    if unclassified:
        lines += ["", "## 未分类（审计失败）", ""] + [f"- `{u}`" for u in unclassified]
    Path(out).parent.mkdir(parents=True, exist_ok=True)
    Path(out).write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    return {"files": len(rows), "classes": counts, "unclassified": unclassified, "submodules": len(subs), "empty_submodules": [s[0] for s in empty], "forbidden": forbidden}


def main(args):
    rest = list(args.rest)
    package = out = None
    i = 0
    while i < len(rest):
        if rest[i] == "--package" and i + 1 < len(rest):
            package = rest[i + 1]
            i += 2
        elif rest[i] == "--out" and i + 1 < len(rest):
            out = rest[i + 1]
            i += 2
        else:
            log("usage: nova audit --package <package folder> [--out FILE]")
            return summary("audit", "usage-error", EXIT_USAGE)
    if not package or not Path(package).is_dir():
        log("usage: nova audit --package <package folder> [--out FILE]")
        return summary("audit", "usage-error", EXIT_USAGE)
    result = audit(package, out or REPO / "docs" / "acceptance" / "P15-audit.md")
    ok = not result["unclassified"] and not result["empty_submodules"] and not result["forbidden"]
    return summary("audit", "ok" if ok else "failed", 0 if ok else EXIT_ERROR, **result)
