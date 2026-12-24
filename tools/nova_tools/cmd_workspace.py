"""Prepare a separate local copy of the creation tools and a blank project."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

from .cli import PASSTHROUGH, SUBTOOLS
from .cmd_check import node_exe, tsc_js
from .cmd_new import instantiate
from .common import EXIT_ERROR, REPO, summary
from .project_inputs import file_digest
from .version import source_version


SUPPORT = """__init__ assessment asset_doctor asset_structure asset_validate cli common ctl_client
engine_run exe_resources look_image look_report look_scene package_soak pak_writer pngio
project_inputs record_audio task_brief trial_audit trial_pair trial_playtest ts_exports version visual_review world_bake""".split()


def tool_files():
    modules = [*SUPPORT, "cmd_docs", "cmd_cook", "cmd_doctor", *("cmd_" + name for name in (*PASSTHROUGH, *SUBTOOLS.values()))]
    return [Path(f"tools/nova_tools/{m}.py") for m in modules] + [Path("tools/nova_tools/ts_exports.cjs"),
        Path("tools/nova_tools/api_lookup.cjs"), Path("tools/nova_tools/check_project.cjs"), Path("tools/nova.py")]


def runtime_files(config):
    directory = REPO / "build" / config / "bin"
    yield directory / "nova.exe"
    if config == "shipping":
        yield directory / "nova.pdb"  # required next to the release for crash symbolization
    else:
        for name in ("nova_mp4.exe", "nova_flip.exe", "nova_gpu_probe.exe"):
            yield directory / name
    # Only runtime inputs. Never carry arbitrary plugins, tests or stale build products.
    for name in """D3D12/D3D12Core.dll D3D12/d3d12SDKLayers.dll dstorage.dll dstoragecore.dll
                 dxcompiler.dll dxil.dll icudtl.dat icuuc.dll third_party_abseil-cpp_absl.dll
                 third_party_icu_icui18n.dll third_party_zlib.dll v8.dll v8_libbase.dll v8_libplatform.dll
                 slang.dll slang-compiler.dll slang-glsl-module.dll slang-glslang.dll slang-rt.dll""".split():
        path = directory / name
        if path.is_file():
            yield path
    for name in """amd_fidelityfx_loader_dx12.dll amd_fidelityfx_upscaler_dx12.dll
                 nvngx_dlss.dll nvngx_dlssd.dll nvngx_dlssg.dll sl.common.dll sl.dlss.dll sl.dlss_d.dll
                 sl.dlss_g.dll sl.interposer.dll sl.pcl.dll sl.reflex.dll""".split():
        if (directory / name).exists():
            yield directory / name
    yield from directory.glob("*.license.txt")


def sources():
    for name in ("VERSION", "nova.cmd", "types/nova-native.d.ts",
                 "third_party/components.json", "engine/core/include/nova/core/error_codes.def", "engine/app/src/run_options.def", "lib/tsconfig.base.json",
                 "ENGINE-GUIDE.md", *tool_files()):
        yield REPO / name
    # Ignore untracked local experiments and build caches, even under the public source tree.
    raw = subprocess.check_output(["git", "ls-files", "-z", "--", "lib/nova", "lib/shaders"], cwd=REPO)
    for name in raw.decode("utf-8").split("\0"):
        if name.endswith((".ts", ".slang")):
            yield REPO / name
    for config in ("dev", "shipping"):
        yield from runtime_files(config)
    node, tsc = node_exe(), tsc_js()
    if not node or not tsc:
        raise ValueError("missing local Node or TypeScript installation")
    yield node
    yield node.with_name("LICENSE")
    yield tsc
    package = tsc.parent.parent
    yield package / "package.json"
    yield from (package / "lib").glob("*.d.ts")
    third = REPO / "third_party"
    yield third / "_downloads/esbuild/package/esbuild.exe"
    for pattern in ("*/*", "_downloads/*/*", "_downloads/*/package/*"):
        for path in third.glob(pattern):
            if path.is_file() and path.name.lower().startswith(("license", "licence", "copying", "notice", "thirdpartynotice", "ftl.txt")):
                yield path


def destination(name):
    path = Path(os.path.abspath(name))
    target = Path(name).resolve()
    if target != path or target.is_relative_to(REPO) or REPO.is_relative_to(target):
        raise ValueError("use a new, unlinked directory outside the engine checkout")
    if target.exists():
        raise ValueError("workspace destination already exists")
    return target


def copy_input(path, tools):
    if path.resolve() != path or not path.is_file():
        raise ValueError(f"missing or linked input: {path}")
    dest = tools / path.relative_to(REPO)
    dest.parent.mkdir(parents=True, exist_ok=True)
    # Share only identical payloads inside this copy. The checkout can be rebuilt independently.
    shipping = tools / "build/shipping/bin"
    if dest.is_relative_to(shipping) and dest.suffix in (".dll", ".dat"):
        twin = tools / "build/dev/bin" / dest.relative_to(shipping)
        if twin.is_file() and file_digest(twin) == file_digest(path):
            try:
                dest.hardlink_to(twin)
            except OSError:  # some destination filesystems cannot represent hard links
                pass
            else:
                return 0, twin.stat().st_size
    shutil.copyfile(path, dest)
    return dest.stat().st_size, 0


def check_runtime(root, version):
    for config in ("dev", "shipping"):
        exe = root / "build" / config / "bin/nova.exe"
        try:
            data = json.loads(subprocess.check_output([str(exe), "version"], cwd=root, timeout=30))
            if data.get("version") == version and data.get("config") == config:
                continue
            reason = f"found {data.get('config')} {data.get('version')}"
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            reason = str(exc)
        raise ValueError(f"expected {config} {version}, {reason}; run nova build --config {config}")


def prepare(target, name):
    target = destination(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    version = source_version()
    check_runtime(REPO, version)
    total = shared = 0
    # Publish only after validating both copies. The generated project points to its final location.
    with tempfile.TemporaryDirectory(dir=target.parent, prefix=".nova-work-") as tmp:
        stage = Path(tmp) / "workspace"
        tools = stage / "runtime"
        for path in sorted(set(sources())):
            copied, linked = copy_input(path, tools)
            total += copied
            shared += linked
        check_runtime(tools, version)
        info = dict(version=version, local_use_only=True, filesystem_isolation=False, copied_bytes=total, shared_bytes=shared)
        (tools / "local-tools.json").write_text(json.dumps(info), encoding="utf-8", newline="\n")
        instantiate("blank", stage / "project", name, engine=Path("../runtime"))
        stage.rename(target)
    return {**info, "project": str(target / "project"), "launcher": str(target / "runtime/nova.cmd"),
            "guide": str(target / "project/ENGINE-GUIDE.md"), "discover": ["--help", "--json"]}


def main(args):
    try:
        return summary("workspace", "ok", 0, **prepare(args.directory, args.name))
    except (ValueError, OSError, subprocess.SubprocessError) as exc:
        return summary("workspace", "error", EXIT_ERROR, message=str(exc))
