"""Engineering checks on a committed checkout. Never restore image data or score a game."""
import json
import re
import sys
import time

from .cmd_build import build
from .cmd_lint import lint
from .cmd_test import LIB_TESTS, run_ts_tests
from .common import EXIT_CHECK_FAILED, REPO, log, run, summary
from .version import source_version
from .assessment import technical_assessment


def snapshot():
    rc, status = run(['git', 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'], cwd=REPO)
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
    rc, out = run([str(REPO / 'build/dev/bin/nova.exe'), 'version'], cwd=REPO, timeout=30)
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
    match = re.search(pattern, out)
    count = int(match[1]) if match else 0
    ok = not code and count > 0
    details = {'count': count, 'exit': code}
    if not ok:
        details['error'] = out.strip()[-2200:]
    return ok, details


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
        ('cpp', lambda: counted([str(REPO / 'build/dev/bin/nova_tests.exe')],
                                r'\[doctest\] test cases:\s+(\d+)\s+\|\s+\1 passed \| 0 failed \| 0 skipped')),
        ('library', lambda: ts(LIB_TESTS)),
        ('fixedGraphics', lambda: ts('tests/projects/render', 'exact graphics')),
        ('uiOutput', lambda: ts('tests/projects/render', 'UI >')),
        ('materials', lambda: ts('tests/projects/render', 'material support >')),
        ('textureMips', lambda: ts('tests/projects/render', 'texture mip energy')),
        ('deformation', lambda: ts('tests/projects/render', 'project deformation')),
        ('authoredAlbedo', lambda: ts('tests/projects/render', 'repeated authored albedo')),
        ('fx', lambda: ts('tests/projects/fx')),
        ('procedural', lambda: ts('tests/projects/procgen')),
        ('tools', lambda: counted([sys.executable, '-m', 'unittest', 'discover', '-s', 'tools/nova_tools',
                                   '-t', 'tools', '-p', 'test_*.py'], r'Ran (\d+) tests? in .*\s+OK\s*$')),
    ]
    for name, _ in steps:
        checks[name] = {'status': 'not-run'}
    try:
        head = snapshot()
        base = head + '^'
        previous = path.with_name('last-pass.txt')
        if previous.is_file():
            commit = previous.read_text(encoding='utf-8').strip()
            if (re.fullmatch('[0-9a-f]{40,64}', commit) and commit != head
                    and run(['git', 'merge-base', '--is-ancestor', commit, head], cwd=REPO)[0] == 0):
                base = commit
        for name, action in steps:
            log(f'engineering: {name}')
            started = time.perf_counter()
            try:
                ok, details = action()
            except (OSError, ValueError, RuntimeError, KeyError, IndexError) as exc:
                ok, details = False, {'error': str(exc)}
            elapsed = round(time.perf_counter() - started, 3)
            status = 'passed' if ok else 'failed'
            checks[name] = {'status': status, **details, 'elapsedSeconds': elapsed}
            log(f'engineering: {name} {status} in {elapsed:.3f}s')
            if not ok and name == 'dev':
                break  # do not exercise stale binaries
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
