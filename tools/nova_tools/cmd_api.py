"""Return compact API details directly from TypeScript declarations and JSDoc."""
import json
from pathlib import Path
import subprocess

from .cmd_check import node_exe, tsc_js
from .common import EXIT_ERROR, EXIT_USAGE, REPO, summary


def lookup(query, **options):
    node, tsc = node_exe(), tsc_js()
    if not node or not tsc:
        raise ValueError("local Node and TypeScript are required for API lookup")
    library = REPO / "lib" / "nova"
    payload = json.dumps({**options, "query": query, "entry": str((library / "index.ts").resolve()),
                          "tsconfig": str((REPO / "lib" / "tsconfig.base.json").resolve()),
                          "repoRoot": str(REPO.resolve())})
    script = Path(__file__).with_name("api_lookup.cjs")
    result = subprocess.run([str(node), str(script), str(tsc)],
                            input=payload, encoding="utf-8", capture_output=True, timeout=60)
    if result.returncode:
        raise ValueError(result.stderr.strip() or f"TypeScript API lookup exited {result.returncode}")
    return json.loads(result.stdout)


USAGE = "nova api [SYMBOL | NV-... | search WORDS | batch SYMBOL ...] [--module NAME] [--offset N] [--limit 1..100]"


def main(args):
    rest = list(args.rest)
    if len(rest) == 1 and rest[0].upper().startswith('NV-'):
        from .cmd_docs import explain
        return explain(rest[0])
    try:
        options, words = {}, []
        it = iter(rest)
        for arg in it:
            if not arg.startswith('-'):
                words.append(arg)
                continue
            if arg not in ('--limit', '--offset', '--module') or arg[2:] in options:
                raise ValueError(f'unknown or duplicate option {arg}')
            value = next(it, '')
            if not value or value.startswith('-'):
                raise ValueError(f'{arg} requires a value')
            options[arg[2:]] = value if arg == '--module' else int(value)
        if not 1 <= options.get('limit', 20) <= 100 or not 0 <= options.get('offset', 0) <= 2**31 - 1:
            raise ValueError(USAGE)
        query = ' '.join(words).strip()
        if words and (not query or query.lower() in ('search', 'batch')):
            raise ValueError(USAGE)
        if words and words[0] == 'batch':
            query = words[1:]
            if len(query) > 32:
                raise ValueError('batch accepts at most 32 symbols')
        if not query and options and 'module' not in options:
            raise ValueError(USAGE)
    except ValueError as exc:
        return summary('api', 'usage-error', EXIT_USAGE, message=str(exc), usage=USAGE)
    try:
        result = lookup(query, **options)
        if result['mode'] == 'catalog':
            result.update(usage=USAGE, tools='nova --help --json', runtime='nova ctl list',
                          example='nova api --module scene', guide='ENGINE-GUIDE.md')
        return summary('api', 'no-match' if result.get('total') == 0 else 'ok', 0, **result)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        return summary('api', 'error', EXIT_ERROR, message=str(exc))
