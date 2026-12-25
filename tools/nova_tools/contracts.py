"""Read the selected handler's parser or native field bindings without running a project."""
import argparse
import json
import sys
import re

from .common import REPO


class UsageError(ValueError):
    pass


def read_json(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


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


BACKGROUND = ('check', 'test', 'record', 'review', 'trial', 'package', 'shots', 'bench')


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


RUN = 'engine/app/src/run_options.def'
CONTROL = 'engine/app/src/ctl.def'
REPLAY = 'engine/input/src/replay.def'
PROJECT_FIELDS = 'engine/app/src/project_options.def'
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


def project_fields(root=REPO):
    options = native_options(root)
    sections = native_fields(PROJECT_FIELDS, root)
    for fields in sections.values():
        for rule in fields.values():
            if 'run' in rule and 'type' not in rule:
                rule.update(option_rule(options[rule['run']]))
    return sections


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
                note='Use simulation frames. Mouse x/y are paired client pixels. Supply both client dimensions or neither. '
                     'Live input.send takes the events without frame. Replay checks execute trusted project expressions.')
