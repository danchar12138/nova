"""One command registry for local copies, shell dispatch and progressive help."""
import argparse
import importlib
from pathlib import Path
import re
import sys
import uuid

from .common import EXIT_ERROR, EXIT_USAGE, LOCAL_TOOLS, REPO, summary
from .cmd_job import COMMANDS as BACKGROUND

# Public command, purpose and invocation. Detailed argparse contracts come from the command itself.
TOOLS = {
    "api": ("Discover modules, symbols, parameters and error codes", ""),
    "new": ("Create a blank project", "DIR [--name NAME]"),
    "check": ("Check project configuration and TypeScript", "[PROJECT]"),
    "run": ("Run or capture a frame", "[--config CONFIG] [PROJECT] [key=value ...]"),
    "ctl": ("List methods or control a running project", "[--project DIR | --pipe NAME] [list | METHOD key=value ...]"),
    "asset": ("Inspect, validate, generate or cook assets", "inspect FILE [--report JSON] | validate PATH ... [--doctor] [--report JSON] | cook PROJECT [ASSET ...] [scale=N]"),
    "world": ("Bake or measure height fields", "bake|stats"),
    "record": ("Capture replay video, mix audio or sample frames", "[PROJECT] frames=N [audio=auto|1|0] [audio-checks=FILE] [probe=FIRST:LAST:STEP] | retry=NAME | recover"),
    "shots": ("Capture project-defined views", ""),
    "cinema": ("Render at fixed times", ""),
    "look": ("Measure images or recorded frames", ""),
    "bench": ("Benchmark project performance", "[PROJECT] [runs=N] [frames=N] [windowed=0|1]"),
    "sim": ("Run deterministic simulations", "[PROJECT] [runs=N] [frames=N] [jobs=N] [seed=N] [speed=max] [out=FILE]"),
    "test": ("Run TypeScript or golden image tests", "[PROJECT] [--config CONFIG] [--filter X] [--timeout SECONDS] [--test-upscaler taa|off] [--golden] [--update-golden]"),
    "review": ("Measure project diagnostics", "[PROJECT] [frames=N] [--strict] [--no-run] [--shots FILE] [--cohort FILE]"),
    "trial": ("Record and audit project evidence; brief manages optional task input", ""),
    "package": ("Build, verify, audit or diagnose a distribution", "[PROJECT] [--out DIR] [--name NAME] [--frames N] [--also FILE] [--merge FILE] [--segment N] [--result FILE] [--verify] [--trial-delivery] [--verify-replay FILE] [--no-record] [--soak SECONDS]"),
    "job": ("Start once or retrieve a background result", "PROJECT ID COMMAND ... | status | wait [SECONDS]"),
}
PASSTHROUGH = tuple(TOOLS)
SUBTOOLS = {("package", "audit"): "audit", ("package", "crash"): "crash", ("trial", "brief"): "brief"}
PROJECT = set(BACKGROUND) | {"run", "sim", "cinema"}
RUNTIME = {
    "run": set(),
    "record": set("headless hot ctl shots shots-dir run-dir autoshot deterministic".split()),
    "bench": {"headless", "hot", "ctl"},
    "review": {"headless", "hot", "ctl", "shots", "shots-dir"},
    "sim": {"headless", "hot", "ctl", "sim", "run-dir"},
}
EXTRA = {
    "record": {"audio": "auto|1|0", "audio-checks": "FILE", "probe": "FIRST:LAST:STEP", "retry": "NAME", "fps": "1..1000"},
    "bench": {"runs": "N", "windowed": "0|1"},
    "sim": {"runs": "N", "jobs": "N", "out": "FILE"},
}
PROJECT_HINT = "PROJECT defaults to the current directory when it contains nova.json. Explicit PROJECT comes first."
SCOPE = "All checks provide technical and engineering diagnostics. The working model judges product quality from the request and actual output."


def runtime_options(command):
    source = (REPO / 'engine/app/src/run_options.def').read_text(encoding='utf-8')
    options = dict(re.findall(r'^NOVA_RUN_OPTION\("([\w-]+)", "([^"]+)"\)$', source, re.M))
    if not options:
        raise ValueError('missing native run option contracts')
    return {k: v for k, v in options.items() if k not in RUNTIME[command]} | EXTRA.get(command, {})


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError(message)


def build_parser():
    parser = Parser(prog="nova", description="Nova tools. Start with nova api or ENGINE-GUIDE.md.",
                    epilog="nova COMMAND -h for details. Add --json for a machine-readable contract.", allow_abbrev=False)
    parser.add_argument("--version", action="store_true", help="print the source engine version as JSON")
    sub = parser.add_subparsers(dest="command", metavar="<command>")
    def register(name, *, help, **options):
        return sub.add_parser(name, help=help, description=help, allow_abbrev=False, **options)

    if not LOCAL_TOOLS:
        p = register("fetch", help="initialise submodules and download prebuilt dependencies")
        p.add_argument("--vendor", action="store_true", help="write third_party/vendor/*.zip from third_party/_downloads (maintainers)")

        p = register("build", help="build the engine and tools")
        p.add_argument("--config", default="dev", help="debug | dev | profile | shipping (default dev)")
        p.add_argument("--target", help="CMake target (default all; shipping builds runtime and tools, --target all includes native tests)")

        p = register("lint", help="engineering contracts, incremental clang-format and clang-tidy")
        p.add_argument("--fix", action="store_true", help="apply formatting to changed C++ lines")
        scope = p.add_mutually_exclusive_group()
        scope.add_argument("--base", default="HEAD", help="compare the working tree against this commit")
        scope.add_argument("--all", action="store_true", help="check all owned C++ files, including historical formatting")
        scope.add_argument("--staged", action="store_true", help="check staged C++ and the working-tree content boundary (pre-commit)")
        p.add_argument("--full-tidy", action="store_true", help="analyze all Dev translation units")

        p = register("accept", help="engineering checks")
        p.add_argument("phase", nargs="?", choices=("engineering",), default="engineering")

    p = register("doctor", help="environment and hardware self-check")
    p.add_argument("--json", action="store_true", help="print the full report as JSON")

    for name, (purpose, usage) in TOOLS.items():
        p = register(name, help=purpose, usage="nova " + name + " " + usage)
        p.add_argument("rest", nargs=argparse.REMAINDER)
    return parser


def children(parser):
    action = next((a for a in parser._actions if isinstance(a, argparse._SubParsersAction)), None)
    return action.choices if action else {}


def contract(command, rest, parser):
    from .cmd_api import USAGE
    from .cmd_asset import GEN_OPTIONS
    from .cmd_ctl import METHODS
    from .cmd_cinema import command_parser as cinema
    from .cmd_look import command_parser as look
    from .cmd_shots import command_parser as shots
    from .cmd_world import command_parser as world
    from .cmd_trial import command_parser as trial
    from .cmd_brief import command_parser as brief
    factories = dict(cinema=cinema, look=look, shots=shots, world=world, trial=trial, brief=brief)
    name = SUBTOOLS.get((command, rest[0] if rest else ''), command)
    lines = []
    if name in factories:
        p = factories[name]()
        if rest and rest[0] in children(p):
            p = children(p)[rest[0]]
        lines.append(p.format_help().strip())
    elif command == 'api':
        lines.append(USAGE + '\nNo arguments lists live modules. Search requires every word. Batch resolves up to 32 symbols in one compiler pass.')
    else:
        lines.append(parser.format_usage().strip())
    data = {}
    if command in PROJECT and name == command:
        lines.append(PROJECT_HINT)
    if command in BACKGROUND and name == command:
        lines.append('--async starts a job and returns status_args and wait_args. Background recordings stay in the job directory.')
    if command in RUNTIME:
        data['options'] = runtime_options(command)
        lines.append('key=value, --key=value or --key value. ' + ' '.join(f'{k}={v}' for k,v in data['options'].items()))
        lines.append('spf=0 adapts sampling. Replay frames start at 1. ' +
                     ('Simulation varies the seed from seed=N (default 1).' if command == 'sim' else
                      'input=FILE uses the replay seed unless seed=N overrides it.'))
    if command == 'ctl':
        data['methods'] = METHODS
        lines.extend(f'{k}  {v}' for k,v in METHODS.items())
    if command == 'asset':
        lines.append('nova asset gen GENERATOR REQUEST.json ' + ' '.join(f'[{k} {v}]' if v else f'[{k}]' for k,v in GEN_OPTIONS.items()))
        lines.append('Use a trusted generator. Request JSON needs id, type (model|texture|audio) and prompt. '
                     'Read stdin JSON including output_dir. Print {"ok":true,"files":[{"path":"relative-file"}]} last. '
                     'Only new staging and assets/generated/ID directories are accepted. Staging is retained.')
    if command == 'new' and not LOCAL_TOOLS:
        lines.append('nova new --workspace DIR [--name NAME] copies a local runtime and empty project outside this checkout.')
    if command == 'trial':
        lines.append('nova trial brief PROJECT REQUEST | --input-file FILE | --check. Trial history uses brief.json.')
    if command == 'package':
        lines.append('nova package audit --package DIR [--out FILE] | nova package crash symbolize REPORT --pdb FILE_OR_DIR [--out FILE]')
        lines.append('--no-record reuses only intact recordings with matching inputs. Replay verification records through the last check.')
    if command == 'run':
        lines.append('autoshot=N saves frame N. frames=M sets the end, otherwise autoshot ends the run. '
                     'shots cannot overlap autoshot. For a window size use res=1280x720.')
    if command == 'job':
        lines.append('Supported commands: ' + ', '.join(BACKGROUND))
    if command == 'record':
        lines.append('Default silent. audio=auto mixes an initialized AudioSystem, 1 requires it, 0 forces silence. Mix requires 60 Hz and default entry/speed. Full recording writes PNG, MP4 and capture.json, plus WAV and embedded AAC with mixing. Probe writes samples only. Recover rolls back interrupted publication. retry=NAME reuses saved frames after encoding failure.')
    if command == 'test':
        lines.append('Timeout covers the whole TS process. ' + ('Select a project.' if LOCAL_TOOLS else 'Outside a project no argument runs engine tests.'))
    return dict(text='\n\n'.join(lines + [SCOPE]), **data)


def normalize(command, rest):
    """Normalize only options owned by the selected command, leaving project payloads intact."""
    if command not in RUNTIME:
        return rest
    allowed = runtime_options(command)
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
        if command == 'review' and item in ('--strict', '--no-run'):
            result.append(item)
            continue
        if not sep:
            value = next(it, '')
        if not value or value.startswith('--'):
            raise ValueError(f'{key} needs a value')
        if command == 'review' and key in ('shots', 'cohort'):
            result.extend(['--' + key, value])
            continue
        if command == 'run' and key == 'config':
            config = ['--config', value]
            continue
        if key not in allowed:
            hint = 'use res=WIDTHxHEIGHT' if key in ('width','height') else f'see nova {command} --help'
            raise ValueError(f'unknown or reserved option {key}; {hint}')
        prefix = '--' if command == 'sim' and key in ('frames','runs','jobs','out','seed','speed') else ''
        result.append(prefix + key + '=' + value)
    return config + result


def dispatch(command, rest):
    if command == 'new' and '--workspace' in rest:
        if LOCAL_TOOLS:
            raise ValueError('create an independent workspace from the engine checkout')
        rest.remove('--workspace')
        p = Parser(prog='nova new --workspace', allow_abbrev=False)
        p.add_argument('directory')
        p.add_argument('--name')
        return importlib.import_module('.cmd_workspace', __package__).main(p.parse_args(rest))
    sub = SUBTOOLS.get((command, rest[0] if rest else ''))
    if sub:
        command, rest = sub, rest[1:]
    asynchronous = command in BACKGROUND and '--async' in rest
    if asynchronous:
        rest.remove('--async')
        if '--async' in rest:
            raise ValueError('duplicate --async')
    rest = normalize(command, rest)
    index = 2 if command == 'run' and rest[:1] == ['--config'] else 0
    if command in PROJECT:
        implicit = (len(rest) <= index or rest[index].startswith('-') or
                    (command in RUNTIME and '=' in rest[index] and not Path(rest[index]).is_dir()) or
                    (command == 'record' and rest == ['recover']))
        if implicit and (Path.cwd() / 'nova.json').is_file():
            rest.insert(index, str(Path.cwd()))
        elif implicit and (command in RUNTIME or asynchronous):
            raise ValueError('provide PROJECT or run inside a directory containing nova.json')
    if asynchronous:
        command, rest = 'job', [rest[0], uuid.uuid4().hex[:12], command, *rest[1:]]
    module = importlib.import_module(f'.cmd_{command}', __package__)
    return module.main(argparse.Namespace(command=command, rest=rest))


def main(argv):
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
        sys.stderr.reconfigure(encoding='utf-8')
    argv = list(argv)
    name = argv[0] if argv else 'nova'
    try:
        # A spelling has one implementation. Resolve before help, validation and dispatch.
        aliases = {'docs':['api'], 'capabilities':['api'], 'cook':['asset','cook'], 'audit':['package','audit'],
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
            if name in TOOLS:
                info = contract(name, argv[1:], commands[name])
            elif name in commands:
                info = dict(text=commands[name].format_help())
            elif name.startswith('-'):
                info = dict(commands={key: p.description for key,p in commands.items()},
                            guide='ENGINE-GUIDE.md', api='nova api', runtime='nova ctl list', background=list(BACKGROUND))
            else:
                raise ValueError(f'unknown command {name}')
            if '--json' in argv:
                return summary('nova' if name.startswith('-') else name, 'help', 0, **info)
            print(info['text'] if 'text' in info else root.format_help())
            raise SystemExit(0)
        if name in TOOLS:
            return dispatch(name, argv[1:])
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
        return summary(name, 'usage-error', EXIT_USAGE, message=str(exc), help=f'nova {name} --help')
    except (OSError, ImportError) as exc:
        return summary(name, 'error', EXIT_ERROR, message=str(exc))
