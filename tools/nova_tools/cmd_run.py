"""nova run: launch the engine executable on a project (PLAN section 8.1).

The engine prints its own one-line JSON summary as the last line of stdout, so this command forwards the
process output unchanged and returns its exit code.
"""
import subprocess

from .common import ALL_CONFIGS as CONFIGS, EXIT_ENV, EXIT_USAGE, REPO, log, summary


def main(args):
    rest = list(args.rest)
    config = "dev"
    if rest and rest[0] == "--config":
        if len(rest) < 2 or rest[1] not in CONFIGS:
            log(f"--config needs one of: {', '.join(CONFIGS)}")
            return summary("run", "usage-error", EXIT_USAGE)
        config = rest[1]
        rest = rest[2:]
    if not rest:
        log("usage: nova run [--config debug|dev|profile|shipping] <project-dir> [key=value ...]")
        return summary("run", "usage-error", EXIT_USAGE)
    exe = REPO / "build" / config / "bin" / "nova.exe"
    if not exe.exists():
        log(f"{exe} does not exist; build it first: nova build --config {config}")
        return summary("run", "not-built", EXIT_ENV, config=config)
    # stdout/stderr are inherited: progress stays on stderr and the engine's JSON summary is the last stdout line.
    return subprocess.call([str(exe), "run", *rest])
