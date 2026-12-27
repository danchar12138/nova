"""One-shot project jobs. The worker owns both the command and its OS file locks."""
from contextlib import contextmanager, redirect_stderr, redirect_stdout
from functools import partial
import argparse
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import traceback

from .common import EXIT_ERROR, EXIT_USAGE, LOCAL_TOOLS, REPO, summary
from .engine_run import last_json
from .contracts import BACKGROUND as COMMANDS, Parser, children, help_args


RESULT_FIELDS = dict(result=['running', 'finished', 'interrupted'], terminal='no further polling required',
                     outcome='command result on completion', exit='command exit on completion', report='full command result JSON',
                     wait_args='repeat to wait again', status_args='poll without waiting',
                     control='running run only: pending, published, disabled or unavailable',
                     ctl_args='query time on the matching engine pipe', quit_args='request a normal exit when writable')
WAIT_DEFAULT, WAIT_MAX = 30, 3600
USAGE = 'nova job PROJECT ID <' + '|'.join(COMMANDS) + '> [ARGS...] | status | wait [SECONDS]'


def list_parser():
    p = Parser(prog='nova job list', description='Find recent local background jobs and identifiers without polling or marking them observed. '
               'Use status_args to confirm an unfinished job.')
    paired = LOCAL_TOOLS and not (Path.cwd() / 'nova.json').is_file()
    p.add_argument('project', nargs='?', default=str(REPO.parent / 'project') if paired else '.')
    p.add_argument('--limit', type=int, default=10, help='number of recent jobs, 1..100')
    return p


def help_topic(words, parser):
    if words[:1] == ['list']:
        return list_parser(), dict(outputs=dict(total='local job count', jobs='recent jobs with status_args and wait_args')), {}, []
    actions = children(parser)
    if not words:
        return parser, {}, {k: help_args('job', k) for k in ['list', *actions]}, []
    key = words[2] if len(words) >= 3 else words[0]
    if key not in actions:
        raise ValueError(f'unknown job action {key}')
    return actions[key], {}, ({key: help_args(key)} if key in COMMANDS else {}), []


def command_parser():
    p = Parser(prog='nova job', description='Use nova job list [PROJECT] to recover IDs. Wait returns running on timeout. Repeat wait_args or status_args. '
               'On completion inspect outcome, exit and report. Reuse an ID only for the original command and directory.')
    p.add_argument('project')
    p.add_argument('id')
    actions = p.add_subparsers(dest='action', required=True)
    actions.add_parser('status')
    wait = actions.add_parser('wait', description=p.description)
    wait.add_argument('seconds', nargs='?', default=WAIT_DEFAULT, type=float, help=f'0..{WAIT_MAX}, default {WAIT_DEFAULT}')
    for name in COMMANDS:
        actions.add_parser(name).add_argument('args', nargs=argparse.REMAINDER)
    return p


def storage(project):
    root = project / '.nova' / 'jobs'
    if not (project / 'nova.json').is_file() or root.resolve() != root:
        raise ValueError('expected a Nova project with unlinked local job storage')
    return root


def directory(project, key):
    if not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,63}', key):
        raise ValueError('use a lowercase job ID: a-z, 0-9, - or _ (1..64 characters)')
    root = storage(project) / ('job-' + key)
    if root.resolve() != root:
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


def run_started(root, project, pid, config, options):
    folder = Path(options['run-dir']).resolve() if 'run-dir' in options else project / '.nova'
    enabled = config != 'shipping' and options.get('ctl') not in ('0', 'false', 'off')
    publish(root / 'engine.json', dict(pid=pid, config=config, ctl_file=str(folder / 'ctl.json') if enabled else None))


def run_control(root):
    # ctl.json can belong to an earlier or concurrent foreground run. Never route
    # commands via a mutable project pointer after identifying this child.
    info = root / 'engine.json'
    try:
        engine = read(info)
        pid = engine['pid']
        if type(pid) is not int or pid <= 0 or not isinstance(engine['config'], str) or 'ctl_file' not in engine:
            return dict(control='unavailable')
    except FileNotFoundError:
        return dict(control='pending')
    except (OSError, ValueError, KeyError, TypeError):
        return dict(control='unavailable')
    data = dict(engine_pid=pid, config=engine['config'])
    if not engine['ctl_file']:
        return dict(control='disabled', **data)
    pipe = rf'\\.\pipe\nova-{pid}'
    try:
        published = read(Path(engine['ctl_file']))
    except FileNotFoundError:
        return dict(control='pending', **data)
    except (OSError, ValueError, TypeError):
        return dict(control='unavailable', **data)
    if not isinstance(published, dict) or published.get('pid') != pid or published.get('pipe') != pipe:
        return dict(control='pending', **data)
    args = ['ctl', '--pipe', pipe]
    if engine['config'] != 'profile':
        data['quit_args'] = [*args, 'quit']
    return dict(control='published', ctl_args=[*args, 'time.get'], **data)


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
                    elif command[0] == 'run':
                        code = cli.main(['run', str(project), *command[1:]], run_started=partial(run_started, root, project))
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
        report = read(root / 'report.json')
        if not isinstance(report, dict) or report.get('exit') != data['command_exit'] or report.get('result') != data['outcome']:
            raise RuntimeError(f'inconsistent job report: {root / "report.json"}')
        promoted = {'message', 'error'}
        if data['task'] == 'record':
            from .cmd_record import RESULT_FIELDS as recording
            promoted.update(recording.keys() - {'audio'})
        for key in sorted(promoted):
            if report.get(key) is not None:
                data[key] = report[key]
        if isinstance(report.get('diagnostics'), list) and report['diagnostics']:
            data['first_diagnostic'] = report['diagnostics'][0]
        if report.get('next'):
            data['next'] = report['next']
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
    if data['task'] == 'run':
        data.update(run_control(root))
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


def actions_for(project, key):
    return dict(status_args=['job', str(project), key, 'status'], wait_args=['job', str(project), key, 'wait'])


def recent(args):
    project = Path(args.project).resolve()
    if not 1 <= args.limit <= 100:
        raise ValueError('limit must be 1..100')
    jobs = []
    for root in storage(project).glob('job-*'):
        key = root.name[4:]
        request = root / 'request.json'
        if root.resolve() != root or request.resolve() != request or not request.is_file():
            continue
        jobs.append((request.stat().st_mtime_ns, key))
    rows = []
    for _, key in sorted(jobs, reverse=True)[:args.limit]:
        try:
            root = directory(project, key)
            saved = read(root / 'request.json')
            row = dict(id=key, task=saved['command'][0], started=saved['started'], state='unconfirmed', **actions_for(project, key))
            done = root / 'done.json'
            if done.resolve() == done and done.is_file():
                result = read(done)
                row.update(state='finished', outcome=result['outcome'], exit=result['command_exit'])
        except (OSError, ValueError, KeyError, TypeError, IndexError) as exc:
            row = dict(id=key, state='unreadable', message=str(exc))
        rows.append(row)
    return summary('job', 'ok', 0, jobs=rows, total=len(jobs))


def main(args):
    try:
        if list(args.rest[:1]) == ['list'] and (len(args.rest) < 3 or args.rest[2] not in (*COMMANDS, 'wait', 'status')):
            return recent(list_parser().parse_args(args.rest[1:]))
        launching = len(args.rest) >= 3 and args.rest[2] in COMMANDS
        parsed = command_parser().parse_args(args.rest[:3] if launching else args.rest)
        name, key, action = parsed.project, parsed.id, parsed.action
        rest = list(args.rest[3:]) if launching else []
        project = Path(name).resolve()
        root = directory(project, key)
        request = root / 'request.json'
        seconds = 0
        reused = request.exists()
        if action in ('record', 'run'):
            from .cli import normalize, project_index
            rest = normalize(action, [str(project), *rest])
            index = project_index(action, rest)
            rest.pop(index)
            if action == 'run' and any('=' not in arg for arg in rest[index:]):
                raise ValueError('run takes one project and key=value options')
        if action in COMMANDS:
            if not reused:
                launch(root, project, key, [action, *rest])
        elif action == 'wait':
            seconds = parsed.seconds
            if not math.isfinite(seconds) or not 0 <= seconds <= WAIT_MAX:
                raise ValueError(f'wait seconds must be 0..{WAIT_MAX}')
        elif action != 'status' or rest:
            raise ValueError(USAGE)
        if not request.exists():
            raise ValueError('unknown job ID')
        saved = read(request)
        if action in COMMANDS and (saved['command'] != [action, *rest] or saved['cwd'] != os.getcwd()):
            raise ValueError('ID already bound to a different command or working directory; use a new ID')
        state, code, details = inspect(root, saved, seconds)
        return summary('job', state, code, id=key, reused=reused, terminal=state != 'running', **details,
                       **actions_for(project, key))
    except ValueError as exc:
        return summary('job', 'usage-error', EXIT_USAGE, message=str(exc))
    except (OSError, RuntimeError) as exc:
        return summary('job', 'error', EXIT_ERROR, message=str(exc))


if __name__ == '__main__':
    os.chdir(sys.argv[1])
    sys.exit(worker(Path(sys.argv[2]), sys.argv[3], sys.argv[4:]))
