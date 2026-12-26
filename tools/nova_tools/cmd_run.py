"""nova run: launch the engine executable on a project.

Forward progress as it happens. Add evidence to the native JSON without replaying a run.
"""
import json
import subprocess

from .common import ALL_CONFIGS as CONFIGS, EXIT_ENV, EXIT_USAGE, REPO, log, summary


RESERVED = set()
EXTRA = {}
FLAGS = {'config': '|'.join(CONFIGS)}
BINDINGS = {
    'pixel': dict(description='复测纹素。Dev/Debug rerun with the same inputs and display.present trace coordinates. '
                              'Compare raw bytes around one GPU command, including attachment clears. Use write_frame, '
                              'command_index, texture ID, mip (default 0 in trace), then zero-based X,Y from mip top left. '
                              'Uncompressed single-layer 2D color only. Readback affects timing. Equal bytes cannot explain occlusion.',
                  lookup_args=['ctl', 'perf.get', '-h', '--json']),
    'set-at': dict(description='定帧改参。Dev/Debug sets a registered parameter once before the requested simulation tick. '
                               'Use ctl param.list for keys or bench branch for an isolated comparison.',
                   lookup_args=['ctl', 'param.set', '-h', '--json']),
    'state-log': dict(description='逐帧状态哈希。Write frame and state hash per line. The run result adds GPU timings '
                                  'by packet and game timings in simulation order.', lookup_args=['api', 'stateHash'])}

HELP = ('autoshot=N saves frame N and ends the run unless frames=M is set. Do not overlap shots. Use res=1280x720. '
        'Append :frame to shots to name PNGs by simulation frame (frame-NNNN) instead of contact ordinal. '
        'mix=1 writes interleaved stereo float32 mix.f32 at 48 kHz in a fresh shots-dir when a mixer exists. '
        'Use shots, frames, hot=0, seed or input and speed=1|max. For MP4 use record. '
        'For a scheduled change use set-at in Dev/Debug. bench branch runs an isolated comparison.')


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
    from .onboarding import enrich
    with subprocess.Popen([str(exe), 'run', *rest], stdout=subprocess.PIPE) as proc:
        last = None
        for line in proc.stdout:
            try:
                value = json.loads(line)
            except (ValueError, UnicodeError):
                value = None
            if isinstance(value, dict) and 'exit' in value:
                last = value
            else:
                log(line.decode('utf8','replace').rstrip())
        code = proc.wait()
    if last is None:
        return summary('run', 'no-result', code or 1, message='native process produced no JSON result')
    enrich(last, rest)
    print(json.dumps(last, ensure_ascii=False, separators=(',',':')), flush=True)
    return code
