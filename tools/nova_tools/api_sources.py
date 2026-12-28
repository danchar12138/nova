"""On-demand source evidence. Project and runtime have independent, disposable indexes."""
from contextlib import closing
import hashlib
import json
import subprocess
import os
import stat
from pathlib import Path
import re
import sqlite3

from .layout import SOURCE_ROOTS
from .common import REPO, LOCAL_TOOLS
from .ctl_client import CtlClient, CtlError


SKIP = {'node_modules', 'third_party', 'build', 'saves', '__pycache__', 'dist'}
SOURCE = {'.ts', '.tsx', '.js', '.cjs', '.mjs', '.py', '.slang', '.hlsl', '.cpp', '.c', '.cc', '.hlsli', '.h', '.hpp', '.def', '.inl', '.cxx', '.hh', '.hxx', '.ipp', '.inc', '.tpp', '.cmake', '.ixx', '.glsl', '.wgsl'}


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

    for folder in (['.'] if project else SOURCE_ROOTS):
        start = root / folder
        if not start.is_dir() or not local(start):
            continue
        for base, dirs, names in os.walk(start, onerror=on_error):
            parent = Path(base)
            if project and parent != root and ('nova.json' in names or 'local-tools.json' in names):
                dirs.clear()
                continue
            if parent == root / 'third_party':
                dirs[:] = [d for d in dirs if d not in ('vendor', 'build')]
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


def blocks(path, text):
    # Include identifiers and comments from each region, de-duplicating repeated boilerplate.
    lines = text.splitlines()
    stem = Path(path).stem
    for start in range(0, len(lines), 32):
        region = lines[start:start+32]
        tokens = re.findall(r'[a-zA-Z]{3,}|[\u3400-\u9fff]+', '\n'.join(region))
        if not tokens:
            continue
        yield start + 1, stem + ' ' + ' '.join(dict.fromkeys(tokens))


def sync(db, root, project, stats):
    db.execute('CREATE TABLE IF NOT EXISTS inputs(path TEXT PRIMARY KEY, digest BLOB)')
    db.execute("CREATE VIRTUAL TABLE IF NOT EXISTS code USING fts5(body, tokenize='trigram', detail=none)")
    db.execute('CREATE TABLE IF NOT EXISTS blocks(file INTEGER, line INTEGER, text TEXT)')
    db.execute('CREATE INDEX IF NOT EXISTS by_file ON blocks(file)')
    old = {path: (i, digest) for i, path, digest in db.execute('SELECT rowid,path,digest FROM inputs')}
    skipped = []
    for path, digest, data in files(root, project, skipped):
        i, previous = old.pop(path, (None, None))
        if previous != digest:
            if i is not None:
                db.execute('DELETE FROM blocks WHERE file=?', (i,))
                db.execute('DELETE FROM code WHERE rowid=?', (i,))
                db.execute('DELETE FROM inputs WHERE rowid=?', (i,))
            try:
                text = data.decode('utf-8-sig')
            except UnicodeError:
                skipped.append(path)
                continue
            row = db.execute('INSERT INTO inputs VALUES (?,?)', (path, digest)).lastrowid
            db.execute('INSERT INTO code(rowid,body) VALUES (?,?)', (row, text))
            db.executemany('INSERT INTO blocks VALUES (?,?,?)', ((row, line, body) for line, body in blocks(path, text)))
            stats['updated'] += 1
        stats['files'] += 1
    for i, _ in old.values():
        db.execute('DELETE FROM blocks WHERE file=?', (i,))
        db.execute('DELETE FROM code WHERE rowid=?', (i,))
        db.execute('DELETE FROM inputs WHERE rowid=?', (i,))
    stats.update(removed=len(old), skipped=len(skipped))
    if skipped:
        stats['examples'] = skipped[:3]


def sources(root, project, words, regions=None):
    cache = root / ('.nova/cache' if project else 'build/cache') / 'source-grams-v2.db'
    stats = dict(root=str(root), files=0, updated=0)
    try:
        cache.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(cache, timeout=1)) as db, db:
            sync(db, root, project, stats)
            if regions is not None:
                regions.extend(db.execute('SELECT path,line,text FROM inputs JOIN blocks ON inputs.rowid=blocks.file ORDER BY file,line'))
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
        if regions is not None:
            regions[:] = [(path, line, body) for path, text in rows for line, body in blocks(path, text)]
        stats.update(files=len(rows), updated=0, skipped=len(skipped), fallback='scan', reason=str(exc))
    return stats, rows


def terms(query, result):
    # The actual phrase takes precedence. Label expansions so a property name or a vector
    # neighbor never masquerades as an exact reference or a type-checked call site.
    words = {query.lower(): 'literal'}
    rows = result['matches'][:3] or result.get('semantic', {}).get('suggestions', [])[:2]
    if result.get('effects'):
        rows = [*rows[:1], *result['effects'][:2]]
    if rows and rows[0]['name'] == query:
        rows = rows[:1]
        for name in rows[0].get('related_types', []):
            words.setdefault(name.lower(), 'related type ' + name)
    for row in rows:
        name = row['name']
        owner = name.partition('.')[0]
        for part in (name, name.split('.')[-1], owner if owner[:1].isupper() else ''):
            if len(part) >= 3 and part not in ('constructor', 'get', 'set'):
                words.setdefault(part.lower(), ('declaration ' if row in result['matches'] else 'semantic ') + name)
    return words


def category(path, project):
    return ('project' if project else 'test' if path.startswith('tests/') or '/test_' in path
            else 'dependency' if path.startswith('third_party/') else 'shader' if path.endswith(('.slang', '.hlsl', '.hlsli', '.wgsl', '.glsl')) else 'engine')


def snippets(rows, words, project, groups):
    pattern = re.compile('|'.join(re.escape(w) for w in sorted(words, key=len, reverse=True)), re.I)
    for path, text in rows:
        lower = text.lower()
        if not any(w in lower for w in words):
            continue
        kind = category(path, project)
        for number, line in enumerate(text.splitlines(), 1):
            hit = pattern.search(line)
            if not hit:
                continue
            word = hit[0].lower()
            if word not in words:
                continue
            left, right = line[:hit.start()], line[hit.end():]
            boundary = not re.search(r'[a-zA-Z0-9]', left[-1:]) and not re.match(r'[a-zA-Z0-9]', right)
            if words[word] != 'literal':
                owner = words[word].split()[-1].partition('.')[0].lower()
                if word != owner and '.' not in word and owner not in lower and kind not in ('project','shader'):
                    continue
                if not boundary and kind != 'shader' and word not in Path(path).stem.lower():
                    continue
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
            if boundary and re.match(r'\s*\(', right) and re.search(r'(?:[\w:<>*&]+\s+|::)$', left) and not re.search(r'\b(return|if|else|switch)\s+$', left):
                score += 24 if '{' in right else 12
            if kind in ('engine', 'project', 'dependency') and re.search(r'\b(class|function|get|set|interface|def|struct|const|let|enum)\s+$', left):
                score += 20
            if kind == 'shader' and word in Path(path).stem.lower():
                score += 16
            if kind == 'test' and not boundary:
                score -= 15
            score -= 20 * ('/generated/' in path)
            score -= 12 * line.lstrip().startswith(('*', '//', '# '))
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
                    relative = path.removeprefix('engine:shaders/') if path.startswith('engine:shaders/') else path.removeprefix('shaders/')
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


def graph_observations(graphs, words):
    """Compact graph.get evidence without conflating registration with measured execution."""
    if not isinstance(graphs, list):
        return dict(status='unavailable', scope='graph.get did not return a graph list')
    all_passes = []
    for graph_index, graph in enumerate(graphs):
        if not isinstance(graph, dict) or not isinstance(graph.get('passes'), list):
            continue
        for index, row in enumerate(graph['passes']):
            if not isinstance(row, dict):
                continue
            text = ' '.join(str(row.get(k, '')) for k in ('name', 'kind', 'pipeline')).lower()
            score = sum(1 for word in words if len(word) >= 2 and word.lower() in text)
            if not words or score:
                item = {key: row[key] for key in ('name', 'kind', 'pipeline', 'timing_key', 'timing_status',
                                                    'timing_invocations', 'gpu_ms') if key in row}
                item['graph'] = graph_index
                item['timing_id'] = graph.get('timing_id')
                item['timing_frame'] = graph.get('timing_frame')
                item['order'] = index
                item['matched_terms'] = [word for word in words if len(word) >= 2 and word.lower() in text]
                all_passes.append((score, graph_index, index, item))
    if not all_passes:
        return dict(status='no-name-match', graphs=len(graphs), passes=sum(
            len(g.get('passes', [])) for g in graphs if isinstance(g, dict) and isinstance(g.get('passes'), list)),
            scope='Pass names are labels. A missing name match does not prove the operation did not run.')
    all_passes.sort(key=lambda row: (-row[0], row[1], row[2]))
    chosen = [row[3] for row in all_passes[:12]]
    measured = sum(row.get('timing_status') == 'measured' for row in chosen)
    return dict(status='matched', graphs=len(graphs), matched_passes=len(all_passes), passes=chosen,
                omitted=max(0, len(all_passes) - len(chosen)), measured_passes=measured,
                scope='Presence means the graph declared the pass. timing_status=measured is GPU timestamp evidence. Neither proves pixels changed or reached the display.')


def live_graphics(project, words, groups, query, declared=()):
    data = dict(method='graphics.get + graph.get', status='unavailable')
    paths = {}
    for kind in ('shader', 'project'):
        for _, path, _, item in sorted(groups.get(kind, []), key=lambda h:h[:3]):
            if kind == 'shader' and path.startswith('shaders/'):
                paths.setdefault('engine:' + path, item['via'])
            elif kind == 'project' and path.startswith('shaders/'):
                paths.setdefault(path, item['via'])
    try:
        with CtlClient.connect_project(project, timeout=2, wait=0.25) as client:
            data['pipe'] = client.pipe
            try:
                data['execution'] = graph_observations(client.call('graph.get'), words)
            except (CtlError, OSError, ValueError) as exc:
                data['execution'] = dict(status='unavailable', reason=str(exc)[:240])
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
    # Direct declaration links are exact field names, never graph or source search terms.
    fields = {k: v for k, v in graphics.items() if k in declared or k.lower() in words or any(
        len(w) >= 3 and k.lower().startswith(w) for w in words)}
    execution = data.get('execution', {})
    state = ('observed' if fields or execution.get('measured_passes', 0) > 0 else
             'graph-declared' if execution.get('status') == 'matched' else 'no-related-field')
    return dict(data, status=state,
                frame=graphics.get('frame'), fields=fields, execution=data.get('execution'))


def source_project(directory):
    project = Path(directory).resolve() if directory else Path.cwd()
    if not directory and not (project / 'nova.json').is_file():
        project = REPO.parent / 'project' if LOCAL_TOOLS else None
    if project and not (project / 'nova.json').is_file():
        if directory:
            raise ValueError(f'no nova.json in {project}')
        project = None
    return project


def semantic_sources(query, regions, indexes):
    from .cmd_check import node_exe
    sets = {}
    for scope, rows in regions.items():
        cache = Path(indexes[scope]['root']) / ('.nova/cache' if scope == 'project' else 'build/cache')
        sets[scope] = dict(cache=str(cache / 'source.vectors'), texts=[body for _, _, body in rows])
    try:
        run = subprocess.run([str(node_exe()), str(Path(__file__).with_name('api_vectors.cjs'))],
                             input=json.dumps(dict(root=str(REPO), query=query, sets=sets), ensure_ascii=False),
                             capture_output=True, encoding='utf8', timeout=45)
        if run.returncode:
            raise ValueError(run.stderr[-350:])
        results = []
        seen = set()
        for hit in json.loads(run.stdout):
            scope, similarity = hit['scope'], hit['score']
            path, line, _ = regions[scope][hit['i']]
            if (scope, path) in seen or (results and similarity < results[0]['similarity'] - 0.09):
                continue
            seen.add((scope, path))
            results.append(dict(kind=category(path, scope == 'project'), path=path, line=line,
                                via='semantic block', similarity=similarity))
        return dict(status='ready', blocks=sum(map(len, regions.values())), suggestions=results[:6])
    except (ValueError, OSError, subprocess.SubprocessError) as exc:
        return dict(status='unavailable', reason=str(exc)[:240], suggestions=[])


def ranked(query, result, groups, semantic, limit):
    # Rank exact names, definitions, literal uses, related declarations and approximate
    # source regions together. A lexical use never counts as proof of execution.
    scored = []
    suggestions = result.get('semantic', {}).get('suggestions', [])
    if any(hit[-1]['via'] in ('literal','filename') for hits in groups.values() for hit in hits):
        suggestions = []
    for i, row in enumerate(result['matches'] or suggestions):
        exact = row['name'].lower() == query.lower()
        score = 180 if exact else (112 if result['matches'] else 52) - 7*i
        item = {key:row[key] for key in ('name','source','line','lookup_args','matched','test_site','static_calls') if key in row}
        item.update(kind='api', via='exact' if exact else 'catalog' if result['matches'] else 'semantic')
        scored.append((score, item))
    for row in result.get('alternatives', []):
        if row.get('via') == 'symbol phrase':
            item = {key:row[key] for key in ('name','source','line','lookup_args','matched','test_site','static_calls') if key in row}
            scored.append((114, dict(kind='api', via='symbol phrase', **item)))
    if result['matches']:
        covered = {w for hit in result['matches'] for w in hit.get('matched', [])}
        for row in suggestions:
            terms = set(row.get('terms', [])) - covered
            if (terms or (row.get('terms') and not result.get('effects'))) and row.get('via') == 'operation':
                item = {k:row[k] for k in ('name','source','line','lookup_args','terms','similarity') if k in row}
                scored.append((98, dict(kind='api', via='semantic', **item)))
                covered.update(terms)
    for i, row in enumerate(result.get('effects', [])):
        item = {key:row[key] for key in ('name','source','line','lookup_args','span','effect','alignment','test_site','static_calls') if key in row}
        scored.append((110 - 4*i, dict(kind='api', via='effect', **item)))
    for kind, hits in groups.items():
        for neg, _, _, hit in sorted(hits, key=lambda h:h[:3])[:12]:
            if kind == 'test' and hit['via'] != 'filename' and (result['matches'] or len(groups) > 1):
                continue
            points = -neg + {'project':15, 'test':-32, 'dependency':-4}.get(kind, 0)
            if hit['via'] not in ('literal','filename'):
                origin = hit['via'].split()[-1]
                if origin not in [row['name'] for row in result['matches']]:
                    continue
                points += 40 if kind in ('shader','project') else 26
                if points < 42:
                    continue
            scored.append((points, dict(kind=kind, **hit)))
    # An isolated code vector can be useful when inspecting source, but for a
    # sentence it must not silently rank boilerplate ahead of an actual operation.
    prose = len(re.findall(r'\w+', query)) >= 5 or len(re.findall(r'[\u3400-\u9fff]', query)) >= 8
    for item in semantic['suggestions']:
        if prose and item['kind'] != 'project' and item['similarity'] < 0.62:
            continue
        if item['kind'] != 'test' or not scored:
            scored.append((item['similarity'] * 100 + (18 if item['kind'] == 'project' else 0), item))
    selected, seen = [], set()
    for _, item in sorted(scored, key=lambda pair:-pair[0]):
        key = ('api', item['name']) if item['kind'] == 'api' else (item['kind'], item['path'])
        if key in seen or (item['kind'] != 'api' and any(old.get('source') == item['path'] for old in selected)):
            continue
        seen.add(key)
        selected.append(item)
        if len(selected) == limit:
            break
    return selected


def evidence(query, result, project, live):
    words = terms(query, result)
    groups, indexes = {}, {}
    candidates, regions = {}, {}
    use_model = os.environ.get('NOVA_API_MODEL') != 'off'
    filename = Path(query).suffix.lower() in SOURCE or '/' in query or '\\' in query
    for key, root in [('engine', REPO), ('project', project)]:
        if root:
            indexes[key], rows = sources(root, key == 'project', words, regions.setdefault(key, []) if use_model or filename else None)
            candidates[key] = rows
    if filename:
        suffix = query.lower().replace('\\', '/')
        for key, rows in regions.items():
            for path in sorted({path for path, _, _ in rows if path.lower() == suffix or path.lower().endswith('/' + suffix)}):
                item = dict(path=path, line=1, via='filename')
                groups.setdefault(category(path, key == 'project'), []).append((-165, path, 1, item))
    if not result['matches'] and len(words) > 1 and any(query.lower() in text.lower() for rows in candidates.values() for _, text in rows):
        words = {query.lower(): 'literal'}
    for key, rows in candidates.items():
        snippets(rows, words, key == 'project', groups)
    exact_code = any(hit[-1]['via'] == 'filename' for hits in groups.values() for hit in hits) or re.fullmatch(r'[a-zA-Z_$][\w.$:]*', query) and any(
        hit[-1]['via'] == 'literal' and hit[0] <= -110 for hits in groups.values() for hit in hits)
    semantic = (dict(status='disabled' if not use_model else 'exact-identifier', suggestions=[])
                if not use_model or exact_code else semantic_sources(query, regions, indexes))
    result['ranked'] = ranked(query, result, groups, semantic, result['limit'])
    result['scope'] = 'public + source' + (' + project' if project else '')
    found = {}
    for kind, hits in groups.items():
        ordered = sorted(hits, key=lambda h:h[:3])
        first = {}
        for hit in ordered:
            first.setdefault(hit[1], hit)
        chosen = list(first.values())[:2]
        chosen.extend(h for h in ordered[:3] if h not in chosen)
        found[kind] = dict(lines=len(hits), snippets=[h[-1] for h in chosen[:3]])
    report = dict(scope='Groups are text matches. References use TypeScript declarations. Neither implies execution. Paths relative to index roots.',
                  indexes=indexes, groups=found, semantic=semantic,
                  coverage=dict(binary_boundary='third_party/components.json', engine_tests=(REPO / 'tests').is_dir(), native_source=(REPO / 'native/app/src/run.cpp').is_file(),
                                project=bool(project)))
    if 'references' in result:
        report['references'] = result.pop('references')
    if live:
        declared = result['matches'][0].get('graphics_fields', ()) if result['matches'] else ()
        report['live'] = live_graphics(project, words, groups, query, declared)
    return report
