"""Helpers for commands that run the engine (nova test, record, bench) and for the P3 acceptance checks."""
import json
import os
import subprocess
import time
from pathlib import Path

from .common import REPO
from .provenance import runtime_dir


def exe_path(root=REPO, config="dev"):
    return runtime_dir(root, config) / "bin" / "nova.exe"


def flip_path(root=REPO, config="dev"):
    return runtime_dir(root, config) / "bin" / "nova_flip.exe"


def last_json(text):
    for line in reversed((text or "").strip().splitlines()):
        line = line.strip()
        if line.startswith("{"):
            try:
                return json.loads(line)
            except ValueError:
                continue
    return None


def default_seed(args):
    """Never mask the input file's seed (or the runtime's unseeded-replay default)."""
    return [] if any(a.startswith(("input=", "seed=")) for a in args) else ["seed=1"]


def _capture_advanced(events, frames):
    advanced = False
    for line in events:
        for prefix in (b'[info] app: video frame ', b'[info] app: stats: frame ', b'[info] image: contact sheet: frame ',
                       b'[info] gpu: screenshot written: '):
            if line.startswith(prefix):
                value = line[len(prefix):].split(b' ', 1)[0] if b'frame ' in prefix else line.strip()
                if frames.get(prefix) != value:
                    advanced = True
                    frames[prefix] = value
                break
    return advanced


def _run_observed(command, log_path, timeout, test_progress=None, video_pipe=None):
    """A test advances by completed cases only. Frame and file messages belong to capture only."""
    def start(sink):
        options = {}
        if video_pipe is not None:
            import msvcrt
            handle = msvcrt.get_osfhandle(video_pipe.fileno())
            startup = subprocess.STARTUPINFO()
            startup.lpAttributeList = {'handle_list': [handle]}
            options.update(startupinfo=startup, close_fds=True, env=dict(os.environ, NOVA_VIDEO_PIPE=str(handle)))
            os.set_handle_inheritable(handle, True)
        try:
            return subprocess.Popen(command, stdout=subprocess.PIPE, stderr=sink, encoding='utf-8', errors='replace', **options)
        finally:
            if video_pipe is not None and not video_pipe.closed:
                os.set_handle_inheritable(handle, False)

    with log_path.open('wb') as sink, log_path.open('rb') as events, start(sink) as proc:
        last = time.monotonic()
        frames = {}
        completed = -1
        interval = min(10, timeout / 4 if test_progress is not None else timeout)
        try:
            while True:
                try:
                    stdout, _ = proc.communicate(timeout=interval)
                    return proc.returncode, last_json(stdout), log_path.read_text(encoding='utf-8', errors='replace')
                except subprocess.TimeoutExpired:
                    if test_progress is not None:
                        count = test_progress()
                        if count > completed:
                            completed = count
                            last = time.monotonic()
                    elif _capture_advanced(events, frames):
                        last = time.monotonic()
                    if time.monotonic() - last >= timeout:
                        proc.kill()
                        proc.communicate()
                        text = log_path.read_text(encoding='utf-8', errors='replace')
                        kind = 'test' if test_progress is not None else 'capture'
                        return 124, None, f'timeout after {timeout}s without observed {kind} progress\n{text}'
        except BaseException:
            proc.kill()
            proc.communicate()
            raise


def run_engine(project, args, root=REPO, config="dev", timeout=300, *, capture_log=None, test_progress=None, video_pipe=None):
    """Runs `nova run` to completion. Returns (exit code, summary dict or None, stderr text)."""
    command = [str(exe_path(root, config)), "run", str(project), *args]
    if capture_log is not None and timeout is not None:
        return _run_observed(command, capture_log, timeout, test_progress, video_pipe)
    try:
        proc = subprocess.run(command, capture_output=True,
                              encoding="utf-8", errors="replace", timeout=timeout)
        return proc.returncode, last_json(proc.stdout), proc.stderr
    except subprocess.TimeoutExpired as exc:
        stderr = exc.stderr or ""
        if isinstance(stderr, bytes):
            stderr = stderr.decode("utf-8", errors="replace")
        return 124, None, f"timeout after {timeout}s\n{stderr}"


def flip_compare(reference, test, heatmap=None, root=REPO, config="dev", ref_scale=1):
    """Mean and max FLIP error between two PNG files (dict), or {"result": "error", "message": ...}. With `ref_scale` N the
    reference is a supersampled render N times larger in each dimension, box filtered down to the test size first."""
    cmd = [str(flip_path(root, config)), str(reference), str(test)]
    if heatmap:
        Path(heatmap).parent.mkdir(parents=True, exist_ok=True)
        cmd.append(str(heatmap))
    if ref_scale != 1:
        cmd += ["--ref-scale", str(ref_scale)]
    proc = subprocess.run(cmd, capture_output=True, encoding="utf-8", errors="replace", timeout=120)
    return last_json(proc.stdout) or {"result": "error", "message": proc.stderr.strip() or "nova_flip produced no output"}


class EngineStartError(RuntimeError):
    """A launched engine exited with a JSON failure before its control pipe opened."""

    def __init__(self, code, result):
        self.code, self.result = code, result
        super().__init__(f"{result.get('error') or result.get('result')} (exit {code}): {result.get('message', '')}")


class RunningEngine:
    """The engine started in the background with the control pipe open; use `.ctl` to talk to it."""

    def __init__(self, project, args, root=REPO, config="dev"):
        from .ctl_client import CtlClient
        self.project = Path(project)
        self.out = self.project / ".nova" / "run.stdout.txt"
        self.err = self.project / ".nova" / "run.stderr.txt"
        self.out.parent.mkdir(parents=True, exist_ok=True)
        self._out = open(self.out, "wb")
        self._err = open(self.err, "wb")
        self.proc = subprocess.Popen([str(exe_path(root, config)), "run", str(project), *args], stdout=self._out,
                                     stderr=self._err)
        self.ctl = None
        try:
            self.ctl = CtlClient.connect_project(self.project, wait=30.0, process=self.proc)
        except Exception as exc:
            code = self.proc.poll()
            self.kill()
            if code:
                result = last_json(self.out.read_text(encoding="utf-8", errors="replace"))
                if result and result.get("exit") == code:
                    raise EngineStartError(code, result) from exc
            raise

    def alive(self):
        return self.proc.poll() is None

    def finish(self, timeout=30):
        """Asks the engine to quit and returns (exit code, summary dict)."""
        try:
            if self.ctl and self.alive():
                self.ctl.call("quit")
        except Exception:
            pass
        finally:
            if self.ctl:
                self.ctl.close()
        try:
            self.proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
        self._out.close()
        self._err.close()
        text = self.out.read_text(encoding="utf-8", errors="replace")
        return self.proc.returncode, last_json(text)

    def kill(self):
        if self.alive():
            self.proc.kill()
        try:
            self.proc.wait(timeout=10)
        except Exception:
            pass
        self._out.close()
        self._err.close()

    def stderr_text(self):
        return self.err.read_text(encoding="utf-8", errors="replace") if self.err.exists() else ""


def wait_for(predicate, timeout=30.0, interval=0.05):
    deadline = time.time() + timeout
    while time.time() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(interval)
    return None
