"""Follow public routes and compare their claims with real consumers."""
import contextlib
import io
import json
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from . import cli, cmd_api, cmd_ctl, cmd_job, cmd_workspace, contracts
from .common import REPO
from .engine_run import exe_path, run_engine


class Discovery(unittest.TestCase):
    def invoke(self, *args, expected=0):
        with contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(cli.main(list(args)), expected, (args, output.getvalue()))
        result = json.loads(output.getvalue())
        self.assertEqual(result['exit'], expected)
        return result

    def test_project_relative_replay_and_capture_conflicts_offer_concrete_replacements(self):
        from . import cmd_run
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory(dir=Path.cwd() / 'build') as folder:
            project = Path(folder).resolve()
            path = project / 'replay.json'
            path.touch()
            for args, replacement in [(['input=' + path.relative_to(Path.cwd()).as_posix()], 'input=replay.json'),
                                      (['autoshot=15','shots-dir=proof'], 'shots=15:15:1:frame')]:
                with contextlib.redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(cmd_run.main(SimpleNamespace(rest=[str(project), *args])), 5)
                self.assertEqual(json.loads(out.getvalue())['replace'], {args[0]: replacement})

    def test_every_disclosed_help_path_is_executable_without_dispatch(self):
        with patch.object(cli, 'dispatch', side_effect=AssertionError('help dispatched')):
            root = self.invoke('--help', '--json')
            self.assertEqual(root['commands'].keys(), root['help_args'].keys())
            queue = list(root['help_args'].values())
            visited = set()
            while queue:
                args = queue.pop()
                if tuple(args) in visited:
                    continue
                visited.add(tuple(args))
                result = self.invoke(*args)
                self.assertEqual(result['result'], 'help')
                self.assertIsInstance(result['parameters'], dict)
                self.assertEqual(result['next']['tools'], ['--help', '--json'])
                queue.extend(result.get('help_args', {}).values())
            for method in cmd_ctl.methods():
                self.assertIn(('ctl', method, '-h', '--json'), visited)

    def test_empty_help_and_fresh_project_offer_the_same_recovery_routes(self):
        from .onboarding import introduction
        root = self.invoke()
        with tempfile.TemporaryDirectory() as temp:
            start = introduction(Path(temp))
            new = self.invoke('new', str(Path(temp) / 'empty'))
            self.assertTrue(Path(new['guide']).is_file())
        for key in ('map_args', 'all_args', 'task_args', 'expand'):
            self.assertEqual(root[key], start[key])
            self.assertEqual(root[key], new[key])
        self.assertEqual(root['all_args'], ['api', '--all'])
        self.assertIn('discover', root['expand'])
        self.assertIn('--source', root['expand'])
        self.assertIn('api --all', cli.build_parser().description)

    def test_machine_help_preserves_constraints_without_repeating_the_method_table(self):
        catalog = self.invoke('ctl', '-h', '--json')
        method = self.invoke(*catalog['help_args']['time.step'])
        self.assertNotIn(method['description'], catalog['text'])
        self.assertEqual(catalog['methods']['time.step'], method['description'])
        recording = self.invoke('record', '-h', '--json')
        self.assertIn('job list', recording['text'])
        self.assertIn('replay seed', recording['text'])
        self.assertIn('audio=auto', recording['text'])
        self.assertIn('key=value', recording['syntax'])
        rule = recording['bindings']['audio']
        self.assertEqual(rule['default'], 'auto')
        self.assertEqual(rule['mix']['speed'], ['1', 'max'])
        self.assertEqual(rule['mix']['sample_frames_per_step'] * rule['mix']['fps'], rule['mix']['sample_rate'])
        self.assertNotIn('mix', recording['options'])
        symbol, = self.invoke(*rule['lookup_args'])['matches']
        self.assertIn('capture_fill_frames', symbol['doc'])

    def test_unrelated_command_is_not_imported_and_invalid_routes_do_not_succeed(self):
        with patch.dict('sys.modules', {'nova_tools.cmd_world': None, 'nova_tools.cmd_job': None}):
            self.invoke('api', '-h', '--json')
            self.invoke('run', '-h', '--json')
        for path in [('ctl', 'missing'), ('asset', 'missing'), ('world', 'missing'), ('package', 'crash', 'oops'), ('job', 'oops')]:
            error = self.invoke(*path, '-h', '--json', expected=5)
            self.assertEqual(self.invoke(*error['next']['help'])['result'], 'help')
        typo = self.invoke('recrod', expected=5)
        self.assertEqual(typo['help'], 'nova --help')
        self.assertIn('record', self.invoke(*typo['next']['tools'])['commands'])

    def test_control_registry_reaches_native_and_script_handlers(self):
        registry = cmd_ctl.methods()
        source = (REPO / 'native/app/src/run.cpp').read_text(encoding='utf-8')
        native = source.split('auto handleCtl =', 1)[1].split('method.at("script")', 1)[0]
        script = (REPO / 'engine/debug.ts').read_text(encoding='utf-8')
        self.assertEqual({k for k, v in registry.items() if not v['script']}, set(re.findall(r'm == "([\w.]+)"', native)))
        self.assertEqual({k for k, v in registry.items() if v['script']}, set(re.findall(r'case "([\w.]+)":', script)) - {'replay.check'})
        for method, spec in registry.items():
            self.assertEqual(self.invoke('ctl', method, '-h', '--json')['fields'], spec['fields'])
            for key, rule in spec['fields'].items():
                if 'default' in rule:
                    contracts.validate(key, rule['default'], rule)
        with patch.object(cmd_ctl.CtlClient, 'connect_project', side_effect=AssertionError('connected')):
            for args in [('scene.render', 'limit=501'), ('time.step', 'frames=0'), ('time.scale', 'value=true'),
                         ('param.set', 'key=x'), ('graphics.get', 'foo=1'), ('reload', 'what=wrong')]:
                self.invoke('ctl', *args, expected=5)

    def test_named_blank_and_workspace_use_the_same_parser(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'space name'
            self.invoke('new', str(path), '--name', 'trial')
            self.assertEqual(json.loads((path / 'nova.json').read_text())['name'], 'trial')
            with patch.object(cmd_workspace, 'prepare', return_value={}) as prepare:
                self.invoke('new', '--workspace', str(path), '--name', 'trial')
                prepare.assert_called_once_with(str(path), 'trial')
            self.invoke('new', str(path), '--typo', expected=5)

    def test_copy_has_self_contained_public_help(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            tools = (p.relative_to(REPO) for p in (REPO / 'tools/nova_tools').glob('*.py') if not p.name.startswith('test_'))
            for rel in [*tools, *contracts.NATIVE_FILES]:
                (root / rel).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(REPO / rel, root / rel)
            (root / 'local-tools.json').write_text('{}')
            # Isolate the interpreter from the checkout, site packages and PYTHONPATH.
            script = """
import sys, json, io, contextlib
sys.path.insert(0, 'tools')
from nova_tools import cli
with contextlib.redirect_stdout(io.StringIO()) as out:
    assert cli.main(['-h', '--json']) == 0
root = json.loads(out.getvalue())
for route in root['help_args'].values():
    with contextlib.redirect_stdout(io.StringIO()) as out:
        assert cli.main(route) == 0, route
    info = json.loads(out.getvalue())
    assert info['result'] == 'help'
    if route[0] in ('run', 'test', 'shots'):
        assert info['parameters']['--config']['choices'] == ['dev', 'shipping']
with contextlib.redirect_stdout(io.StringIO()) as out:
    assert cli.main(['api', 'nova.json.render.quality']) == 0
assert 'balanced' in json.loads(out.getvalue())['rule']['choices']
print(json.dumps(list(root['commands'])))
"""
            names = json.loads(subprocess.check_output([sys.executable, '-IS', '-c', script], cwd=root))
            self.assertEqual(set(names), {'doctor', 'build', 'search', *cli.TOOLS})
            self.assertFalse((root / '.nova').exists())

    def test_job_list_recovers_local_requests_without_observing_or_launching(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(cmd_job, 'launch', side_effect=AssertionError('launched')):
            project = Path(temp).resolve() / 'probe'
            self.invoke('new', str(project))
            listing = ['job', 'list', str(project)]
            self.assertEqual(self.invoke(*listing)['total'], 0)
            self.assertFalse((project / '.nova').exists())
            root = cmd_job.directory(project, 'probe')
            root.mkdir(parents=True)
            cmd_job.publish(root / 'request.json', dict(command=['check'], pid=1234, started=1))
            self.assertEqual(self.invoke(*listing)['jobs'][0]['state'], 'unconfirmed')
            cmd_job.publish(root / 'report.json', dict(result='ok', exit=0))
            cmd_job.publish(root / 'done.json', dict(finished=2, outcome='ok', command_exit=0))
            row = self.invoke(*listing, '--limit', '1')['jobs'][0]
            self.assertEqual(row['state'], 'finished')
            self.assertFalse((root / 'observed').exists())
            self.assertEqual(self.invoke(*row['status_args'])['id'], 'probe')
            self.assertTrue((root / 'observed').exists())
            cmd_job.publish(root / 'report.json', dict(result='error', exit=1))
            self.invoke(*row['wait_args'], expected=1)
            self.invoke(*listing, '--limit', '0', expected=5)
            self.invoke('job', str(project), 'invalid', 'record', '--fps', '1001', expected=5)

    def test_declaration_navigation_and_misses(self):
        result = cmd_api.lookup(['PointLight', 'SpotLight.angle', 'search 键盘', 'search 射线', 'search 照明', 'search 聚光灯', 'PointLight.unknown'])
        light, angle, *rest = result['results']
        nav = light['matches'][0]['next']
        self.assertEqual(nav['constructor'], ['api', 'PointLight.constructor'])
        self.assertIn('radians', angle['matches'][0]['owner_summary'])
        for row, expected in zip(rest[:-1], ('input', 'Raycaster', 'PointLight', 'SpotLight'), strict=True):
            with self.subTest(query=row['query']):
                self.assertIn(['api', expected], [match['lookup_args'] for match in row['matches']])
        self.assertEqual(rest[-2]['matches'][0]['lookup_args'], ['api', 'SpotLight'])
        self.assertEqual(rest[-1]['next']['members'], nav['members'])
        first = self.invoke(*nav['members'], '--limit', '2')
        second = self.invoke(*first['next']['page'])
        self.assertEqual(second['offset'], 2)
        self.assertEqual(self.invoke(*first['matches'][0]['lookup_args'])['mode'], 'exact')
        self.assertEqual(self.invoke('api', 'batch', 'QzxGone', 'QzxAlsoGone')['result'], 'no-match')

    def test_release_discovery_leads_to_the_same_rules_as_check_and_package(self):
        from .cmd_check import check_nova_json
        from .cmd_package import graphics_config, recording_sets, startup_frames
        help_info = self.invoke('package', '-h', '--json')
        release = self.invoke(*help_info['config_args'])
        self.assertEqual(startup_frames({}), release['fields']['frames']['default'])
        row = self.invoke('api', 'search', 'nova.json.package.record')['matches'][0]
        rule = self.invoke(*row['lookup_args'])
        self.assertEqual(rule['field'], 'package.record')
        self.assertEqual(row['source'], rule['source'])
        self.assertTrue((REPO / rule['source']).is_file())
        self.assertIn('frames', self.invoke(*rule['next']['run'])['bindings'])
        extra = rule['rule']['example']
        self.assertEqual(recording_sets({'package': {'record': extra}}), [[], *extra])
        with tempfile.TemporaryDirectory() as folder:
            project = Path(folder)
            for key, value in [('record', ['mode=pt']), ('record', [['frames=0']]), ('record', [['mode=invalid']]),
                               ('record', [['frames=3', 'frames=4']]), ('record', [['run-dir=test']]),
                               ('record', [['res=9x0']]), ('frmaes', 32), ('runtime', ['fsr', 'fsr']), ('include', 'glob')]:
                doc = {'package': {key: value}}
                (project / 'nova.json').write_text(json.dumps(doc), encoding='utf8')
                with self.subTest(key=key, value=value), self.assertRaises(ValueError) as error:
                    graphics_config(doc)
                self.assertIn(str(error.exception), check_nova_json(project)[0]['message'])
                self.assertIn('nova api nova.json.package', str(error.exception))

    def test_shadow_diagnosis_reaches_actual_snapshot_and_light_fields(self):
        search, method, fields, maps, light, softness, hidden = cmd_api.lookup([
            'search 阴影闪烁', 'Renderer.graphicsSnapshot', 'GraphicsSnapshot', 'GraphicsSnapshot.shadowMaps',
            'DirectionalLight.shadow', 'DirectionalLight.shadow.softness', 'Renderer.collectGraphics'])['results']
        self.assertTrue({'Renderer.graphicsSnapshot', 'DirectionalLight.shadow'} <= {m['name'] for m in search['matches']})
        self.assertIn('GraphicsSnapshot', method['matches'][0]['related'])
        self.assertIn('GraphicsSnapshot.shadowMaps', method['matches'][0]['related'])
        self.assertEqual(fields['matches'][0]['next']['members'], ['api', '--members', 'GraphicsSnapshot'])
        measured = maps['matches'][0]
        self.assertIn('texelMeters: number', measured['signature'])
        self.assertIn('import type { GraphicsSnapshot }', measured['import'])
        self.assertIn('DirectionalLight.shadow', measured['related'])
        self.assertEqual(light['matches'][0]['next']['members'], ['api', '--members', 'DirectionalLight.shadow'])
        self.assertIn('DirectionalShadowMaps', softness['matches'][0]['related'])
        self.assertEqual(hidden['matches'], [])

    def test_natural_requests_distinguish_partial_evidence_from_complete_matches(self):
        requests = ['修改了哪些顶点', '网格局部更新', '怎么录制带声音的视频', '移动相机', '画面远景闪烁',
                    '怎么绘制中文文字', '查看碰撞形状', '运动模糊', '顶层谜题', '何以解忧', '如何全屏并录制带声音的视频']
        results = cmd_api.lookup(requests + ['search ' + q for q in requests])['results']
        for plain, explicit in zip(results, results[len(requests):]):
            self.assertEqual(plain['matches'], explicit['matches'])
            self.assertEqual(plain.get('partial'), explicit.get('partial'))
            if plain.get('partial'):
                for match in plain['matches']:
                    self.assertTrue(match['matched'])
                    for term in match['matched']:
                        self.assertGreaterEqual(len(term), 2)
                        self.assertIn(term, plain['query'])
        changed, update, video, camera, temporal, text, shape, blur, short, unknown, compound = results[:len(requests)]
        self.assertEqual(changed['matches'][0]['name'], 'BufferAttribute.changesSince')
        self.assertEqual(set(changed['matches'][0]['matched']), {'修改', '顶点'})
        self.assertEqual(update['matches'][0]['name'], 'BufferAttribute.markUpdated')
        self.assertNotIn('partial', update)
        self.assertEqual(video['matches'][0]['matched'], ['录制', '视频'])
        self.assertEqual(video['matches'][0]['name'], 'record')
        self.assertEqual([r['matches'][0]['name'] for r in [camera, temporal, text, shape, blur]],
                         ['Camera', 'TemporalResolve', 'UI.loadFont', 'BodyShape', 'MotionBlur'])
        self.assertEqual([short['total'], unknown['total']], [0, 0])
        self.assertEqual({r['name'] for r in compound['matches']}, {'record', 'nova.json.window.mode'})
        related = cmd_api.lookup('细线在远景看着总是闪烁')['matches']
        self.assertTrue({'Renderer.antialiasing', 'TemporalResolve'} <= {m['name'] for m in related})
        scoped = cmd_api.lookup(requests[2], module='scene')
        self.assertEqual(scoped['matches'], [])
        page = self.invoke('api', requests[-1], '--limit', '1')
        self.assertEqual(page['result'], 'partial')
        second = self.invoke(*page['next']['page'])
        self.assertEqual(page['matches'] + second['matches'], compound['matches'])
        self.assertIn('audio', self.invoke(*video['matches'][0]['lookup_args'])['bindings'])

    def test_option_search_reuses_dispatch_domains_and_focused_help(self):
        queries = {'branch':'bench.branch', '同输入对照':'bench.branch', 'set-at':'run.set-at',
                   '定帧改参':'run.set-at', '混音断言':'record.audio-checks', '抽帧':'record.probe', 'record set-at':'record.set-at', 'record.audio':'record.audio',
                   'bench branch':'bench.branch', 'branch=12:render.reflectionSamples=4':'bench.branch', 'audio-checks':'record.audio-checks', 'sim.jobs':'sim.jobs'}
        requests = ['search ' + q for q in queries]
        for model in ('off', ''):
            with patch.dict('os.environ', NOVA_API_MODEL=model):
                rows = cmd_api.lookup(requests)['results']
            for row, expected in zip(rows, queries.values()):
                best = row['matches'][0]
                self.assertEqual(best['name'], expected, row['query'])
                command, key = expected.split('.')
                self.assertEqual(best['kind'], 'option')
                topic = self.invoke(*best['lookup_args'])
                self.assertEqual(topic['option'], key)
                self.assertEqual(topic['binding'], self.invoke(command, '-h', '--json')['bindings'][key])
                self.assertEqual(topic['domain'], cli.runtime_options(command)[key])
                self.assertNotIn('options', topic)
        for q in ('record.shots-dir', 'bench.set-at', 'review.mix', 'sim.run-dir'):
            self.assertNotIn(q, [r['name'] for r in cmd_api.lookup('search ' + q)['matches']])
        self.assertFalse(any(m['kind']=='option' for m in cmd_api.lookup('search branch',module='scene')['matches']))
        self.assertEqual(cmd_api.lookup('search input')['matches'][0]['name'], 'input')

    def test_all_runtime_options_share_their_executable_contract(self):
        options = {f'{cmd}.{key}': (cmd, key, domain) for cmd in sorted(cli.RUNTIME)
                   for key, domain in cli.runtime_options(cmd).items()}
        indexed = {}
        for row in cmd_api.discovery_rows():
            if row['kind'] != 'option':
                continue
            command, _, option = row['name'].partition('.')
            if command in cli.RUNTIME:
                indexed[row['name']] = row
            else:
                topic = self.invoke(*row['lookup_args'])
                self.assertIn(row['signature'], topic['parameters'], row)
                self.assertEqual(topic['parameters'][row['signature']]['description'], row['summary'])
        self.assertEqual(options.keys(), indexed.keys())
        contracts_by_cmd = {cmd:self.invoke(cmd, '-h', '--json')['bindings'] for cmd in cli.RUNTIME}
        for name, (cmd, key, domain) in options.items():
            item = self.invoke(*indexed[name]['lookup_args'])
            self.assertEqual(item['binding'], contracts_by_cmd[cmd][key])
            self.assertEqual(item['contract_source'], indexed[name]['source'])
            self.assertEqual(indexed[name]['signature'], f'{key}={domain}')
        for q in ('set-at', 'record set-at', 'state-log', 'bench.branch', 'audio-checks'):
            self.assertEqual(cmd_api.lookup('search ' + q)['total'], 1)

    def test_search_routes_reach_the_declared_configuration_tool_and_api(self):
        start = self.invoke('api')['next']['config']
        self.assertEqual(self.invoke('run', '-h', '--json')['config_args'], start)
        catalog = self.invoke(*start)
        for section, row in catalog['sections'].items():
            self.assertEqual(self.invoke(*row['lookup_args'])['fields'], contracts.project_fields()[section])
        results = cmd_api.lookup(['search ' + word for word in ('纹理', '网格', '全屏', '录制视频')])['results']
        for result, expected in zip(results, ('TextureLoader', 'EditableMesh', 'nova.json.window.mode', 'record')):
            by_name = {r['name']: r for r in result['matches']}
            info = self.invoke(*by_name[expected]['lookup_args'])
            if expected == 'record':
                self.assertIn('audio', info['bindings'])
            elif expected.startswith('nova.json'):
                self.assertIn('fullscreen', info['rule']['choices'])
                self.assertIn('requestFullscreen', by_name)
            else:
                self.assertEqual(info['mode'], 'exact')
        self.assertFalse(any(m['kind'] == 'command' for m in cmd_api.lookup('search record', module='scene')['matches']))
        partial = self.invoke('api', 'search', '如何让游戏全屏并录制视频')
        self.assertTrue(partial['partial'])
        self.assertEqual({m['name']: m['matched'] for m in partial['matches'] if m['kind'] == 'api'},
                         {'record': ['录制视频'], 'nova.json.window.mode': ['全屏']})
        page = self.invoke('api', 'search', 'nova.json', '--limit', '2')
        self.assertEqual(self.invoke(*page['next']['page'])['offset'], 2)
        self.assertEqual(self.invoke('api', 'nova.json.render.qlty')['result'], 'no-match')
        for value in ('0x1', '1x16385', '-2x3', '5.5x2'):
            with self.assertRaises(ValueError):
                cli.normalize('run', ['res=' + value])

    def test_render_setters_link_the_same_project_rule_to_the_runtime_member(self):
        prefix = 'nova.json.render.'
        names = ['toneMapping', 'vramBudget', 'peakNits', 'paperWhiteNits', 'denoiser',
                 'virtualGeometry.backend', 'virtualTextures.backend']
        fields = self.invoke('api', 'batch', *(prefix + k for k in names))['results']
        members = [r['next']['declaration'][1] for r in fields]
        self.assertEqual(members, ['Renderer.' + k for k in names[:5]] +
                         ['VirtualGeometrySettings.backend', 'VirtualTextureSettings.backend'])
        self.assertEqual(fields[0]['rule']['run'], 'tonemap')
        self.assertEqual(fields[1]['rule']['min'], 0)
        for key, row in zip(names, self.invoke('api', 'batch', *members)['results']):
            self.assertEqual(row['matches'][0]['next']['config'], ['api', prefix + key])
        config = self.invoke('api', 'nova.json.render')
        self.assertFalse(set(config['script_fields']).intersection(config['fields']))
        with patch.object(cmd_api, 'typescript_lookup', side_effect=ValueError('syntax error')):
            rule = cmd_api.config_lookup(prefix + 'toneMapping')
            self.assertEqual(rule['rule']['run'], 'tonemap')
            self.assertEqual(rule['script_fields_unavailable'], 'syntax error')

    def test_script_settings_follow_runtime_writes_in_both_directions(self):
        prefix = 'nova.json.render.'
        render = self.invoke('api', 'nova.json.render')
        self.assertTrue({'ao', 'ssr', 'gi', 'reference', 'restir', 'virtualTextures', 'virtualGeometry'} <= set(render['script_fields']))
        section = self.invoke('api', prefix + 'ssr')
        self.assertEqual(set(section['script_fields']), {'source', 'enabled', 'maxDistance', 'maxSteps'})
        names = ['ssr.source', 'ao.radius', 'gi.counts', 'reference.maxRadiance', 'virtualTextures.lodBias',
                 'rtShadows', 'restir.candidates', 'virtualGeometry.errorPixels', 'quality']
        paths = [prefix + name for name in names]
        result = self.invoke('api', 'batch', *paths, 'Renderer.ssr', prefix + 'ssr.historyBound', prefix + 'gi.frames')
        self.assertEqual(result['unresolved'], [prefix + 'ssr.historyBound', prefix + 'gi.frames'])
        self.assertIn('balanced', result['results'][8]['rule']['choices'])
        settings = result['results'][:8]
        for row in settings:
            binding = row['binding']
            self.assertTrue((REPO / binding['source']).is_file())
            self.assertIn(binding['name'].split('.')[-1] if binding['name'] != prefix + 'rtShadows' else 'rayTracedShadows', binding['signature'])
        public = [r for r in settings if 'declaration' in r['next']]
        self.assertGreaterEqual(len(public), 6)
        for row, symbol in zip(public, self.invoke('api', 'batch', *(r['next']['declaration'][1] for r in public))['results']):
            member = symbol['matches'][0]
            self.assertEqual(member['next']['config'], ['api', row['query']])
            self.assertEqual(member['doc'], row['binding']['doc'])
        reflection = self.invoke('api', 'search', '光追反射采样')['matches'][:2]
        self.assertCountEqual([m['lookup_args'] for m in reflection],
                              [['api', 'Renderer.reflectionSamples'], ['api', prefix + 'reflectionSamples']])
        routes = self.invoke('api', '同帧反射')['matches']
        self.assertIn(['api', paths[0]], [r['lookup_args'] for r in routes])
        self.assertEqual(self.invoke('api', prefix + 'ao.raduis')['next']['section'], ['api', prefix + 'ao'])

    @unittest.skipUnless(exe_path().exists(), 'requires the development binary')
    def test_script_settings_reject_unbound_writes_and_leave_project_extensions_alone(self):
        from .cmd_check import render_contract_errors
        for value in (0, False, 2.5, 65, None):
            error, = render_contract_errors({'render': {'reflectionSamples': value}})
            self.assertEqual(error['lookup'], 'nova.json.render.reflectionSamples')
        for value in (-1, False, 1e-60, 1e-40, 1e80, None):
            error, = render_contract_errors({'render': {'raySampleLimit': value}})
            self.assertEqual(error['lookup'], 'nova.json.render.raySampleLimit')
        self.assertFalse(render_contract_errors({'render': {'reflectionSamples': 64, 'raySampleLimit': 0}}))
        with tempfile.TemporaryDirectory() as temp:
            project = Path(temp) / 'probe'
            self.invoke('new', str(project))
            path = project / 'nova.json'
            (project / 'src/main.ts').write_text("""import {Renderer, renderConfig, ScreenSpaceReflections} from 'nova';
                const r = new Renderer();
                if (r.reflectionSamples !== 5 || r.raySampleLimit !== 12.3 || r.ssr.source !== 'current' || new ScreenSpaceReflections().source !== 'previous' ||
                    r.ao.radius !== 1.25 || r.gi.counts[1] !== 7 || r.reference.maxRadiance !== 3 ||
                    r.restir.candidates !== 6 || r.virtualGeometry.settings.errorPixels !== 2 ||
                    r.virtualTextures.settings.enabled || r.virtualTextures.settings.lodBias !== 1.75 ||
                    r.virtualTextures.settings.backend !== 'cpu' || r.virtualGeometry.settings.backend !== 'cpu' ||
                    renderConfig.extra.custom.value !== 9) throw Error('script setting lost');
                r.dispose();""", encoding='utf8')
            render = dict(reflectionSamples=5, raySampleLimit=12.3, ssr={'source': 'current'}, ao={'radius': 1.25}, gi={'counts': [8, 7, 8]},
                          reference={'maxRadiance': 3}, restir={'candidates': 6}, virtualGeometry={'errorPixels': 2, 'backend': 'cpu'},
                          virtualTextures={'enabled': False, 'lodBias': 1.75, 'backend': 'cpu'}, custom={'value': 9})
            for group, options in [('', {}), ('reflectionSamples', 65), ('raySampleLimit', -1), ('gi', {'frames': 13}), ('gi', {'counts': [8, 7]}), ('ao', {'enabled': 'yes'}),
                                   ('virtualTextures', {'backend': 'gpu'}), ('virtualGeometry', {'backend': 'invalid'}),
                                   ('virtualTextures', {'anisotropic': 1}), ('restir', {'candidate': 8}), ('reference', {'maxRadaince': 2}), ('ssr', {'reset': 1})]:
                with self.subTest(group=group, options=options):
                    path.write_text(json.dumps({'render': {**render, **({group: options} if group else {})}}), encoding='utf8')
                    rc, _, err = run_engine(project, ['headless=1', 'frames=1', 'hot=0', 'ctl=0', 'res=96x64'])
                    self.assertEqual(rc, 1 if group else 0, err[-1200:])
                    if group:
                        self.assertIn(f'nova api nova.json.render.{group}', err)

    @unittest.skipUnless(exe_path().exists(), 'requires the development binary')
    def test_config_check_package_and_run_use_the_same_window_and_render_domains(self):
        from .cmd_check import check_nova_json
        from .cmd_package import graphics_config
        with tempfile.TemporaryDirectory() as temp:
            project = Path(temp) / 'config'
            self.assertEqual(self.invoke('new', str(project))['next']['config'], ['api', 'nova.json'])
            path = project / 'nova.json'
            args = ['headless=1', 'frames=1', 'hot=0', 'ctl=0']
            for key, value in [('render.quality', 'high'), ('render.upscaler', 'bogus'), ('render.preset', 'high'),
                               ('render.mode', 'bad'), ('render.hdr', 1), ('render.frameGeneration', '5x'),
                               ('render.denoiser', 'bogus'), ('render.spf', -1), ('render.spp', 1000001),
                               ('render.spf', 0.5), ('render.peakNits', 79), ('render.paperWhiteNits', True),
                               ('render.toneMapping', 'bad'), ('render.toneMapping', 8), ('render.vramBudget', -1),
                               ('render.vramBudget', '1024'), ('render.vtBackend', 'cpu'), ('render.vgBackend', 'cpu'),
                               ('render.reflex', 1), ('render.vsync', 'off'), ('window.width', 0),
                               ('window.height', 16385), ('window.mode', 'invalid'), ('window.wdith', 800)]:
                section, name = key.split('.')
                spec = {section: {name: value}}
                path.write_text(json.dumps(spec), encoding='utf8')
                with self.subTest(key=key, value=value):
                    self.assertIn(key, check_nova_json(project)[0]['message'])
                    with self.assertRaisesRegex(ValueError, key):
                        graphics_config(spec)
                    rc, result, err = run_engine(project, args)
                    self.assertEqual(rc, 5, err)
                    self.assertEqual(result['error'], 'NV-APP-0002')
                    self.assertIn(key, result['message'])
            spec = {'window': {'width': 96, 'height': 64, 'mode': 'windowed'},
                    'render': {'reflex': False, 'peakNits': 'auto', 'paperWhiteNits': 203.5, 'spp': 0, 'spf': 1,
                               'toneMapping': 'agx', 'vramBudget': 1024.25, 'vsync': True, 'quality': 'balanced', 'frameGeneration': 'off', 'myPass': {'id': 3}}}
            path.write_text(json.dumps(spec), encoding='utf8')
            (project / 'src/main.ts').write_text("""import {Renderer, renderConfig, Scene, PerspectiveCamera} from 'nova';
                const renderer = new Renderer(); renderer.render(new Scene(), new PerspectiveCamera());
                const snap = renderer.graphicsSnapshot();
                if (renderConfig.extra.myPass.id !== 3 || renderer.paperWhiteNits !== 203.5 ||
                    snap.vramBudgetMB !== 1024.25 || snap.videoMemory.budgetMB !== 1024.25 ||
                    snap.toneMapping !== (renderConfig.quality === 'balanced' ? 'agx' : 'none')) throw Error('config lost');
                renderer.dispose();""", encoding='utf8')
            self.assertEqual(check_nova_json(project), [])
            for overrides, size, quality in [([], [96, 64], 'balanced'), (['res=64x48', 'quality=ultra', 'tonemap=none'], [64, 48], 'ultra')]:
                rc, result, err = run_engine(project, [*args, *overrides])
                self.assertEqual(rc, 0, err[-1200:])
                self.assertEqual(result['display']['requested']['size_px'], size)
                self.assertEqual(result['upscaling']['quality'], quality)

    def test_native_contract_drift_rejected_even_at_same_version(self):
        with patch.object(subprocess, 'check_output', return_value=b' {"version":"same","config":"dev","options":{}}'):
            with self.assertRaisesRegex(ValueError, 'differs from source contracts'):
                cmd_workspace.check_runtime(REPO, 'same')

    @unittest.skipUnless(exe_path().exists(), 'requires the development binary')
    def test_advertised_replay_and_option_boundaries_reach_the_engine(self):
        compiled = json.loads(subprocess.check_output([exe_path(), 'version', '--contracts'], timeout=20))
        self.assertEqual(compiled['project'], contracts.native_fields(contracts.PROJECT_FIELDS))
        self.assertEqual(compiled['options'], cli.runtime_options('run'))
        self.assertEqual(compiled['methods'], cmd_ctl.methods())
        sample = self.invoke(*self.invoke('record', '-h', '--json')['help_args']['input'])
        self.assertEqual(compiled['replay'], sample['schema'])
        with tempfile.TemporaryDirectory() as temp:
            project = Path(temp) / 'probe'
            self.invoke('new', str(project))
            path = project / 'probe.json'
            path.write_text(json.dumps(sample['example']))
            args = ['headless=1', 'res=64x64', 'frames=3', 'ctl=0', 'hot=0', 'input=probe.json']
            code, run, _ = run_engine(project, [*args, 'framegen=1x'])
            self.assertEqual(code, 0, run)
            self.assertEqual(run['replay']['events_frame_ack'], len(sample['example']['events']))
            self.assertTrue(run['replay']['complete'])
            for option in ['fps=1001', 'framegen=5x', 'paper-white=nan', 'spp=1000001']:
                self.invoke('run', str(project), option, expected=5)
                code, result, _ = run_engine(project, [*args, option])
                self.assertEqual(code, 5)
                self.assertIn(option.partition('=')[0], result['message'])
            sample['example']['events'][0]['frame'] = 0
            path.write_text(json.dumps(sample['example']))
            code, result, _ = run_engine(project, args)
            self.assertEqual(code, 5)
            self.assertIn('events[0]', result['message'])

    @unittest.skipUnless(exe_path().exists(), 'requires the development binary')
    def test_wait_reports_first_failure_and_preserves_command_evidence(self):
        with tempfile.TemporaryDirectory() as temp:
            project = Path(temp) / 'probe'
            self.invoke('new', str(project))
            job = self.invoke('record', str(project), '--async', 'frames=3', 'res=64x64', 'audio=1')
            result = self.invoke(*job['wait_args'], '45', expected=1)
            self.assertTrue(result['terminal'])
            self.assertEqual(result['outcome'], 'mix-error')
            self.assertIn('AudioSystem', result['message'])
            self.assertEqual(result['next']['audio'], ['api', 'AudioSystem'])
            self.assertNotIn('lastCallbackFailure', result)
            self.assertEqual(json.loads(Path(result['report']).read_bytes())['audio_usage']['initializations'], 0)
            self.assertEqual(result['message'], json.loads(Path(result['report']).read_text(encoding='utf-8'))['message'])
