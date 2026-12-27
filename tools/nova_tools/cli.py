"""One command registry for local copies, shell dispatch and progressive help."""
import argparse
import importlib
import json
from pathlib import Path
import sys
import uuid

from .common import EXIT_ERROR, EXIT_USAGE, LOCAL_TOOLS, REPO, summary
from .contracts import (BACKGROUND, RUN, Parser, children, help_args, native_options, option_rule,
                        parameters, replay_help, validate_options)

# Public names and short purposes only. Load a single handler for the next level.
TOOLS = {
    'api': 'Discover APIs, settings, errors, sources and live graphics',
    'new': 'Create an independent workspace, blank project or migrate edits' if not LOCAL_TOOLS else 'Create a blank project or export this workspace offline',
    'check': 'Check project configuration and TypeScript',
    'run': 'Run or capture a frame',
    'ctl': 'List methods or control a running project',
    'asset': 'Inspect, validate, generate or cook assets',
    'world': 'Bake or measure height fields',
    'record': 'Capture replay video (录制视频、录屏), include mixer audio when active (有声录像、音画合并) or sample frames',
    'shots': 'Capture project-defined views',
    'cinema': 'Render at fixed times',
    'look': 'Measure images or recorded frames against a reference (参考图像统计对比，表格)',
    'bench': 'Benchmark performance or compare a parameter change with isolated replays',
    'sim': 'Run deterministic simulations with successive seeds (多局确定性模拟，种子递增)',
    'test': 'Run TypeScript or golden image tests',
    'review': 'Measure project diagnostics',
    'trial': 'Record and audit project evidence; brief manages optional task input',
    'package': 'Build, verify, audit or diagnose a Windows distribution (将游戏打包发布给玩家运行)',
    'job': 'Start, list or retrieve background jobs',
}
PASSTHROUGH = tuple(TOOLS)
SUBTOOLS = {('package', 'audit'): 'audit', ('package', 'crash'): 'crash', ('trial', 'brief'): 'brief'}
PROJECT = set(BACKGROUND) | {'sim', 'cinema'}
RUNTIME = {'run', 'record', 'bench', 'review', 'sim'}
SCOPE = 'All checks provide technical and engineering diagnostics. The working model judges product quality from the request and actual output.'


def handler(name):
    return importlib.import_module('.cmd_' + name, __package__)


def runtime_options(command):
    module = handler(command)
    return {k: v for k, v in native_options().items() if k not in module.RESERVED} | module.EXTRA


def runtime_binding(command, key, domain):
    module = handler(command)
    owner = module if key in module.EXTRA else handler('run')
    rule = option_rule(domain)
    rule.update(getattr(owner, 'BINDINGS', {}).get(key, {}))
    if module is not owner:
        rule.update(getattr(module, 'BINDINGS', {}).get(key, {}))
    return rule


def build_parser():
    parser = Parser(prog="nova", description="Nova tools. Start with nova api map. Expand several roots with nova api map ROOT ... or use --all across modules. Verify with nova api SYMBOL. nova search WORDS finds sources. nova api discover TEXT suggests candidates.",
                    epilog="nova COMMAND -h for details. Add --json for a machine-readable contract.", allow_abbrev=False)
    parser.add_argument("--version", action="store_true", help="print the source engine version as JSON")
    sub = parser.add_subparsers(dest="command", metavar="<command>")
    def register(name, *, help, **options):
        return sub.add_parser(name, help=help, description=help, allow_abbrev=False, **options)

    if not LOCAL_TOOLS and not (REPO / "SDK.json").is_file():
        register("fetch", help="verify and expand all pinned dependencies from the checkout")

        p = register("lint", help="engineering contracts, incremental clang-format and clang-tidy")
        p.add_argument("--fix", action="store_true", help="apply formatting to changed C++ lines")
        scope = p.add_mutually_exclusive_group()
        scope.add_argument("--base", default="HEAD", help="compare the working tree against this commit")
        scope.add_argument("--all", action="store_true", help="check all owned C++ files, including historical formatting")
        scope.add_argument("--staged", action="store_true", help="check staged C++ and the working-tree content boundary (pre-commit)")
        p.add_argument("--full-tidy", action="store_true", help="analyze all Dev units. By default header edits use recorded Ninja includes, falling back to all units if incomplete")

        p = register("accept", help="engineering checks")
        p.add_argument("phase", nargs="?", choices=("engineering",), default="engineering")

    p = register("build", help="build the engine and tools")
    if not LOCAL_TOOLS and not (REPO / "SDK.json").is_file():
        mode = p.add_mutually_exclusive_group()
        mode.add_argument("--sdk", action="store_true", help="build Dev and Shipping, verify and package the game SDK")
        mode.add_argument('--hooks', action='store_true', help='only inspect checkout-local core.hooksPath and show optional Git commands. No compilation or config changes')
    p.add_argument("--config", default="dev", help="dev | shipping (default dev); checkout also supports debug, profile, asan")
    p.add_argument("--target", help="CMake target (default all; shipping builds runtime and tools, --target all includes native tests)")

    p = register("doctor", help="environment and hardware self-check (环境和硬件自检)")
    p.add_argument("--json", action="store_true", help="print the full report as JSON")

    register("search", help="Find capabilities and code across engine, dependencies and project. Add --source for details.")
    for name, purpose in TOOLS.items():
        p = register(name, help=purpose)
        p.add_argument("rest", nargs=argparse.REMAINDER)
    return parser


def contract(command, rest, parser):
    machine = '--json' in rest
    path = [command]
    words = [v for v in rest if v not in ('--help', '-h', '--json')]
    name = SUBTOOLS.get((command, words[0] if words else ''), command)
    branches = {key: help_args(command, key) for parent, key in SUBTOOLS if parent == command}
    if name != command:
        path.append(words.pop(0))
        branches = {}
    module = handler(name) if name in TOOLS or name in SUBTOOLS.values() else None
    data, lines = {}, []
    if module:
        data['source'] = Path(module.__file__).relative_to(REPO).as_posix()
    if name in RUNTIME:
        parser = Parser(prog='nova ' + command, description=module.HELP)
        parser.add_argument('project', nargs='?')
        for key, domain in getattr(module, 'FLAGS', {}).items():
            parser.add_argument('--' + key, **({'action': 'store_true'} if not domain else
                {'choices': domain.split('|')} if '|' in domain else {'metavar': domain}))
        options = runtime_options(name)
        if len(words) == 1 and words[0] in options:
            key = words[0]
            rule = runtime_binding(name, key, options[key])
            source = data['source'] if key in module.EXTRA else RUN
            syntax = f'nova {command} [project] {key}={options[key]}'
            data.update(option=key, domain=options[key], binding=rule, contract_source=source)
            if key != 'input':
                if not machine:
                    syntax += '\n' + json.dumps(rule, ensure_ascii=False) + f'\nSee nova {command} -h for related options.'
                return dict(text=syntax, parameters={}, help_args={'command':help_args(command)}, **data)
        branches['input'] = help_args(command, 'input')
        if name == 'record':
            branches['recover'] = help_args(command, 'recover')
        if words and words[-1] == 'input':
            data.update(replay_help())
            if not machine:
                lines += [data['note'], json.dumps(data['example']), json.dumps(data['schema'])]
            branches = {}
        elif name == 'record' and words[-1:] == ['recover']:
            parser = Parser(prog='nova record', description=module.RECOVER_HELP)
            data['outputs'] = module.RECOVER_FIELDS
            parser.add_argument('project', nargs='?')
            parser.add_argument('action', choices=['recover'])
            branches = {}
        else:
            data['contract_source'] = RUN
            if name == 'run':
                data['config_args'] = ['api', 'nova.json']
                lines.append('nova api nova.json shows project settings and runtime overrides.')
            data['options'] = options
            data['bindings'] = {k: runtime_binding(name, k, v) for k, v in options.items()}
            if name == 'record':
                lines.append('Supply frames=N, or use retry=NAME or recover alone.')
            syntax = ['key=value', '--key=value', '--key value']
            if machine:
                data['syntax'] = syntax
            else:
                lines.append('Use ' + ', '.join(syntax) + '. ' + ' '.join(f'{k}={v}' for k, v in options.items()))
                lines.append(f'Replay format and valid JSON: nova {command} input -h.')
            lines.append(f'nova {command} OPTION -h shows one binding. Frames start at 1. spf=0 adapts sampling.')
            if name != 'sim':
                lines.append('input=FILE uses the replay seed unless seed=N overrides it.')
    elif module:
        parser = module.command_parser()
        if hasattr(module, 'help_topic'):
            parser, topic, topics, lines = module.help_topic(words, parser)
            data.update(topic)
            branches.update(topics)
        else:
            if hasattr(module, 'action_path'):
                words = module.action_path(words)
            while children(parser) and words:
                key = words.pop(0)
                if key not in children(parser):
                    raise ValueError(f'unknown {parser.prog} action {key}')
                path.append(key)
                parser = children(parser)[key]
            branches.update({key: help_args(*path, key) for key in children(parser)})
    if parser.description and (len(path) > 1 or (name == 'job' and words)):
        data.setdefault('description', parser.description)
    data['parameters'] = parameters(parser)
    if name == 'package':
        data['config_args'] = ['api', 'nova.json.package']
        lines.append('nova api nova.json.package shows recording, runtime and archive options. See nova api nova.json.graphics for mode checks.')
    if module and hasattr(module, 'RESULT_FIELDS'):
        data.setdefault('outputs', module.RESULT_FIELDS)
    if name in PROJECT:
        if not machine:
            lines.append('Explicit PROJECT comes first, then cwd with nova.json' + (', then the paired project.' if LOCAL_TOOLS else '.'))
        if 'project' in data['parameters']:
            data['parameters']['project'].update(required=False, default='cwd with nova.json, else paired project' if LOCAL_TOOLS else 'cwd with nova.json')
    if name in BACKGROUND and (name not in ('record', 'run') or 'options' in data):
        data['parameters']['--async'] = dict(type='flag', required=False, default=False)
        lines.append('--async returns status_args and wait_args. Recover lost IDs with nova job list.')
        if name == 'run':
            lines.append('Poll status_args for ctl_args (time.get) and quit_args once this engine publishes control. '
                         'Shipping and ctl=0 have no control. Profile is read-only.')
        if name == 'record':
            lines.append('Background recordings stay in the job directory.')
        branches['--async'] = help_args('job', 'wait')
    if branches:
        data['help_args'] = branches
        if not machine and 'methods' not in data:
            lines.append('Details: ' + ', '.join('nova ' + ' '.join(v[:-1]) for v in branches.values()))
    if machine:
        # Keep only context not already carried by parameter, action or method records.
        if 'schema' in data:
            return dict(text=data['note'], **data)
        if 'methods' in data or 'method' in data:
            lines = []
        parts = [parser.format_usage().strip(), parser.description, *lines, parser.epilog]
    else:
        parts = [parser.format_help().strip(), *lines, SCOPE]
    return dict(text='\n\n'.join(filter(None, parts)), **data)


def normalize(command, rest):
    """Normalize only options owned by the selected command, leaving project payloads intact."""
    if command not in RUNTIME:
        return rest
    allowed = runtime_options(command)
    module = handler(command)
    flags = getattr(module, "FLAGS", {})
    seen, result = set(), []
    config = []
    it = iter(rest)
    for item in it:
        key, sep, value = item.removeprefix('--').partition('=')
        if not item.startswith('-') and (not sep or (not result and Path(item).is_dir())):
            result.append(item)
            continue
        if key in seen:
            raise ValueError(f'duplicate option {key}')
        seen.add(key)
        if key in flags and not flags[key] and item == '--' + key:
            result.append(item)
            continue
        if not sep:
            value = next(it, '')
        if not value or value.startswith('--'):
            raise ValueError(f'{key} needs a value')
        if command == 'review' and flags.get(key):
            result.extend(['--' + key, value])
            continue
        if command == 'run' and key == 'config':
            validate_options(key, value, flags[key])
            config = ['--config', value]
            continue
        if key not in allowed:
            hint = 'use res=WIDTHxHEIGHT' if key in ('width','height') else f'see nova {command} --help'
            raise ValueError(f'unknown or reserved option {key}; {hint}')
        validate_options(key, value, allowed[key])
        prefix = '--' if key in getattr(module, 'PREFIXED', ()) else ''
        result.append(prefix + key + '=' + value)
    return config + result


def project_index(command, rest):
    return 2 if command == 'run' and rest[:1] == ['--config'] else 0


def dispatch(command, rest, *, run_started=None):
    sub = SUBTOOLS.get((command, rest[0] if rest else ''))
    if sub:
        command, rest = sub, rest[1:]
    asynchronous = command in BACKGROUND and '--async' in rest
    if asynchronous:
        rest.remove('--async')
        if '--async' in rest:
            raise ValueError('duplicate --async')
    rest = normalize(command, rest)
    index = project_index(command, rest)
    paired = REPO.parent / 'project' if LOCAL_TOOLS else None
    if paired and command == 'ctl' and not any(key.startswith(('--project','--pipe')) for key in rest):
        rest = ['--project', str(paired), *rest]
    if command in PROJECT:
        implicit = (len(rest) <= index or rest[index].startswith('-') or
                    (command in RUNTIME and '=' in rest[index] and not Path(rest[index]).is_dir()) or
                    (command == 'record' and rest == ['recover']))
        if implicit and (Path.cwd() / 'nova.json').is_file():
            rest.insert(index, str(Path.cwd()))
        elif implicit and paired:
            rest.insert(index, str(paired))
        elif implicit and (command in RUNTIME or asynchronous):
            raise ValueError('provide PROJECT or run inside a directory containing nova.json')
    if command in PROJECT and command != 'check':
        from .onboarding import native_status
        config = 'shipping' if command == 'package' else 'dev'
        if '--config' in rest and rest.index('--config') + 1 < len(rest):
            config = rest[rest.index('--config')+1]
        if config in ('dev','shipping'):
            status = native_status(config)
            if not status['ok']:
                return summary(command, 'stale-build', 4, native=status, next={'rebuild':status['rebuild_args']})
            if command == 'run':
                from .onboarding import context
                context.set(status)
    if asynchronous:
        project = rest.pop(index)
        command, rest = 'job', [project, uuid.uuid4().hex[:12], command, *rest]
    module = handler(command)
    return module.main(argparse.Namespace(command=command, rest=rest, run_started=run_started))


def main(argv, *, run_started=None):
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
        sys.stderr.reconfigure(encoding='utf-8')
    from .onboarding import context
    context.set(None)
    argv = list(argv)
    name = argv[0] if argv else 'nova'
    try:
        # A spelling has one implementation. Resolve before help, validation and dispatch.
        aliases = {'search':['api','search'], 'docs':['api'], 'capabilities':['api'], 'cook':['asset','cook'], 'audit':['package','audit'],
                   'crash':['package','crash'], 'brief':['trial','brief'], 'workspace':['new','--workspace']}
        if name in aliases:
            argv = aliases[name] + argv[1:]
        elif name == 'inspect':
            method = {'graphics':'graphics.get','scene':'scene.render'}.get(argv[1] if len(argv)>1 else '')
            if not method and not {'-h','--help'}.intersection(argv):
                raise ValueError('use nova ctl graphics.get or nova ctl scene.render')
            rest = argv[2:]
            project = rest.pop(0) if rest and '=' not in rest[0] and not rest[0].startswith('-') else '.'
            argv = ['ctl','--project',project,method or 'list',*rest]
            if not method:
                argv.append('--help')
        name = argv[0] if argv else 'nova'
        help_requested = bool({'-h','--help'}.intersection(argv))
        if help_requested or argv == ['--json']:
            root = build_parser()
            commands = children(root)
            if name in commands:
                info = contract(name, argv[1:], commands[name])
            elif name in ('--help', '-h', '--json'):
                info = dict(map_args=['api','map'], task_args=['api','discover','-h','--json'], commands={key: p.description for key,p in commands.items()},
                            help_args={k: help_args(k) for k in commands},
                            guide='../project/ENGINE-GUIDE.md' if LOCAL_TOOLS else 'ENGINE-GUIDE.md', api='nova api map', runtime='nova ctl list', background=list(BACKGROUND))
            else:
                raise ValueError(f'unknown command {name}')
            if '--json' in argv:
                if name in commands:
                    info['next'] = {'tools': ['--help', '--json']}
                return summary('nova' if name.startswith('-') else name, 'help', 0, **info)
            print(info['text'] if 'text' in info else root.format_help())
            raise SystemExit(0)
        if name in TOOLS:
            return dispatch(name, argv[1:], run_started=run_started)
        args = build_parser().parse_args(argv)
        if args.version:
            if args.command:
                raise ValueError('--version does not take a command')
            from .version import source_version
            return summary('version','ok',0,version=source_version())
        if not args.command:
            return summary('nova','usage-error',EXIT_USAGE, message='see nova --help or nova api')
        return importlib.import_module(f'.cmd_{args.command}', __package__).main(args)
    except ValueError as exc:
        return summary(name, 'usage-error', EXIT_USAGE, message=str(exc), help=f'nova {name} --help' if name in TOOLS else 'nova --help')
    except (OSError, ImportError) as exc:
        return summary(name, 'error', EXIT_ERROR, message=str(exc))
