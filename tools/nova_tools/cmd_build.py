"""nova build: configure and build the engine with CMake + Ninja under MSVC."""
from contextlib import nullcontext
import re
import time

from .common import ALL_CONFIGS as CONFIGS, EXIT_ENV, EXIT_ERROR, EXIT_OK, REPO, log, msvc_env, progress, run, summary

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
    # Shipping's LTCG test binary costs more than the runtime. Build it on demand for the full test command.
    targets = [target] if target else (["nova", "nova_flip", "nova_mp4", "nova_gpu_probe"] if config == "shipping" else ["all"])
    steps = [["cmake", "--preset", config], ["cmake", "--build", str(build_dir), "--target", *targets]]
    warnings = 0
    retry = {}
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
