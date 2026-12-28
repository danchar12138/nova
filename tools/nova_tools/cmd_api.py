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

def control_rows():
    from .contracts import CONTROL, help_args, native_fields
    for method, spec in native_fields(CONTROL).items():
        yield dict(name='ctl.' + method, kind='control', summary=spec['description'], source=CONTROL,
                   readOnly=spec.get('readOnly') is True, signature=json.dumps(spec['fields'], ensure_ascii=False),
                   lookup_args=help_args('ctl', method))


def discovery_rows():
    from .cli import RUNTIME, handler, runtime_binding, runtime_options
    from .contracts import RUN, help_args, project_fields, project_source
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
    yield from control_rows()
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
            options.get('search') or not q.isascii() for q in queries):
        from .api_discovery import search_plan
        options['discovery'] = list(discovery_rows())
        options['plans'] = [search_plan(q.strip()) for q in queries]
    elif query and not options.get('outline'):
        options['controls'] = list(control_rows())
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

def command_parser():
    from .contracts import Parser
    p = Parser(prog='nova api', description=
               'One live capability entry. No arguments shows the current map. Plain-language goals find candidate operations, '
               'one or more symbols open exact contracts, and --source expands implementation and available runtime evidence. '
               'No match does not prove the engine lacks support.')
    p.add_argument('--json', action='store_true', help='JSON is already the default')
    p.add_argument('words', nargs='*', metavar='QUERY')
    p.add_argument('--all', action='store_true', help='full generated capability and tool map with static project uses')
    p.add_argument('--project', metavar='DIR', help='include static use sites for the map, query or task. Defaults to cwd or paired project')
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
    return parser, {}, {}, []

def main(args):
    from .contracts import UsageError
    rest = list(args.rest)
    if len(rest) == 1 and rest[0].upper().startswith('NV-'):
        from .cmd_docs import explain
        return explain(rest[0])
    parser = command_parser()
    try:
        opts = vars(parser.parse_intermixed_args(rest))
        opts.pop('json')
        words, wide, project, source, task, evaluation = (opts.pop(k) for k in
            ('words', 'all', 'project', 'source', 'task', 'evaluate'))
        if words and words[0] in ('search', 'discover', 'batch'):
            raise UsageError('removed API subcommand. Use nova api QUERY, nova api SYMBOL ... or nova api QUERY --source')
        options = {k: v for k, v in opts.items() if v is not None}
        if not 1 <= options.get('limit', 20) <= 100 or not 0 <= options.get('offset', 0) <= 2**31 - 1:
            raise UsageError(USAGE)
        if sum((bool(words), task is not None, evaluation is not None)) > 1:
            raise UsageError('provide QUERY, --task FILE or --evaluate JSON separately')
        if 'members' in options and (words or 'module' in options):
            raise UsageError('--members takes one symbol and optional pagination')
        if (wide and words) or ((wide or project is not None) and options and not source):
            raise UsageError('use --all for the overview, --project with the overview or exact names')
        query = ' '.join(words).strip()
        natural = bool(words) and not options and not wide and not all(
            re.fullmatch(r'[A-Za-z_$][\w.$:-]*', word) for word in words)
        if source:
            if not query or wide or task is not None or evaluation is not None or 'module' in options or 'members' in options:
                raise UsageError('--source takes a nonempty query, optional --project and pagination')
            options.setdefault('limit', 5)
            options.update(search=True, outcomes=True)
        elif task is not None or evaluation is not None or natural:
            if wide or options or (evaluation is not None and project is not None):
                raise UsageError('use QUERY or --task FILE with optional --project DIR, or --evaluate JSON alone')
            from .api_discovery import discover_content, evaluate
            if evaluation is not None:
                result = evaluate(evaluation, typescript_lookup)
            else:
                from functools import partial
                from .api_sources import source_project
                from .api_discovery import discover
                directory = source_project(project)
                resolve = partial(typescript_lookup, project=str(directory)) if directory else typescript_lookup
                if task is not None:
                    result = discover(Path(task), resolve)
                elif query:
                    result = discover_content(query.encode('utf-8'), '<inline>', resolve)
                else:
                    raise UsageError('expected nonempty task text')
            return summary('api', result.pop('status', 'ok'), 0, **result)
        elif not options and (wide or not words or project is not None):
            if len(words) > BATCH_LIMIT:
                raise UsageError(f'provide up to {BATCH_LIMIT} names or --all')
            from .api_sources import source_project
            directory = source_project(project) if not words or project is not None else None
            result = capability_map(words, all_members=wide, project=directory)
            if words and result.get('status') == 'no-match' and len(words) == 1:
                from .api_discovery import discover_content
                result = discover_content(words[0].encode('utf-8'), '<inline>', typescript_lookup)
            return summary('api', result.pop('status', 'ok'), 0, **result)
        elif len(words) > 1 and not options:
            if len(words) > BATCH_LIMIT:
                raise UsageError(f'provide up to {BATCH_LIMIT} symbols')
            query = words
        elif not query and not (options.get('module') or options.get('members')):
            raise UsageError(USAGE)
        elif words and not (options.get('module') or options.get('members')) and any(
                key in options for key in ('limit', 'offset')):
            options['search'] = True
    except UsageError as exc:
        return summary('api', 'usage-error', EXIT_USAGE, message=str(exc), usage=parser.format_usage().strip(),
                       next={'help': ['api', '-h', '--json']})
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        return summary('api', 'error', EXIT_ERROR, message=str(exc))
    try:
        if source:
            from .api_sources import evidence, source_project
            directory = source_project(project)
            live = directory is not None
            if directory:
                options['project'] = str(directory)
        tool = tool_contracts([query]).get(query) if isinstance(query, str) and not options and not query.startswith('nova.json') else None
        if tool:
            # sim is both a script export and a CLI command. Expose both identities.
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
        if isinstance(query, list) and result.get('status') in ('no-match', 'partial') and any(word.lower() in ENGLISH_INTENT_WORDS for word in words):
            from .api_discovery import discover_content
            discovered = discover_content(' '.join(words).encode('utf-8'), '<inline>', typescript_lookup)
            if discovered.get('items'):
                return summary('api', discovered.pop('status', 'ok'), 0, **discovered)
        if source:
            result['evidence'] = evidence(query, result, directory, live)
            if page := result['next'].get('page'):
                page.append('--source')
                if project:
                    page.extend(['--project', project])
            result['next'].pop('source', None)
        if (result.get('effects') or result.get('alternatives')) and not result.get('total'):
            result['status'] = 'suggestions'
        if result.get('match_type') == 'ambiguous':
            result['status'] = 'ambiguous'
        elif result.get('total') == 0 and result.get('semantic', {}).get('suggestions'):
            result['status'] = 'suggestions'
        if source and not result['total'] and (result['evidence']['groups'] or
                result['evidence'].get('live', {}).get('presentation', {}).get('status') == 'matched'):
            result['status'] = 'source-matches'
        status = result.pop('status', 'no-match' if result.get('total') == 0 else 'partial' if result.get('partial') else 'ok')
        return summary('api', status, 0, **result)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        return summary('api', 'error', EXIT_ERROR, message=str(exc))
