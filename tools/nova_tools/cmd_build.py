"""nova build: configure and build the engine with CMake + Ninja under MSVC (PLAN section 3.11)."""
import re
import time

from .common import ALL_CONFIGS as CONFIGS, EXIT_ENV, EXIT_ERROR, EXIT_OK, REPO, log, msvc_env, run, summary

WARNING_RE = re.compile(r"\bwarning (?:C|LNK|D|MSB)\d+", re.IGNORECASE)


def build(config="dev", target=None, root=None, quiet=False):
    """Configure + build. Returns (exit_code, details). Used by the CLI, doctor and accept."""
    root = root or REPO
    env = msvc_env()
    if env is None:
        return EXIT_ENV, {"error": "no MSVC found: set NOVA_MSVC_SETUP to a setup_x64.bat / vcvars64.bat, "
                                   "or install Visual Studio Build Tools"}
    started = time.time()
    build_dir = root / "build" / config
    steps = [["cmake", "--preset", config],
             ["cmake", "--build", str(build_dir)] + (["--target", target] if target else [])]
    warnings = 0
    for step in steps:
        if not quiet:
            log("> " + " ".join(step))
        rc, out = run(step, cwd=root, env=env)
        # Only the engine's own warnings count; third-party code is built with its own flags.
        warnings += sum(1 for line in out.splitlines()
                        if WARNING_RE.search(line) and "third_party" not in line.replace("/", "\\").lower())
        if rc != 0:
            if not quiet:
                log(out[-6000:])
            return EXIT_ERROR, {"config": config, "warnings": warnings, "log_tail": out[-3000:],
                                "seconds": round(time.time() - started, 1)}
    return EXIT_OK, {"config": config, "bin": str(build_dir / "bin"), "warnings": warnings,
                     "seconds": round(time.time() - started, 1)}


def main(args):
    if args.config not in CONFIGS:
        log(f"unknown config '{args.config}', expected one of {', '.join(CONFIGS)}")
        return summary("build", "usage-error", 5)
    code, details = build(args.config, args.target)
    if code == EXIT_OK and details["warnings"] > 0:
        log(f"build produced {details['warnings']} warnings; engine code must be warning-free (PLAN section 11.4)")
        return summary("build", "warnings", 2, **details)
    return summary("build", "ok" if code == EXIT_OK else "failed", code, **details)
