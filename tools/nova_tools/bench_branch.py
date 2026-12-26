"""Rebuild the same simulation prefix in fresh processes, then measure the intervention and baseline repeat."""
from pathlib import Path
import json
import shutil
import subprocess
import tempfile

from . import record_audio
from .assessment import technical_assessment
from .cmd_trial import digest, runtime_identity, runtime_snapshot
from .common import EXIT_CHECK_FAILED, EXIT_ERROR, EXIT_USAGE, log, summary
from .contracts import UsageError
from .engine_run import default_seed, flip_compare, flip_path, run_engine
from .project_inputs import file_digest, inventory


SCOPE = ('Fresh processes from frame 1, copied project including saves, excluding .nova and .git. '
         'Exact SDR PNG, registered state + frame + controlled RNG hashes, and stereo float blocks when mixed. '
         'Cost window starts at the intervention and includes capture. VRAM is sampled at exit. No live device, external dependency or GPU snapshot restore.')


def write(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, allow_nan=False) + '\n', encoding='utf8', newline='\n')


def inputs(project, destination=None):
    return inventory(project, destination=destination, excluded_roots=('.git', '.nova'))


def signals(folder, result, frames):
    capture = result['display']['output']['capture']
    if capture['frames'] != frames or capture['first_shifted_request'] is not None:
        raise ValueError('missing or shifted frame readback')
    states = (folder / 'states.log').read_text(encoding='utf8').splitlines()
    if len(states) != frames:
        raise ValueError('incomplete state log')
    rows = []
    for i, line in enumerate(states, 1):
        number, _, state = line.partition(' ')
        if number != str(i) or not state or state == '-':
            raise ValueError(f'state hash unavailable at frame {i}')
        rows.append(dict(state=state, png=file_digest(folder / f'frame-{i:04d}.png')))
    if record_audio.mixer_active(result['audio_usage'], folder, frames):
        record_audio.measure(folder, folder, frames, [], result['replay']['results'])
        with (folder / 'mix.f32').open('rb') as mix:
            for row in rows:
                row['mix'] = digest(mix.read(record_audio.BLOCK.size))
    write(folder / 'signals.json', rows)
    return rows


def costs(result, start, frames):
    timings = result['timings']
    game = timings['simulation_order_packet_ms']
    gpu = dict(timings['gpu_by_packet_ms'])
    if (len(game) != frames or len({packet for packet, _ in game}) != frames
            or len(gpu) != len(timings['gpu_by_packet_ms'])):
        raise ValueError('expected unique packet timings in simulation order')
    window = game[start - 1:]
    stats = dict(first=start, frames=len(window), vram_mb=result['perf']['vram_mb'])
    for name, values in [('game', [ms for _, ms in window]), ('gpu', [gpu[p] for p, _ in window if p in gpu])]:
        values.sort()
        stats[name + '_samples'] = len(values)
        for pct in (50, 95):
            stats[f'{name}_ms_p{pct}'] = round(values[pct * (len(values) - 1) // 100], 4) if values else None
    return stats


def run_copy(source, folder, frames, args, start, change):
    folder.mkdir()
    log(f'bench branch: {folder.name} frames 1..{frames}')
    with tempfile.TemporaryDirectory(prefix='nova-branch-') as temp:
        project = Path(temp) / 'project'
        shutil.copytree(source, project)
        flags = ['headless=1', 'hot=0', 'ctl=0', 'speed=max', 'mix=1', f'frames={frames}',
                 f'shots=1:{frames}:1:frame', f'shots-dir={folder}', 'state-log=' + str(folder / 'states.log'),
                 *default_seed(args), *args]
        if change:
            flags.append('set-at=' + change)
        rc, result, err = run_engine(project, flags, capture_log=folder / 'engine.log')
    write(folder / 'run.json', result)
    if not result or (rc and not (rc == 2 and result.get('result') == 'replay-failed')):
        raise ValueError((result or {}).get('message') or err[-350:] or f'engine exit {rc}')
    replay = result['replay']
    if (not result['deterministic'] or result['sim_frames'] != frames or result['frames'] != frames
            or result['script']['faulted'] or result['gpu_command_errors'] or not replay['complete']
            or replay['events_planned'] != replay['events_frame_ack'] or replay['checks_planned'] != replay['checks']):
        raise ValueError('incomplete or faulted deterministic replay')
    if change and not result.get('set_at'):
        raise ValueError('runtime did not confirm set-at')
    stats = costs(result, start, frames)
    info = dict(seed=result['input']['startup_seed'], adapter=result['adapter'], events=replay['events_frame_ack'],
                checks=replay['checks'], failed=replay['failed'], cost=stats, set_at=result.get('set_at'),
                presented_sdr=result['display']['output']['capture']['sdr_blit_frames'])
    return info, signals(folder, result, frames)


def differences(original, other, start):
    # No mixer is distinct from a silent initialized mixer. For a late first
    # initialization a missing prefix has the same signal as zero-filled frames.
    zero = digest(bytes(record_audio.BLOCK.size))
    keys = ('state', 'png', 'mix') if 'mix' in original[0] or 'mix' in other[0] else ('state', 'png')
    changes = {}
    for key in keys:
        frames = [i for i, (a, b) in enumerate(zip(original, other, strict=True), 1) if a.get(key, zero) != b.get(key, zero)]
        changes[key] = dict(first=frames[0] if frames else None, count=len(frames), before=sum(i < start for i in frames))
    return changes


def compare(project, args, root, report):
    change = args.pop('branch')
    frame = int(change.partition(':')[0])
    frames = int(args.pop('frames'))
    replay = args.pop('input', None)
    flags = [f'{k}={v}' for k, v in args.items()]
    if replay:
        snapshot = root / 'input.json'
        shutil.copyfile(project / replay, snapshot)
        report['input_sha256'] = file_digest(snapshot)
        flags.append(f'input={snapshot}')
    runtime = runtime_identity(runtime_snapshot())
    report['runtime_sha256'] = runtime
    errors, evidence = {}, {}
    with tempfile.TemporaryDirectory(prefix='nova-prefix-') as temp:
        source = Path(temp) / 'source'
        snapshot = inputs(project, source)
        write(root / 'inputs.json', snapshot)
        if inputs(project) != snapshot:
            raise ValueError('project changed while freezing inputs')
        for name in ('baseline', 'changed', 'repeat'):
            if replay and file_digest(root / 'input.json') != report['input_sha256']:
                raise ValueError('frozen replay changed during comparison')
            if runtime != runtime_identity(runtime_snapshot()):
                raise ValueError('binary or library changed during comparison')
            try:
                info, rows = run_copy(source, root / name, frames, flags, frame, change if name == 'changed' else None)
                info['mixer'] = 'mix' in rows[0]
                report['runs'][name] = info
                evidence[name] = rows
            except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
                errors[name] = str(exc)
                if name == 'baseline':
                    break
    report['original_unchanged'] = inputs(project) == snapshot and (not replay or
        file_digest(project / replay) == file_digest(root / 'input.json') == report['input_sha256'])
    report['runtime_unchanged'] = runtime_identity(runtime_snapshot()) == runtime
    if errors:
        report['errors'] = errors
        report['next'] = {'parameters': ['ctl', 'param.list'], 'help': ['bench', '-h', '--json']}
    runs = report['runs']
    if 'repeat' in evidence:
        delta = report['repeat_delta'] = differences(evidence['baseline'], evidence['repeat'], frame)
        report['repeat_exact'] = (not any(d['count'] for d in delta.values()) and
                                  all(runs['baseline'][k] == runs['repeat'][k] for k in runs['baseline'] if k != 'cost'))
    if 'changed' in evidence:
        delta = report['change_delta'] = differences(evidence['baseline'], evidence['changed'], frame)
        report['prefix_exact'] = not any(d['before'] for d in delta.values()) if frame > 1 else None
        if first := delta['png']['first']:
            if flip_path().is_file():
                file = f'frame-{first:04d}.png'
                report['first_png_flip'] = flip_compare(root / 'baseline' / file, root / 'changed' / file, root / 'difference.png')
    if errors:
        return 'incomplete', EXIT_ERROR
    if not report['original_unchanged'] or not report['runtime_unchanged'] or any(
            runs['baseline'][k] != runs['changed'][k] for k in ('adapter', 'seed', 'events', 'checks')):
        return 'inputs-changed', EXIT_CHECK_FAILED
    if not report['repeat_exact'] or report['prefix_exact'] is False:
        return 'diverged', EXIT_CHECK_FAILED
    if any(r['failed'] for r in runs.values()):
        return 'replay-failed', EXIT_CHECK_FAILED
    intervention = runs['changed']['set_at']
    if intervention['frame'] != frame or intervention['key'] != change.partition(':')[2].partition('=')[0]:
        return 'intervention-mismatch', EXIT_CHECK_FAILED
    if intervention['requested'] != intervention['readback']:
        return 'readback-mismatch', EXIT_CHECK_FAILED
    if any(r['cost']['gpu_samples'] != r['cost']['frames'] for r in runs.values()):
        return 'timings-incomplete', EXIT_CHECK_FAILED
    return 'ok', 0


def branch(project, rest):
    try:
        args = dict(a.split('=', 1) for a in rest)
        unsupported = set(args) & {'speed', 'fps', 'windowed', 'runs', 'sim', 'record-input', 'run-dir', 'state-log',
                                   'shots', 'shots-dir', 'mix', 'autoshot', 'deterministic', 'inject', 'crash-test', 'inspect'}
        if unsupported:
            raise UsageError('branch owns replay and capture settings, remove ' + ', '.join(sorted(unsupported)))
        when, _, setting = args['branch'].partition(':')
        if (not when.isascii() or not when.isdecimal() or not 1 <= int(when) <= int(args.get('frames', 0))
                or '=' not in setting or setting.startswith('=')):
            raise UsageError('branch=FRAME:PARAM=VALUE needs frames=N, 1 <= FRAME <= N. Use ctl param.list for keys.')
        if 'entry' in args:
            entry = (project / args['entry']).resolve()
            if not entry.is_relative_to(project) or not entry.is_file():
                raise UsageError('branch needs a local project entry')
            args['entry'] = entry.relative_to(project).as_posix()
        base = project / '.nova' / 'bench'
        if not (project / 'nova.json').is_file() or base.resolve() != base:
            raise UsageError('expected a project with a local .nova/bench directory')
        base.mkdir(parents=True, exist_ok=True)
        root = Path(tempfile.mkdtemp(prefix='branch-', dir=base))
    except (OSError, ValueError) as exc:
        return summary('bench', 'usage-error', EXIT_USAGE, message=str(exc))
    report = dict(scope=SCOPE, dir=str(root), args=rest, runs={})
    try:
        status, code = compare(project, args, root, report)
        write(root / 'comparison.json', dict(result=status, assessment=technical_assessment(), **report))
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        return summary('bench', 'error', EXIT_ERROR, message=str(exc), **report)
    return summary('bench', status, code, **report)
