"""nova run: launch the engine executable on a project.

The engine prints its own one-line JSON summary as the last line of stdout, so this command forwards the
process output unchanged and returns its exit code.
"""
import subprocess

from .common import ALL_CONFIGS as CONFIGS, EXIT_ENV, EXIT_USAGE, REPO, log, summary


RESERVED = set()
EXTRA = {}
FLAGS = {'config': '|'.join(CONFIGS)}
HELP = ('autoshot=N saves frame N and ends the run unless frames=M is set. Do not overlap shots. Use res=1280x720. '
        'Append :frame to shots to name PNGs by simulation frame (frame-NNNN) instead of contact ordinal. '
        'mix=1 writes interleaved stereo float32 mix.f32 at 48 kHz in a fresh shots-dir when a mixer exists. '
        'Use shots, frames, hot=0, seed or input and speed=1|max. For MP4 use record. '
        'Dev/Debug set-at=FRAME:PARAM=VALUE sets a registered parameter once before that tick. '
        'Use bench branch=FRAME:PARAM=VALUE for an isolated comparison. state-log=FILE adds packet timings to the run result.')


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
        log(f"usage: nova run [--config {FLAGS['config']}] <project-dir> [key=value ...]")
        return summary("run", "usage-error", EXIT_USAGE)
    exe = REPO / "build" / config / "bin" / "nova.exe"
    if not exe.exists():
        log(f"{exe} does not exist; build it first: nova build --config {config}")
        return summary("run", "not-built", EXIT_ENV, config=config)
    # stdout/stderr are inherited: progress stays on stderr and the engine's JSON summary is the last stdout line.
    return subprocess.call([str(exe), "run", *rest])
