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
         'PNG deltas sample the first mismatch per window, not its cause. Cost window starts at the intervention and includes capture. VRAM is sampled at exit. No live device, external dependency or GPU snapshot restore.')


def write(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, allow_nan=False) + '\n', encoding='utf8', newline='\n')


def inputs(project, destination=None):
    return inventory(project, destination=destination, excluded_roots=('.git', '.nova'))


def signals(folder, result, frames, first_png):
    capture = result['display']['output']['capture']
    if capture['frames'] != frames - first_png + 1 or capture['first_shifted_request'] is not None:
        raise ValueError('missing or shifted frame readback')
    states = (folder / 'states.log').read_text(encoding='utf8').splitlines()
    if len(states) != frames:
        raise ValueError('incomplete state log')
    rows = []
    for i, line in enumerate(states, 1):
        number, _, state = line.partition(' ')
        if number != str(i) or not state or state == '-':
            raise ValueError(f'state hash unavailable at frame {i}')
        rows.append(dict(state=state))
        if i >= first_png:
            rows[-1]['png'] = file_digest(folder / f'frame-{i:04d}.png')
    if record_audio.mixer_active(result['audio_usage'], folder, frames):
        record_audio.measure(folder, folder, frames, [], result['replay']['results'], range(first_png, frames + 1))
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


def run_copy(source, folder, frames, args, start, change, first_png):
    folder.mkdir()
    log(f'bench branch: {folder.name} frames 1..{frames}')
    with tempfile.TemporaryDirectory(prefix='nova-branch-') as temp:
        project = Path(temp) / 'project'
        shutil.copytree(source, project)
        flags = ['headless=1', 'hot=0', 'ctl=0', 'speed=max', 'mix=1', f'frames={frames}',
                 f'shots={first_png}:{frames}:1:frame', f'shots-dir={folder}', 'state-log=' + str(folder / 'states.log'),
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
    return info, signals(folder, result, frames, first_png)


def differences(original, other, start):
    # No mixer is distinct from a silent initialized mixer. For a late first
    # initialization a missing prefix has the same signal as zero-filled frames.
    zero = digest(bytes(record_audio.BLOCK.size))
    keys = ('state', 'png', 'mix') if 'mix' in original[0] or 'mix' in other[0] else ('state', 'png')
    changes = {}
    for key in keys:
        frames = [i for i, (a, b) in enumerate(zip(original, other, strict=True), 1) if a.get(key, zero) != b.get(key, zero)]
        before = sum(i < start for i in frames)
        changes[key] = dict(first=frames[0] if frames else None, count=len(frames), before=before,
                            first_at_or_after=frames[before] if before < len(frames) else None)
    return changes


def png_evidence(root, name, delta, item):
    first = delta['png']['first']
    if not first:
        return
    if not flip_path().is_file():
        item['png_error'] = 'nova_flip unavailable'
        return
    # Keep the original first-difference fields. Only decode a second pair if the
    # first mismatch predates the intervention and another follows it.
    repeat = name == 'repeat'
    label = 'repeat' if repeat else 'first'
    stem = 'difference' if name == 'changed' else f'difference-{name}'
    samples = [(label, first, stem)]
    after = delta['png']['first_at_or_after']
    if not repeat and after and after != first:
        samples.append(('at_or_after', after, stem + '-after'))
    for phase, number, filename in samples:
        file = f'frame-{number:04d}.png'
        output = root / (filename + '.png')
        result = flip_compare(root / 'baseline' / file, root / name / file, output)
        item[phase + '_png_flip'] = dict(result, frame=number, reference=f'baseline/{file}', test=f'{name}/{file}')
        if output.is_file():
            item[('' if phase == 'first' else phase + '_') + 'difference_image'] = output.name


def interventions(change):
    head, _, raw = change.partition('=')
    if not raw.lstrip().startswith('['):
        return {'changed': change}
    try:
        values = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise UsageError('branch expects a JSON array such as [2,4,8]. Quote a literal string starting with [.') from exc
    if not values or any(type(value) not in (int, float, bool, str) for value in values):
        raise UsageError('branch values need a nonempty JSON array of numbers, booleans or strings')
    return {f'changed-{i}': head + '=' + json.dumps(value, allow_nan=False)
            for i, value in enumerate(values, 1)}


def exactness(item, key, observed, first_png):
    # A measured difference disproves equality even with an incomplete prefix.
    item[key + '_observed_exact'] = observed
    item[key + '_exact'] = None if observed and first_png > 1 else observed


def compare(project, args, root, report, changes):
    frame_text, _, assignment = args.pop('branch').partition(':')
    frame, key = int(frame_text), assignment.partition('=')[0]
    multiple = 'changed' not in changes
    if multiple:
        report['scope'] += ' All candidates share the same opening and closing baseline.'
        report['variants'] = {name: {'requested': json.loads(arg.partition('=')[2])} for name, arg in changes.items()}
    frames = int(args.pop('frames'))
    first_png = max(1, frame - 1) if args.pop('prefix', 'full') == 'signals' else 1
    report['observed'] = dict(state_from=1, mix_if_active_from=1, png_from=first_png, through=frames)
    if first_png > 1:
        report['scope'] += (f' PNG checks only cover frames {first_png}..{frames}. Earlier pixels unknown. '
                            'Full-sequence exactness is null unless a measured mismatch disproves it.')

    replay = args.pop('input', None)
    flags = [f'{k}={v}' for k, v in args.items()]
    if replay:
        snapshot = root / 'input.json'
        shutil.copyfile(project / replay, snapshot)
        report['input_sha256'] = file_digest(snapshot)
        flags.append(f'input={snapshot}')
    runtime = runtime_identity(runtime_snapshot())
    report['runtime_sha256'] = runtime
    errors, baseline = {}, None
    runs = report['runs']
    with tempfile.TemporaryDirectory(prefix='nova-prefix-') as temp:
        source = Path(temp) / 'source'
        snapshot = inputs(project, source)
        write(root / 'inputs.json', snapshot)
        if inputs(project) != snapshot:
            raise ValueError('project changed while freezing inputs')
        for name in ('baseline', *changes, 'repeat'):
            if replay and file_digest(root / 'input.json') != report['input_sha256']:
                raise ValueError('frozen replay changed during comparison')
            if runtime != runtime_identity(runtime_snapshot()):
                raise ValueError('binary or library changed during comparison')
            try:
                info, rows = run_copy(source, root / name, frames, flags, frame, changes.get(name), first_png)
                info['mixer'] = 'mix' in rows[0]
                runs[name] = info
                if name == 'baseline':
                    baseline = rows
                    continue
                delta = differences(baseline, rows, frame)
                if first_png > 1:
                    delta['png']['unobserved_before'] = first_png - 1
                if name == 'repeat':
                    report['repeat_delta'] = delta
                    png_evidence(root, name, delta, report)
                    same = (not any(d['count'] for d in delta.values()) and
                            all(runs['baseline'][k] == info[k] for k in info if k != 'cost'))
                    exactness(report, 'repeat', same, first_png)
                    continue
                item = report['variants'][name] if multiple else report
                item['change_delta'] = delta
                same = not any(d['before'] for d in delta.values()) if frame > 1 else None
                exactness(item, 'prefix', same, first_png)
                png_evidence(root, name, delta, item)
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
        return 'incomplete', EXIT_ERROR
    if multiple:
        same = all(row['prefix_observed_exact'] for row in report['variants'].values()) if frame > 1 else None
        exactness(report, 'prefix', same, first_png)
    if not report['original_unchanged'] or not report['runtime_unchanged'] or any(
            runs['baseline'][k] != runs[name][k] for name in changes for k in ('adapter', 'seed', 'events', 'checks')):
        return 'inputs-changed', EXIT_CHECK_FAILED
    if report['repeat_exact'] is False or report['prefix_exact'] is False:
        return 'diverged', EXIT_CHECK_FAILED
    if any(r['failed'] for r in runs.values()):
        return 'replay-failed', EXIT_CHECK_FAILED
    for name in changes:
        intervention = runs[name]['set_at']
        if (intervention['frame'] != frame or intervention['key'] != key or
                (multiple and intervention['requested'] != report['variants'][name]['requested'])):
            report['failed_run'] = name
            return 'intervention-mismatch', EXIT_CHECK_FAILED
        if intervention['requested'] != intervention['readback']:
            report['failed_run'] = name
            return 'readback-mismatch', EXIT_CHECK_FAILED
    if any(r['cost']['gpu_samples'] != r['cost']['frames'] for r in runs.values()):
        return 'timings-incomplete', EXIT_CHECK_FAILED
    return 'ok', 0


def branch(project, rest):
    try:
        args = dict(a.split('=', 1) for a in rest)
        if len(args) != len(rest):
            raise UsageError('use one branch option with a JSON array for multiple values, and each other option once')
        unsupported = set(args) & {'speed', 'fps', 'windowed', 'runs', 'sim', 'record-input', 'run-dir', 'state-log',
                                   'shots', 'shots-dir', 'share-shots', 'mix', 'autoshot', 'deterministic', 'inject', 'crash-test', 'inspect'}
        if unsupported:
            raise UsageError('branch owns replay and capture settings, remove ' + ', '.join(sorted(unsupported)))
        when, _, setting = args['branch'].partition(':')
        if (not when.isascii() or not when.isdecimal() or not 1 <= int(when) <= int(args.get('frames', 0))
                or '=' not in setting or setting.startswith('=')):
            raise UsageError('branch=FRAME:PARAM=VALUE needs frames=N, 1 <= FRAME <= N. Use ctl param.list for keys.')
        if args.get('prefix', 'full') not in ('full', 'signals'):
            raise UsageError('prefix expects full or signals')
        changes = interventions(args['branch'])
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
        status, code = compare(project, args, root, report, changes)
        write(root / 'comparison.json', dict(result=status, assessment=technical_assessment(), **report))
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        return summary('bench', 'error', EXIT_ERROR, message=str(exc), **report)
    return summary('bench', status, code, **report)
