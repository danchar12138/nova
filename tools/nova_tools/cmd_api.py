"""Return compact API details directly from TypeScript declarations and JSDoc."""
import json
from pathlib import Path
import subprocess

from .cmd_check import node_exe, tsc_js
from .common import EXIT_ERROR, EXIT_USAGE, REPO, summary


BATCH_LIMIT = 32


def lookup(query, **options):
    node, tsc = node_exe(), tsc_js()
    if not node or not tsc:
        raise ValueError("local Node and TypeScript are required for API lookup")
    library = REPO / "lib" / "nova"
    payload = json.dumps({**options, "query": query, "batchLimit": BATCH_LIMIT,
                          "entry": str((library / "index.ts").resolve()),
                          "tsconfig": str((REPO / "lib" / "tsconfig.base.json").resolve()),
                          "repoRoot": str(REPO.resolve())})
    script = Path(__file__).with_name("api_lookup.cjs")
    result = subprocess.run([str(node), str(script), str(tsc)],
                            input=payload, encoding="utf-8", capture_output=True, timeout=60)
    if result.returncode:
        raise ValueError(result.stderr.strip() or f"TypeScript API lookup exited {result.returncode}")
    return json.loads(result.stdout)


MODES = {'batch': f'Resolve up to {BATCH_LIMIT} symbols in one compiler pass.', 'search': 'Match all words in names, signatures and declarations.'}


def command_parser(mode=''):
    from .contracts import Parser
    p = Parser(prog=('nova api ' + mode).strip(), description=MODES.get(mode,
               'No arguments lists live modules. Query SYMBOL, Class.member, NV-... or use search / batch.'))
    p.add_argument('words', nargs='+' if mode else '*', metavar='SYMBOL' if mode != 'search' else 'WORD')
    if not mode:
        p.add_argument('--members', metavar='SYMBOL', help='page through direct members, including inherited API')
    p.add_argument('--module', metavar='NAME')
    p.add_argument('--limit', type=int, help='1..100, default 20')
    p.add_argument('--offset', type=int, help='zero-based result offset')
    return p


USAGE = command_parser().format_usage().strip()


def help_topic(words, parser):
    from .contracts import help_args
    if words and words[0] in MODES:
        return command_parser(words[0]), {}, {}, []
    return parser, {}, {k: help_args('api', k) for k in MODES}, []


def main(args):
    rest = list(args.rest)
    if len(rest) == 1 and rest[0].upper().startswith('NV-'):
        from .cmd_docs import explain
        return explain(rest[0])
    try:
        mode = rest.pop(0) if rest and rest[0] in MODES else ''
        opts = vars(command_parser(mode).parse_intermixed_args(rest))
        words = opts.pop('words')
        options = {k: v for k, v in opts.items() if v is not None}
        if not 1 <= options.get('limit', 20) <= 100 or not 0 <= options.get('offset', 0) <= 2**31 - 1:
            raise ValueError(USAGE)
        if 'members' in options and (words or 'module' in options):
            raise ValueError('--members takes one symbol and optional pagination')
        query = ' '.join(words).strip()
        if mode == 'batch':
            if len(words) > BATCH_LIMIT:
                raise ValueError(MODES[mode])
            query = words
        elif mode == 'search':
            query = 'search ' + query
        if not query and options and not (options.get('module') or options.get('members')):
            raise ValueError(USAGE)
    except ValueError as exc:
        return summary('api', 'usage-error', EXIT_USAGE, message=str(exc), usage=USAGE)
    try:
        result = lookup(query, **options)
        if result['mode'] == 'catalog':
            result.update(usage=USAGE, tools='nova --help --json', runtime='nova ctl list',
                          example='nova api --module scene', guide='ENGINE-GUIDE.md',
                          expand='nova api --module NAME | --members SYMBOL | SYMBOL | search WORDS | batch SYMBOL ...')
        status = result.pop('status', 'no-match' if result.get('total') == 0 else 'ok')
        return summary('api', status, 0, **result)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        return summary('api', 'error', EXIT_ERROR, message=str(exc))
