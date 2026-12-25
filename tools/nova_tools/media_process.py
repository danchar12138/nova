"""Supervise media work using monotone sample counters, independent of clip duration."""
from concurrent.futures import ThreadPoolExecutor
import re
import subprocess
import time

from .common import progress


IDLE_SECONDS = 300


def run_media(command, directory, phase, *, ffmpeg=False):
    """Drain both pipes even for large decoded timelines. stdout stays separate from progress."""
    counters = {'frame': 0, 'out_time_us' if ffmpeg else 'pcm_frames': 0}
    last = time.monotonic()
    errors = []

    def consume(stream):
        nonlocal last
        for line in stream:
            text = line.strip()
            key, _, value = text.partition('=')
            if key in counters and re.fullmatch(r'\d{1,20}', value.strip()):
                n = int(value)
                if n > counters[key]:
                    counters[key] = n
                    last = time.monotonic()
            elif ffmpeg and re.fullmatch(r'[a-z0-9_]+=.*', text):
                continue  # fps, speed, progress=continue or repeated timestamps cannot extend the deadline
            elif text and len(errors) < 8:
                errors.append(text[:500])

    def detail():
        return ', '.join(f'{k}={v}' for k, v in counters.items()) + f', idle {time.monotonic() - last:.1f}s'

    with progress(phase, detail), subprocess.Popen(command, cwd=directory, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, encoding='utf-8', errors='replace') as proc:
        with ThreadPoolExecutor(max_workers=2) as pipes:
            try:
                output = pipes.submit(proc.stdout.read)
                messages = pipes.submit(consume, proc.stderr)
                while proc.poll() is None:
                    remaining = IDLE_SECONDS - (time.monotonic() - last)
                    if remaining <= 0:
                        raise OSError(f'{phase} stalled for {IDLE_SECONDS}s without media progress ({detail()})')
                    try:
                        proc.wait(timeout=min(remaining, 1.0))
                    except subprocess.TimeoutExpired:
                        if messages.done():
                            messages.result()
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
            messages.result()
            return subprocess.CompletedProcess(command, proc.returncode, output.result(), '\n'.join(errors)), counters
