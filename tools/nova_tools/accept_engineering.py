"""Engineering checks on a committed checkout. Never restore image data or score a game."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import json
import os
import re
import subprocess
import sys
import time

from .cmd_build import build
from .cmd_lint import lint
from .cmd_test import LIB_TESTS, run_ts_tests
from .common import EXIT_CHECK_FAILED, REPO, log, progress, run, summary
from .version import source_version
from .assessment import technical_assessment


def snapshot():
    rc, status = run(['git', 'status', '--porcelain', '--untracked-files=all'], cwd=REPO)
    if rc or status.strip():
        raise ValueError('requires a clean committed tree: ' + status.strip()[:800])
    rc, head = run(['git', 'rev-parse', '--verify', 'HEAD'], cwd=REPO)
    if rc:
        raise ValueError(head.strip())
    return head.strip()


def dev():
    code, details = build('dev')
    if code or details.get('warnings') != 0:
        return False, details
    rc, out = run([str(REPO / 'build/native/dev/bin/nova.exe'), 'version'], cwd=REPO, timeout=30)
    if rc:
        return False, {'error': out[-800:]}
    details['runtime'] = json.loads(out.strip().splitlines()[-1])
    runtime = details['runtime']
    return runtime.get('version') == source_version() and runtime.get('config') == 'dev', details


def contracts(base):
    cpp = {}
    findings, skipped = lint(report=cpp, base=base, full_tidy=True)
    return not findings and not skipped and cpp.get('translationUnits', 0) > 0, {
        'cpp': cpp, 'findings': findings, 'skipped': skipped}


def counted(command, pattern):
    code, out = run(command, cwd=REPO, timeout=600)
    return count_result(code, out, pattern)


def count_result(code, out, pattern):
    match = re.search(pattern, out)
    count = int(match[1]) if match else 0
    ok = not code and count > 0
    details = {'count': count, 'exit': code}
    if not ok:
        details['error'] = out.strip()[-2200:]
    return ok, details


def tool_patterns():
    # Split the expensive API, frame-output and recording suites without listing test modules.
    serial = ('test_*.py',)
    if (os.cpu_count() or 1) < 6:
        return serial
    root = REPO / 'tools/nova_tools'
    patterns = ('test_[a-e]*.py', 'test_[f-q]*.py', 'test_[!a-q]*.py')
    groups = [list(root.glob(pattern)) for pattern in patterns]
    # Keep package discovery intact and include unusual names like test_.py exactly once.
    if not all(groups) or any(p.is_dir() and (p / '__init__.py').is_file() for p in root.iterdir()):
        return serial
    files = sorted(p for group in groups for p in group)
    return patterns if files == sorted(root.glob(serial[0])) else serial


def tool_group(pattern, path):
    started = time.perf_counter()
    command = [sys.executable, '-u', '-m', 'unittest', 'discover', '-v', '-s', 'tools/nova_tools',
               '-t', 'tools', '-p', pattern]

    def latest():
        text = path.read_text(encoding='utf-8', errors='replace')
        starts = re.findall(r'^test_\w+ \(([^)]+)\)', text, re.M)
        return f'{len(starts)} started, last: {starts[-1]}' if starts else 'waiting for first test'

    with path.open('wb') as sink, progress(f'engineering: tools {pattern}', latest):
        try:
            code = subprocess.run(command, cwd=REPO, timeout=600, stdout=sink, stderr=subprocess.STDOUT).returncode
        except (OSError, subprocess.TimeoutExpired) as exc:
            return False, {'count': 0, 'exit': 1, 'error': str(exc), 'log': str(path)}
    out = path.read_text(encoding='utf-8', errors='replace')
    ok, details = count_result(code, out, r'Ran (\d+) tests? in .*\s+OK\s*$')
    return ok, dict(details, log=str(path), elapsedSeconds=round(time.perf_counter() - started, 3))


def tool_tests():
    # Only subprocesses import tests and install their patches. Each owns its log until exit.
    path = REPO / 'build/accept/tools.log'
    path.parent.mkdir(parents=True, exist_ok=True)
    patterns = tool_patterns()
    if len(patterns) == 1:
        return tool_group(patterns[0], path)
    with ThreadPoolExecutor(max_workers=len(patterns)) as pool:
        jobs = {pattern: pool.submit(tool_group, pattern, path.with_name(f'tools-{i}.log'))
                for i, pattern in enumerate(patterns)}
    groups = {}
    with path.open('wb') as combined:
        for pattern, job in jobs.items():
            ok, details = job.result()
            groups[pattern] = dict(details, status='passed' if ok else 'failed')
            combined.write(f'\n=== {pattern} ===\n'.encode())
            combined.write(Path(details['log']).read_bytes())
    failed = [key for key, group in groups.items() if group['status'] != 'passed']
    report = dict(groups=groups, log=str(path), count=sum(g['count'] for g in groups.values()),
                  exit=next((g['exit'] for g in groups.values() if g.get('exit')), 0))
    if failed:
        report['error'] = 'failed tool tests: ' + ', '.join(failed)
    return not failed, report


def ts(project, text_filter=''):
    data = run_ts_tests(REPO / project, text_filter=text_filter)
    if 'error' in data:
        return False, data
    ok = data.get('passed', 0) > 0 and data.get('failed') == 0 and data.get('skipped') == 0
    if ok:
        data.pop('tests', None)
    return ok, data


def main():
    begin = time.perf_counter()
    path = REPO / 'build/accept/engineering.json'
    checks = {}
    head = None
    base = None
    steps = [
        ('dev', dev),
        ('lint', lambda: contracts(base)),
        ('api', lambda: counted([sys.executable, 'tools/nova_tools/api_coverage.py'], r'(\d+) exports;')),
        ('cpp', lambda: counted([str(REPO / 'build/native/dev/bin/nova_tests.exe')],
                                r'\[doctest\] test cases:\s+(\d+)\s+\|\s+\1 passed \| 0 failed \| 0 skipped')),
        ('library', lambda: ts(LIB_TESTS)),
        ('gpuContracts', lambda: ts('tests/projects/gpu-render', 'gpu-contract >')),
        ('independentRendering', lambda: ts('tests/projects/render', 'standalone stages >')),
        ('fixedGraphics', lambda: ts('tests/projects/render', 'exact graphics')),
        ('uiOutput', lambda: ts('tests/projects/render', 'UI >')),
        ('materials', lambda: ts('tests/projects/render', 'material support >')),
        ('textureMips', lambda: ts('tests/projects/render', 'texture mip energy')),
        ('localEdits', lambda: ts('tests/projects/render', 'local edits >')),
        ('deformation', lambda: ts('tests/projects/render', 'project deformation')),
        ('authoredAlbedo', lambda: ts('tests/projects/render', 'repeated authored albedo')),
        ('fx', lambda: ts('tests/projects/fx')),
        ('procedural', lambda: ts('tests/projects/procgen')),
        ('tools', tool_tests),
    ]
    for name, _ in steps:
        checks[name] = {'status': 'not-run'}
    try:
        head = snapshot()
        base = head + '^' if run(['git', 'rev-parse', '--verify', head + '^'], cwd=REPO)[0] == 0 else head
        previous = path.with_name('last-pass.txt')
        if previous.is_file():
            commit = previous.read_text(encoding='utf-8').strip()
            if (re.fullmatch('[0-9a-f]{40,64}', commit) and commit != head
                    and run(['git', 'merge-base', '--is-ancestor', commit, head], cwd=REPO)[0] == 0):
                base = commit

        def measure(name, action):
            log(f'engineering: {name}')
            started = time.perf_counter()
            try:
                ok, details = action()
            except (OSError, ValueError, RuntimeError, KeyError, IndexError) as exc:
                ok, details = False, {'error': str(exc)}
            elapsed = round(time.perf_counter() - started, 3)
            status = 'passed' if ok else 'failed'
            log(f'engineering: {name} {status} in {elapsed:.3f}s')
            return {'status': status, **details, 'elapsedSeconds': elapsed}

        # Only independent temporary projects overlap. Keep all in-tree TS runs serialized:
        # multiple filters share the same project's control pipe, caches and logs.
        actions = dict(steps)
        checks['dev'] = measure('dev', actions.pop('dev'))
        if checks['dev']['status'] == 'passed':
            with ThreadPoolExecutor(max_workers=2) as pool:
                tools = pool.submit(measure, 'tools', actions.pop('tools'))
                # Lint only reads tracked sources. No shared project cache or runtime.
                lint_job = pool.submit(measure, 'lint', actions.pop('lint'))
                for name, action in actions.items():
                    checks[name] = measure(name, action)
                checks['lint'] = lint_job.result()
                checks['tools'] = tools.result()
        if snapshot() != head:
            raise ValueError('HEAD changed during acceptance')
        checks['snapshot'] = {'status': 'passed'}
    except (OSError, ValueError) as exc:
        checks['snapshot'] = {'status': 'failed', 'error': str(exc)}
    passed = all(check['status'] == 'passed' for check in checks.values())
    report = dict(phase='engineering', head=head, passed=passed, checks=checks, scope='in-place Dev',
                  elapsedSeconds=round(time.perf_counter() - begin, 3), assessment=technical_assessment(),
                  notEvaluated=['creative quality', 'photo realism', 'continuous video review', 'speaker audio audition',
                                'manual keyboard/mouse play', 'blind review', 'independent external review', 'FPS', 'historical P/V suites'])
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8', newline='\n')
    if passed:
        previous.write_text(head + '\n', encoding='utf-8', newline='\n')
    return summary('accept', 'ok' if passed else 'failed', 0 if passed else EXIT_CHECK_FAILED,
                   report=str(path), **report)
