"""nova record <project> frames=N [fps=60] [audio=1] [audio-checks=FILE] [key=value ...]: a PNG sequence, a contact sheet (for AI reviewers) and an H.264 mp4 (for people).

Runs the engine headless and deterministic (seed=1, fixed 1/60 s steps) so a recording is repeatable. Output goes to
<project>/.nova/record/: frame-0001.png ..., contact.png (every frame as a labelled grid) and video.mp4 (encoded by nova_mp4.exe with the Windows Media Foundation H.264 encoder; ffmpeg is used instead when it is on PATH).
Extra key=value arguments are passed to `nova run` (for example input=replays/move-right.json).
"""
import shutil
import subprocess
import tempfile
from pathlib import Path

from . import record_audio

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
        raise ValueError('nova record PROJECT frames=N [fps=60] [audio=1] [audio-checks=FILE]')
    project = Path(rest[0]).resolve()
    opts, passthrough = {}, []
    for arg in rest[1:]:
        key, sep, value = arg.partition('=')
        if not sep or key in ('headless', 'hot', 'ctl', 'shots', 'run-dir', 'autoshot', 'deterministic'):
            raise ValueError('invalid or reserved recording option: ' + arg)
        if key in ('frames', 'fps', 'audio', 'audio-checks'):
            opts[key] = value
        else:
            passthrough.append(arg)
    frames, fps = int(opts.get('frames', 0)), int(opts.get('fps', 60))
    if frames < 1 or fps < 1 or opts.get('audio', '0') not in ('0', '1'):
        raise ValueError('expected positive frames and fps; audio=0 or 1')
    audio = opts.get('audio') == '1' or 'audio-checks' in opts
    if audio and (fps != 60 or opts.get('audio') == '0' or any(a.startswith(('speed=', 'entry=')) for a in passthrough)):
        raise ValueError('audio capture requires fps=60, default speed and the project entry')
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
        log(f'capturing {frames} frames' + (' with offline mix' if audio else ''))
        rc, result, err = run_engine(project, ['headless=1', 'hot=0', 'ctl=0', 'seed=1', f'shots=1:{frames}:1',
                                              f'frames={frames}', *passthrough])
        # Failed assertions still produce useful, complete frames and mix data.
        replay = (result or {}).get('replay') or {}
        if not result or (rc and not (rc == 2 and result.get('result') == 'replay-failed')):
            log(err[-900:])
            return summary('record', 'error', 2 if rc == 2 else EXIT_ERROR, engine_exit=rc, message=(result or {}).get('message') or err[-900:])
        frames_written = sorted(shots.glob('contact-*.png'), key=lambda p: int(p.stem.split('-')[1]))
        if len(frames_written) != frames:
            return summary('record', 'incomplete', EXIT_ERROR, expected=frames, frames=len(frames_written))
        out.mkdir(parents=True, exist_ok=True)
        for pattern in ('frame-*.png', 'contact.png', 'video.mp4', 'mix.wav', 'mix.json', 'review.html'):
            for old in out.glob(pattern):
                old.unlink()
        for i, p in enumerate(frames_written, 1):
            shutil.copyfile(p, out / f'frame-{i:04d}.png')
        contact = shots / 'contact.png'
        if contact.exists():
            shutil.copyfile(contact, out / 'contact.png')
        mix = record_audio.measure(temp, out, frames, checks, replay.get('results', [])) if audio else None
    log('encoding video ...')
    video, why = encode_mp4(out, fps)
    evidence = dict(frames=frames, dir=str(out), contact=str(out / 'contact.png') if contact.exists() else '',
                    video=video, audio=mix, replay=replay)
    if not video:
        log(f'the mp4 was not written: {why}')
        return summary('record', 'encode-error', EXIT_ERROR, message=why, **evidence)
    if rc or replay.get('failed'):
        return summary('record', 'replay-failed', 2, **evidence)
    if replay.get('complete') is False:
        return summary('record', 'replay-incomplete', 2, **evidence)
    if mix and mix['failed']:
        return summary('record', 'audio-check-failed', 2, **evidence)
    return summary('record', 'ok', 0, **evidence)
