import io
import json
import os
import tempfile
import unittest
from contextlib import ExitStack, redirect_stdout
from types import SimpleNamespace
from pathlib import Path
from unittest.mock import patch

from . import cmd_api
from .cmd_api import lookup, main


class ApiRoutingTests(unittest.TestCase):
    def assert_current_routes(self, value):
        if isinstance(value, dict):
            for key, item in value.items():
                if key in ('next', 'help_args') or key.endswith('_args'):
                    self.assert_current_route_tree(item)
                self.assert_current_routes(item)
        elif isinstance(value, list):
            for item in value:
                self.assert_current_routes(item)

    def assert_current_route_tree(self, value):
        if isinstance(value, dict):
            for item in value.values():
                self.assert_current_route_tree(item)
        elif isinstance(value, list):
            if value and value[0] == 'api':
                self.assertNotIn(value[1:2], [['search'], ['discover'], ['batch']], value)
                self.assertNotIn('--text', value)
                self.assertNotIn('--live', value)
            else:
                for item in value:
                    self.assert_current_route_tree(item)

    def test_removed_syntax_is_usage_error_before_any_backend_call(self):
        from . import api_discovery, api_sources, cli
        cases = [[token, *tail] for token in ('search', 'discover', 'batch')
                 for tail in ([], ['Camera'], ['Camera', '--source'], ['--task', 'missing.md'])]
        cases += [['--json', 'search', 'Camera'], ['--project', '.', 'batch', 'Camera'],
                  ['--source', 'discover', 'Camera']]
        cases += [['--text', 'Camera'], ['Camera', '--text', 'near a wall'],
                  ['Camera', '--live'], ['Camera', '--source', '--live']]
        targets = [(cmd_api, name) for name in
                   ('lookup', 'typescript_lookup', 'config_lookup', 'tool_contracts',
                    'capability_map', 'discover_task')]
        targets += [(api_discovery, name) for name in ('discover_content', 'evaluate')]
        targets += [(api_sources, name) for name in ('source_project', 'evidence')]
        targets.append((cmd_api.subprocess, 'run'))
        with ExitStack() as stack:
            backends = [stack.enter_context(patch.object(module, name)) for module, name in targets]
            for rest in cases:
                for entry in ('main', 'cli'):
                    with self.subTest(rest=rest, entry=entry), redirect_stdout(io.StringIO()) as out:
                        code = (main(SimpleNamespace(rest=rest)) if entry == 'main'
                                else cli.main(['api', *rest]))
                        self.assertEqual(code, cmd_api.EXIT_USAGE, out.getvalue())
                        data = json.loads(out.getvalue())
                        self.assertEqual(data['result'], 'usage-error')
                        self.assertEqual(data['exit'], cmd_api.EXIT_USAGE)
                        self.assertEqual(data['next']['help'], ['api', '-h', '--json'])
                        self.assert_current_routes(data)
                        for backend in backends:
                            backend.assert_not_called()

    def test_help_exposes_only_current_api_routes(self):
        from . import cli
        for args in ([], ['api', '-h', '--json'], ['api', '--help', '--json']):
            with self.subTest(args=args), redirect_stdout(io.StringIO()) as out:
                self.assertEqual(cli.main(args), 0)
                data = json.loads(out.getvalue())
            self.assert_current_routes(data)
            self.assertNotRegex(json.dumps(data), r'\bapi\s+(?:search|discover|batch)\b')
            if args:
                self.assertNotIn('--text', data['parameters'])
                self.assertNotIn('--live', data['parameters'])
                self.assertNotIn('--text', data['text'])
                self.assertNotIn('--live', data['text'])
                self.assertTrue({'words', '--source', '--task', '--all', '--project',
                                 '--members', '--module', '--limit', '--offset'} <= data['parameters'].keys())

    def test_generated_next_and_lookup_args_use_current_routes(self):
        requests = [[], ['--all'], ['Camera'], ['Camera', 'Physics'],
                    ['nova.json', '--limit', '2'], ['--members', 'Camera', '--limit', '2'],
                    ['--module', 'scene', '--limit', '2'], ['Camera', '--source', '--limit', '1'],
                    ['Camera near wall']]
        for rest in requests:
            with self.subTest(rest=rest), redirect_stdout(io.StringIO()) as out:
                self.assertEqual(main(SimpleNamespace(rest=rest)), 0, out.getvalue())
                self.assert_current_routes(json.loads(out.getvalue()))

    def test_explicit_pagination_keeps_totals_and_matches_across_all_pages(self):
        def invoke(rest):
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(main(SimpleNamespace(rest=rest)), 0, out.getvalue())
            return json.loads(out.getvalue())

        with patch.dict(os.environ, NOVA_API_MODEL='off'):
            for query in ('run', 'create', 'audio'):
                with self.subTest(query=query):
                    large = invoke([query, '--limit', '100'])
                    total = large['total']
                    expected = list(large['matches'])
                    while page := large.get('next', {}).get('page'):
                        large = invoke(page[1:])
                        self.assertEqual(large['total'], total)
                        expected.extend(large['matches'])
                        self.assertLessEqual(len(expected), total)
                    self.assertEqual(len(expected), total)
                    self.assertGreater(total, 1)
                    zero = invoke([query, '--offset', '0'])
                    self.assertEqual(zero['total'], total)
                    self.assertEqual(zero['matches'], expected[:20])
                    rest = [query, '--limit', '1']
                    actual = []
                    while rest is not None:
                        page = invoke(rest)
                        self.assertEqual(page['query'], query)
                        self.assertEqual(page['total'], total)
                        self.assertEqual(page['offset'], len(actual))
                        self.assertEqual(len(page['matches']), 1)
                        actual.extend(page['matches'])
                        self.assertLessEqual(len(actual), total)
                        route = page.get('next', {}).get('page')
                        rest = route[1:] if route else None
                    self.assertEqual(actual, expected)
                    identities = {(row['name'], row.get('kind'), tuple(row.get('lookup_args', ()))) for row in actual}
                    self.assertEqual(len(identities), total)

    def test_backend_value_errors_are_errors_for_exact_and_natural_queries(self):
        from . import cli
        with patch.object(cmd_api, 'node_exe', return_value=None):
            for query in ('Camera', 'camera near wall'):
                for entry in ('main', 'cli'):
                    with self.subTest(query=query, entry=entry), redirect_stdout(io.StringIO()) as out:
                        code = (main(SimpleNamespace(rest=[query])) if entry == 'main'
                                else cli.main(['api', query]))
                        self.assertEqual(code, cmd_api.EXIT_ERROR, out.getvalue())
                        data = json.loads(out.getvalue())
                        self.assertEqual((data['result'], data['exit']), ('error', 1))
                        self.assertIn('local Node and TypeScript', data['message'])

    def test_case_distinct_symbols_keep_their_identity_in_discovery_and_source(self):
        from .api_discovery import discover_content
        cases = [('windowState', 'FunctionDeclaration', 'windowState(): WindowState | null'),
                 ('WindowState', 'InterfaceDeclaration', 'export interface WindowState')]
        with patch.dict(os.environ, NOVA_API_MODEL='off'):
            for query, kind, declaration in cases:
                with self.subTest(query=query):
                    exact, = lookup(query)['matches']
                    found = discover_content(query.encode(), '<inline>', cmd_api.typescript_lookup)
                    item, = found['items']
                    self.assertEqual(item['status'], 'exact')
                    card, = item['implementation']
                    self.assertEqual(card['name'], query)
                    self.assertEqual(card['lookup_args'], ['api', query])
                    self.assertEqual((card['source'], card['line']), (exact['source'], exact['line']))
                    self.assertIn(declaration, card['signature'])
                    with redirect_stdout(io.StringIO()) as out:
                        self.assertEqual(main(SimpleNamespace(rest=[query, '--source'])), 0)
                    source = json.loads(out.getvalue())
                    first = source['matches'][0]
                    self.assertEqual((first['name'], first['kind']), (query, kind))
                    self.assertEqual((first['source'], first['line']), (exact['source'], exact['line']))
                    self.assertIn(declaration, first['signature'])
                    ranked = source['ranked'][0]
                    self.assertEqual((ranked['name'], ranked['via']), (query, 'exact'))
                    self.assertEqual(ranked['lookup_args'], ['api', query])
                    self.assertIn('groups', source['evidence'])

    def test_short_queries_keep_concrete_member_identity_in_discovery_and_source(self):
        from .api_discovery import discover_content
        cases = [('how to read WindowState.fullscreen', 'WindowState.fullscreen'),
                 ('how to use Physics.limitCamera', 'Physics.limitCamera')]
        with patch.dict(os.environ, NOVA_API_MODEL='off'):
            for query, name in cases:
                with self.subTest(query=query):
                    exact, = lookup(name)['matches']
                    found = discover_content(query.encode(), '<inline>', cmd_api.typescript_lookup)
                    item, = found['items']
                    self.assertEqual(item['status'], 'exact')
                    card, = item['implementation']
                    self.assertEqual(card['name'], name)
                    self.assertEqual(card['lookup_args'], ['api', name])
                    self.assertEqual((card['source'], card['line']), (exact['source'], exact['line']))
                    with redirect_stdout(io.StringIO()) as out:
                        self.assertEqual(main(SimpleNamespace(rest=[query, '--source'])), 0)
                    source = json.loads(out.getvalue())
                    self.assertEqual(source['query'], query)
                    self.assertEqual(source['matches'][0]['name'], name)
                    self.assertIn(name, source['matches'][0]['matched'])
                    self.assertEqual(source['ranked'][0]['name'], name)
                    self.assertEqual(source['ranked'][0]['lookup_args'], ['api', name])
                    self.assertIn('groups', source['evidence'])

    def test_search_word_prefix_survives_paging_as_one_argument(self):
        for query in ('search Camera', 'search render scene'):
            with self.subTest(query=query):
                first = lookup(query, search=True, limit=1)
                self.assertGreater(first['total'], 1)
                self.assertEqual(first['query'], query)
                self.assertEqual(first['next']['page'],
                                 ['api', query, '--offset', '1', '--limit', '1'])
                self.assertEqual(first['next']['source'], ['api', query, '--source'])
                with redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(main(SimpleNamespace(rest=first['next']['page'][1:])), 0)
                second = json.loads(out.getvalue())
                self.assertEqual(second['query'], query)
                self.assertEqual(second['offset'], 1)
                complete = lookup(query, search=True, limit=100)
                self.assertEqual(first['matches'] + second['matches'], complete['matches'][:2])

    def test_literal_search_prefix_does_not_select_internal_search(self):
        query = 'search Camera'
        for run in (lookup, cmd_api.typescript_lookup):
            with self.subTest(run=run.__name__):
                single = run(query)
                self.assertEqual(single['query'], query)
                self.assertEqual(single['mode'], 'search')
                prefixed, exact = run([query, 'Camera'])['results']
                self.assertEqual(prefixed['query'], query)
                self.assertEqual(prefixed['mode'], 'search')
                self.assertEqual(exact['mode'], 'exact')
                self.assertEqual(exact['matches'][0]['name'], 'Camera')

    def test_internal_search_flag_applies_to_the_whole_request(self):
        for query in ('Camera', ['Camera', 'Physics']):
            for search in (False, True):
                with self.subTest(query=query, search=search):
                    options = {'search': True} if search else {}
                    with patch.object(cmd_api, 'typescript_lookup') as backend:
                        backend.return_value = ({'results': [{'query': q, 'mode': 'exact'} for q in query]}
                                                if isinstance(query, list) else {'mode': 'exact'})
                        cmd_api.lookup(query, **options)
                        backend.assert_called_once_with(query, **options)

    def test_typescript_requests_preserve_literal_search_prefix(self):
        for query in ('search Camera', ['search Camera', 'Physics']):
            for search in (False, True):
                with self.subTest(query=query, search=search), patch.object(cmd_api, 'node_exe', return_value='node'), \
                        patch.object(cmd_api, 'tsc_js', return_value='tsc'), \
                        patch.object(cmd_api, 'discovery_rows', return_value=[]), \
                        patch.object(cmd_api.subprocess, 'run') as run:
                    run.return_value = SimpleNamespace(returncode=0, stdout='{}')
                    cmd_api.typescript_lookup(query, **({'search': True} if search else {}))
                    payload = json.loads(run.call_args.kwargs['input'])
                    self.assertEqual(payload['query'], query)
                    self.assertEqual(payload.get('search', False), search)
                    self.assertEqual('plans' in payload, search)


class SourceEvidenceTests(unittest.TestCase):
    def test_graph_evidence_distinguishes_registered_and_measured_passes(self):
        from .api_sources import graph_observations
        graphs = [{"passes": [
            {"name": "fog integrate", "kind": "compute", "pipeline": "nova/fog.slang", "timing_status": "measured", "gpu_ms": 0.4, "timing_invocations": 2},
            {"name": "present", "kind": "present", "timing_status": "not_observed", "gpu_ms": None},
        ]}]
        result = graph_observations(graphs, {"fog": "declaration Fog"})
        self.assertEqual(result['status'], 'matched')
        self.assertEqual(result['passes'][0]['name'], 'fog integrate')
        self.assertEqual(result['passes'][0]['timing_status'], 'measured')
        self.assertIn('Neither proves pixels changed', result['scope'])
        self.assertEqual(graph_observations(graphs, {"shadow": "declaration Shadow"})['status'], 'no-name-match')

    def test_plain_language_and_exact_names_share_api_entry(self):
        from . import cli
        def invoke(args):
            out = io.StringIO()
            with redirect_stdout(out):
                code = cli.main(['api', *args])
            self.assertEqual(code, 0, out.getvalue())
            return json.loads(out.getvalue())
        natural = invoke(['\u7b2c\u4e09\u4eba\u79f0\u89c6\u89d2\u9760\u8fd1\u5899\u58c1'])
        self.assertIn('items', natural)
        exact = invoke(['Renderer.fog'])
        self.assertEqual(exact['mode'], 'exact')
        pair = invoke(['Physics', 'Camera'])
        self.assertEqual(len(pair['results']), 2)
        self.assertEqual(pair['unresolved'], [])
        english = invoke(['Camera', 'near', 'wall'])
        self.assertEqual(english['mode'], 'discover')
        self.assertTrue(english.get('items'))
        source = invoke(['Renderer.fog', '--source'])
        self.assertIn('evidence', source)

    def test_live_graph_is_read_automatically_with_source_query(self):
        from .api_sources import CtlClient
        with tempfile.TemporaryDirectory() as folder, patch.object(CtlClient, 'connect_project') as connect, patch.dict(os.environ, NOVA_API_MODEL='off'):
            root = Path(folder)
            (root / 'nova.json').write_text('{}')
            client = connect.return_value.__enter__.return_value
            client.pipe = 'test'
            def call(method, params=None):
                return {'graph.get': [{'timing_id': 'g7', 'timing_frame': 14, 'passes': [
                    {'name': 'fog', 'kind': 'compute', 'timing_key': 'g7/0', 'timing_status': 'measured', 'gpu_ms': .2}]}],
                        'graphics.get': {'frame': 15, 'fog': True}, 'perf.get': {}}[method]
            client.call.side_effect = call
            with redirect_stdout(io.StringIO()) as out:
                code = main(SimpleNamespace(rest=['fog', '--source', '--project', folder]))
            self.assertEqual(code, 0, out.getvalue())
            live = json.loads(out.getvalue())['evidence']['live']
            self.assertEqual(live['execution']['measured_passes'], 1)
            self.assertEqual(live['execution']['passes'][0]['timing_frame'], 14)
            self.assertEqual(live['execution']['passes'][0]['timing_key'], 'g7/0')
            self.assertEqual(live['frame'], 15)
            client.call.assert_any_call('graph.get')

    def test_source_follows_declared_snapshot_fields_only_for_exact_contract(self):
        from .api_sources import CtlClient
        with tempfile.TemporaryDirectory() as folder, patch.object(CtlClient, 'connect_project') as connect, patch.dict(os.environ, NOVA_API_MODEL='off'):
            (Path(folder) / 'nova.json').write_text('{}')
            client = connect.return_value.__enter__.return_value
            client.pipe = 'test'
            snapshot = dict(taaDepthRequested=True, taaDepthBound=False, taaDepthBytes=0)
            client.call.side_effect = lambda method, *args: {
                'graph.get': [{'passes': [{'name': 'taaDepthBytes'}]}],
                'graphics.get': dict(snapshot, taaDepthBytesExtra=123), 'perf.get': {}}[method]
            with redirect_stdout(io.StringIO()) as out:
                code = main(SimpleNamespace(rest=['Renderer.taaDepthRejection', '--source', '--project', folder]))
            self.assertEqual(code, 0, out.getvalue())
            live = json.loads(out.getvalue())['evidence']['live']
            self.assertEqual(live['fields'], snapshot)
            self.assertEqual(live['execution']['status'], 'no-name-match')

    def test_missing_graph_method_does_not_hide_graphics(self):
        from .api_sources import CtlClient, CtlError, live_graphics
        with patch.object(CtlClient, 'connect_project') as connect:
            client = connect.return_value.__enter__.return_value
            client.pipe = 'test'
            def call(method, params=None):
                if method == 'graph.get':
                    raise CtlError(-1, 'unsupported')
                return {'frame': 3, 'fog': False}
            client.call.side_effect = call
            result = live_graphics(Path('.'), {'fog': 'literal'}, {}, 'fog')
            self.assertEqual(result['fields'], {'fog': False})
            self.assertEqual(result['execution']['status'], 'unavailable')

    def test_declared_pass_alone_is_not_observed_execution(self):
        from .api_sources import CtlClient, live_graphics
        with patch.object(CtlClient, 'connect_project') as connect:
            client = connect.return_value.__enter__.return_value
            client.pipe = 'test'
            client.call.side_effect = [[{'passes': [{'name': 'fog', 'timing_status': 'not_observed'}]}], {'frame': 4}]
            result = live_graphics(Path('.'), {'fog': 'literal'}, {}, 'fog')
            self.assertEqual(result['status'], 'graph-declared')
            self.assertEqual(result['execution']['measured_passes'], 0)

    def test_search_pages_keep_unified_route_without_internal_mode_token(self):
        from . import cli
        def invoke(args):
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(cli.main(['api', *args]), 0)
            return json.loads(out.getvalue())
        first = invoke(['nova.json', '--limit', '2'])
        self.assertEqual(first['next']['page'], ['api', 'nova.json', '--offset', '2', '--limit', '2'])
        second = invoke(first['next']['page'][1:])
        self.assertEqual(second['offset'], 2)
        self.assertNotEqual(first['matches'][0]['name'], second['matches'][0]['name'])

    def test_graph_empty_unavailable_and_truncated_are_distinct(self):
        from .api_sources import graph_observations
        self.assertEqual(graph_observations(None, {})['status'], 'unavailable')
        self.assertEqual(graph_observations([], {})['status'], 'no-name-match')
        passes = [{'name': 'fog ' + str(i), 'timing_status': 'not_observed'} for i in range(20)]
        result = graph_observations([{'passes': passes}], {'fog': 'literal'})
        self.assertEqual(result['matched_passes'], 20)
        self.assertEqual(result['omitted'], 8)
        self.assertEqual(result['measured_passes'], 0)

    def test_unified_router_rejects_conflicting_options(self):
        for args in (['Camera', '--task', 'task.txt'], ['--source', '--all'],
                     ['fog', '--source', '--module', 'render'], ['--all', '--task', 'task.txt']):
            with self.subTest(args=args), redirect_stdout(io.StringIO()) as out:
                code = main(SimpleNamespace(rest=args))
                self.assertEqual(code, cmd_api.EXIT_USAGE, out.getvalue())
                self.assertEqual(json.loads(out.getvalue())['result'], 'usage-error')

    def test_same_time_edits_rename_delete_isolation_and_corruption(self):
        from .api_sources import sources
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for d in ('build', '.nova', 'node_modules', 'nested'):
                (root / d).mkdir()
                (root / d / 'duplicate.ts').write_text('first')
            (root / 'nested/nova.json').write_text('{}')
            path = root / 'value.ts'
            path.write_text('first')
            stamp = path.stat().st_mtime_ns
            def read():
                return sources(root, True, ['first', 'other'])
            stats, rows = read()
            self.assertEqual(rows, [('value.ts', 'first')])
            self.assertEqual(stats['updated'], 1)
            self.assertEqual(read()[0]['updated'], 0)
            path.write_text('other')
            os.utime(path, ns=(stamp, stamp))
            self.assertEqual(read()[1], [('value.ts', 'other')])
            renamed = path.rename(root / 'new.ts')
            self.assertEqual(read()[1], [('new.ts', 'other')])
            renamed.unlink()
            self.assertEqual(read()[1], [])
            next((root / '.nova/cache').glob('*.db')).write_bytes(b'corrupt')
            path.write_text('other')
            stats, rows = read()
            self.assertEqual(stats['fallback'], 'scan')
            self.assertEqual(rows, [('value.ts', 'other')])

    def test_default_search_prefers_implementation_over_generated_binding(self):
        from . import cli
        def search(*args):
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(cli.main(['api', *args, '--source']), 0)
            return json.loads(out.getvalue())
        with patch.dict(os.environ, NOVA_API_MODEL='off'), tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / 'nova.json').write_text('{}')
            (root / 'main.ts').write_text('export function localWaterEmitter() {}')
            local = search('localWaterEmitter', '--project', folder, '--limit', '1')
            self.assertEqual(local['ranked'][0]['kind'], 'project')
            self.assertEqual(local['ranked'][0]['line'], 1)
            self.assertIn('evidence', local)
            self.assertIn('matches', local)
            self.assertIn('groups', local['evidence'])
            self.assertEqual(search('audio' + 'Init')['ranked'][0]['path'], 'native/script/src/api_audio.cpp')
            self.assertEqual(search('fogRect' + 'Angle')['ranked'][0]['kind'], 'shader')
            self.assertEqual(search('JPH::' + 'BodyID')['ranked'][0]['kind'], 'dependency')
            self.assertEqual(search('api_audio.cpp')['ranked'][0]['via'], 'filename')

    def test_semantic_block_uses_project_content_and_rebuilds_after_edits(self):
        from .api_sources import semantic_sources
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, NOVA_API_MODEL=''):
            def query(text):
                regions = {'project': [('src/custom.ts', 33, text)]}
                return semantic_sources('underwater light scattering', regions, {'project': {'root':folder}})
            result = query('underwater light scattering')
            self.assertEqual(result['status'], 'ready', result)
            self.assertEqual(result['suggestions'][0]['line'], 33)
            self.assertEqual(query('keyboard')['suggestions'], [])

    def test_shader_headers_outrank_same_named_files_and_return_expressions(self):
        from .api_sources import snippets
        for project in (False, True):
            groups = {}
            snippets([('shade.slang', 'return shade(x);\nif (shade(x)) {}\n// float shade(float x)'),
                      ('z.hlsl', 'static inline float4 shade (float x)')], {'shade': 'literal'}, project, groups)
            hits = sorted(groups['project' if project else 'shader'])
            self.assertEqual(hits[0][-1]['path'], 'z.hlsl')
            self.assertEqual(len(hits), 4)

    def test_shader_symbol_and_project_live_are_traceable(self):
        from .api_sources import CtlClient, CtlError
        def invoke(*args):
            out = io.StringIO()
            with redirect_stdout(out):
                code = main(SimpleNamespace(rest=list(args)))
            self.assertEqual(code, 0, out.getvalue())
            return json.loads(out.getvalue())
        with patch.object(CtlClient, 'connect_project') as connect, tempfile.TemporaryDirectory() as folder:
            result = invoke('fogRect' + 'Angle', '--source')
            self.assertEqual(result['result'], 'source-matches')
            shader = result['evidence']['groups']['shader']['snippets']
            self.assertEqual(len(shader), 2)
            self.assertIn('float fogRect', shader[0]['text'])
            connect.assert_not_called()
            root = Path(folder)
            (root / 'nova.json').write_text('{}')
            (root / 'a.ts').write_text('const a = 1;\nrender.fog.enabled = true;')
            client = connect.return_value.__enter__.return_value
            client.pipe = 'test'
            client.call.return_value = {'frame': 9, 'volumetricFog': False, 'unrelated': 1}
            result = invoke('体积雾', '--project', folder, '--source', '--limit', '2')
            self.assertIn('--source', result['next']['page'])
            self.assertIn(folder, result['next']['page'])
            evidence = result['evidence']
            self.assertEqual(evidence['groups']['project']['snippets'][0]['line'], 2)
            self.assertEqual(evidence['live']['fields'], {'volumetricFog': False})
            self.assertEqual(evidence['live']['frame'], 9)
            self.assertEqual(evidence['references']['status'], 'unavailable')
            client.call.assert_any_call('perf.get', {'sources': True})
            client.call.assert_called_with('graphics.get')
            self.assertEqual(evidence['live']['presentation']['status'], 'no-blit')
            exact = invoke('Renderer.fog', '--limit', '1', '--project', folder, '--source')
            self.assertEqual(exact['evidence']['live']['fields'], {'volumetricFog': False})
            connect.side_effect = CtlError(-1, 'offline')
            live = invoke('体积雾', '--project', folder, '--source')['evidence']['live']
            self.assertEqual(live['status'], 'unavailable')

    def test_last_blit_separates_commands_writers_overrides_and_unavailable_paths(self):
        from .api_sources import presentation
        engine, project = 'engine:shaders/a.slang', 'shaders/a.slang'
        program = dict(pipeline='12', version=3, commands=2, entry='main', sources=['engine:shaders/b.slang', project])
        blit = dict(last_frame=7, source_id='32', trace_truncated=True,
                    programs=[program, dict(program, pipeline='13', sources=None)], trace=[])
        hdr = dict(blit, last_frame=8, trace=[dict(program=0, texture='33', op='draw', write_frame=5, command_index=3, pixel_arg='pixel=5:3:33:0:X:Y', depth_test_input=1, blend_inputs=[2])])
        perf = dict(display=dict(present=dict(sdr=blit, hdr=hdr)))
        for query in (engine, 'symbol'):
            self.assertEqual(presentation(perf, {engine: 'literal'}, query)['status'], 'no-path-match')
        for query in (project, 'a.slang', 'symbol'):
            targets = presentation(perf, {project: 'literal'}, query)['targets']
            sdr, hdr = targets['sdr'], targets['hdr']
            self.assertEqual((sdr['frame'], hdr['frame']), (7, 8))
            self.assertEqual(sdr['unknown_sources'], 1)
            self.assertTrue(sdr['trace_truncated'])
            match = sdr['matches'][0]
            self.assertEqual(match['writers'], [])
            self.assertEqual(match['commands'], 2)
            self.assertEqual(match['files'][0]['role'], 'import')
            self.assertEqual(match['files'][0]['path'], project)
            self.assertEqual(hdr['matches'][0]['writers'], [dict(step=0, texture='33', op='draw', write_frame=5,
                                                               command_index=3, pixel_arg='pixel=5:3:33:0:X:Y', depth_test_input=1, blend_inputs=[2])])
        del blit['programs']
        self.assertEqual(presentation(perf, {}, 'a.slang')['status'], 'unavailable')

    def test_typed_references_follow_imports_and_reject_same_spelling(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / 'nova.json').write_text('{}')
            config = root / 'tsconfig.json'
            config.write_text(json.dumps({'extends': (cmd_api.REPO / 'engine/tsconfig.base.json').as_posix(), 'include': ['*.ts']}))
            (root / 'bridge.ts').write_text('export { Renderer as Target } from "nova";')
            code = ('import { Target as View } from "./bridge";\n'
                    'const other = {fog: 42}; console.log(other.fog);\n'
                    'const r = new View(); r.fog.enabled = true;\n'
                    'const f = r["fog"];')
            file = root / 'main.ts'
            file.write_text(code)
            def refs(term='Renderer.fog'):
                return lookup(term, project=folder, search=True)['references']
            data = refs()
            hit, = data['hits']
            self.assertEqual(hit['declaration']['name'], 'Renderer.fog')
            self.assertEqual([(i['path'], i['line']) for i in hit['examples']], [('main.ts', 3), ('main.ts', 4)])
            cache = root / '.nova/cache/api.refs'
            saved = cache.stat().st_mtime_ns
            constructor, = refs('Renderer')['hits']
            self.assertEqual(constructor['examples'][0]['role'], 'new')
            self.assertEqual(saved, cache.stat().st_mtime_ns)
            copy = root / 'extra.ts'
            copy.write_text(code)
            self.assertEqual(refs()['hits'][0]['total'], 4)
            copy.unlink()
            bridge = root / 'bridge.ts'
            stamp = bridge.stat().st_mtime_ns
            bridge.write_text('export class Target {fog = {enabled:false}}')
            os.utime(bridge, ns=(stamp, stamp))
            self.assertEqual(refs()['status'], 'no-reference')
            config.write_text('{')
            self.assertEqual(refs()['status'], 'unavailable')

    def test_resume_static_sites_survive_aliases_and_skip_local_names_and_imports(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            (root / 'tsconfig.json').write_text(json.dumps({'extends':(cmd_api.REPO / 'engine/tsconfig.base.json').as_posix(), 'include':['*.ts']}))
            (root / 'nova.json').write_text('{"entry":"start.ts"}')
            source = root / 'start.ts'
            source.write_text('import {input as keys, UI} from "nova";\n'
                              'const local = {wasPressed: () => false}; local.wasPressed();\n'
                              'keys.wasReleased("Shift");')
            def inspect():
                return cmd_api.capability_map(project=root)['project']
            first = inspect()
            self.assertEqual(first['entry'], 'start.ts')
            self.assertEqual(first['sites'], [dict(name='input.wasReleased',path='start.ts',line=3,role='call')])
            stamp = source.stat().st_mtime_ns
            source.write_text(source.read_text().replace('keys.wasReleased','keys.wasPressed'))
            os.utime(source,ns=(stamp,stamp))
            self.assertEqual(inspect()['sites'][0]['name'],'input.wasPressed')
            (root/'tsconfig.json').write_text('{')
            self.assertEqual(inspect()['status'],'unavailable')

    def test_control_methods_use_live_contracts(self):
        from .cmd_ctl import methods
        for method in ('time.pause', 'state.restore'):
            row = lookup(method, search=True)['matches'][0]
            self.assertEqual(row['lookup_args'], ['ctl', method, '-h', '--json'])
            self.assertEqual(row['summary'], methods()[method]['description'])

    def test_saved_control_snapshot_accepts_powershell_redirect(self):
        from . import cmd_ctl
        with tempfile.TemporaryDirectory() as directory, patch.object(cmd_ctl.CtlClient, 'connect_project') as connect:
            path = Path(directory) / 'branch 1.json'
            data = dict(nova='ctl', method='state.capture', value={'version': 1, 'states': {'x': 12}})
            path.write_text(json.dumps(data), encoding='utf-16')
            client = connect.return_value
            client.call.return_value = {}
            client.pipe = "test-pipe"
            with redirect_stdout(io.StringIO()):
                self.assertEqual(cmd_ctl.main(SimpleNamespace(rest=['state.restore', 'snapshot=@' + str(path)])), 0)
            client.call.assert_called_once_with('state.restore', {'snapshot': data['value']})

    def test_missing_render_rules_are_not_a_clean_check(self):
        from . import cmd_check
        with patch.object(cmd_check, 'node_exe', return_value=None):
            self.assertEqual(cmd_check.render_contract_errors({}), [])
            issue, = cmd_check.render_contract_errors({'render': {}})
            self.assertIn('missing Node', issue['message'])
        with patch.object(cmd_check, 'run', return_value=(0, '{}')):
            self.assertIn('invalid', cmd_check.render_contract_errors({'render': {}})[0]['message'])


class TaskDiscoveryTests(unittest.TestCase):
    def test_corroborated_declaration_can_lead_without_claiming_an_incidental_effect(self):
        from .api_discovery import append_items
        effect = dict(name='MotionBlur', source='engine/render/post/motionblur.ts', span='particle streaks', effect='streaks during motion',
                      alignment=[['streaks', 'streaks'], ['moving', 'motion']])
        for confidence, terms, first in [(0.7, ['streak', 'particle', 'velocity'], 'ParticleOptions.streak'),
                                         (0.7, ['streak', 'particle', 'particle'], 'MotionBlur'),
                                         (None, ['streak', 'particle', 'velocity'], 'MotionBlur')]:
            hit = dict(name='ParticleOptions.streak', source='engine/fx/particles.ts', matched=terms, similarity=confidence)
            row = dict(match_type='approximate', effects=[effect], matches=[hit])
            result = dict(items=[])
            append_items(result, {}, [(1, 'moving particle streaks')], dict(targets={}, results=[row]))
            items = result['items']
            names = [item['implementation'][0]['name'] for item in items]
            self.assertEqual(names[0], first)
            self.assertCountEqual(names, [hit['name'], effect['name']])
            self.assertNotIn('effect', items[names.index(hit['name'])])
            self.assertEqual(items[names.index(effect['name'])]['alignment'], effect['alignment'])

    def test_declaration_and_inferred_effects_compete_without_duplicate_cards(self):
        from .api_discovery import discover_content
        for text, expected in [('沿视线后退时保持镜中物体大小不变', 'OrthographicCamera'),
                               ('物体越远在画面里越小', 'PerspectiveCamera'),
                               ('inspect SIGMA input texture', 'Renderer.sunPenumbra')]:
            result = discover_content(text.encode(), '<inline>', cmd_api.typescript_lookup)
            hits = [card['name'] for item in result['items'] for card in item['implementation']]
            self.assertEqual(hits[0], expected, text)
            self.assertEqual(hits.count(expected), 1)
            self.assertEqual(result['next']['expand'][1], expected)
            primary = result['items'][0]
            self.assertTrue(primary.get('alignment'))
            self.assertTrue(all(a in text.lower() and b in primary['effect'].lower() for a,b in primary['alignment']))

    def test_internal_concepts_cannot_hide_effects_or_turn_command_examples_into_actions(self):
        from .api_discovery import resolve_tasks
        queries = ['A held key stays active until release',
                   'Reflect traced geometry outside the screen or behind the camera',
                   'supply relative motion vectors for reflections to a standalone temporal pass']
        tasks = [([(1, query)], dict(items=[]), {}) for query in queries]
        resolve_tasks(tasks, cmd_api.typescript_lookup)
        for (_, result, _), expected in zip(tasks, ['input.isDown', 'Renderer.rayTracedReflections', 'TemporalInputs.mirrorMotion']):
            names = [card['name'] for item in result['items'] for key in ('implementation', 'suggestions') for card in item.get(key, [])]
            self.assertIn(expected, names[:5])
            self.assertNotIn('bench.branch', names)

    def test_weak_switch_words_and_accidental_substrings_do_not_claim_support(self):
        from .api_discovery import discover_content
        for text in ['给片尾曲自动作词', 'identify the product in a mirror image']:
            result = discover_content(text.encode(), '<inline>', cmd_api.typescript_lookup)
            self.assertEqual(result['status'], 'no-match', text)
        result = discover_content(b'turn off compensation for moving reflections', '<inline>', cmd_api.typescript_lookup)
        self.assertEqual(result['next']['expand'][1], 'Renderer.taaMirrorMotion')

    def test_expand_keeps_controls_beside_related_readonly_outputs(self):
        from .api_discovery import discover_content
        for text, expected in [('toggle history correction for a moving mirror image', 'Renderer.taaMirrorMotion'),
                               ('停止用反射运动补偿历史图像', 'Renderer.taaMirrorMotion'),
                               ('自己接管时间抗锯齿时传入倒影速度', 'TemporalInputs.mirrorMotion'),
                               ('a glossy clear layer over matte paint', 'MeshPhysicalMaterial.clearcoat')]:
            result = discover_content(text.encode(), '<inline>', cmd_api.typescript_lookup)
            entries = result['next']['expand'][1:]
            self.assertIn(expected, entries, text)
            self.assertLessEqual(len(entries), 5)
            self.assertEqual(len(set(entries)), len(entries))
            for item in result['items']:
                for hit in item.get('suggestions', []):
                    if hit.get('via') == 'effect':
                        self.assertTrue(hit['alignment'])
                        self.assertTrue(all(x in text.lower() and y in hit['effect'].lower() for x,y in hit['alignment']))

    def test_combined_effect_can_recover_a_member_without_replacing_the_leader(self):
        from .api_discovery import discover_content
        result = discover_content(b'increase ray counts for reflections on one material only', '<inline>', cmd_api.typescript_lookup)
        entries = result['next']['expand'][1:]
        self.assertIn('Renderer.reflectionSamplesByMaterial', entries)
        self.assertLessEqual(len(entries), 5)
        motion = discover_content(b'predict future motion along a path', '<inline>', cmd_api.typescript_lookup)
        self.assertIn('MotionMatcher.predict', motion['next']['expand'])
        for text in ['predict future weather from clouds', 'convert music into architecture']:
            result = discover_content(text.encode(), '<inline>', cmd_api.typescript_lookup)
            self.assertFalse(result['next'].get('expand'), text)

    def test_sparse_effect_matches_keep_distinct_controls_and_reject_unsupported_actions(self):
        from .api_discovery import discover_content
        for text, symbol in [('斜面相交时让每条边的曲率半径都一样', 'EditableMesh.bevelEdges'),
                             ('不丢失原来的音量暂时关闭整组音效', 'AudioBus.muted')]:
            result = discover_content(text.encode(), '<inline>', cmd_api.typescript_lookup)
            self.assertIn(symbol, result['next']['expand'])
        result = discover_content('输入一组声音预测是谁在说话'.encode(), '<inline>', cmd_api.typescript_lookup)
        self.assertFalse(result['next'].get('expand'))

    def test_partial_effect_requires_support_beyond_shared_terms(self):
        from .api_discovery import discover_content
        result = discover_content(b'bring a group of sound sources up gradually', '<inline>', cmd_api.typescript_lookup)
        self.assertIn('AudioBus.fade', result['next']['expand'])
        item, = result['items']
        self.assertEqual(item['status'], 'approximate')
        self.assertFalse(item['implementation'])
        self.assertTrue(item['suggestions'][0]['alignment'])
        for text, unrelated in [('stop sound playback', 'reloadAsset'),
                                ('声音分组在一段时间内渐渐安静下来', 'AudioSystem.reverbZone')]:
            result = discover_content(text.encode(), '<inline>', cmd_api.typescript_lookup)
            self.assertNotIn(unrelated, result['next'].get('expand', []))

    def test_discovery_keeps_actionable_members_and_resolved_inline_links(self):
        from .api_discovery import discover_content
        result = discover_content(b'can I reuse the variance data behind specular antialiasing', '<inline>', cmd_api.typescript_lookup)
        hit = next(hit for item in result['items'] for hit in item['implementation'] if hit['name'].endswith('.specularAA'))
        self.assertIn(hit['name'], result['next']['expand'])
        self.assertIn('buildNormalFootprint', hit['related'])
        self.assertIn('buildNormalFootprint', hit['summary'])
        self.assertNotIn('{', hit['summary'])
        self.assertNotIn(hit['summary'], result['items'][0]['constraints'])
        exact = lookup(hit['name'])['matches'][0]
        self.assertTrue(set(hit['related']).issubset(exact['related']))


    def test_effect_leads_to_inherited_member_readonly_observer_and_static_site(self):
        from functools import partial
        from .api_discovery import discover_content
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root/'tsconfig.json').write_text(json.dumps({'extends': (cmd_api.REPO/'engine/tsconfig.base.json').as_posix(), 'include':['*.ts']}))
            source = root/'main.ts'
            source.write_text('import {MeshPhysicalMaterial as M} from "nova";\nconst paint = new M();\nconst fake={specularAA:true}; fake.specularAA=false;')
            def inspect():
                result = discover_content('金属高光闪烁'.encode(), '<inline>', partial(cmd_api.typescript_lookup, project=folder))
                item = next(r for r in result['items'] if r.get('via') == 'effect')
                hit = item['implementation'][0]
                self.assertIn(hit['name'], result['next']['expand'])
                self.assertEqual(item['verification'][0]['name'], 'ctl.scene.render')
                return hit['project_site']
            self.assertEqual(inspect(), dict(path='main.ts',line=2,role='new',owner_only='MeshPhysicalMaterial'))
            source.write_text(source.read_text()+'\npaint.specularAA=false;')
            self.assertEqual(inspect(), dict(path='main.ts',line=4,role='reference'))
            exact = lookup('MeshPhysicalMaterial.specularAA')['matches'][0]
            self.assertEqual(exact['next']['observe'], ['ctl','scene.render','-h','--json'])
            with patch.object(cmd_api, 'control_rows', return_value=[]):
                self.assertNotIn('observe', lookup('MeshPhysicalMaterial.specularAA')['matches'][0]['next'])

    def test_discovery_links_to_composable_operations_without_claiming_coverage(self):
        from .api_discovery import discover_content
        result = discover_content(b'EditableMesh.boolean', '<inline>', cmd_api.typescript_lookup)
        item = result['items'][0]['implementation'][0]
        self.assertEqual(item['name'],'EditableMesh.boolean')
        self.assertEqual([v['name'] for v in item['static_calls']],
                         ['EditableMesh.prepareBoolean','PreparedBoolean.solve','PreparedBoolean.assemble'])
        self.assertIn('tests/projects/procgen/',item['test_site']['source'])

    def test_effect_discovery_preserves_other_goals_and_uncovered_text(self):
        from .api_discovery import discover_content
        text = '自动从多个机位截图，空气中的微粒散射光线，QZXQZXQZX'
        data = discover_content(text.encode(), '<inline>', cmd_api.typescript_lookup)
        names = {c['name'] for row in data['items'] for c in row['implementation']}
        self.assertTrue({'shots', 'VolumetricFog'} <= names, names)
        self.assertIn({'text': 'QZXQZXQZX', 'line': 1}, data['unresolved_clauses'])
        self.assertEqual(data['status'], 'partial')
        row = next(i for i in data['items'] if i.get('via') == 'effect')
        self.assertTrue(all(a in row['text'].lower() and b in row['effect'].lower() for a,b in row['alignment']))
        self.assertEqual(row['status'], 'approximate')

    def test_external_evaluation_keeps_expected_names_out_of_lookup(self):
        from .api_discovery import evaluate
        calls = []
        def run(queries, **options):
            self.assertIs(options.get('search'), True)
            calls.extend(queries)
            return cmd_api.typescript_lookup(queries, **options)
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'set.json'
            path.write_text(json.dumps([{'text':'NavMesh.findPath', 'expected':[['Absent', 'NavMesh.findPath'], ['Wrong']]},
                                        {'text':'NV-UNKNOWN-9999', 'expected':[]}]), encoding='utf8')
            stats = evaluate(path, run)
            self.assertEqual(calls, ['NavMesh.findPath', 'NV-UNKNOWN-9999'])
            self.assertEqual((stats['hits'],stats['goals'],stats['complete'],stats['negatives'],stats['false_positives']), (1,2,0,1,0))
            path.write_text(json.dumps([{'text':'NavMesh.findPath', 'expected':[['NavMesh.findPath']], 'forbidden':['NavMesh.findPath']}]), encoding='utf8')
            stats = evaluate(path, run)
            self.assertEqual((stats['hits'],stats['complete'],stats['violations']), (1,0,1))
            for bad in ([], [{}], [{'text':'q','expected':[],'forbidden':'invalid'}], [{'text':'q','expected':['bad']}], [{'text':'q','expected':[[]]}]):
                path.write_text(json.dumps(bad), encoding='utf8')
                with self.assertRaises(ValueError):
                    evaluate(path, run)

    def test_discover_accepts_inline_multicapability_requirements(self):
        request = '\u5bfc\u5165 glTF \u6a21\u578b\uff0c\u8ba9\u89d2\u8272\u81ea\u52a8\u5bfb\u8def\u5e76\u5904\u7406\u7269\u7406\u78b0\u649e\uff0c\u6dfb\u52a0\u4f53\u79ef\u96fe\u3001UI \u548c\u97f3\u9891\uff0c\u8fd0\u884c\u540e\u622a\u56fe\u5e76\u6d4b\u91cf\u6027\u80fd\u3002'
        output = io.StringIO()
        with redirect_stdout(output):
            self.assertEqual(main(SimpleNamespace(rest=[request])), 0)
        data = json.loads(output.getvalue())
        self.assertEqual(data['mode'], 'discover')
        self.assertEqual(data['task'], '<inline>')
        goals = {item['goal'] for item in data['items'] if item.get('goal')}
        expected = {'\u8d44\u4ea7\u5bfc\u5165', '\u89d2\u8272\u79fb\u52a8', '\u5bfc\u822a\u5bfb\u8def', '\u7269\u7406\u78b0\u649e', '\u4f53\u79ef\u96fe',
                    'UI \u5e03\u5c40', '\u97f3\u9891\u6df7\u97f3', '\u6027\u80fd\u6d4b\u91cf'}
        self.assertTrue(expected <= goals)
        for item in data['items']:
            for card in item['implementation'] + item['verification']:
                self.assertTrue((cmd_api.REPO / card['source']).is_file(), card)

    def test_plain_language_cross_domain_discovery(self):
        for text, expected in [
            ('雾中有光束，按键发声，重现操作并留下有声视频',
             {'VolumetricFog', 'input.wasPressed', 'AudioSystem.play', 'run.input', 'record'}),
            ('把方块切掉一角', {'EditableMesh.boolean'}),
            ('Cut off a corner of a cube', {'EditableMesh.boolean'}),
        ]:
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(main(SimpleNamespace(rest=[text])), 0)
            actual = {c['name'] for row in json.loads(out.getvalue())['items'] for c in row['implementation']}
            self.assertFalse(expected - actual, (text, actual))

    def test_repeated_key_events_do_not_imply_replay(self):
        cases = [('按住键盘会反复触发，只在刚按下一帧怎么处理', 'input.wasPressed'),
                 ('动画播放到指定秒数时需要触发回调', 'Animator.onMarker')]
        for (q, expected), row in zip(cases, lookup([q for q,_ in cases], search=True)['results']):
            self.assertFalse(row.get('intents'), q)
            self.assertIn(expected, [r['name'] for r in row['matches'][:5]], q)

    def test_commands_come_from_the_help_registry(self):
        from .cli import build_parser
        from .contracts import children
        rows = list(cmd_api.command_rows())
        names = {row['name']: row['lookup_args'] for row in rows}
        self.assertEqual(len(rows), len(names))
        self.assertTrue(children(build_parser()).keys() <= names.keys())
        for path in ('asset.validate','package.crash.symbolize','world.bake','job.list','doctor'):
            self.assertEqual(names[path], [*path.split('.'), '-h', '--json'])
        self.assertEqual(names['cinema.resume'], ['cinema', '-h', '--json'])

    def test_map_resolves_exports_and_degrades_without_compiler(self):
        catalog = cmd_api.capability_map()
        self.assertEqual(catalog['mode'], 'map')
        self.assertNotIn('members',catalog)
        self.assertIn('api --all', catalog['expand'])
        self.assertLess(len(json.dumps(catalog, ensure_ascii=False)), 18000)
        self.assertIn('VolumetricFog',catalog['modules']['render'].split())
        self.assertIn('check',catalog['tools']['command'].split())
        self.assertIn('ctl.perf.get',catalog['tools']['control'].split())
        with patch.object(cmd_api, 'node_exe', return_value=None):
            degraded = cmd_api.capability_map()
        self.assertEqual(degraded['status'], 'partial')
        self.assertIn('Node', degraded['reason'])
        self.assertIn('check',degraded['tools']['command'].split())
        self.assertNotIn('modules',degraded)

    def test_outline_is_exact_and_follows_declarations_across_kinds(self):
        full = cmd_api.capability_map(all_members=True)
        self.assertLess(list(full).index('expand'), list(full).index('modules'))
        self.assertIn('next.page', full['expand'])
        self.assertIn('Object3D',full['shared_with']['Mesh'].split())
        self.assertNotIn('position',full['members']['Mesh'].split())
        self.assertIn('actions.pressed',full['members']['input'].split())
        setting = 'nova.json.render.ao.radius'
        self.assertIn(setting,full['tools']['setting'].split())
        chosen = cmd_api.capability_map(['Mesh','Mesh.position','Mesh.positions','Mesh',setting,'run.input','ctl.perf.get'])
        self.assertIn('position',chosen['members']['Mesh'].split())
        self.assertEqual(chosen['unresolved'],['Mesh.positions'])
        self.assertEqual(chosen['lookup']['run.input'],['run','input','-h','--json'])
        self.assertEqual(chosen['next']['inspect'],['api','Mesh','Mesh.position',setting])
        self.assertTrue(chosen['contracts']['Mesh.position']['signature'])
        self.assertIn('last held side',cmd_api.capability_map(['input.wasReleased'])['contracts']['input.wasReleased']['summary'])
        self.assertEqual(cmd_api.capability_map(['NoSuchApi'])['status'],'no-match')

    def test_actions_and_objects_in_either_language_with_and_without_vectors(self):
        cases = {
            '给同一场景换参数看前后差异': 'bench.branch', 'A/B test a setting with identical inputs': 'bench.branch',
            '自动从多个机位截图': 'shots', 'take snapshots from four angles': 'shots',
            '第三人称相机穿墙': 'Physics.limitCamera', '第三人称视角靠近墙壁': 'Physics.limitCamera', 'keep the camera from clipping through geometry': 'Physics.limitCamera',
            '找出哪条绘制命令写了这个像素': 'run.pixel', 'which pass wrote this texel': 'ctl.perf.get',
            '把操作录下来反复测试': 'run.record-input', 'replay 鼠标 clicks': 'run.input',
            '角色走路脚底打滑': 'Animator.setIk', 'feet slide during the walk cycle': 'CharacterState.slipping',
            '陡坡上打滑': 'CharacterState.slipping', '重复方块': 'InstancedMesh', '机械臂 IK': 'Animator.setIk',
            '带洞实体': 'EditableMesh.boolean', 'read back audio samples': 'AudioSystem.render'}
        unsupported = ['自动识别语音输入', '通过脑电波控制角色', 'camera face recognition', 'replay my dreams',
                       'generate voices from text', 'NV-UNKNOWN-9999', 'Physics.unknownMethod']
        for model in ('off', ''):
            with patch.dict(os.environ, NOVA_API_MODEL=model):
                result = lookup([*cases, *unsupported], limit=5, search=True)['results']
            for (q, expected), row in zip(cases.items(), result):
                self.assertIn(expected, [m['name'] for m in row['matches']], q)
                if '第三人称' in q:
                    self.assertEqual(row['matches'][0]['name'], expected)
                for route in row['intents']:
                    self.assertTrue(route['constraints'] and route['verification'])
                    self.assertTrue(all(term in q for term in route['matched']))
            for row in result[len(cases):]:
                self.assertEqual(row['match_type'], 'no-match', row['query'])
                self.assertFalse(row['matches'] or row.get('semantic', {}).get('suggestions'))

    def test_retrieval_preserves_direction_binding_evidence_and_unrelated_requests(self):
        cases = {'从局部坐标切到世界空间': 'Object3D.localToWorld', '切换显卡': 'run.adapter',
                 'recompute mesh normals': 'BufferGeometry.computeVertexNormals',
                 'print the scene hierarchy': 'ctl.scene.dump', 'limit parallel simulations': 'sim.jobs',
                 'how can I measure GPU time spent on each pass': 'ctl.perf.get'}
        negatives = ['如何把歌声转成文字', '在地铁上听到一段背景音乐该怎么识别歌名', '自动生成背景音乐',
                     'can I reserve a meeting room for next week', 'how do I measure a window for new curtains',
                     'I need to update the mailing address on my credit card', 'I want to compare prices on two different cameras']
        for model in ('off', ''):
            with patch.dict(os.environ, NOVA_API_MODEL=model):
                results = lookup([*cases, *negatives], search=True)['results']
            for (q, expected), result in zip(cases.items(), results):
                hit = result['matches'][0]
                self.assertEqual(hit['name'], expected, q)
                self.assertTrue(hit['lookup_args'])
                self.assertTrue(set(hit.get('matched_forms', {})) <= set(hit['matched']))
            for result in results[len(cases):]:
                self.assertFalse(result['matches'] or result.get('semantic', {}).get('suggestions'), result['query'])

    def test_task_groups_synonyms_explains_ambiguity_and_keeps_text_inert(self):
        from .cmd_shots import validate_plan
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / '测试 task.md'
            marker = Path(folder) / 'should-not-exist'
            path.write_text(f"""# 需求
1. 跟拍镜头靠墙。Avoid camera collision.
2. 多视角截图；查像素写入来源
3. 记录键鼠操作。脚底滑动
4. 录制
5. NV-GPU-0007
6. nova.json.render.reflectionSamples
7. Physics.limitCamera
8. echo text > "{marker}"
9. 通过脑电波控制角色""", encoding='utf-8-sig')
            output = io.StringIO()
            with redirect_stdout(output):
                self.assertEqual(main(SimpleNamespace(rest=['--task', str(path)])), 0)
            data = json.loads(output.getvalue())
            self.assertFalse(marker.exists())
            self.assertEqual(data['mode'], 'discover')
            self.assertEqual(data['items'][-1]['status'], 'no-match')
            self.assertTrue(any(i.get('clarify') and not i['implementation'] for i in data['items']))
            for item in data['items']:
                for card in item['implementation'] + item['verification']:
                    self.assertTrue((cmd_api.REPO / card['source']).is_file(), card)
                    self.assertNotIn(str(marker), ' '.join(card['lookup_args']))
            routed = {i['goal']: i for i in data['items'] if 'goal' in i}
            self.assertEqual(len(routed['相机避障']['also']), 1)
            camera = routed['相机避障']['implementation'][0]
            self.assertIn('limitCamera(', camera['example'])
            self.assertIn('metres', camera['summary'])
            validate_plan(routed['多机位检查']['implementation'][0]['example'])
            self.assertEqual(routed['像素写入追踪']['verification'][0]['lookup_args'], ['run', 'pixel', '-h', '--json'])
            self.assertIn('replay.complete', routed['输入录入与回放']['constraints'][0])
            for goal in ('角色物理滑移', '动画足部接触'):
                self.assertEqual(routed[goal]['status'], 'ambiguous')
                self.assertTrue(routed[goal]['verification'])
            exact = [i['implementation'][0]['name'] for i in data['items'] if i['status'] == 'exact']
            self.assertEqual(exact, ['NV-GPU-0007', 'nova.json.render.reflectionSamples', 'Physics.limitCamera'])
            path.write_bytes(b'')
            self.assertEqual(cmd_api.discover_task(str(path))['status'], 'no-match')
            path.write_bytes(b'\x00\xff')
            with self.assertRaises(ValueError):
                cmd_api.discover_task(path)


class ApiLookupTests(unittest.TestCase):
    def exact(self, query):
        result = lookup(query)
        self.assertEqual(result["mode"], "exact")
        self.assertTrue(result["matches"], query)
        return result["matches"]

    def test_long_queries_expose_literal_evidence_with_and_without_vectors(self):
        questions = {'how can I keep pixel art sharp when zooming in': 'Texture.magFilter',
                     'attach an object to an animated hand bone': 'Animator.boneMatrix',
                     '怎么把门的旋转中心移到门轴上': 'BufferGeometry.translate',
                     '怎么在攻击动画挥到一半时触发事件': 'Animator.onMarker',
                     '怎么看当前画面一共提交了多少次绘制': 'ctl.perf.get',
                     '运行时怎么把物体的碰撞范围画出来': 'DebugView.physics',
                     '正式打包时怎么排除测试用的资源': 'nova.json.package.exclude'}
        unrelated = ['怎么把扫描的合同转成可编辑文档', 'remove duplicate contacts from my phone',
                     'how to set up automatic replies for vacation emails']
        for model in ('off', ''):
            with patch.dict(os.environ, NOVA_API_MODEL=model):
                results = lookup([*questions, *unrelated], search=True)['results']
            for q, result in zip(questions, results):
                self.assertTrue(result['partial'], q)
                hit = result['matches'][0]
                self.assertEqual(hit['name'], questions[q], q)
                self.assertTrue(hit['matched'] and all(t in q for t in hit['matched']), q)
            for result in results[len(questions):]:
                self.assertFalse(result['matches'] or result['semantic'].get('suggestions'), result['query'])
        self.assertEqual(self.exact('DeformedGeometry.translate')[0]['name'], 'DeformedGeometry.translate')

    def test_action_results_disclose_interface_and_inflection_evidence(self):
        with patch.dict(os.environ, NOVA_API_MODEL='off'):
            image, state, mesh = lookup(['export packed RGB image to exr',
                'how to restore a snapshot of the random streams',
                'how can I cap simple planar openings'], search=True)['results']
        for result, action, term, source in [(image, 'encodeExrFloat', 'packed', 'FloatRgbImage'),
                (state, 'restoreState', 'streams', 'StateSnapshot')]:
            hit = result['matches'][0]
            self.assertEqual(hit['name'], action)
            self.assertEqual(hit['via_types'][term], source)
            self.assertIn(source, hit['signature'])
            self.assertIn(term, self.exact(source)[0]['doc'])
        self.assertEqual(mesh['matches'][0]['matched_forms'], {'openings':'opening'})

    def test_prose_uses_independent_terms_across_sentences_and_rejects_unrelated_actions(self):
        cases = [('大型地图里需要分格加载地形。相机移动时，怎么设置卸载半径和每帧预算？', 'WorldPartition'),
                 ('The default startup script must stay intact. Can I launch a different script for testing?', 'run.entry'),
                 ('How can I run several simulations in parallel with multiple workers?', 'sim.jobs')]
        unrelated = ['How do I update my credit card number and billing address after a move?',
                     'How do I remove the reflection in my living room window without buying new curtains?',
                     '我已经有视频和混音音频，怎样自动识别演员说的每一句话并翻译为英文字幕？',
                     '我想用文字描述自动生成一段带混响的音频，怎么选听者的位置？']
        for model in ('off', ''):
            with patch.dict(os.environ, NOVA_API_MODEL=model):
                queries = [q for q, _ in cases] + unrelated
                results = lookup(list(queries), search=True)['results']
            for (q, expected), result in zip(cases, results):
                hits = {m['name']: m for m in result['matches'][:5]}
                self.assertIn(expected, hits, q)
                hit = hits[expected]
                self.assertGreaterEqual(len(set(hit['matched'])), 2)
                self.assertTrue(all(t in q.lower() for t in hit['matched']))
                self.assertTrue(set(hit.get('matched_forms', {})) <= set(hit['matched']))
            for result in results[len(cases):]:
                self.assertFalse(result['matches'] or result['semantic'].get('suggestions'), result['query'])

    def test_long_semantic_suggestions_explain_local_and_owner_evidence(self):
        queries = ['怎么把布帘最上面一排点固定在弯曲的帘杆上？', '选角界面里怎么用 await 读入一个 glb 模型？',
                   'How can I keep an avocado from browning overnight?', 'How often should I water a potted basil plant?']
        with patch.dict(os.environ, NOVA_API_MODEL=''):
            cloth, model, *others = lookup(list(queries), search=True)['results']
        hit = next(m for m in cloth['semantic']['suggestions'] if m['name'] == 'Cloth.pinTopRow')
        self.assertIn('固定', hit['terms'])
        self.assertIn(['布帘', 'cloth'], hit['alignment'])
        self.assertEqual(hit['via'], 'operation')
        self.assertNotIn(hit['name'], [m['name'] for m in cloth['matches']])
        load = next(m for m in model['semantic']['suggestions'] if m['name'] == 'GLTFLoader.loadAsync')
        self.assertIn('glb', load['owner_terms'])
        self.assertIn('glb', self.exact('GLTFLoader')[0]['doc'])
        for result in others:
            self.assertFalse(result['matches'] or result['semantic']['suggestions'])
        with patch.dict(os.environ, NOVA_API_MODEL='off'):
            single, repeated = lookup(['how to find the missing marker',
                                       'how to find the missing marker and markers'], search=True)['results']
        self.assertEqual(single['matches'], repeated['matches'])

    def test_offline_semantics_are_traceable_and_separate_from_literal_matches(self):
        with patch.dict(os.environ, NOVA_API_MODEL=''):
            rows = lookup([term for term in ('sea waves', '天空', '风速', '体积雾', '倒角', '光追反射', '何以解忧')], search=True)['results']
        for result, expected in zip(rows, ('Ocean.', 'Atmosphere.', 'WindField.speed')):
            self.assertEqual(result['matches'], [])
            info = result['semantic']
            self.assertEqual(info['status'], 'ready')
            match = next(r for r in info['suggestions'] if r['name'].startswith(expected))
            self.assertGreater(match['similarity'], 0)
            self.assertIn(match['source'], [row['source'] for row in self.exact(match['name'])])
        for result, name in zip(rows[3:], ('Renderer.fog', 'EditableMesh.bevelEdges', 'Renderer.rayTracedReflections')):
            self.assertIn(name, [row['name'] for row in result['matches'][:3]])
        self.assertEqual(rows[-1]['semantic']['suggestions'], [])
        self.assertNotIn('semantic', lookup('Renderer.fog'))

    def test_full_names_and_visible_terms_limit_unrelated_vector_suggestions(self):
        queries = {'rigid body': 'RigidBody', 'scene background': 'Scene.background',
                   'moving occluder': 'Renderer.taaDepthRejection', 'mesh 倒角': 'EditableMesh.bevelEdges',
                   'temporal ghosting': 'Renderer.taaDepthRejection'}
        for model in ('off', ''):
            with patch.dict(os.environ, NOVA_API_MODEL=model):
                results = lookup(list(queries), search=True)['results']
            for q, result in zip(queries, results):
                self.assertEqual(result['matches'][0]['name'], queries[q], q)
                self.assertFalse(result['semantic'].get('suggestions'), q)

    def test_background_audio_and_disocclusion_are_distinct_even_without_vectors(self):
        queries = {'背景色怎么改': 'Scene.background', '背景颜色': 'Scene.background',
                   '背景音乐音量': 'AudioBus.volume', '物体移开后背景有残影': 'Renderer.taaDepthRejection',
                   '移动有残影': 'Renderer.taaDepthRejection', '按键松开之后': 'input.wasReleased'}
        for model in ('off', ''):
            with patch.dict(os.environ, NOVA_API_MODEL=model):
                results = lookup(list(queries), search=True)['results']
            for q, result in zip(queries, results):
                self.assertEqual(result['matches'][0]['name'], queries[q], q)
                if queries[q] != 'AudioBus.volume':
                    candidates = result['matches'] + result['semantic'].get('suggestions', [])
                    self.assertNotIn('AudioBus.volume', [c['name'] for c in candidates], q)

    def test_whole_term_precedes_longer_compound_with_or_without_vectors(self):
        terms = {'光追反射': ('rtReflections', 'rayTracedReflections'),
                 '光追反射采样': ('reflectionSamples', 'reflectionSamples')}
        for model in ('off', ''):
            with patch.dict(os.environ, NOVA_API_MODEL=model):
                rows = lookup(list(terms), search=True)['results']
            for result, (setting, member) in zip(rows, terms.values()):
                self.assertCountEqual([r['name'] for r in result['matches'][:2]],
                                      ['nova.json.render.' + setting, 'Renderer.' + member], (model, result['query']))

    def test_bilingual_retrieval_ablation_on_fixed_questions(self):
        # First five visible candidates, literal hits first. This measures discovery
        # only, not successful use or the separate unseen-task acceptance target.
        questions = {
            '湖面起伏': 'Ocean', '降低音量': 'AudioSource.volume|AudioSystem.volume',
            '天空': 'Atmosphere|Sky', '让声音有回声': 'Reverb|reverb|delay', '聚光灯': 'SpotLight',
            '刚体': 'RigidBody', '环境光': 'AmbientLight', '骨头动画': 'Animat', '粒子效果': 'Particle',
            '让画面产生景深效果': 'DepthOfField', '相机透视投影': 'PerspectiveCamera', '导航网格': 'NavMesh',
            'sea waves': 'Ocean', 'background music loudness': 'AudioSystem.volume|AudioSource.volume',
            'skeletal motion': 'Animat|Skeleton', 'mesh chamfer': 'bevelFace', 'audio reverberation': 'reverb|Reverb',
            'focus blur': 'DepthOfField', 'perspective projection camera': 'PerspectiveCamera',
            'spot lamp': 'SpotLight', 'volumetric fog 雾': 'VolumetricFog|Renderer.fog', 'mesh 倒角': 'bevelFace',
            '录制 audio': 'record', 'ray traced 反射': 'rayTracedReflections|rtReflections',
        }
        unrelated = ['螺丝拧入木头的阻力曲线', 'what is for dinner', '何以解忧', '顶层谜题', 'xxyzzqq']
        def measure(model):
            with patch.dict(os.environ, NOVA_API_MODEL=model):
                results = lookup([*questions, *unrelated], search=True)['results']
            hits = set()
            for result, question in zip(results, [*questions, *unrelated]):
                alternatives = result['semantic'].get('suggestions', [])
                candidates = (result['matches'] + alternatives)[:5]
                if question in unrelated:
                    self.assertEqual(candidates, [], question)
                elif any(key in row['name'] for key in questions[question].split('|') for row in candidates):
                    hits.add(question)
            return hits
        literal, hybrid = measure('off'), measure('')
        self.assertGreaterEqual(len(hybrid), 22, sorted(questions.keys() - hybrid))
        self.assertTrue(literal <= hybrid, sorted(literal - hybrid))

    def test_opposite_input_edges_and_cross_domain_ambiguity(self):
        queries = {'按键抬起':'input.wasReleased', '按键按下':'input.wasPressed', '半透明材质':'Material.transparent',
                   '镜头对焦距离':'focusDistance', 'mesh subtraction':'EditableMesh.boolean', 'pause simulation':'ctl.time.pause',
                   'ramp audio gain':'AudioBus.fade', 'surface roughness':'MeshStandardMaterial.roughness'}
        results = lookup(list(queries), search=True)['results']
        for question, result in zip(queries, results):
            self.assertTrue(result['matches'][0]['name'].endswith(queries[question]), question)

    def test_vector_override_disable_and_corruption_preserve_symbol_lookup(self):
        import struct
        with tempfile.TemporaryDirectory() as directory:
            model = Path(directory) / 'small.nvec'
            # A different dimension and vocabulary, then a changed file at the same path.
            with patch.dict(os.environ, NOVA_API_MODEL=str(model)):
                for width in (4, 8):
                    model.write_bytes(b'NVEC1Q8\0' + struct.pack('<II', 1, width) + bytes([1]) * width +
                                      struct.pack('<ff', 1., -1.) + '▁ocean'.encode())
                    result = lookup('ocean', search=True)
                    self.assertEqual(result['semantic']['dim'], width)
                    self.assertTrue(result['matches'])
                model.write_bytes(b'broken')
                result = lookup('ocean', search=True)
                self.assertEqual(result['semantic']['status'], 'unavailable')
                self.assertTrue(result['matches'])
        with patch.dict(os.environ, NOVA_API_MODEL='off'):
            result = lookup('ocean', search=True)
            self.assertEqual(result['semantic']['status'], 'disabled')
            self.assertTrue(result['matches'])

    def test_method_lookup_returns_signature_javadoc_and_source(self):
        match, = self.exact("Physics.addCharacter")
        self.assertIn("addCharacter(options?:", match["signature"])
        self.assertIn("world metres", match["doc"])
        self.assertEqual(match["source"], "engine/physics.ts")
        self.assertGreater(match["line"], 0)
        self.assertEqual(match["import"], 'import { Physics } from "nova"')

    def test_object_api_members_are_queryable(self):
        match, = self.exact("input.isDown")
        self.assertIn("key: string", match["signature"])
        self.assertIn("either side", match["doc"])
        self.assertEqual(match["import"], 'import { input } from "nova"')
        nested, = self.exact("input.actions.bind")
        self.assertEqual(nested["import"], 'import { input } from "nova"')

    def test_class_query_is_compact_and_constructor_is_available(self):
        match, = self.exact("Camera")
        self.assertTrue(match["signature"].startswith("export class Camera"))
        self.assertNotIn("{", match["signature"])
        constructor, = self.exact("Physics.constructor")
        self.assertIn("PhysicsOptions", constructor["signature"])
        self.assertEqual(constructor["doc"], "")

    def test_static_class_members_are_resolved_from_the_constructor_type(self):
        build, = self.exact("NavMesh.build")
        self.assertTrue(build["signature"].startswith("static build("))
        self.assertIn("walkable area", build["doc"])
        self.assertEqual(build["import"], 'import { NavMesh } from "nova"')

    def test_variable_statement_documentation_is_preserved(self):
        clock, = self.exact("time")
        self.assertIn("Updated by the engine", clock["doc"])

    def test_overloads_and_type_only_imports_are_reported(self):
        param, = self.exact("param")
        self.assertEqual(len(param["signature"].splitlines()), 4)
        self.assertIn("initial: boolean", param["signature"])
        self.assertIn("T extends number | boolean | string", param["signature"])
        point, = self.exact("Point")
        self.assertEqual(point["import"], 'import type { Point } from "nova"')
        direct, = self.exact("Renderer.restir")
        self.assertIn("RestirSettings", direct["related"])
        for name in ("RestirSettings.emissiveMeshes", "RestirSettings.candidates",
                     "RestirGi", "RestirGi.enabled", "RestirGi.hybrid", "RadianceCache.enabled"):
            contract, = self.exact(name)
            self.assertEqual(contract["import"], 'import type { ' + name.split('.')[0] + ' } from "nova"')
        option, = self.exact("BodyOptions.shape")
        self.assertEqual(option["import"], 'import type { BodyOptions } from "nova"')

    def test_inherited_and_native_contracts_have_their_actual_imports_and_signature_users(self):
        for model in ('off', ''):
            with patch.dict(os.environ, NOVA_API_MODEL=model):
                terms = ['onGround', 'jumpSpeed', '判断角色是否着地', '弹跳系数', '降低音量', '一边录屏一边把游戏声音一起保存']
                ground, jump, landed, bounce, volume, capture = lookup(list(terms), search=True)['results']
            for result in (ground, landed):
                top = result['matches'][0]
                self.assertEqual(top['name'], 'CharacterState.onGround')
                self.assertEqual(set(top['type_users']), {'Character.state', 'Character.move'})
            self.assertEqual(jump['matches'][0]['name'], 'CharacterInput.jumpSpeed')
            self.assertEqual(bounce['matches'][0]['name'], 'BodyOptions.restitution')
            self.assertIn('AudioSource.volume', [item['name'] for item in volume['matches']])
            self.assertEqual([item['name'] for item in capture['matches']], ['record'])
        public, native, ground = [r['matches'][0] for r in lookup([
            'BodyOptions.restitution', 'BodyDesc.restitution', 'CharacterState.onGround'])['results']]
        self.assertEqual(public['import'], 'import type { BodyOptions } from "nova"')
        self.assertEqual(public['next']['module'], ['api', '--module', 'physics'])
        self.assertEqual(native['import'], 'import type { BodyDesc } from "nova-native"')
        self.assertEqual((public['source'], public['line']), (native['source'], native['line']))
        self.assertEqual(ground['next']['type_users'], ['api', *ground['type_users']])
        self.assertEqual(ground['import'], 'import type { CharacterState } from "nova-native"')

    def test_constructor_uses_the_class_construct_signature(self):
        constructor, = self.exact("Physics.constructor")
        self.assertIn("options?: PhysicsOptions", constructor["signature"])

    def test_namespace_import_matches_the_root_public_export(self):
        read_text, = self.exact("fs.readText")
        self.assertEqual(read_text["import"], 'import { fs } from "nova"')

    def test_search_uses_documentation_and_signature(self):
        result = lookup("orbit target radians")
        self.assertEqual(result["mode"], "search")
        self.assertTrue(any(row["name"] == "OrbitControls" for row in result["matches"]))

    def test_type_alias_search_keeps_its_declared_definition(self):
        result = lookup("world metres")
        matches = list(result["matches"])
        while result.get("next_offset") is not None:
            self.assertEqual(result["next_offset"], len(matches))
            result = lookup("world metres", offset=result["next_offset"])
            self.assertTrue(result["matches"])
            matches.extend(result["matches"])
        point, = [row for row in matches if row["name"] == "Point"]
        self.assertIn("export type Point =", point["signature"])
        self.assertNotIn(": any", point["signature"])

    def test_controls_show_the_actual_input_contract(self):
        result = lookup("OrbitControls.constructor")
        self.assertEqual(result["scope"], "nova-root-exports")
        self.assertNotIn("import_aliases", result)
        self.assertIn("input", result["matches"][0]["doc"])
        self.assertNotIn("domElement", result["matches"][0]["signature"])

    def test_one_entry_keeps_both_tool_and_script_names_and_distinct_directions(self):
        def invoke(*args):
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(main(SimpleNamespace(rest=list(args))), 0)
            return json.loads(out.getvalue())
        sim = invoke('sim')
        self.assertIn('sim', sim['members'])
        self.assertEqual(sim['tool']['kind'], 'command')
        self.assertEqual(invoke('record.input')['contract']['lookup_args'], ['record','input','-h','--json'])
        batch = invoke('sim', 'run.input', 'input.actions.released', 'nova.json.render.ao.radius')
        self.assertFalse(batch['unresolved'])
        self.assertEqual(batch['results'][1]['mode'], 'tool')
        timing = {row['query']: row['tool'] for row in invoke('record.fps', 'record.audio', 'record.speed')['results']}
        mix = timing['record.audio']['constraints']['mix']
        rates = timing['record.fps']['constraints']
        self.assertEqual(rates['default'], mix['fps'])
        self.assertEqual(rates['mixed_stream_fps'], [60, 30])
        self.assertEqual(rates['mixed_sequence_fps'], [60])
        self.assertEqual(timing['record.speed']['constraints']['with_mix'], mix['speed'])
        absent = invoke('Unknown.localToWorld')
        self.assertFalse(absent['matches'])
        self.assertIn('Object3D.localToWorld', absent['next']['compare'])
        compact = invoke('input.actions.pressed','input.actions.released','Unknown.localToWorld')
        self.assertEqual(compact['unresolved'], ['Unknown.localToWorld'])
        self.assertIn('Object3D.localToWorld', compact['results'][2]['same_member']['Unknown.localToWorld'])
        self.assertIn('last held', compact['results'][1]['matches'][0]['doc'])
        self.assertIn('first down', compact['results'][0]['matches'][0]['doc'])
        fields = invoke('input.actions.bindAxis')['matches'][0]['local_types']
        self.assertIn('negative?',next(row for row in fields if row['name']=='AxisBinding')['signature'])

    def test_symbol_lookup_accepts_json_flag_promised_by_help(self):
        output = io.StringIO()
        with redirect_stdout(output):
            code = main(SimpleNamespace(rest=['AudioSystem', '--json']))
        self.assertEqual(code, 0)
        data = json.loads(output.getvalue())
        self.assertEqual(data['mode'], 'exact')
        self.assertEqual(data['matches'][0]['name'], 'AudioSystem')
    def test_no_arguments_discovers_live_exports(self):
        output = io.StringIO()
        with redirect_stdout(output):
            code = main(SimpleNamespace(rest=[]))
        self.assertEqual(code, 0)
        data = json.loads(output.getvalue())
        self.assertEqual(data['mode'], 'map')
        self.assertIn('Physics', data['modules']['physics'].split())
        self.assertIn('physics', data['modules'])
        self.assertEqual(data['next']['all'], ['api', '--all'])

    def test_search_and_native_contracts_preserve_declaration_details(self):
        unknown, render, lights, collision, waves = lookup(
            ['xxx', 'render scene', '灯光', '碰撞', '水波'], search=True)['results']
        move, params, velocity, scale, width, present = lookup([
            'Character.move', 'CharacterInput', 'CharacterInput.velocity', 'Renderer.renderScale',
            'GpuTexture.width', 'RendererOptions.present'])['results']
        self.assertEqual((unknown['matches'], unknown['total']), ([], 0))

        def names(result):
            return [r['name'] for r in result['matches']]

        self.assertIn('Renderer.render', names(render)[:3])
        self.assertIn('PointLight', names(lights))
        self.assertIn('DirectionalLight', names(lights))
        self.assertTrue(collision['matches'])
        self.assertIn('Ocean', names(waves))
        self.assertIn('CharacterInput', move['matches'][0]['related'])
        self.assertIn('velocity', params['matches'][0]['members'])
        field = velocity['matches'][0]
        self.assertEqual(field['module'], 'nova-native')
        self.assertIn('m/s', field['doc'])
        self.assertIn('velocity?', field['signature'])
        self.assertIn('set renderScale', scale['matches'][0]['signature'])
        self.assertIn('readonly width', width['matches'][0]['signature'])
        self.assertIn('present?', present['matches'][0]['signature'])

    def test_source_filter_and_paging_do_not_lose_exports(self):
        first = lookup('', module='scene', limit=3)
        page = lookup('', module='scene', limit=3, offset=first['next_offset'])
        self.assertEqual(page['offset'], 3)
        self.assertEqual(page['total'], first['total'])
        self.assertEqual(len({r['name'] for r in first['matches'] + page['matches']}), 6)
        self.assertTrue(all('/scene/' in r['source'] for r in page['matches']))

    def test_sweep_signature_follows_nested_local_aliases_without_phantom_exports(self):
        sweep, options, edit, region = lookup(['sweep', 'SweepOptions', 'EditableMesh.fromGeometry', 'EditableMesh.extrudeRegion'])['results']
        row = sweep['matches'][0]
        types = {t['name']: t for t in row['local_types']}
        self.assertEqual(set(types), {'Outline', 'XY', 'XYZ'})
        self.assertIn('readonly [number, number]', types['XY']['signature'])
        self.assertEqual(types['XY']['source'], 'engine/procgen/polygon.ts')
        self.assertIn('SweepOptions', row['next']['related'])
        self.assertIn('EditableMesh.fromGeometry', row['next']['related'])
        self.assertIn('EditableMesh.extrudeRegion', edit['matches'][0]['next']['related'])
        self.assertIn('EditableMesh.toStaticMesh', region['matches'][0]['next']['related'])
        self.assertNotIn('Outline', row['related'])
        self.assertEqual(options['matches'][0]['local_types'][0]['name'], 'XYZ')

    def test_unknown_query_is_a_clean_no_match(self):
        self.assertEqual(lookup("qzxv_nonexistent_api_934")["matches"], [])


class ApiDeclarationTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="nova-api-declarations-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        library = self.root / "engine"
        library.mkdir(parents=True)
        (self.root / "engine/tsconfig.base.json").write_text(json.dumps({"compilerOptions": {
            "strict": True, "target": "ES2023", "module": "ESNext", "moduleResolution": "Bundler"
        }}), encoding="utf-8")
        (library / "index.ts").write_text("""/** Units in metres. @example const amount = 2; */
export const amount = 2;
/** @internal Hidden variable. */
export const hiddenValue = 3;
export class Sample {
    private secret = 1;
    protected reserved = 2;
    #privateField = 3;
    /** @internal Hidden method. */
    hidden(): void {}
    /** Input in metres. */
    static make(value: number): Sample { return new Sample(value); }
    constructor(value: number);
    constructor(value: string);
    constructor(value: unknown) {}
    /** Numeric overload. */
    use(value: number): number;
    /** String overload. */
    use(value: string): string;
    use(value: unknown): unknown { return value; }
}
export class Closed { private constructor() {} }
export class Implicit {}
export function choose(value: number): number;
export function choose(value: string): string;
export function choose(value: unknown): unknown { return value; }
type Width = number;
type Height = number;
type Implementation = unknown;
export function size(value: Width): Height;
export function size(value: Implementation): Implementation { return value; }
""", encoding="utf-8")
        patcher = patch.object(cmd_api, "REPO", self.root)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_outline_tracks_new_and_removed_exports_without_terms_or_embeddings(self):
        src = self.root / 'engine/index.ts'
        with patch.dict(os.environ,NOVA_API_MODEL='off'):
            src.write_text('export class Invented { apply() {} private intern() {} }', encoding='utf8')
            overview = cmd_api.capability_map(all_members=True)
            self.assertEqual(overview['status'],'partial')
            self.assertIn('tools_error',overview)
            self.assertIn('Invented',overview['modules']['index'].split())
            members = overview['members']['Invented'].split()
            self.assertIn('apply',members)
            self.assertNotIn('intern',members)
            src.write_text('export const different = 2;',encoding='utf8')
            expanded = cmd_api.capability_map(['different','Invented.apply'])
            self.assertEqual(expanded['unresolved'],['Invented.apply'])
            self.assertIn('different',expanded['contracts'])

    def test_call_sites_use_symbol_identity_and_invalidate_on_test_edits(self):
        (self.root / 'engine/index.ts').write_text("""export function read() { return 3; }
export function store(value:number) { return value; }
export function combine() { return store(read()); }
export function later() { return () => read(); }
export class Base { constructor() {} }
export class Child extends Base {}
""", encoding='utf8')
        self.assertEqual([c['name'] for c in lookup('combine')['matches'][0]['static_calls']], ['read','store'])
        self.assertNotIn('static_calls',lookup('later')['matches'][0])
        test = self.root / 'tests/projects/sample/tests/compose.test.ts'
        test.parent.mkdir(parents=True)
        test.write_text("""import {read as source, store, combine, Child as C} from '../../../../engine/index';
declare function it(name:string, run:()=>void):void;
it('isolated',()=>{ const read = () => 1; combine(); read(); new C(); });
it('together',()=>{ store(source()); });
""", encoding='utf8')
        match, = lookup('read')['matches']
        self.assertEqual(match['test_site'],dict(source='tests/projects/sample/tests/compose.test.ts',line=4,also_calls=['store']))
        self.assertEqual(match['next']['calls'],['api','store'])
        self.assertEqual(lookup('Child')['matches'][0]['test_site']['line'],3)
        self.assertNotIn('test_site',lookup('Base')['matches'][0])
        test.write_text('export const invalid = (', encoding='utf8')
        self.assertNotIn('test_site', lookup('read')['matches'][0])
        test.unlink()
        self.assertNotIn('test_site', lookup('read')['matches'][0])

    def test_single_leader_keeps_aligned_effect_without_a_second_card(self):
        from .api_discovery import append_items
        (self.root / 'engine/index.ts').write_text("""/** Export channel curves.
 * @effect Export channel curves.
 */
export function exportChannelCurves(): void {}
""", encoding='utf8')
        with patch.object(cmd_api, 'discovery_rows', return_value=[]), patch.dict(os.environ, NOVA_API_MODEL='off'):
            row = cmd_api.typescript_lookup('export each channel curve', outcomes=True, search=True)
        self.assertFalse(row.get('effects'))
        self.assertEqual(row['primary_effect']['effect'], 'Export channel curves.')
        self.assertIn(['channel', 'channel'], row['primary_effect']['alignment'])
        # An aligned term inside one span must not claim a different clause.
        row['matches'][0]['matched'] = ['curve']
        result = dict(items=[])
        append_items(result, {}, [(1, 'export, each channel curve, missing channel codec')], dict(targets={}, results=[row]))
        item, = result['items']
        self.assertEqual(item['implementation'][0]['name'], 'exportChannelCurves')
        self.assertEqual(item['effect'], 'Export channel curves.')
        self.assertEqual(result['unresolved_clauses'], [dict(line=1, text='missing channel codec')])

    def test_effects_and_signature_links_follow_live_symbols(self):
        path = self.root / 'engine/index.ts'
        path.write_text("""export interface Payload { value:number }
/** Measure.
 * @effect 采集独立测量结果。Collect independent measured values.
 * @effect 导出逐通道曲线。Export channel curves.
 * @example const result = sample();
 */
export function sample(): Payload { return {value:1}; }
export function accept(value: Partial<Payload>): void {}
/** @internal */ export function hidden(value: Payload): void {}
""", encoding='utf8')
        match, = lookup('sample')['matches']
        self.assertEqual(match['next']['connected'], ['api','accept'])
        self.assertIn('采集',match['effect'])
        self.assertIn('@example',match['doc'])
        with patch.object(cmd_api,'discovery_rows',return_value=[]), patch.dict(os.environ,NOVA_API_MODEL='off'):
            result = cmd_api.typescript_lookup('采集独立测量结果', outcomes=True, search=True)
            self.assertEqual(result['effects'][0]['name'], 'sample')
            for query, evidence in [('导出逐通道曲线', '导出逐通道曲线。'), ('export channel curves', 'Export channel curves.')]:
                result = cmd_api.typescript_lookup(query, outcomes=True, search=True)
                hit = (result.get('effects') or [result.get('primary_effect')])[0]
                self.assertEqual(hit['effect'], evidence)
                self.assertTrue(all(term in evidence.lower() for _, term in hit['alignment']))
            path.write_text('export const replacement = 1;', encoding='utf8')
            self.assertFalse(cmd_api.typescript_lookup('采集独立测量结果', outcomes=True, search=True).get('effects'))

    def test_method_overloads_exclude_the_implementation_signature(self):
        result = lookup("Sample.use")
        match, = result["matches"]
        self.assertEqual(len(match["signature"].splitlines()), 2)
        self.assertNotIn("unknown", match["signature"])
        self.assertIn("Numeric overload", match["doc"])
        self.assertIn("String overload", match["doc"])

    def test_constructor_overloads_share_one_record(self):
        match, = lookup("Sample.constructor")["matches"]
        self.assertEqual(len(match["signature"].splitlines()), 2)
        self.assertNotIn("unknown", match["signature"])

    def test_function_overloads_exclude_the_implementation_signature(self):
        match, = lookup("choose")["matches"]
        self.assertEqual(len(match["signature"].splitlines()), 2)
        self.assertNotIn("unknown", match["signature"])

    def test_local_types_only_follow_public_overload_signatures(self):
        match, = lookup("size")["matches"]
        self.assertEqual([item["name"] for item in match["local_types"]], ["Width", "Height"])
        self.assertNotIn("local_types_truncated", match)

    def test_implementation_details_do_not_leak_through_search(self):
        result = lookup("Sample")
        match, = result["matches"]
        self.assertNotIn("{", match["signature"])
        for query in ("Sample.secret", "Sample.reserved", "Sample.#privateField", "Sample.hidden", "Closed.constructor", "hiddenValue"):
            result = lookup(query)
            self.assertNotEqual(result["mode"], "exact", query)

    def test_implicit_constructor_is_available(self):
        match, = lookup("Implicit.constructor")["matches"]
        self.assertIn("constructor()", match["signature"])

    def test_output_links_back_to_live_declarations_once_per_source_site(self):
        path = self.root / 'engine/index.ts'
        source = """export const direct = 1;
/** Read with {@link direct}. */
export const result = 2;
export class Switch {
    /** See {@link result} or {@linkcode result}. */
    enabled = false;
    /** See {@link result}. */
    private internal = false;
}
export class Another extends Switch {}
export class Other { enabled = false; }
"""
        path.write_text(source, encoding='utf-8')
        row, = lookup('result')['matches']
        self.assertEqual(row['related'], ['direct', 'Switch.enabled'])
        self.assertEqual(row['next']['related'], ['api', 'direct', 'Switch.enabled'])
        self.assertNotIn('signature_links', row)
        path.write_text(source.replace('{@link result} or {@linkcode result}', 'result'), encoding='utf-8')
        self.assertEqual(lookup('result')['matches'][0]['related'], ['direct'])

    def test_all_related_batches_are_runnable_across_the_cli_limit(self):
        names = [f'Item{i}' for i in range(2*cmd_api.BATCH_LIMIT+1)]
        links = ' '.join('{@link ' + name + '}' for name in names)
        source = f'/** {links} */\nexport const entry = 1;\n'
        source += '\n'.join(f'export const {name} = 1;' for name in names)
        (self.root / 'engine/index.ts').write_text(source, encoding='utf-8')
        match, = lookup('entry')['matches']
        self.assertEqual(match['related'], names)
        reached = []
        for key in ('related', 'related_2', 'related_3'):
            tool, *args = match['next'][key]
            self.assertEqual(tool, 'api')
            output = io.StringIO()
            with redirect_stdout(output):
                self.assertEqual(main(SimpleNamespace(rest=args)), 0)
            batch = json.loads(output.getvalue())
            if 'results' in batch:
                self.assertEqual(batch['unresolved'], [])
                reached.extend(row['matches'][0]['name'] for row in batch['results'])
            else:
                reached.extend(row['name'] for row in batch['matches'])
        self.assertEqual(reached, names)

    def test_index_follows_source_bytes_new_resolution_targets_and_removals(self):
        entry = self.root / 'engine/index.ts'
        entry.write_text('export * from "./parts";', encoding='utf-8')
        folder = entry.parent / 'parts'
        folder.mkdir()
        original = folder / 'index.ts'
        original.write_text('export const first = 1;', encoding='utf-8')
        self.assertEqual(lookup('first')['mode'], 'exact')
        cache = self.root / 'build/cache/api.idx'
        snapshot = cache.stat().st_mtime_ns
        self.assertEqual(lookup('first')['mode'], 'exact')
        self.assertEqual(snapshot, cache.stat().st_mtime_ns)
        times = original.stat()
        original.write_text('export const other = 1;', encoding='utf-8')
        os.utime(original, ns=(times.st_atime_ns, times.st_mtime_ns))
        self.assertEqual(lookup('other')['mode'], 'exact')
        preferred = entry.with_name('parts.ts')
        preferred.write_text('export const closer = 1;', encoding='utf-8')
        self.assertEqual(lookup('closer')['mode'], 'exact')
        preferred.unlink()
        self.assertEqual(lookup('other')['mode'], 'exact')
        cache.write_bytes(b'truncated')
        self.assertEqual(lookup('other')['mode'], 'exact')
        original.write_text('export class Bad {', encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'malformed TypeScript'):
            lookup('other')

    def test_read_only_index_location_does_not_block_discovery(self):
        (self.root / 'build').write_text('occupied')
        self.assertEqual(lookup('Sample.use')['mode'], 'exact')

    def test_malformed_source_reports_an_error(self):
        (self.root / "engine/index.ts").write_text("export class Broken {", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "malformed TypeScript"):
            lookup("Broken")

    def test_variable_doc_keeps_tags_and_source_line(self):
        match, = lookup("amount")["matches"]
        self.assertEqual(match["line"], 2)
        self.assertIn("@example", match["doc"])
        self.assertIn("metres", match["doc"])


if __name__ == "__main__":
    unittest.main()
