"""Incremental formatting and compile-database checks for Nova-owned C++."""
import json
import os
import re
import shutil
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from .common import REPO, msvc_env, progress, run, tool_version

SOURCES = {'.cc', '.cpp', '.cxx'}
HEADERS = {'.h', '.hpp', '.hh', '.inl', '.hxx'}
ROOTS = ('native', 'tests/unit', 'tools')


def locate(name):
    override = os.environ.get('NOVA_' + name.upper().replace('-', '_'))
    if override:
        return shutil.which(override)
    return shutil.which(name, path=str(REPO / 'build/dependencies/clang/bin'))


def owned(name):
    path = Path(name)
    return (name.startswith(tuple(r + '/' for r in ROOTS)) and path.suffix.lower() in SOURCES | HEADERS
            and not {'generated', 'third_party', 'build', '.nova'}.intersection(path.parts))


def git(root, *args):
    rc, out = run(['git', *args], cwd=root)
    if rc:
        raise ValueError(out.strip() or 'git failed')
    return out


def pure_staged_renames(root):
    """Return new paths whose staged content is an exact 100% rename.

    Directory migrations can move a large native tree while changing only
    path literals. A path-limited diff sees those files as additions when the
    old path is outside the C++ lint roots. High-similarity renames stay in
    build scope, while substantive rewrites remain subject to lint.
    """
    raw = git(root, 'diff', '--cached', '--name-status', '-z', '-M90%', '--')
    parts = raw.split('\0')
    result = set()
    index = 0
    while index < len(parts):
        status = parts[index]
        index += 1
        if not status:
            continue
        if status.startswith('R') and index + 1 < len(parts):
            old, new = parts[index], parts[index + 1]
            index += 2
            if old and new:
                result.add(new)
        elif status.startswith('C') and index + 1 < len(parts):
            index += 2
        else:
            index += 1
    return result


def changes(root, base='HEAD', all_files=False, staged=False):
    """None means the whole file. Use NUL-delimited paths and never parse quoted patch filenames."""
    other = set(git(root, 'ls-files', '-zo', '--exclude-standard', '--', *ROOTS).split('\0')) if not staged else set()
    rev = git(root, 'rev-parse', '--verify', '--end-of-options', base + '^{commit}').strip()
    diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--diff-filter=AM']
    if staged:
        diff.append('--cached')
    if all_files:
        names = git(root, 'ls-files', '-z', '--', *ROOTS)
    else:
        names = git(root, *diff, '--name-only', '-z', rev, '--', *ROOTS)
    result = {}
    pure_renames = pure_staged_renames(root) if staged else set()
    for name in sorted(set(names.split('\0')) | other):
        if not owned(name):
            continue
        path = root / name
        if not path.resolve().is_relative_to(root.resolve()) or path.is_symlink():
            raise ValueError(f'unsafe C++ path: {name}')
        if staged and git(root, 'diff', '--name-only', '--', name):
            raise ValueError(f'{name}: partially staged; separate unstaged edits before formatting')
        if not path.is_file():
            if all_files:
                continue
            raise ValueError(f'missing C++ file: {name}')
        if name in pure_renames:
            result[name] = []
            continue
        if all_files or name in other:
            result[name] = None
            continue
        patch = git(root, *diff, '-U0', rev, '--', name)
        spans = [(int(n), int(count or 1)) for n, count in re.findall(r'^@@ .*? \+(\d+)(?:,(\d+))? @@', patch, re.M)]
        # A pure deletion still requires re-analysis, but no surviving line needs formatting.
        result[name] = [(n, n + count - 1) for n, count in spans if count]
    return result


def header_consumers(root, db, outputs, headers, report):
    """Use the last Dev build's transitive includes. Never narrow on an incomplete record."""
    def fallback(reason):
        report['headerScope'] = 'all: ' + reason
        return set(outputs)

    ninja = shutil.which('ninja')
    if not ninja or not (db / '.ninja_deps').is_file() or not all(outputs.values()):
        return fallback('no Ninja object dependencies')
    try:
        targets = {Path(os.path.relpath(path, db)).as_posix(): name for name, path in outputs.items()}
        if len(targets) != len(outputs):
            return fallback('ambiguous object paths')
        rc, text = run([ninja, '-t', 'deps', *targets], cwd=db, timeout=15)
        if rc or '\ufffd' in text:
            return fallback('cannot read Ninja dependencies')
        stamps, found, selected, seen = {}, set(), set(), set()
        wanted = {os.path.normcase(os.path.normpath(root / h)) for h in headers}
        for record in re.split(r'\n\s*\n', text.strip()):
            line, *deps = record.splitlines()
            match = re.fullmatch(r'(.+): #deps (\d+), deps mtime \d+ \(VALID\)', line)
            if not match or match[1] not in targets or len(deps) != int(match[2]) or not deps:
                return fallback('missing or stale include list')
            unit = targets[match[1]]
            if unit in seen:
                return fallback('duplicate dependency record')
            seen.add(unit)
            stamp = outputs[unit].stat().st_mtime_ns
            if (root / unit).stat().st_mtime_ns > stamp:
                selected.add(unit)
            for dep in deps:
                path = os.path.normcase(os.path.normpath(db / dep.strip()))
                if path in wanted:
                    selected.add(unit)
                    found.add(path)
                if path not in stamps:
                    stamps[path] = os.stat(path).st_mtime_ns
                # Recheck consumers of newer inputs too: their include graph may have changed.
                if stamps[path] > stamp:
                    selected.add(unit)
        if seen != outputs.keys() or found != wanted:
            return fallback('untracked header or compilation unit')
    except (OSError, ValueError):
        return fallback('unavailable build inputs')
    report['headerScope'] = 'Dev Ninja dependencies plus units with newer inputs'
    return selected


def analyze(root, exe, files, full, report):
    db = root / 'build/native/dev'
    if not (db / 'compile_commands.json').is_file():
        raise ValueError('missing compile_commands.json; run nova build --config dev')
    units = {}
    for entry in json.loads((db / 'compile_commands.json').read_text(encoding='utf-8')):
        path = (Path(entry['directory']) / entry['file']).resolve()
        if path.is_relative_to(root):
            name = path.relative_to(root).as_posix()
            if owned(name) and path.suffix.lower() in SOURCES and path.is_file():
                output = entry.get('output')
                units[name] = (Path(entry['directory']) / output) if output and name not in units else None
    sources = {name for name in files if Path(name).suffix.lower() in SOURCES}
    if sources - units.keys() or not units:
        raise ValueError('missing Dev compile commands; check CMake and rebuild: ' + ', '.join(sorted(sources - units.keys())))
    headers = files.keys() - sources
    report['availableUnits'] = len(units)
    if headers and not full:
        sources.update(header_consumers(root, db, units, headers, report))
    selected = sorted(units if full else sources)
    env = msvc_env()
    if not env:
        raise ValueError('MSVC environment required by clang-tidy')
    # Dev uses /MP and /WX. Adapt only this Clang invocation, never change cl.exe flags.
    cmd = [exe, '-p', str(db), '--quiet', '--config-file=.clang-tidy',
           '--extra-arg=-Wno-unused-command-line-argument', '--extra-arg=-Wno-error=missing-field-initializers',
           '--extra-arg=-Wno-error=unused-function']

    def check(batch):
        rc, out = run([*cmd, *batch], cwd=root, env=env, timeout=900)
        if rc or 'Skipping ' in out:
            diagnostics = [s for s in out.splitlines() if not re.match(r'^\[\d+/\d+\]', s)]
            return ('clang-tidy', '\n'.join(diagnostics)[:5000] or f'exit {rc}: {batch}')

    report['translationUnits'] = len(selected)
    count = min(4, len(selected))
    with ThreadPoolExecutor(max_workers=count) as pool, progress(f'clang-tidy: {len(selected)} units, {count} batches'):
        return [error for error in pool.map(check, [selected[i::count] for i in range(count)]) if error]


def check_cpp(root, report, *, base='HEAD', fix=False, all_files=False, full_tidy=False, staged=False):
    findings = []
    try:
        files = changes(root, base, all_files, staged)
        if staged and not all_files:
            files = {name: spans for name, spans in files.items() if spans != []}
        report.update(base=base, changedFiles=len(files), formattedFiles=0, translationUnits=0)
        if staged and not files and not full_tidy:
            return []
        for config in ('.clang-format', '.clang-tidy'):
            if not (root / config).is_file():
                raise ValueError(f'missing required {config}')
        fmt, tidy = locate('clang-format'), locate('clang-tidy')
        for tool, exe in [('clang-format', fmt), ('clang-tidy', tidy)]:
            report[tool] = tool_version(exe) if exe else None
            if not report[tool]:
                findings.append((tool, 'required for lint; run nova fetch or configure NOVA_CLANG_FORMAT / NOVA_CLANG_TIDY'))
        if findings:
            return findings
        rc, out = run([tidy, '--verify-config', '--config-file=.clang-tidy'], cwd=root)
        if rc:
            return [('clang-tidy', out.strip())]
        for name, spans in files.items():
            if spans == []:
                continue
            args = [f'--lines={a}:{b}' for a, b in spans or []]
            before = (root / name).read_bytes() if fix else None
            rc, out = run([fmt, '--Werror', '-i' if fix else '--dry-run', *args, name], cwd=root)
            if rc:
                findings.append(('clang-format', out.strip()[:1200]))
            if fix and before != (root / name).read_bytes():
                report['formattedFiles'] += 1
                if staged:
                    findings.append(('clang-format', f'{name}: formatted; review and stage again'))
        if files or full_tidy:
            findings.extend(analyze(root, tidy, files, full_tidy, report))
    except (OSError, ValueError, KeyError) as exc:
        findings.append(('clang', str(exc)))
    return findings
