"""One-shot project jobs. The worker owns both the command and its OS file locks."""
from contextlib import contextmanager, redirect_stderr, redirect_stdout
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import traceback

from .common import EXIT_ERROR, EXIT_USAGE, REPO, summary
from .engine_run import last_json


COMMANDS = ('check', 'test', 'record', 'review', 'trial', 'package', 'shots', 'bench')
USAGE = 'nova job PROJECT ID <record|test|check|review|trial|package|shots|bench> [ARGS...] | status | wait [SECONDS]'


def directory(project, key):
    if not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,63}', key):
        raise ValueError('use a lowercase job ID: a-z, 0-9, - or _ (1..64 characters)')
    root = project / '.nova' / 'jobs' / ('job-' + key)
    if not (project / 'nova.json').is_file() or root.resolve() != root:
        raise ValueError('expected a Nova project with unlinked local job storage')
    return root


@contextmanager
def lease(path):
    # Closing the descriptor releases the lease even on abnormal process exit.
    with path.open('a+b') as stream:
        stream.seek(0)
        try:
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            if exc.errno not in (11, 13):
                raise
            yield False
        else:
            yield True


def publish(path, data):
    tmp = path.with_suffix('.tmp')
    tmp.write_text(json.dumps(data, ensure_ascii=False) + '\n', encoding='utf-8', newline='\n')
    tmp.replace(path)


def worker(project, key, command):
    from . import cli
    root = directory(project, key)
    if not command or command[0] not in COMMANDS:
        raise ValueError(USAGE)
    root.parent.mkdir(parents=True, exist_ok=True)
    with lease(root.parent / 'writer.lock') as writer:
        if not writer:
            return 3
        if root.exists():
            return 0
        root.mkdir()
        with lease(root / 'running.lock') as acquired:
            if not acquired:
                return 3
            started = time.time()
            publish(root / 'request.json', dict(command=command, cwd=os.getcwd(), started=started, pid=os.getpid()))
            with (root / 'stdout.txt').open('w', encoding='utf-8', buffering=1) as out, \
                    (root / 'progress.log').open('w', encoding='utf-8', buffering=1) as err, \
                    redirect_stdout(out), redirect_stderr(err):
                print('starting ' + command[0], file=err)
                try:
                    if command[0] == 'record':
                        from .cmd_record import record
                        code = record([str(project), *command[1:]], root / 'record')
                    else:
                        code = cli.main([command[0], str(project), *command[1:]])
                except (Exception, SystemExit):
                    traceback.print_exc()
                    code = EXIT_ERROR
            finished = time.time()
            report = last_json((root / 'stdout.txt').read_text(encoding='utf-8'))
            if not isinstance(report, dict) or report.get('exit') != code:
                code = EXIT_ERROR
                report = dict(result='error', exit=code, message='missing or inconsistent command summary; see progress.log')
            publish(root / 'report.json', report)
            publish(root / 'done.json', dict(finished=finished, ready=time.time(), command_exit=code, outcome=report['result'],
                                             elapsed_s=round(finished - started, 3)))
    return 0


def read(path):
    return json.loads(path.read_text(encoding='utf-8'))


def inspect(root, request, seconds=0):
    deadline = time.monotonic() + seconds
    done = root / 'done.json'
    free = False
    while not done.exists():
        with lease(root / 'running.lock') as free:
            if free or time.monotonic() >= deadline:
                break
        time.sleep(min(0.1, max(0, deadline - time.monotonic())))
    now = time.time()
    progress = root / 'progress.log'
    data = dict(task=request['command'][0], pid=request['pid'], started=request['started'],
                elapsed_s=round(now - request['started'], 3), progress=str(progress))
    if progress.exists():
        with progress.open('rb') as log:
            log.seek(max(0, progress.stat().st_size - 1024))
            data['tail'] = log.read().decode('utf-8', 'replace').strip()[-500:]
        data['progress_age_s'] = round(max(0, now - progress.stat().st_mtime), 3)
    if done.exists():
        data.update(read(done), report=str(root / 'report.json'))
        # The first observed completion must not drift on subsequent polls.
        observed = root / 'observed'
        try:
            observed.touch(exist_ok=False)
        except FileExistsError:
            pass
        data['observed'] = observed.stat().st_mtime
        data['pickup_s'] = round(max(0, data['observed'] - data.get('ready', data['finished'])), 3)
        return 'finished', data.pop('command_exit'), data
    if free:
        return 'interrupted', EXIT_ERROR, data
    if data['task'] == 'record' and 'capturing ' in data.get('tail', ''):
        pending = re.search(r'pending: \.nova[/\\](capture-[\w-]+)[/\\]attempt.json', data['tail'])
        if pending:
            shots = root.parents[1] / pending[1] / 'images'
            data['captured_frames'] = sum(1 for p in shots.glob('contact-*.png') if p.stem[8:].isdigit())
    return 'running', 0, data


def launch(root, project, key, command):
    # stdout/stderr must not keep the caller's pipes open. The worker runs the
    # same CLI dispatch in its own process, not a shell command from a file.
    proc = subprocess.Popen([sys.executable, '-m', 'nova_tools.cmd_job', os.getcwd(), str(project), key, *command],
                            cwd=REPO / 'tools', stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
                            start_new_session=os.name != 'nt')
    deadline = time.monotonic() + 10
    while not (root / 'request.json').exists():
        code = proc.poll()
        if code is not None or time.monotonic() >= deadline:
            if (root / 'request.json').exists():
                break
            raise RuntimeError('another job owns this project' if code == 3 else 'worker did not publish request; query this ID before retrying')
        time.sleep(0.025)


def main(args):
    try:
        if len(args.rest) < 3:
            raise ValueError(USAGE)
        name, key, action, *rest = args.rest
        project = Path(name).resolve()
        root = directory(project, key)
        request = root / 'request.json'
        seconds = 0
        reused = request.exists()
        if action in COMMANDS:
            if not reused:
                launch(root, project, key, [action, *rest])
        elif action == 'wait' and len(rest) <= 1:
            seconds = float(rest[0]) if rest else 30
            if not math.isfinite(seconds) or not 0 <= seconds <= 3600:
                raise ValueError('wait seconds must be 0..3600')
        elif action != 'status' or rest:
            raise ValueError(USAGE)
        if not request.exists():
            raise ValueError('unknown job ID')
        saved = read(request)
        if action in COMMANDS and (saved['command'] != [action, *rest] or saved['cwd'] != os.getcwd()):
            raise ValueError('ID already bound to a different command or working directory; use a new ID')
        state, code, details = inspect(root, saved, seconds)
        return summary('job', state, code, id=key, reused=reused, **details,
                       status_args=['job', str(project), key, 'status'], wait_args=['job', str(project), key, 'wait'])
    except ValueError as exc:
        return summary('job', 'usage-error', EXIT_USAGE, message=str(exc))
    except (OSError, RuntimeError) as exc:
        return summary('job', 'error', EXIT_ERROR, message=str(exc))


if __name__ == '__main__':
    os.chdir(sys.argv[1])
    sys.exit(worker(Path(sys.argv[2]), sys.argv[3], sys.argv[4:]))
