"""nova build: configure and build the engine with CMake + Ninja under MSVC."""
from contextlib import nullcontext
from pathlib import Path
import re
import time

from .common import ALL_CONFIGS as CONFIGS, EXIT_ENV, EXIT_ERROR, EXIT_OK, REPO, log, msvc_env, progress, run, summary
from .provenance import BuildOrigin, TARGETS, prepare_directory

WARNING_RE = re.compile(r"\bwarning (?:C|LNK|D|MSB)\d+", re.IGNORECASE)


def build(config="dev", target=None, root=None, quiet=False):
    """Configure + build. Returns (exit_code, details). Used by the CLI, doctor and accept."""
    root = Path(root or REPO).resolve()
    try:
        return _build(root, config, target, quiet)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        return EXIT_ERROR, {'config': config, 'error': 'native build origin: ' + str(exc)}


def _build(root, config, target, quiet):
    env = msvc_env()
    if env is None:
        return EXIT_ENV, {"error": "no MSVC found: set NOVA_MSVC_SETUP to a setup_x64.bat / vcvars64.bat, "
                                   "or install Visual Studio Build Tools"}
    started = time.time()
    build_dir = root / "build" / config
    # Shipping's LTCG test binary costs more than the runtime. Build it on demand for the full test command.
    targets = [target] if target else (list(TARGETS) if config == "shipping" else ["all"])
    # On Windows CreateProcess can resolve the executable before applying the child PATH.
    kit = root / 'third_party/_downloads/kit/bin'
    cmake = str(kit / 'cmake.exe') if (kit / 'cmake.exe').is_file() else 'cmake'
    configure = [cmake, '--preset', config]
    if (kit / 'ninja.exe').is_file():
        configure.append('-DCMAKE_MAKE_PROGRAM:FILEPATH=' + (kit / 'ninja.exe').as_posix())
    steps = [configure, [cmake, '--build', str(build_dir), '--target', *targets]]
    warnings = 0
    retry = {}
    backup = prepare_directory(root, config)
    if backup:
        retry['previous_cmake_state'] = backup
    # Library/test-only builds must never certify an existing runtime.
    origin = BuildOrigin(root, config, target) if target in (None, 'all', *TARGETS) else None
    check = build_dir / 'CMakeFiles/cmake.check_cache'
    previous = check.stat().st_mtime_ns if check.exists() else None
    for step in steps:
        if not quiet:
            log("> " + " ".join(step))
        with nullcontext() if quiet else progress(" ".join(step)):
            rc, out = run(step, cwd=root, env=env)
            # The failed incremental link can invalidate its own ILK. Let Ninja
            # retry just the unfinished work once, without deleting any outputs.
            if rc and step[1] == '--build' and config == 'dev':
                errors = re.findall(r'\b(?:fatal )?error ((?:LNK|C|MSB)\d+):', out, re.I)
                if errors == ['LNK1235']:
                    retry['link_retry'] = next(line.strip() for line in out.splitlines() if 'LNK1235:' in line)
                    log(retry['link_retry'] + ' (retrying unfinished build once)')
                    rc, again = run(step, cwd=root, env=env)
                    out += '\n' + again
        # Only the engine's own warnings count; third-party code is built with its own flags.
        warnings += sum(1 for line in out.splitlines()
                        if WARNING_RE.search(line) and "third_party" not in line.replace("/", "\\").lower())
        if rc != 0:
            if not quiet:
                log(out[-6000:])
            return EXIT_ERROR, {"config": config, "warnings": warnings, "log_tail": out[-3000:],
                                "seconds": round(time.time() - started, 1), **retry}
        if origin and step[1] == '--preset':
            # Publish only after observing a new configure pass for this directory.
            if 'Build files have been written to:' not in out and (not check.exists() or check.stat().st_mtime_ns == previous):
                origin = None
                retry['origin'] = {'status': 'no configure evidence'}
            elif origin.configure(env):
                steps[1].insert(3, '--clean-first')
    if origin:
        retry['origin'] = origin.finish()
    return EXIT_OK, {"config": config, "targets": targets, "bin": str(build_dir / "bin"), "warnings": warnings,
                     "seconds": round(time.time() - started, 1), **retry}


def main(args):
    if args.config not in CONFIGS:
        log(f"unknown config '{args.config}', expected one of {', '.join(CONFIGS)}")
        return summary("build", "usage-error", 5)
    code, details = build(args.config, args.target)
    if code == EXIT_OK and details["warnings"] > 0:
        log(f"build produced {details['warnings']} warnings; engine code must be warning-free")
        return summary("build", "warnings", 2, **details)
    return summary("build", "ok" if code == EXIT_OK else "failed", code, **details)
