"""Read the selected handler's parser or native field bindings without running a project."""
import argparse
import json
import sys
import re

from .common import REPO


class UsageError(ValueError):
    pass


def read_json(path, *, with_text=False):
    text = path.read_text(encoding='utf-8-sig')
    value = json.loads(text)
    return (text, value) if with_text else value


class Parser(argparse.ArgumentParser):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **{'allow_abbrev': False, **kwargs})

    def parse_known_args(self, args=None, namespace=None):
        seen = set()
        for arg in args or ():
            key = arg.partition('=')[0]
            action = self._option_string_actions.get(key)
            if action is not None and not isinstance(action, argparse._AppendAction):
                if action.dest in seen:
                    self.error(f'duplicate option {key}')
                seen.add(action.dest)
        return super().parse_known_args(args, namespace)

    def error(self, message):
        raise UsageError(message)


BACKGROUND = ('check', 'run', 'test', 'record', 'review', 'trial', 'package', 'shots', 'bench')


def help_args(*path):
    return [*path, '-h', '--json']


def children(parser):
    return next((a.choices for a in parser._actions if isinstance(a, argparse._SubParsersAction)), {})


def parameters(parser):
    result = {}
    for a in parser._actions:
        if isinstance(a, (argparse._HelpAction, argparse._SubParsersAction)) or a.help == argparse.SUPPRESS:
            continue
        name = a.option_strings[-1] if a.option_strings else a.dest
        info = dict(required=a.required and a.nargs not in ('?', '*'),
                    type='flag' if a.nargs == 0 else getattr(a.type, '__name__', 'str'),
                    positional=not a.option_strings)
        if a.nargs is not None:
            info['count'] = a.nargs
        if a.default is not None and a.default != argparse.SUPPRESS:
            info['default'] = json.loads(json.dumps(a.default, default=str))
        if a.choices is not None:
            info['choices'] = list(a.choices)
        if isinstance(a, argparse._AppendAction):
            info['repeatable'] = True
        if a.help:
            info['description'] = a.help
        result[name] = info
    for group in parser._mutually_exclusive_groups:
        keys = [a.option_strings[-1] if a.option_strings else a.dest for a in group._group_actions]
        for key in keys:
            if key in result:
                result[key]['excludes'] = [k for k in keys if k != key]
    return result


RUN = 'native/app/src/run_options.def'
CONTROL = 'native/app/src/ctl.def'
REPLAY = 'native/input/src/replay.def'
PROJECT_FIELDS = 'native/app/src/project_options.def'
NATIVE_FILES = (RUN, CONTROL, REPLAY, PROJECT_FIELDS)


def native_fields(path, root=REPO):
    text = (root / path).read_text(encoding='utf-8').strip()
    return json.loads(text.removeprefix('R"nova(').removesuffix(')nova"'))


def native_options(root=REPO):
    result = {}
    for line in (root / RUN).read_text(encoding='utf-8').splitlines():
        match = re.fullmatch(r'NOVA_RUN_OPTION\(\w+, "([\w-]+)", "([^"]+)"\)', line)
        if not match or match[1] in result:
            raise ValueError(f'invalid native binding: {line}')
        result[match[1]] = match[2]
    if not result:
        raise ValueError('missing native run options')
    return result


def option_rule(domain):
    if match := re.fullmatch(r'(uint|number):(\d+)\.\.(\d*)', domain):
        return dict(type=match[1], min=int(match[2]), max=int(match[3] or 2**64 - 1))
    if '|' in domain and domain != 'FACTOR|max':
        return dict(type='string', choices=domain.split('|'))
    return dict(type='string', format=domain)


def validate(name, value, rule):
    kind = rule['type']
    valid = ((kind == 'string' and isinstance(value, str)) or (kind == 'boolean' and type(value) is bool)
             or (kind == 'array' and isinstance(value, list)) or kind == 'json'
             or (kind == 'uint' and type(value) is int and 0 <= value < 2**64)
             or (kind == 'number' and type(value) in (int, float) and abs(value) <= sys.float_info.max))
    if (not valid or ('min' in rule and value < rule['min']) or ('max' in rule and value > rule['max'])
            or ('choices' in rule and value not in rule['choices'])):
        raise ValueError(f'{name} expects {rule}')
    if kind == 'array' and 'items' in rule:
        for i, item in enumerate(value):
            validate(f'{name}[{i}]', item, rule['items'])
        if rule.get('unique') and len(value) != len(set(value)):
            raise ValueError(f'{name} expects unique entries')


PACKAGE_FRAMES = 90
PACKAGE_RUNTIME = ('streamline', 'fsr')


def project_source(section):
    return 'tools/nova_tools/contracts.py' if section in ('package', 'graphics') else PROJECT_FIELDS


def project_fields(root=REPO):
    options = native_options(root)
    sections = native_fields(PROJECT_FIELDS, root)
    for fields in sections.values():
        for rule in fields.values():
            if 'run' in rule and 'type' not in rule:
                rule.update(option_rule(options[rule['run']]))
    # These settings are consumed by the release tool, never by the native project parser.
    sections['graphics'] = dict(modes=dict(type='array', items=dict(type='string', choices=sections['render']['mode']['choices']),
        unique=True, description='Record and verify each mode. Include render.mode (raster by default).'))
    sections['package'] = {
        'frames': dict(**option_rule(options['frames']), default=PACKAGE_FRAMES, unit='simulation frames',
                       description='Default recording duration and minimum startup check. --frames overrides recording. Longer default runs extend the check.'),
        'record': dict(type='array', items=dict(type='array', items=dict(type='string', format='key=value')),
                       example=[['mode=pt', 'frames=120']], reserved=['run-dir', 'hot'],
                       description='Extra source runs to collect shaders and models. Use run options. For a checked input path use --verify-replay.'),
        'runtime': dict(type='array', items=dict(type='string', choices=list(PACKAGE_RUNTIME)), unique=True,
                        default=list(PACKAGE_RUNTIME), description='Vendor runtimes to ship. [] omits both.'),
        'include': dict(type='array', items=dict(type='string'), description='Extra project-relative globs applied after exclusions.'),
        'exclude': dict(type='array', items=dict(type='string'), description='Exclude resources from the package (打包时排除资源) by project-relative path pattern, before include.'),
        'icon': dict(type='string', description='Exported application icon (程序图标), project-relative .ico path.'),
        **{key: dict(type='string', description='Executable version information.') for key in ('description', 'version', 'company', 'copyright')},
    }
    return sections


def validate_record(path, runs, rule):
    options = native_options()
    for i, args in enumerate(runs):
        seen = set()
        for j, arg in enumerate(args):
            name = f'{path}[{i}][{j}]'
            key, _, value = arg.partition('=')
            if key in rule['reserved'] or key not in options or not value or key in seen:
                raise ValueError(f'{name} expects a unique run key=value, got {key!r}. See nova run -h')
            seen.add(key)
            try:
                validate_options(key, value, options[key])
            except ValueError as exc:
                raise ValueError(f'{name} {exc}') from exc


def validate_project(doc):
    sections = project_fields()
    for section, fields in sections.items():
        values = doc.get(section, {})
        if not isinstance(values, dict):
            raise ValueError(f'{section} must be an object')
        for key, value in values.items():
            path = f'{section}.{key}'
            if key not in fields:
                if section == 'render':  # Script extensions are passed through renderConfig.extra.
                    continue
                raise ValueError(f'unknown field {path}; see nova api nova.json.{section}')
            rule = fields[key]
            if 'removed' in rule:
                raise ValueError(f"{path} was removed; {rule['removed']}")
            if ('literal' in rule and value == rule['literal']) or (rule.get('acceptBoolean') and type(value) is bool):
                continue
            try:
                validate(path, value, rule)
                if path == 'package.record':
                    validate_record(path, value, rule)
            except ValueError as exc:
                raise ValueError(f'{exc}; see nova api nova.json.{path}') from exc
    return sections


def validate_options(key, value, domain):
    rule = option_rule(domain)
    if domain == 'WIDTHxHEIGHT':
        parts = value.split('x')
        if len(parts) != 2 or any(not v.isascii() or not v.isdecimal() for v in parts):
            raise ValueError(f'{key} expects {domain}')
        window = project_fields()['window']
        for axis, part in zip(('width', 'height'), parts):
            validate(f'{key}.{axis}', int(part), window[axis])
        return
    if rule['type'] == 'uint':
        if not value.isascii() or not value.isdecimal():
            raise ValueError(f'{key} expects {domain}')
        value = int(value)
    elif rule['type'] == 'number':
        value = float(value)
    validate(key, value, rule)


def replay_help():
    schema = native_fields(REPLAY)
    # A round-trip probe for the wire format, independent of any project action or key mapping.
    first = schema['timing']['frame']['min']
    sample = dict(version=schema['file']['version']['min'], events=[
        dict(frame=first, type='key', key='Space', down=True),
        dict(frame=first + 1, type='key', key='Space', down=False)], checks=[])
    return dict(schema=schema, example=sample, source=REPLAY,
                note='input and record-input resolve from the project root. Use input=replay.json for project/replay.json. Use simulation frames. Mouse x/y are paired client pixels. Supply both client dimensions or neither. '
                     'Live input.send takes the events without frame. Replay checks execute trusted project expressions.')
