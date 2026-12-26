"""nova doctor: environment and hardware self-check.

Reports OS, required toolchain versions, required and optional GPU features, HDR displays, storage type and the state of vendor SDK downloads.
Exit code 4 when a required item is missing on the primary adapter or in the toolchain.
"""
import json
import platform
import re
import shutil
import subprocess
import sys

from .common import LOCAL_TOOLS, EXIT_ENV, EXIT_OK, REPO, log, msvc_env, run, summary, tool_version, version_tuple
from .engine_run import exe_path

# (name, minimum version, required, version arguments)
TOOLS = [
    ("cmake", "3.28", True, ("--version",)),
    ("ninja", "1.11", True, ("--version",)),
    ("python", "3.11", True, ("--version",)),
    ("git", "2.40", True, ("--version",)),
    ("node", "20", False, ("--version",)),
    ("ffmpeg", None, False, ("-version",)),
    ("clang-format", None, True, ("--version",)),
    ("clang-tidy", None, True, ("--version",)),
]

FL_12_2 = 0xC200
SM_6_6 = 0x66
REQUIRED = [
    ("feature_level", "D3D12 Feature Level 12_2", lambda v: v >= FL_12_2),
    ("shader_model", "Shader Model 6.6+", lambda v: v >= SM_6_6),
    ("resource_binding_tier", "Resource Binding Tier 3 (full bindless)", lambda v: v >= 3),
    ("mesh_shader_tier", "Mesh Shader Tier 1", lambda v: v >= 1),
    ("raytracing_tier", "DXR 1.1", lambda v: v >= 11),
    ("vrs_tier", "Variable Rate Shading Tier 2", lambda v: v >= 2),
    ("sampler_feedback_tier", "Sampler Feedback 0.9+", lambda v: v >= 90),
]
OPTIONAL = [
    ("work_graphs_tier", "Work Graphs", lambda v: v >= 10),
    ("raytracing_tier", "DXR 1.2 (OMM/SER)", lambda v: v >= 12),
    ("enhanced_barriers", "Enhanced Barriers", lambda v: v >= 1),
    ("shader_model", "Shader Model 6.9 (Cooperative Vectors need it)", lambda v: v >= 0x69),
]
VENDORS = {0x10DE: "NVIDIA", 0x1002: "AMD", 0x8086: "Intel", 0x1414: "Microsoft"}


def probe_gpu(build_if_missing=True):
    """Run nova_gpu_probe from any built configuration, building it with the dev preset when none exists."""
    def find():
        for cfg in ("dev", "profile", "debug", "shipping"):
            exe = REPO / "build" / cfg / "bin" / "nova_gpu_probe.exe"
            if exe.exists():
                return exe
        return None
    exe = find()
    if exe is None and build_if_missing and not LOCAL_TOOLS:
        from .cmd_build import build
        log("building nova_gpu_probe (dev) ...")
        code, details = build("dev", "nova_gpu_probe", quiet=True)
        if code != 0:
            return None, details.get("error") or details.get("log_tail", "probe build failed")
        exe = find()
    if exe is None:
        return None, "nova_gpu_probe has not been built: run `nova build`"
    rc, out = run([str(exe)], timeout=60)
    if rc != 0:
        return None, f"probe exited with {rc}: {out.strip()[:500]}"
    try:
        return json.loads(out), None
    except json.JSONDecodeError as exc:
        return None, f"probe output is not JSON: {exc}"


def evaluate_adapter(adapter):
    caps = adapter.get("caps", {})
    required = [{"cap": key, "label": label, "value": caps.get(key, -1), "ok": check(caps.get(key, -1))}
                for key, label, check in REQUIRED]
    optional = [{"cap": key, "label": label, "value": caps.get(key, -1), "ok": check(caps.get(key, -1))}
                for key, label, check in OPTIONAL]
    adapter["vendor"] = VENDORS.get(adapter.get("vendor_id"), "unknown")
    adapter["integrated"] = caps.get("uma", -1) == 1 and not adapter.get("software")
    adapter["required"] = required
    adapter["optional"] = optional
    adapter["meets_requirements"] = bool(adapter.get("d3d12")) and not adapter.get("software") and all(r["ok"] for r in required)
    return adapter


def os_info():
    build_no = sys.getwindowsversion().build if hasattr(sys, "getwindowsversion") else 0
    return {"system": platform.system(), "release": platform.release(), "version": platform.version(),
            "build": build_no, "ok": build_no >= 19045}


def tools_info():
    if (REPO / 'third_party/bootstrap.json').is_file():
        from .cmd_check import node_exe, tsc_js
        from .cmd_package import find_esbuild
        return [{"name": name, "version": "local", "minimum": None, "required": True, "ok": bool(path)}
                for name, path in (("node", node_exe()), ("tsc", tsc_js()), ("esbuild", find_esbuild()))]
    from .clang_checks import locate
    items = []
    msvc = msvc_env()
    cl_version = None
    if msvc:
        rc, out = run([shutil.which("cl", path=msvc.get("PATH")) or "cl"], env=msvc)
        match = re.search(r"Version (\d+)\.(\d+)\.(\d+)", out)
        if match:
            cl_version = f"14.{match.group(2)}"  # cl 19.4x corresponds to MSVC toolset 14.4x
    items.append({"name": "msvc", "version": cl_version, "minimum": "14.40", "required": True,
                  "ok": bool(cl_version) and version_tuple(cl_version) >= (14, 40)})
    for name, minimum, required, args in TOOLS:
        exe = locate(name) if name.startswith("clang-") else name
        version = tool_version(exe, args) if exe else None
        ok = version is not None and (minimum is None or version_tuple(version) >= version_tuple(minimum))
        items.append({"name": name, "version": version, "minimum": minimum, "required": required, "ok": ok})
    return items


def storage_info():
    """Best effort: storage bus type of the disks (DirectStorage is meant for NVMe)."""
    try:
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-Command",
             "Get-PhysicalDisk | Select-Object BusType,MediaType | ConvertTo-Json -Compress"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, encoding="utf-8", errors="replace", timeout=30)
        data = json.loads(proc.stdout) if proc.stdout.strip() else []
        return data if isinstance(data, list) else [data]
    except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError):
        return None


def vendor_sdks():
    downloads = REPO / "third_party" / "_downloads"
    return {"streamline": {"status": "installed" if (downloads / "streamline").exists() else "not-installed",
                           "needed_from": "P5"},
            "fidelityfx": {"status": "installed" if (downloads / "fidelityfx" / "bin" / "amd_fidelityfx_loader_dx12.dll").exists() else "not-installed",
                           "needed_from": "P5"},
            "agility_sdk": {"status": "installed" if (downloads / "agility").exists() else "not-installed",
                            "needed_from": "P1"}}


def upscaling_info(primary):
    """Which upscalers, frame generation and Reflex the primary adapter supports: asks the engine (`nova.exe streamline`), which
    creates a headless device through Streamline. FSR 3.1 runs on any adapter that meets the engine requirements."""
    exe = exe_path(REPO)
    info = {"fsr": {"supported": bool(primary and primary["meets_requirements"]),
                    "note": "FSR 3.1 super resolution; frame generation is not used "}}
    if not exe.exists():
        info["streamline"] = {"streamline": False, "reason": "the engine is not built (run nova build), Streamline was not probed"}
        return info
    try:
        proc = subprocess.run([str(exe), "streamline", f"adapter={primary['index']}"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                              encoding="utf-8", errors="replace", timeout=60)
        line = [x for x in proc.stdout.splitlines() if x.startswith("{")][-1]
        info["streamline"] = json.loads(line).get("features", {})
    except (OSError, subprocess.TimeoutExpired, IndexError, ValueError):
        info["streamline"] = {"streamline": False, "reason": "the Streamline probe failed"}
    return info


def collect():
    probe, probe_error = probe_gpu()
    report = {"os": os_info(), "tools": tools_info(), "storage": storage_info(), "vendor_sdks": vendor_sdks()}
    if probe is None:
        report["gpu_error"] = probe_error
        report["adapters"] = []
    else:
        report["adapters"] = [evaluate_adapter(a) for a in probe["adapters"]]
        # The same physical GPU can enumerate twice with different LUIDs (seen on the reference laptop).
        seen = {}
        for adapter in report["adapters"]:
            key = (adapter.get("vendor_id"), adapter.get("device_id"), adapter.get("name"))
            adapter["duplicate_of"] = seen.get(key)
            seen.setdefault(key, adapter["index"])
    primary = next((a for a in report["adapters"] if not a.get("software") and a.get("duplicate_of") is None), None)
    report["primary_adapter"] = primary["index"] if primary else None
    if primary:
        report["upscaling"] = upscaling_info(primary)
    problems = []
    if not report["os"]["ok"]:
        problems.append("Windows 10 22H2 (build 19045) or newer is required")
    for tool in report["tools"]:
        if tool["required"] and not tool["ok"]:
            problems.append(f"{tool['name']}: need >= {tool['minimum']}, found {tool['version']}")
    if probe is None:
        problems.append(f"GPU probe failed: {probe_error}")
    elif primary is None:
        problems.append("no hardware D3D12 adapter found")
    elif not primary["meets_requirements"]:
        missing = [r["label"] for r in primary["required"] if not r["ok"]]
        problems.append(f"primary adapter '{primary['name']}' lacks: {', '.join(missing) or 'D3D12 support'}")
    report["problems"] = problems
    report["ok"] = not problems
    return report


def print_human(report):
    log(f"OS: {report['os']['system']} {report['os']['release']} (build {report['os']['build']}) {'ok' if report['os']['ok'] else 'TOO OLD'}")
    for tool in report["tools"]:
        mark = "ok" if tool["ok"] else ("MISSING/OLD" if tool["required"] else "absent (optional)")
        log(f"  {tool['name']:<13} {tool['version'] or '-':<10} {mark}")
    for adapter in report["adapters"]:
        if adapter.get("duplicate_of") is not None:
            log(f"GPU {adapter['index']}: duplicate enumeration of GPU {adapter['duplicate_of']} (luid {adapter.get('luid')})")
            continue
        log(f"GPU {adapter['index']}: {adapter['name']} [{adapter['vendor']}{', integrated' if adapter['integrated'] else ''}"
            f"{', software' if adapter.get('software') else ''}] {adapter.get('dedicated_vram_mb', 0)} MB VRAM, "
            f"driver {adapter.get('driver_version', '?')}  meets requirements: {adapter['meets_requirements']}")
        for entry in adapter.get("required", []):
            log(f"    required  {entry['label']:<42} {'ok' if entry['ok'] else 'NO'}  (value {entry['value']})")
        for entry in adapter.get("optional", []):
            log(f"    optional  {entry['label']:<42} {'yes' if entry['ok'] else 'no'}  (value {entry['value']})")
        for display in adapter.get("hdr", []):
            log(f"    display {display['name']}: HDR10 {'on' if display['hdr10'] else 'off'}, peak {display['max_luminance_nits']} nits")
    upscaling = report.get("upscaling")
    if upscaling:
        sl = upscaling.get("streamline", {})
        if sl.get("streamline"):
            def feature(name):
                f = sl.get(name, {})
                return "yes" if f.get("supported") else f"no ({f.get('reason') or 'unsupported'})"
            log(f"Streamline {sl.get('version')}: DLSS {feature('dlss')}, frame generation {feature('frame_generation')}, Reflex {feature('reflex')}")
        else:
            log(f"Streamline: off ({sl.get('reason', 'unknown')})")
        log(f"FSR 3.1 super resolution: {'yes' if upscaling['fsr']['supported'] else 'no'}")
    for problem in report["problems"]:
        log(f"PROBLEM: {problem}")


def main(args):
    from .onboarding import native_status
    from .provenance import nrd_missing
    native = {c:native_status(c) for c in ('dev', 'shipping')}
    blockers = [name for name, available in [('MSVC x64 + Windows SDK', bool(msvc_env())),
                ('licensed NRD', not nrd_missing(REPO))] if not available]
    if not all(s['ok'] for s in native.values()):
        return summary('doctor','stale-build',EXIT_ENV,native=native,rebuild_blockers=blockers)
    report = collect()
    if not args.json:
        print_human(report)
    code = EXIT_OK if report["ok"] else EXIT_ENV
    return summary("doctor", "ok" if report["ok"] else "requirements-not-met", code,
                   native=native, rebuild_blockers=blockers,
                   **(report if args.json else dict(problems=report["problems"], primary_adapter=report["primary_adapter"])))
