"""nova ctl: control a running game.

    nova ctl [--project <dir>] <method> [key=value ...]
    nova ctl --project <project> eval code="obj.x = 400"
    nova ctl time.step frames=10
    nova ctl set render.mode=pt render.debug=normal     (shorthand for param.set; `nova ctl param.list` shows the names)
    nova ctl list

The project directory is where the game was started (the pipe name is in <project>/.nova/ctl-<pid>.json); it defaults to the
current directory. The answer is the last stdout line: {"nova":"ctl","result":"ok","method":...,"value":...}.
"""

import json
from pathlib import Path

from .common import EXIT_ENV, EXIT_ERROR, EXIT_USAGE, log, summary
from .ctl_client import CtlClient, CtlError, parse_params
from .contracts import CONTROL, Parser, native_fields, validate


RESULT_FIELDS = dict(method='invoked method', value='live method result', rpc_code='remote error when available')


def command_parser():
    p = Parser(prog='nova ctl', description='Offline list or live control. Use nova ctl METHOD -h for the fields.')
    target = p.add_mutually_exclusive_group()
    target.add_argument('--project', default='.')
    target.add_argument('--pipe', help='Select the named pipe printed for a specific instance when several are running')
    p.add_argument('method', nargs='?', default='list')
    p.add_argument('params', nargs='*', metavar='key=value')
    return p


def methods():
    return native_fields(CONTROL)


def help_topic(words, parser):
    from .contracts import help_args
    data, branches, lines = {'contract_source': CONTROL}, {}, []
    catalog = methods()
    opts = parser.parse_args(words)
    method = {'graph': 'graph.get', 'set': 'param.set'}.get(opts.method, opts.method)
    if method == 'list':
        data['methods'] = {k: v['description'] for k, v in catalog.items()}
        branches.update({k: help_args('ctl', k) for k in catalog})
        lines += [k + '  ' + v for k, v in data['methods'].items()]
    elif method in catalog:
        spec = catalog[method]
        data.update(method=method, **spec)
        lines += [method + '  ' + spec['description'], json.dumps(spec['fields'])]
        if method == 'state.restore':
            data['file_input'] = 'snapshot=@FILE accepts JSON or the redirected output of nova ctl state.capture'
            lines.append(data['file_input'])
            branches['capture'] = help_args('ctl', 'state.capture')
        if method.startswith('input.'):
            branches['replay'] = help_args('run', 'input')
    else:
        raise ValueError(f'unknown method {method}, see nova ctl list')
    return parser, data, branches, lines


def validate_method(method, params):
    spec = methods().get(method)
    if not spec:
        raise ValueError(f'unknown method {method}, see nova ctl list')
    fields = spec['fields']
    if len(params) < spec.get('minFields', 0):
        raise ValueError(spec['description'])
    for key, value in params.items():
        if key not in fields:
            raise ValueError(f'{method}: unknown field {key}')
        validate(key, value, fields[key])
    for key, rule in fields.items():
        if key not in params and not rule.get('optional') and 'default' not in rule:
            raise ValueError(f'{method} requires {key}')


def main(args):
    method = None
    try:
        opts = command_parser().parse_args(args.rest)
        project, pipe = opts.project, opts.pipe
        method = {'graph': 'graph.get'}.get(opts.method, opts.method)
        if method == 'list':
            if opts.params:
                raise ValueError('list takes no parameters')
            catalog = methods()
            return summary('ctl', 'ok', 0, methods=list(catalog), connected=False,
                           contracts={k: v['description'] for k, v in catalog.items()},
                           help_args={k: ['ctl', k, '-h', '--json'] for k in catalog})
        params = parse_params(opts.params)
        if method != 'set':
            validate_method(method, params)
        if method == 'state.restore' and isinstance(params['snapshot'], str) and params['snapshot'].startswith('@'):
            # json.loads(bytes) accepts UTF-8 and redirected UTF-16 output from Windows PowerShell.
            point = json.loads(Path(params['snapshot'][1:]).read_bytes())
            if isinstance(point, dict) and point.get('nova') == 'ctl' and point.get('method') == 'state.capture':
                point = point.get('value')
            if not isinstance(point, dict):
                raise ValueError('expected a JSON object from state.capture')
            params['snapshot'] = point
        if method == 'set' and not params:
            raise ValueError('expected parameter assignments')
    except (OSError, ValueError) as e:
        return summary('ctl', 'usage-error', EXIT_USAGE, message=str(e), method=method if method in methods() else None)
    try:
        if pipe:
            client = CtlClient(pipe)
            client.open()
        else:
            client = CtlClient.connect_project(project, wait=3.0)
        with client:
            if method == "set":   # `nova ctl set a=1 b=x`: one param.set per pair; the value maps each name to its new value
                value = {key: client.call("param.set", {"key": key, "value": v}) for key, v in params.items()}
            else:
                value = client.call(method, params or None)
    except CtlError as e:
        log(f"{method} failed: {e}")
        if e.code == -1:
            return summary("ctl", "not-running", EXIT_ENV, method=method, error=str(e))
        return summary("ctl", "error", EXIT_ERROR, method=method, error=str(e), code=e.nv_code, rpc_code=e.code)
    if method in ("graphics.get", "scene.render") and value is None:
        return summary("ctl", "unavailable", EXIT_ERROR, method=method, message="no presented frame")
    return summary("ctl", "ok", 0, method=method, value=value, pipe=client.pipe)
