"""Return compact API details directly from TypeScript declarations and JSDoc."""
import argparse
import json
import re
from pathlib import Path
import subprocess

from .cmd_check import node_exe, tsc_js
from .common import EXIT_ERROR, EXIT_USAGE, REPO, summary

BATCH_LIMIT = 32
ENGLISH_INTENT_WORDS = frozenset('a an and around as behind between by close create for from in into make near of off on or over through to under use using while with without'.split())

# Domain-only bindings do not say what the option selects. Keep these short search
# glosses separate from the runtime rules, and only apply to registered keys.
OPTION_TERMS = {'sim.jobs': 'parallel simulations', 'run.adapter': 'select GPU'}

def config_lookup(query, script=None):
    from .contracts import RUN, project_fields, project_source
    sections = project_fields()
    path = query[len('nova.json'):].lstrip('.')
    data = dict(mode='project-config', query=query, options_source=RUN,
                scope=list(sections), next={'run': ['run', '-h', '--json'], 'package': ['package', '-h', '--json']})
    if not path:
        data['sections'] = {k: dict(source=project_source(k), fields=[name for name, rule in fields.items() if 'removed' not in rule],
                                    lookup_args=['api', f'nova.json.{k}']) for k, fields in sections.items()}
        return data
    section, _, key = path.partition('.')
    fields = sections.get(section, {})
    if fields:
        data['source'] = project_source(section)
    data['next']['config'] = ['api', 'nova.json']
    if not fields or (key and key not in fields):
        data.update(status='no-match', total=0)
        if fields:
            data['next']['section'] = ['api', f'nova.json.{section}']
    elif key:
        data.update(field=path, rule=fields[key])
    else:
        data['fields'] = fields
    if section == 'render':
        data['extensions'] = 'Additional keys pass through renderConfig.extra. Script settings apply when their consumer runs.'
        if script is None:
            if not node_exe() or not tsc_js():
                if not key or key not in fields:
                    data['script_fields_unavailable'] = 'requires local Node and TypeScript'
                return data
            try:
                script = typescript_lookup(query)
            except (ValueError, subprocess.TimeoutExpired) as exc:
                if key and key not in fields:
                    raise
                data['script_fields_unavailable'] = str(exc)[:300]
                return data
        if not key:
            data['script_fields'] = [k for k in script['script_fields'] if k not in fields]
        elif key in fields:
            if script.get('binding'):
                data['binding'] = script['binding']
                data['next'].update(script['next'])
        elif script['total']:
            return script
        else:
            data['next'].update(script['next'])
    return data

def command_rows():
    """Traverse the help tree. Exclude methods and run bindings, indexed separately below."""
    from .cli import RUNTIME, build_parser, contract
    from .contracts import children, help_args
    registry = children(build_parser())
    for name, parser in registry.items():
        args = help_args(name)
        source = 'tools/nova_tools/cli.py'
        yield dict(name=name, kind='command', summary=parser.description, source=source, lookup_args=args)
        if name in RUNTIME or name == 'ctl':
            continue
        queue, visited = [args], set()
        for route in queue:
            if route[0] != name or tuple(route) in visited:
                continue
            visited.add(tuple(route))
            info = contract(name, route[1:], parser)
            queue.extend(next_args for next_args in info.get('help_args', {}).values()
                         if next_args[:len(route)-2] == route[:-2])
            path = '.'.join(route[:-2])
            parameters = info.get('parameters', {})
            origin = info.get('source', source)
            if len(route) > 3:
                yield dict(name=path, kind='command', summary=info.get('description') or parser.description,
                           signature=' '.join(parameters), source=origin, lookup_args=route)
            for key, rule in parameters.items():
                if not key.startswith('--') or not rule.get('description') or key in ('--async', '--config'):
                    continue
                yield dict(name=path + '.' + key[2:], kind='option', summary=rule['description'],
                           signature=key, source=origin, lookup_args=route)

def discovery_rows():
    from .cli import RUNTIME, handler, runtime_binding, runtime_options
    from .contracts import CONTROL, RUN, help_args, native_fields, project_fields, project_source
    from .cmd_docs import error_catalog
    for code, entry in error_catalog(REPO).items():
        yield dict(name=code, kind='error', summary=entry['message'], hint=entry['hint'],
                   source=entry['source'], line=entry['line'], lookup_args=['api', code])
    yield from command_rows()
    for command in sorted(RUNTIME):
        module = handler(command)
        for key, domain in runtime_options(command).items():
            custom = key in module.EXTRA or key in getattr(module, 'BINDINGS', {})
            rule = runtime_binding(command, key, domain)
            description = rule.get('description', '')
            if key == 'input':
                from .contracts import replay_help
                description = replay_help()['note']
            name = f'{command}.{key}'
            # Include cross-option requirements from the same binding used by CLI help and validation.
            constraints = {k:v for k,v in rule.items() if k not in
                           ('description','type','min','max','choices','format','lookup_args')}
            yield dict(name=name, kind='option', summary=description or OPTION_TERMS.get(name, ''),
                       **({'constraints':constraints} if constraints else {}),
                       signature=f'{key}={domain}', lookup_args=help_args(command, key),
                       qualified_only=not custom and command != 'run',
                       source=f'tools/nova_tools/cmd_{command}.py' if key in module.EXTRA else RUN)
    for method, spec in native_fields(CONTROL).items():
        yield dict(name='ctl.' + method, kind='control', summary=spec['description'], source=CONTROL,
                   signature=json.dumps(spec['fields'], ensure_ascii=False), lookup_args=help_args('ctl', method))
    for section, fields in project_fields().items():
        for key, rule in fields.items():
            if 'removed' in rule:
                continue
            name = f'nova.json.{section}.{key}'
            yield dict(name=name, kind='setting', summary=rule.get('description', ''), source=project_source(section),
                       signature=json.dumps(rule, ensure_ascii=False), lookup_args=['api', name])

def tool_contracts(words):
    from .cli import build_parser
    from .contracts import children
    requested = set(words)
    registry = children(build_parser())
    if not any(word.partition('.')[0] in registry or word.startswith('NV-') for word in requested):
        return {}
    return {row['name']:row for row in discovery_rows() if row['name'] in requested}

def lookup(query, **options):
    if isinstance(query, str) and (query == 'nova.json' or query.startswith('nova.json.')) and not options:
        return config_lookup(query)
    result = typescript_lookup(query, **options)
    if isinstance(query, list):
        # One pass handles public declarations, configuration and command contracts.
        tools = tool_contracts(query) if not options else {}
        rows = result['results']
        for i, word in enumerate(query):
            if not options and (word == 'nova.json' or word.startswith('nova.json.')):
                rows[i] = config_lookup(word, rows[i])
            elif word in tools:
                if rows[i]['mode'] != 'exact':
                    rows[i] = dict(mode='tool', query=word, total=1)
                rows[i]['tool'] = tools[word]
        result['unresolved'] = [r['query'] for r in rows if r['mode'] not in ('exact','tool') and
                                (r['mode'] != 'project-config' or r.get('total') == 0)]
        missing = len(result['unresolved'])
        result['status'] = 'no-match' if missing and missing == len(rows) else 'partial' if missing else 'ok'
    return result

def typescript_lookup(query, **options):
    node, tsc = node_exe(), tsc_js()
    if not node or not tsc:
        raise ValueError("local Node and TypeScript are required for API lookup")
    library = REPO / "engine"
    queries = query if isinstance(query, list) else [query]
    if not options.get('module') and not options.get('members') and any(
            q.lower().startswith('search ') or not q.isascii() for q in queries):
        from .api_discovery import search_plan
        options['discovery'] = list(discovery_rows())
        options['plans'] = [search_plan(q.removeprefix('search ').strip()) for q in queries]
    payload = json.dumps({**options, "query": query, "batchLimit": BATCH_LIMIT,
                          "entry": str((library / "index.ts").resolve()),
                          "tsconfig": str((REPO / "engine" / "tsconfig.base.json").resolve()),
                          "repoRoot": str(REPO.resolve())})
    script = Path(__file__).with_name("api_lookup.cjs")
    result = subprocess.run([str(node), str(script), str(tsc)],
                            input=payload, encoding="utf-8", capture_output=True, timeout=60)
    if result.returncode:
        raise ValueError(result.stderr.strip() or f"TypeScript API lookup exited {result.returncode}")
    return json.loads(result.stdout)

def capability_map(names=(), *, all_members=False, project=None):
    from .api_discovery import build_map
    return build_map(typescript_lookup, discovery_rows, names, all_members=all_members, project=project)

def discover_task(path, *, preview=False):
    from .api_discovery import discover
    return discover(Path(path), typescript_lookup, preview=preview)

MODES = {'discover': 'Internal route for natural-language capability discovery.',
         'batch': f'Internal route for resolving up to {BATCH_LIMIT} exact symbols.',
         'search': 'Internal route for searching declarations, source and runtime evidence.'}

def command_parser(mode=''):
    from .contracts import Parser
    p = Parser(prog=('nova api ' + mode).strip(), description=MODES.get(mode,
               'One live capability entry. No arguments shows the current map. Plain-language goals find candidate operations, '
               'one or more symbols open exact contracts, and --source expands implementation and available runtime evidence. '
               'No match does not prove the engine lacks support.'))
    p.add_argument('--json', action='store_true', help='JSON is already the default')
    if mode == 'discover':
        p.add_argument('words', nargs='*', metavar='TEXT', help='inline requirements instead of a file')
        p.add_argument('--text', metavar='TEXT', help='inline requirements, e.g. "导入模型，添加体积雾并截图"')
        p.add_argument('--task', type=Path, metavar='FILE', help='local UTF-8 requirements. Clauses can describe separate effects')
        p.add_argument('--evaluate', type=Path, metavar='JSON', help='measure top-5 retrieval on an external array of {text, expected:[[equivalent names], ...], forbidden?:[names]}. Empty expected means no candidates. No game execution or quality score.')
        return p
    p.add_argument('words', nargs='+' if mode else '*', metavar='TEXT' if mode == 'discover' else 'SYMBOL')
    if mode == 'search':
        p.add_argument('--source', action='store_true', help='expand declaration, project, engine, shader, dependency, test and live evidence')
        p.add_argument('--project', metavar='DIR', help='project to include, defaults to cwd or paired project')
        p.add_argument('--live', action='store_true', help='force runtime inspection when a project is running')
    if not mode:
        p.add_argument('--all', action='store_true', help='full generated capability and tool map with static project uses')
        p.add_argument('--project', metavar='DIR', help='project to include, defaults to cwd or paired project')
        p.add_argument('--members', metavar='SYMBOL', help='page through direct members, including inherited API')
        p.add_argument('--source', action='store_true', help='include implementation and available live execution evidence')
        p.add_argument('--task', type=Path, metavar='FILE', help='discover capabilities from a UTF-8 task file')
        p.add_argument('--evaluate', type=Path, metavar='JSON', help=argparse.SUPPRESS)
    p.add_argument('--module', metavar='NAME', help='focus on one module from the map. Follow next.page for more')
    p.add_argument('--limit', type=int, help='1..100, default 20')
    p.add_argument('--offset', type=int, help='zero-based result offset')
    return p

USAGE = command_parser().format_usage().strip()

def help_topic(words, parser):
    # Capability discovery, exact contracts and source/runtime evidence are one public entry.
    # Legacy mode spellings still dispatch internally, but help exposes only the unified contract.
    return parser, {}, {}, []

def main(args):
    rest = list(args.rest)
    if len(rest) == 1 and rest[0].upper().startswith('NV-'):
        from .cmd_docs import explain
        return explain(rest[0])
    try:
        mode = rest.pop(0) if rest and rest[0] in MODES else ''
        force_search = False
        parser = command_parser(mode)
        opts = vars(parser.parse_intermixed_args(rest))
        opts.pop('json', None)
        if not mode:
            task, evaluate = opts.pop('task'), opts.pop('evaluate')
            words = opts['words']
            scoped = any(opts.get(k) is not None for k in ('module', 'members', 'limit', 'offset'))
            if sum((bool(words), task is not None, evaluate is not None)) > 1:
                raise ValueError('provide TEXT, --task FILE or --evaluate JSON separately')
            if opts['source']:
                if opts['all'] or opts['members'] is not None or task is not None or evaluate is not None or opts['module'] is not None:
                    raise ValueError('--source takes a query, optional --project and pagination')
                mode = 'search'
                for key in ('all', 'members'):
                    opts.pop(key)
                opts['live'] = False
            elif task is not None or evaluate is not None or (words and not scoped and not opts['all'] and
                    not all(re.fullmatch(r'[A-Za-z_$][\w.$:-]*', word) for word in words)):
                if opts['all'] or scoped or opts['project'] is not None:
                    raise ValueError('task discovery takes TEXT or --task FILE without map or pagination options')
                mode = 'discover'
                opts = dict(words=words, text=None, task=task, evaluate=evaluate)
            elif (opts.get('offset') or 0) > 0 and words and opts.get('members') is None and opts.get('module') is None:
                force_search = True
            elif len(words) > 1 and not scoped and not opts['all']:
                if opts['project'] is None:
                    mode = 'batch'
                    opts = dict(words=words, module=None, limit=None, offset=None)

        if mode == 'discover':
            words, text, path = opts['words'], opts['text'], opts['task']
            if sum((bool(words), text is not None, path is not None, opts['evaluate'] is not None)) != 1:
                raise ValueError('provide exactly one of TEXT, --text TEXT, --task FILE or --evaluate JSON')
            if path is None and opts['evaluate'] is None:
                text = ' '.join(words) if words else text
                if not text.strip():
                    raise ValueError('expected nonempty task text')
        if not mode:
            names, wide, project = opts['words'], opts.pop('all'), opts.pop('project')
            scoped = any(opts[k] is not None for k in ('module','members','limit','offset'))
            if (wide and names) or ((wide or project is not None) and scoped):
                raise ValueError('use --all for the overview, --project with the overview or exact names')
            if not scoped and (len(names) != 1 or project is not None):
                mode = 'map'
        if mode in ('map', 'discover'):
            try:
                if mode == 'map':
                    if len(names) > BATCH_LIMIT:
                        raise ValueError(f'provide up to {BATCH_LIMIT} names or --all')
                    from .api_sources import source_project
                    directory = source_project(project, False) if not names or project is not None else None
                    result = capability_map(names, all_members=wide, project=directory)
                    if names and result.get('status') == 'no-match' and len(names) == 1:
                        from .api_discovery import discover_content
                        result = discover_content(names[0].encode('utf-8'), '<inline>', typescript_lookup)
                elif opts['evaluate'] is not None:
                    from .api_discovery import evaluate
                    result = evaluate(opts['evaluate'], typescript_lookup)
                elif path is not None:
                    result = discover_task(path)
                else:
                    from .api_discovery import discover_content
                    result = discover_content(text.encode('utf-8'), '<inline>', typescript_lookup)
            except (OSError, ValueError, subprocess.SubprocessError) as exc:
                hint = ' Use --text TEXT for inline requirements.' if mode == 'discover' and isinstance(exc, OSError) else ''
                return summary('api', 'error', EXIT_ERROR, mode=mode, message=str(exc) + hint)
            return summary('api', result.pop('status', 'ok'), 0, **result)
        words = opts.pop('words')
        project = opts.pop('project', None)
        live = opts.pop('live', False)
        expand = opts.pop('source', False) or live
        source = mode == 'search' and not opts.get('module')
        if source and project is None:
            from .api_sources import source_project
            auto_project = source_project(None, False)
            project = str(auto_project) if auto_project else None
        if source and project:
            live = True
        if (source and not ' '.join(words).strip()) or (not source and (expand or project is not None)):
            raise ValueError('source evidence requires a nonempty query without --module')
        if source and opts.get('limit') is None:
            opts['limit'] = 5
        options = {k: v for k, v in opts.items() if v is not None}
        if not 1 <= options.get('limit', 20) <= 100 or not 0 <= options.get('offset', 0) <= 2**31 - 1:
            raise ValueError(USAGE)
        if 'members' in options and (words or 'module' in options):
            raise ValueError('--members takes one symbol and optional pagination')
        query = ' '.join(words).strip()
        if force_search or (not mode and query == 'nova.json' and options.get('limit') is not None):
            query = 'search ' + query
        if mode == 'batch':
            if len(words) > BATCH_LIMIT:
                raise ValueError(MODES[mode])
            query = words
        elif mode == 'search':
            query = 'search ' + query
        if not query and options and not (options.get('module') or options.get('members')):
            raise ValueError(USAGE)
    except ValueError as exc:
        return summary('api', 'usage-error', EXIT_USAGE, message=str(exc), usage=parser.format_usage().strip(),
                       next={'help': ['api', *([mode] if mode else []), '-h', '--json']})
    try:
        if source:
            from .api_sources import evidence, source_project
            options["outcomes"] = True
            directory = source_project(project, live)
            if directory and expand:
                options['project'] = str(directory)
        tool = tool_contracts([query]).get(query) if not mode and not options and not query.startswith('nova.json') else None
        if tool:
            # In particular, sim is both a script export and a CLI command. Keep both identities.
            if tool['kind'] == 'command' and node_exe() and tsc_js():
                try:
                    script = typescript_lookup('', outline=dict(names=[query], all=False))
                except (ValueError, OSError, subprocess.SubprocessError) as exc:
                    return summary('api', 'partial', 0, mode='tool', contract=tool, reason=str(exc)[:180], next={'inspect':tool['lookup_args']})
                if script.get('contracts'):
                    return summary('api', 'ok', 0, mode='map', tool=tool, **script,
                                   next={'inspect':tool['lookup_args'], 'declaration':['api',query]})
            return summary('api', 'ok', 0, mode='tool', contract=tool, next={'inspect':tool['lookup_args']})
        result = lookup(query, **options)
        if mode == 'batch' and result.get('status') in ('no-match', 'partial') and any(word.lower() in ENGLISH_INTENT_WORDS for word in words):
            from .api_discovery import discover_content
            discovered = discover_content(' '.join(words).encode('utf-8'), '<inline>', typescript_lookup)
            if discovered.get('items'):
                return summary('api', discovered.pop('status', 'ok'), 0, **discovered)
        if source:
            result['evidence'] = evidence(query[7:], result, directory, live)
            if page := result['next'].get('page'):
                if expand:
                    page.append('--source')
                if project:
                    page.extend(['--project', project])
            if expand:
                result['next'].pop('source', None)
            elif project and 'source' in result['next']:
                result['next']['source'].extend(['--project', project])
            if not live and 'project' in result['evidence']['indexes']:
                result['next']['live'] = ['api', query[7:], '--source', '--project', result['evidence']['indexes']['project']['root']]
        if (result.get('effects') or result.get('alternatives')) and not result['total']:
            result['status'] = 'suggestions'
        if result.get('match_type') == 'ambiguous':
            result['status'] = 'ambiguous'
        elif result.get('total') == 0 and result.get('semantic', {}).get('suggestions'):
            result['status'] = 'suggestions'
        if source and not result['total'] and (result['evidence']['groups'] or
                result['evidence'].get('live', {}).get('presentation', {}).get('status') == 'matched'):
            result['status'] = 'source-matches'
        if source and not expand:
            report = result.pop('evidence')
            status = report['semantic']
            if result.get('status') != 'source-matches' and not result['total'] and status['suggestions']:
                result['status'] = 'suggestions'
            result['coverage'] = {k: {field:v[field] for field in ('files','skipped','fallback') if field in v}
                                  for k,v in report['indexes'].items()}
            result['coverage']['semantic'] = {k:v for k,v in status.items() if k != 'suggestions'}
            result['public_total'] = result.pop('total')
            result['total'] = len(result['ranked'])
            result.pop('match_type', None)
            if not result['ranked']:
                result['status'] = 'no-match'
            result['matches'] = result.pop('ranked')
            for field in ('tokens','typescript_version','modules','semantic','effects','alternatives'):
                result.pop(field, None)
        status = result.pop('status', 'no-match' if result.get('total') == 0 else 'partial' if result.get('partial') else 'ok')
        return summary('api', status, 0, **result)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        return summary('api', 'error', EXIT_ERROR, message=str(exc))
