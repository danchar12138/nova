"""One short entry and optional, local task hints. Never treat task text as a command."""
from contextvars import ContextVar
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess

from .common import REPO, LOCAL_TOOLS

context = ContextVar('native status', default=None)
TASK_NAMES = ('需求.md', '需求.txt', 'requirements.md', 'task.md', 'brief.md')


def native_summary(result):
    out = {k: result[k] for k in ('ok','complete','config','git_head','git_dirty','input_sha256','exe_sha256',
                                     'trust','errors','modules','targets','rebuild_blockers') if result.get(k) is not None}
    out.update({k: result[k] for k in ('executable', 'runtime', 'recovery', 'source_commit') if k in result})
    if result['ok']:
        out.pop('recovery', None)
    if not result['ok']:
        out['rebuild_args'] = result['rebuild_args']
        out['changed_inputs'] = result['changed_inputs'][:10]
        out['changed_count'] = len(result['changed_inputs'])
    return out


def native_status(config):
    from .provenance import inspect_build
    result = native_summary(inspect_build(REPO, config))
    if LOCAL_TOOLS:
        workspace = REPO.parent
        data = json.loads((workspace / 'workspace.json').read_bytes())
        result['source_commit'] = data['source_commit']
        from .project_inputs import file_digest
        try:
            files = json.loads((REPO / 'SDK.json').read_bytes())['files']
        except (OSError, ValueError, KeyError, TypeError):
            files = {}
        for field, path in [('rules_in_sync', workspace / 'AGENTS.md'), ('guide_in_sync', workspace / 'project/ENGINE-GUIDE.md')]:
            try:
                result[field] = file_digest(path) == files[path.name]
            except (OSError, KeyError, TypeError):
                result[field] = False
    return result


def tasks(root):
    return [p for parent in (root, root / 'project') for name in TASK_NAMES
            if (p := parent / name).is_file() and p.resolve() == p]


# Shared by human help, machine help and workspace creation. Keep recurring output small.
ORIENT = ('Start with nova api. Give it a goal in plain language for candidates, one or more symbols for exact contracts, or add --source for implementation and available runtime evidence. Use nova api --all for the full map. '
          'No match or a short result does not establish that Nova lacks a capability. Check gaps, dependencies and exclusions '
          'against nova api SYMBOL --source and the original project result.')


def entry_points():
    return dict(map_args=['api'], all_args=['api', '--all'], task_args=['api', '--task', 'FILE'], expand=ORIENT)


def introduction(root, *, initial=True):
    from .cmd_api import discover_task
    item = entry_points() if initial else {'map_args':['api']}
    if os.environ.get('NOVA_HINTS') == 'off':
        return item
    paths = tasks(root)
    if not paths:
        return item
    first = paths[0]
    item['task'] = {'file':first.relative_to(root).as_posix(), 'expand_args':['api','--task',str(first)]}
    if len(paths)>1:
        item['task'].update(candidates=[p.relative_to(root).as_posix() for p in paths],
                            selection='workspace before project, then ' + ' > '.join(TASK_NAMES))
    try:
        # Suppress repeated unsolicited details for this project and this revision for a short time only.
        import time
        state = root / 'project/.nova/last-discovery.json'
        if first.stat().st_size > 1024**2:
            raise ValueError('task exceeds 1 MiB')
        key = hashlib.sha256(str(first).encode() + first.read_bytes() + (root / 'nova/VERSION').read_bytes()).hexdigest()
        if not initial and state.is_file() and state.resolve()==state and time.time()-state.stat().st_mtime < 300:
            if state.read_text(encoding='ascii') == key:
                return item
        if initial:
            # Use the exported snapshot and its own dependencies, even on a fresh host checkout.
            import sys
            engine = root / 'nova'
            program = ("import sys,json;sys.path.insert(0,sys.argv[1]);"
                       "from nova_tools.cmd_api import discover_task;print(json.dumps(discover_task(sys.argv[2],preview=True)))")
            data = json.loads(subprocess.check_output([sys.executable, '-X', 'utf8', '-B', '-c', program,
                              str(engine / 'tools'), str(first)], cwd=engine, timeout=45, stderr=subprocess.PIPE))
        else:
            data = discover_task(first, preview=True)
        if data.get('truncated'):
            item['task']['preview_segments'] = 32
        hints = []
        for row in data['items']:
            if not row.get('implementation') or not row.get('verification') or not row.get('constraints'):
                continue
            if not row.get('goal') and row['status'] != 'exact' and row.get('via') != 'effect':
                continue
            hints.append(dict(line=row['line'], goal=row.get('goal',row['implementation'][0]['name']), status=row['status'], matched=row.get('matched',[]),
                              try_args=row['implementation'][0]['lookup_args'], verify_args=row['verification'][0]['lookup_args'],
                              constraint=row['constraints'][0]))
            if row.get('via') == 'effect':
                hints[-1].update(via='effect', effect=row['effect'], alignment=row['alignment'])
            if len(hints) == 3:
                break
        item.update(hints=hints, status=data['status'])
        if not initial or len(data['items']) > len(hints) or data.get('truncated'):
            item['scope'] = 'Preview only. Check the original task and api --all for gaps and exclusions.'
        if state.resolve()==state:
            state.parent.mkdir(exist_ok=True)
            state.write_text(key,encoding='ascii')
    except (OSError, ValueError, KeyError, IndexError, subprocess.SubprocessError) as exc:
        item['task']['unavailable'] = str(exc)[:240]
    return item


def gpu_limit(text):
    if 'NV-GPU-0007' not in text:
        return None
    found = re.search(r'([^:\n]+): parameter block is (\d+) bytes, limit (\d+) bytes', text)
    if not found:
        found = re.search(r"(b0 '[^']+') needs (\d+) bytes, limit (\d+) bytes", text)
    if not found:
        return None
    src = 'native/gpu/include/nova/gpu/gpu.h'
    path = REPO / src
    checks = [i for i,line in enumerate(path.read_text(encoding='utf8').splitlines(),1)
              if re.search(r'\bkMaxParamBytes\s*=', line)] if path.is_file() else []
    return dict(code='NV-GPU-0007', operation=found[1].removeprefix('NV-GPU-0007').strip(),
                actual_bytes=int(found[2]), limit_bytes=int(found[3]), source=src, candidate_lines=checks,
                lookup_args=['api','MaxGpuParamBytes','createBuffer','GpuBuffer'],
                action='Move large data into a buffer and pass its handle.')


def enrich(payload, args=()):
    links = payload.setdefault('next', {})
    links.setdefault('map', ['api'])
    if context.get():
        payload['native'] = context.get()
    if LOCAL_TOOLS and os.environ.get('NOVA_HINTS') != 'off':
        payload['start'] = introduction(REPO.parent, initial=False)
    if args and os.environ.get('NOVA_HINTS') != 'off':
        callback = payload.get('lastCallbackFailure') or {}
        failure = gpu_limit(str(callback.get('code')) + ' ' + str(callback.get('message')))
        if failure:
            failure['location'] = callback.get('location')
            payload['guidance'] = failure
        elif any(a.startswith('autoshot=') for a in args) and not any(a.startswith('shots=') for a in args):
            links['sequence'] = ['record','probe','-h','--json']
