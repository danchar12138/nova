"""On-demand source evidence. Project and runtime have independent, disposable indexes."""
from contextlib import closing
import hashlib
import os
import stat
from pathlib import Path
import re
import sqlite3

from .common import REPO, LOCAL_TOOLS
from .ctl_client import CtlClient, CtlError


SKIP = {'node_modules', 'third_party', 'build', 'saves', '__pycache__', 'dist'}
SOURCE = {'.ts', '.tsx', '.js', '.cjs', '.mjs', '.py', '.slang', '.hlsl', '.cpp', '.c', '.cc', '.hlsli', '.h', '.hpp', '.def', '.inl'}


def linked(path):
    return path.is_symlink() or bool(getattr(path.lstat(), 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def files(root, project, skipped):
    def on_error(exc):
        skipped.append(str(exc))

    def local(path):
        try:
            return not linked(path)
        except OSError as exc:
            on_error(exc)
            return False

    for folder in (['.'] if project else ['lib', 'engine', 'tools', 'types', 'tests', 'third_party']):
        start = root / folder
        if not start.is_dir() or not local(start):
            continue
        for base, dirs, names in os.walk(start, onerror=on_error):
            parent = Path(base)
            if project and parent != root and ('nova.json' in names or 'local-tools.json' in names):
                dirs.clear()
                continue
            if parent == root / 'third_party':
                dirs[:] = [d for d in dirs if d not in ('vendor', '_downloads')]
            dirs[:] = [d for d in dirs if d.lower() not in SKIP and not d.startswith('.')
                       and local(parent / d)]
            for name in names:
                path = parent / name
                if path.suffix.lower() not in SOURCE and name not in ('nova.json','CMakeLists.txt'):
                    continue
                try:
                    if linked(path) or not path.is_file():
                        continue
                    if path.stat().st_size > 4 * 1024 * 1024:
                        skipped.append(str(path))
                        continue
                    data = path.read_bytes()
                    yield path.relative_to(root).as_posix(), hashlib.sha256(data).digest(), data
                except OSError as exc:
                    on_error(exc)


def sync(db, root, project, stats):
    db.execute('CREATE TABLE IF NOT EXISTS inputs(path TEXT PRIMARY KEY, digest BLOB)')
    db.execute("CREATE VIRTUAL TABLE IF NOT EXISTS code USING fts5(body, tokenize='trigram', detail=none)")
    old = {path: (i, digest) for i, path, digest in db.execute('SELECT rowid,path,digest FROM inputs')}
    skipped = []
    for path, digest, data in files(root, project, skipped):
        i, previous = old.pop(path, (None, None))
        if previous != digest:
            if i is not None:
                db.execute('DELETE FROM code WHERE rowid=?', (i,))
                db.execute('DELETE FROM inputs WHERE rowid=?', (i,))
            try:
                text = data.decode('utf-8-sig')
            except UnicodeError:
                skipped.append(path)
                continue
            row = db.execute('INSERT INTO inputs VALUES (?,?)', (path, digest)).lastrowid
            db.execute('INSERT INTO code(rowid,body) VALUES (?,?)', (row, text))
            stats['updated'] += 1
        stats['files'] += 1
    for i, _ in old.values():
        db.execute('DELETE FROM code WHERE rowid=?', (i,))
        db.execute('DELETE FROM inputs WHERE rowid=?', (i,))
    stats.update(removed=len(old), skipped=len(skipped))
    if skipped:
        stats['examples'] = skipped[:3]


def sources(root, project, words):
    cache = root / ('.nova/cache' if project else 'build/cache') / 'source-grams-v1.db'
    stats = dict(root=str(root), files=0, updated=0)
    try:
        cache.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(cache, timeout=1)) as db, db:
            sync(db, root, project, stats)
            # A single trigram per term gives a superset even inside identifiers and CJK compounds.
            # Verify each candidate against the complete original string below.
            where, params = '', ()
            if all(len(w) >= 3 and '\0' not in w for w in words):
                where = ' WHERE code MATCH ?'
                params = (' OR '.join('"' + w[:3].replace('"', '""') + '"' for w in words),)
            rows = db.execute('SELECT path,body FROM inputs JOIN code ON inputs.rowid=code.rowid' + where, params).fetchall()
    except (sqlite3.Error, OSError) as exc:
        skipped = []
        rows = []
        for path, _, data in files(root, project, skipped):
            try:
                rows.append((path, data.decode('utf-8-sig')))
            except UnicodeError:
                skipped.append(path)
        stats.update(files=len(rows), updated=0, skipped=len(skipped), fallback='scan', reason=str(exc))
    return stats, rows


def terms(query, result):
    # The actual phrase takes precedence. Label expansions so a property name or a vector
    # neighbor never masquerades as an exact reference or a type-checked call site.
    words = {query.lower(): 'literal'}
    rows = result['matches'][:3] or result.get('semantic', {}).get('suggestions', [])[:2]
    if rows and rows[0]['name'] == query:
        rows = rows[:1]
        for name in rows[0].get('related_types', []):
            words.setdefault(name.lower(), 'related type ' + name)
    for row in rows:
        name = row['name']
        for part in (name, name.split('.')[-1]):
            if len(part) >= 3 and part not in ('constructor', 'get', 'set'):
                words.setdefault(part.lower(), ('declaration ' if result['matches'] else 'semantic ') + name)
    return words


def snippets(rows, words, project, groups):
    pattern = re.compile('|'.join(re.escape(w) for w in sorted(words, key=len, reverse=True)), re.I)
    for path, text in rows:
        lower = text.lower()
        if not any(w in lower for w in words):
            continue
        kind = ('project' if project else 'test' if path.startswith('tests/') or '/test_' in path
                else 'dependency' if path.startswith('third_party/') else 'shader' if path.endswith(('.slang', '.hlsl')) else 'engine')
        for number, line in enumerate(text.splitlines(), 1):
            hit = pattern.search(line)
            if not hit:
                continue
            word = hit[0].lower()
            if word not in words:
                continue
            left, right = line[:hit.start()], line[hit.end():]
            boundary = not re.search(r'[a-zA-Z0-9]', left[-1:]) and not re.match(r'[a-zA-Z0-9]', right)
            score = (100 if words[word] == 'literal' else 0) + 10 * boundary
            score += 6 * (left.endswith('.') or right.startswith(('(', '.', ':'))) + 3 * (word in path.lower())
            if path.endswith(('.slang', '.hlsl')):
                # A typed function header outranks callers even in a same-named file.
                # Text evidence only: control flow and return statements are not types.
                if re.match(r'\s*\(', right) and re.fullmatch(
                        r'\s*(?:(?:public|static|inline|export|extern)\s+)*(?!(?:return|if|else|while|for|switch)\b)'
                        r'[A-Za-z_]\w*(?:::\w+)*(?:<[^;{}()]+>)?\s+', left):
                    score += 32
                if Path(path).stem.lower().startswith(word):
                    score += 18
            if kind == 'engine' and re.search(r'\b(class|function|get|set|interface)\s+$', left):
                score += 20
            if kind == 'test' and not boundary:
                score -= 15
            score -= 8 * line.lstrip().startswith(('*', '//', '# '))
            start = max(0, hit.start() - 72)
            item = dict(path=path, line=number, column=hit.start()+1, via=words[word],
                        text=line[start:start+220].strip(), truncated=start > 0 or len(line) > start+220)
            groups.setdefault(kind, []).append((-score, path, number, item))


def presentation(perf, paths, query):
    """Join only on the recorded path, never the requested shader or a matching basename in a different root."""
    data = dict(method='perf.get', scope='Command counts cover this packet before blit. Writer frames may be earlier. '
                'Blit mips estimated from scale. Direct shader reads trace mip 0, layer 0. Disk contents may differ. No proof of shader branches, '
                'pixel coverage or sync with graphics.get.', expand=['ctl', 'perf.get', 'sources=true'], targets={})
    present = perf.get('display', {}).get('present', {})
    filename = query.replace('\\', '/')
    by_file = filename.lower().endswith(('.slang', '.hlsl'))
    for target in ('sdr', 'hdr'):
        blit = present.get(target)
        if not blit:
            continue
        if 'programs' not in blit:
            return dict(data, status='unavailable', reason='runtime did not report recorded programs')
        writers = {}
        for index, step in enumerate(blit['trace']):
            if 'program' in step:
                writer = dict(step=index, op=step['op'], texture=step['texture'])
                for key in ('write_frame', 'command_index', 'pixel_arg', 'mip', 'depth_test_input', 'blend_inputs'):
                    if key in step:
                        writer[key] = step[key]
                writers.setdefault(step['program'], []).append(writer)
        matches, missing = [], 0
        for number, program in enumerate(blit['programs']):
            files = program['sources']
            if not files:
                missing += 1
                continue
            found = []
            for i, path in enumerate(files):
                if by_file:
                    relative = path.removeprefix('lib/shaders/') if path.startswith('lib/shaders/') else path.removeprefix('shaders/')
                    if filename not in (path, path.split('/')[-1], relative):
                        continue
                    via = 'filename'
                elif path in paths:
                    via = paths[path]
                else:
                    continue
                found.append(dict(path=path, role='import' if i else 'entry', via=via))
            if found:
                matches.append(dict(program=number, pipeline=program['pipeline'], version=program['version'],
                                    commands=program['commands'], shader=files[0], entry=program['entry'],
                                    writers=writers.get(number, []), files=found[:3], omitted_files=max(0, len(found)-3)))
        matches.sort(key=lambda row: (not row['writers'], row['files'][0]['role'] != 'entry', -row['commands']))
        data['targets'][target] = dict(frame=blit['last_frame'], source=blit['source_id'],
                                       trace_truncated=blit['trace_truncated'], unknown_sources=missing,
                                       matches=matches[:3], omitted_matches=max(0, len(matches)-3))
    data['status'] = ('matched' if any(t['matches'] for t in data['targets'].values()) else
                      'no-path-match' if data['targets'] else 'no-blit')
    return data


def live_graphics(project, words, groups, query):
    data = dict(method='graphics.get', status='unavailable')
    paths = {}
    for kind in ('shader', 'project'):
        for _, path, _, item in sorted(groups.get(kind, [])):
            if path.startswith('lib/shaders/' if kind == 'shader' else 'shaders/'):
                paths.setdefault(path, item['via'])
    try:
        with CtlClient.connect_project(project, timeout=2, wait=0.25) as client:
            data['pipe'] = client.pipe
            if paths or query.lower().endswith(('.slang', '.hlsl')):
                try:
                    data['presentation'] = presentation(client.call('perf.get', {'sources': True}), paths, query)
                except (OSError, ValueError, CtlError) as exc:
                    data['presentation'] = dict(method='perf.get', status='unavailable', reason=str(exc))
            graphics = client.call('graphics.get')
    except (OSError, ValueError, CtlError) as exc:
        return dict(data, reason=str(exc))
    if not isinstance(graphics, dict):
        return dict(data, reason='no presented renderer')
    fields = {k: v for k, v in graphics.items() if k.lower() in words or any(
        len(w) >= 3 and k.lower().startswith(w) for w in words)}
    return dict(data, status='observed' if fields else 'no-related-field', frame=graphics.get('frame'), fields=fields)


def source_project(directory, live):
    project = Path(directory).resolve() if directory else Path.cwd()
    if not directory and not (project / 'nova.json').is_file():
        project = REPO.parent / 'project' if LOCAL_TOOLS else None
    if project and not (project / 'nova.json').is_file():
        if directory:
            raise ValueError(f'no nova.json in {project}')
        project = None
    if live and not project:
        raise ValueError('--live requires a project with nova.json, pass --project DIR')
    return project


def evidence(query, result, project, live):
    words = terms(query, result)
    groups, indexes = {}, {}
    candidates = {}
    for key, root in [('engine', REPO), ('project', project)]:
        if root:
            indexes[key], rows = sources(root, key == 'project', words)
            candidates[key] = rows
    if not result['matches'] and len(words) > 1 and any(query.lower() in text.lower() for rows in candidates.values() for _, text in rows):
        words = {query.lower(): 'literal'}
    for key, rows in candidates.items():
        snippets(rows, words, key == 'project', groups)
    found = {}
    for kind, hits in groups.items():
        ordered = sorted(hits)
        first = {}
        for hit in ordered:
            first.setdefault(hit[1], hit)
        chosen = list(first.values())[:2]
        chosen.extend(h for h in ordered[:3] if h not in chosen)
        found[kind] = dict(lines=len(hits), snippets=[h[-1] for h in chosen[:3]])
    report = dict(scope='Groups are text matches. References use TypeScript declarations. Neither implies execution. Paths relative to index roots.',
                  indexes=indexes, groups=found,
                  coverage=dict(binary_boundary='third_party/components.json', engine_tests=(REPO / 'tests').is_dir(), native_source=(REPO / 'engine/app/src/run.cpp').is_file(),
                                project=bool(project)))
    if 'references' in result:
        report['references'] = result.pop('references')
    if live:
        report['live'] = live_graphics(project, words, groups, query)
    return report
