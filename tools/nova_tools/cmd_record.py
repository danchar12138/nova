"""nova record <project> frames=N [fps=60] [audio=1] [audio-checks=FILE] [probe=START:END:STEP] [key=value ...]: a PNG sequence, a contact sheet (for AI reviewers) and an H.264 mp4 (for people).

Runs the engine headless and deterministic (seed=1, fixed 1/60 s steps) so a recording is repeatable. Output goes to
<project>/.nova/record/: frame-0001.png ..., contact.png (every frame as a labelled grid) and video.mp4 (encoded by nova_mp4.exe with the Windows Media Foundation H.264 encoder; ffmpeg is used instead when it is on PATH).
probe captures selected frames without encoding video. It keeps the complete simulation, checks and optional audio.
Extra key=value arguments are passed to `nova run` (for example input=replays/move-right.json).
"""
import shutil
import subprocess
import tempfile
from pathlib import Path

from . import record_audio
from .assessment import run_coverage

from .common import EXIT_ENV, EXIT_ERROR, EXIT_USAGE, REPO, log, summary
from .engine_run import exe_path, run_engine


def encode_mp4(out, fps):
    """Encode the existing frame-%04d.png sequence; return (path or empty, diagnostic)."""
    target = out / "video.mp4"
    ffmpeg = shutil.which("ffmpeg")
    mp4 = exe_path(REPO).with_name("nova_mp4.exe")
    if ffmpeg:
        cmd = [ffmpeg, "-y", "-loglevel", "error", "-framerate", str(fps), "-i", "frame-%04d.png",
               "-c:v", "libx264", "-pix_fmt", "yuv420p", target.name]
    elif mp4.exists():
        # The native encoder accepts narrow argv. Keep Unicode directory names out of it.
        cmd = [str(mp4), ".", "./" + target.name, "--fps", str(fps)]
    else:
        return "", "nova_mp4.exe is missing; run nova build"
    proc = subprocess.run(cmd, cwd=out, timeout=300, capture_output=True, encoding="utf-8", errors="replace")
    return (str(target) if proc.returncode == 0 and target.is_file() else ""), (proc.stderr.strip() or proc.stdout.strip() or f"encoder exit {proc.returncode}; check output file")[:300]


def main(args):
    return record(list(args.rest))


def record(rest, destination=None):
    try:
        return capture(rest, destination)
    except (ValueError, OverflowError) as exc:
        return summary('record', 'usage-error', EXIT_USAGE, message=str(exc))
    except (OSError, subprocess.SubprocessError) as exc:
        return summary('record', 'error', EXIT_ERROR, message=str(exc))


def capture(rest, destination):
    if not rest or '=' in rest[0]:
        raise ValueError('nova record PROJECT frames=N [fps=60] [audio=1] [audio-checks=FILE] [probe=START:END:STEP]')
    project = Path(rest[0]).resolve()
    opts, passthrough = {}, []
    for arg in rest[1:]:
        key, sep, value = arg.partition('=')
        if not sep or key in ('headless', 'hot', 'ctl', 'shots', 'run-dir', 'autoshot', 'deterministic'):
            raise ValueError('invalid or reserved recording option: ' + arg)
        if key in ('frames', 'fps', 'audio', 'audio-checks', 'probe'):
            if key in opts:
                raise ValueError('duplicate recording option: ' + key)
            opts[key] = value
        else:
            passthrough.append(arg)
    frames, fps = int(opts.get('frames', 0)), int(opts.get('fps', 60))
    if frames < 1 or fps < 1 or opts.get('audio', '0') not in ('0', '1'):
        raise ValueError('expected positive frames and fps; audio=0 or 1')
    audio = opts.get('audio') == '1' or 'audio-checks' in opts
    if audio and (fps != 60 or opts.get('audio') == '0' or any(a.startswith(('speed=', 'entry=')) for a in passthrough)):
        raise ValueError('audio capture requires fps=60, default speed and the project entry')
    probe = 'probe' in opts
    start, end, step = 1, frames, 1
    if probe:
        parts = opts['probe'].split(':')
        if len(parts) != 3 or not all(p.isascii() and p.isdecimal() for p in parts):
            raise ValueError('probe needs START:END:STEP in simulation frames')
        start, end, step = map(int, parts)
        if not 1 <= start <= end <= frames or not 1 <= step <= 0xffffffff or fps != 60:
            raise ValueError('probe needs 1 <= START <= END <= frames, positive STEP and default fps')
    selected = range(start, end + 1, step)
    checks = record_audio.checks_for(project, opts.get('audio-checks'), frames)
    if not exe_path(REPO).exists():
        return summary('record', 'not-built', EXIT_ENV)
    base = project / '.nova'
    shots = base / 'shots'
    out = destination or base / 'record'
    if not (project / 'nova.json').is_file() or shots.resolve() != shots or out.resolve() != out:
        raise ValueError('expected project and unlinked recording directories')
    base.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=base, prefix='capture-') as work:
        temp = Path(work)
        if audio:
            passthrough.append(record_audio.entry_option(project, temp, frames))
        for old in shots.glob('contact*.png'):
            old.unlink()
        log(f'capturing {len(selected)} images over {frames} frames' + (' with offline mix' if audio else ''))
        rc, result, err = run_engine(project, ['headless=1', 'hot=0', 'ctl=0', 'seed=1', f'shots={start}:{end}:{step}',
                                              f'frames={frames}', *passthrough])
        # Failed assertions still produce useful, complete frames and mix data.
        replay = (result or {}).get('replay') or {}
        if not result or (rc and not (rc == 2 and result.get('result') == 'replay-failed')):
            log(err[-900:])
            return summary('record', 'error', 2 if rc == 2 else EXIT_ERROR, engine_exit=rc, message=(result or {}).get('message') or err[-900:])
        # The runtime names shots by ordinal, not simulation frame. Never shift a missing shot onto a later event.
        frames_written = sorted(shots.glob('contact-*.png'), key=lambda p: int(p.stem.split('-')[1]))
        if (result.get('sim_frames') != frames or len(frames_written) != len(selected)
                or any(p.name != f'contact-{i:04d}.png' for i, p in enumerate(frames_written, 1))):
            return summary('record', 'incomplete', EXIT_ERROR, expected=frames, frames=result.get('sim_frames'),
                           expected_images=len(selected), captured_frames=len(frames_written))
        out.mkdir(parents=True, exist_ok=True)
        for pattern in ('frame-*.png', 'contact.png', 'video.mp4', 'mix.wav', 'mix.json', 'review.html'):
            for old in out.glob(pattern):
                old.unlink()
        for i, p in zip(selected, frames_written):
            shutil.copyfile(p, out / f'frame-{i:04d}.png')
        contact = shots / 'contact.png'
        if contact.exists():
            shutil.copyfile(contact, out / 'contact.png')
        mix = record_audio.measure(temp, out, frames, checks, replay.get('results', []), selected) if audio else None
    video = ''
    if not probe:
        log('encoding video ...')
        video, why = encode_mp4(out, fps)
    evidence = dict(frames=frames, dir=str(out), contact=str(out / 'contact.png') if contact.exists() else '',
                    media=dict(capture='sampled-frames' if probe else 'frame-sequence', video_fps=fps if video else None,
                               video_has_audio=False if video else None, audio='separate-offline-mix' if mix else None),
                    video=video, audio=mix, coverage=run_coverage(result), replay=replay, captured_frames=len(selected),
                    state_hash=result.get('state_hash'), gpu_command_errors=result.get('gpu_command_errors'))
    if probe:
        evidence['probe'] = dict(start=start, end=end, step=step, last=selected[-1])
        failures = [r['frame'] for r in replay.get('results', []) if not r['ok']]
        if mix and mix['failed']:
            failures.append(mix['first_failure']['frame'])
        if failures:
            first = min(failures)
            evidence['first_failure'] = dict(frame=first, captured=first in selected,
                                             retry=f'probe={max(1, first-3)}:{min(frames, first+3)}:1')
    elif not video:
        log(f'the mp4 was not written: {why}')
        return summary('record', 'encode-error', EXIT_ERROR, message=why, **evidence)
    if rc or replay.get('failed'):
        return summary('record', 'replay-failed', 2, **evidence)
    if replay.get('complete') is False:
        return summary('record', 'replay-incomplete', 2, **evidence)
    if mix and mix['failed']:
        return summary('record', 'audio-check-failed', 2, **evidence)
    return summary('record', 'ok', 0, **evidence)
