"""Supervise media work using monotone sample counters, independent of clip duration."""
from concurrent.futures import ThreadPoolExecutor
import re
import stat
import struct
import subprocess
import threading
import time

from .common import progress
from .project_inputs import file_digest


IDLE_SECONDS = 300
# Avoid startup on small clips. Longer lower-resolution clips can also amortize the extra mux.
MIN_FRAME_PIXELS = 1920 * 1080
LONG_FRAME_PIXELS = 720 * 360
MIN_TOTAL_PIXELS = 3840 * 2160 * 120
LONG_SEQUENCE = 1800


def overlaps(pixels, frames):
    return ((pixels >= MIN_FRAME_PIXELS and pixels * frames >= MIN_TOTAL_PIXELS) or
            (pixels >= LONG_FRAME_PIXELS and frames >= LONG_SEQUENCE))


def run_media(command, directory, phase, *, ffmpeg=False, feed=None, cancel=None):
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

    done = threading.Event()
    with progress(phase, detail), subprocess.Popen(command, cwd=directory, stdout=subprocess.PIPE,
            stdin=subprocess.PIPE if feed else None,
            stderr=subprocess.PIPE, encoding='utf-8', errors='replace') as proc:
        with ThreadPoolExecutor(max_workers=3 if feed else 2) as pipes:
            try:
                output = pipes.submit(proc.stdout.read)
                messages = pipes.submit(consume, proc.stderr)
                sender = pipes.submit(feed, proc.stdin, done) if feed else None
                while proc.poll() is None:
                    if cancel and cancel.is_set():
                        raise OSError(f'{phase} cancelled')
                    if sender and sender.done():
                        sender.result()
                    remaining = IDLE_SECONDS - (time.monotonic() - last)
                    if remaining <= 0:
                        raise OSError(f'{phase} stalled for {IDLE_SECONDS}s without media progress ({detail()})')
                    try:
                        proc.wait(timeout=min(remaining, .1 if feed else 1.0))
                    except subprocess.TimeoutExpired:
                        if messages.done():
                            messages.result()
            finally:
                done.set()
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
            messages.result()
            if sender and not proc.returncode:
                sender.result()
            return subprocess.CompletedProcess(command, proc.returncode, output.result(), '\n'.join(errors)), counters


def png_size(path):
    with path.open('rb') as png:
        header = png.read(24)
    if len(header) != 24 or header[:8] != b'\x89PNG\r\n\x1a\n' or header[12:16] != b'IHDR':
        raise OSError('invalid first capture PNG')
    return struct.unpack('>II', header[16:])


def frame_stamp(path):
    try:
        # The native writer publishes the final name only after closing a complete PNG.
        info = path.stat(follow_symlinks=False)
        if not stat.S_ISREG(info.st_mode):
            raise OSError(f'expected unlinked capture file: {path.name}')
        return info.st_ino, info.st_size, info.st_mtime_ns
    except FileNotFoundError:
        pass
    return None


def submitted_frame(path, stamp=None):
    stamp = stamp or frame_stamp(path)
    if stamp is None:
        raise OSError(f'missing capture frame: {path.name}')
    return (*stamp, file_digest(path))


class LiveVideo:
    """Send frame availability to the native encoder. No queued image data or polling the whole directory."""
    def __init__(self, executable, folder, fps, frames, *, auto, may_mux=False):
        self.auto = auto
        self.may_mux = may_mux
        self.folder = folder
        self.frames = frames
        self.target = folder.parent / 'silent.mp4'
        self.command = [str(executable), '.', '../silent.mp4', '--fps', str(fps), '--follow', str(frames), '--progress']
        self.cancel = threading.Event()
        self.closed = threading.Event()
        self.stamps = []
        self.mux_input = None
        self.started = self.capture_end = None

    def __enter__(self):
        self.worker = ThreadPoolExecutor(max_workers=1)
        self.result = self.worker.submit(self._encode)
        return self

    def __exit__(self, *_):
        self.cancel.set()
        self.worker.shutdown(wait=True)
        self.target.unlink(missing_ok=True)

    def _path(self, n):
        return self.folder / f'frame-{n:04d}.png'

    def _read_frame(self, n, done, read, *args, expected=None):
        # A published PNG can still be briefly locked on Windows. Never resubmit a frame,
        # restart the encoder or accept a different file while waiting for read access.
        path = self._path(n)
        for attempt in range(7):
            try:
                if attempt and expected is not None and frame_stamp(path) != expected:
                    raise OSError(f'capture changed while waiting at frame {n}')
                return read(path, *args)
            except PermissionError:
                if attempt == 6:
                    raise
                if self.cancel.is_set() or done.wait(.005 * (1 << attempt)):
                    raise OSError('capture stopped')

    def _wait(self, n, done):
        path = self._path(n)
        while not self.cancel.is_set():
            closed = self.closed.is_set()
            stamp = self._read_frame(n, done, frame_stamp)
            if stamp:
                return stamp
            if closed:
                raise OSError(f'incomplete capture at {path.name}')
            if done.wait(.005):
                break
        raise OSError('capture stopped')

    def _feed(self, pipe, done):
        with pipe:
            for n in range(1, self.frames + 1):
                stamp = self._wait(n, done)
                if self.may_mux:
                    stamp = self._read_frame(n, done, submitted_frame, stamp, expected=stamp)
                self.stamps.append(stamp)
                if self.started is None:
                    self.started = time.monotonic()
                pipe.write('F')
                pipe.flush()

    def _encode(self):
        first = self._wait(1, self.cancel)
        if self.auto:
            width, height = self._read_frame(1, self.cancel, png_size, expected=first)
            if not overlaps(width * height, self.frames):
                return None
        proc, counters = run_media(self.command, self.folder, 'MP4 video', feed=self._feed, cancel=self.cancel)
        if proc.returncode or counters['frame'] != self.frames or not self.target.is_file():
            raise OSError((proc.stderr.strip() or proc.stdout.strip() or 'incomplete live video')[:300])
        return proc, counters, time.monotonic()

    def capture_finished(self, ended):
        self.capture_end = ended
        self.closed.set()

    def finish(self):
        result = self.result.result()
        if result is None:
            return None
        if len(self.stamps) != self.frames:
            raise OSError('live video did not consume the complete sequence')
        for i, stamp in enumerate(self.stamps, 1):
            if stamp[:3] != self._read_frame(i, self.cancel, frame_stamp):
                raise OSError(f'capture changed after video submission at frame {i}')
        return result


class DirectVideo(LiveVideo):
    """The engine writes ordered RGBA bytes directly into the supervised encoder's stdin."""
    def __init__(self, executable, folder, fps, frames):
        super().__init__(executable, folder, fps, frames, auto=False)
        self.command[self.command.index('--follow')] = '--raw'
        self.ready = threading.Event()

    def _feed(self, pipe, done):
        with pipe:
            self.pipe = pipe
            self.ready.set()
            while not self.closed.wait(.05):
                if done.is_set() or self.cancel.is_set():
                    return

    def _encode(self):
        self.started = time.monotonic()
        proc, counters = run_media(self.command, self.folder, 'Streaming video', feed=self._feed, cancel=self.cancel)
        if proc.returncode or counters['frame'] != self.frames or not self.target.is_file():
            raise OSError((proc.stderr.strip() or proc.stdout.strip() or 'incomplete RGBA stream')[:300])
        return proc, counters, time.monotonic()

    def writer(self):
        while not self.ready.wait(.05):
            if self.result.done():
                self.result.result()
                raise OSError('video encoder exited before capture')
        return self.pipe

    def finish(self):
        return self.result.result()
