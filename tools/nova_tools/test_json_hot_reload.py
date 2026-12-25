from pathlib import Path
from tempfile import TemporaryDirectory
import json
import time
import unittest

from .common import REPO
from .engine_run import RunningEngine, run_engine, wait_for


@unittest.skipUnless((REPO / 'build/dev/bin/nova.exe').is_file()
                     and (REPO / 'third_party/_downloads/esbuild/package/esbuild.exe').is_file(),
                     'build Nova and fetch esbuild first')
class JsonHotReloadTests(unittest.TestCase):
    def test_control_reload_distinguishes_queued_previous_active_and_repaired(self):
        with TemporaryDirectory(prefix='nova-ctl-reload-') as directory:
            project = Path(directory)
            (project / 'nova.json').write_text('{"name":"reload","entry":"main.ts"}', encoding='utf-8')
            entry = project / 'main.ts'
            source = '''import {bindParams, param} from "nova";
import {native} from "nova-native";
globalThis.surface = native.uiInit({width:16, height:16});
globalThis.live = id => { try { native.uiHovering(id); return true; } catch { return false; } };
const values = {exposure:1, scale:1, limit:1};
globalThis.values = values;
param("ordinary", 3);
bindParams(Object.keys(values).map(name => ({name, get:()=>values[name], set:(v:number)=>values[name]=v,
    options: {max: name === "limit" ? 10 : 8}})));
'''
            entry.write_text(source, encoding='utf8')
            engine = RunningEngine(project, ['headless=1', 'hot=0', 'ctl=1', 'fps=60', 'res=64x64'])
            try:
                call = engine.ctl.call
                call('time.pause')
                for key, value in [('scale', 0.5), ('limit', 8), ('ordinary', 5)]:
                    self.assertEqual(call('param.set', dict(key=key, value=value)), value)
                call('eval', dict(code='values.exposure=2'))
                self.assertEqual(call('param.get', dict(key='exposure')), 2)

                def reload(text, attempt):
                    entry.write_text(text, encoding='utf8')
                    response = call('reload', dict(what='ts'))
                    self.assertEqual(response['queued'], ['ts'])
                    self.assertEqual(response['reloaded'], [])
                    self.assertTrue(response['paused'])
                    self.assertEqual(response['ts_attempt'], attempt)
                    state = call('perf.get')['script']['reload']
                    self.assertEqual(state['pending']['attempt'], attempt)
                    call('time.resume')

                    def observed():
                        status = call('perf.get')['script']['reload']
                        return status['last'] if status['pending'] is None else None
                    actual = wait_for(observed, timeout=5)
                    self.assertIsNotNone(actual)
                    call('time.pause')
                    self.assertEqual(actual['attempt'], attempt)
                    self.assertGreater(actual['elapsed_ms'], 0)
                    return actual

                original = call('eval', dict(code='surface'))
                failed = reload('const syntax = ;', 1)
                self.assertTrue(call('eval', dict(code=f'live({original})')))
                self.assertEqual((failed['status'], failed['loads'], failed['error']), ('previous-active', 1, 'NV-SCRIPT-0001'))
                self.assertEqual(call('param.get', dict(key='exposure')), 2)
                for attempt, bad in enumerate([b'\x80', b'\xc0\x80', b'\xe0\x80\x80', b'\xed\xa0\x80',
                                               b'\xf4\x90\x80\x80', b'\xe3\x80x', b'\xc2'], 2):
                    (project / 'mod.js').write_bytes(b'// ' + bad)
                    failed = reload('import "./mod.js";', attempt)
                    self.assertEqual((failed['status'], failed['loads']), ('previous-active', 1))
                    self.assertIn("'mod.js' at byte offset 3", failed['message'])
                    self.assertEqual(call('param.get', dict(key='exposure')), 2)
                fixed = reload(source.replace('? 10 :', '? 4 :'), attempt + 1)
                self.assertEqual((fixed['status'], fixed['loads']), ('loaded', 2))
                self.assertFalse(call('eval', dict(code=f'live({original})')))
                self.assertTrue(call('eval', dict(code='live(surface)')))
                self.assertEqual(call('eval', dict(code='values')), dict(exposure=1, scale=0.5, limit=1))
                self.assertEqual(call('param.get', dict(key='ordinary')), 5)
                self.assertIn("could not restore 'limit'", engine.stderr_text())
            finally:
                code, result = engine.finish()
            self.assertEqual(code, 0)
            self.assertEqual(result['script']['reload']['last'], fixed)

    def test_engine_cache_respects_project_overrides_and_macro_boundaries(self):
        with TemporaryDirectory(prefix='nova-shader-cache-') as directory:
            def make_project(name):
                project = Path(directory) / name
                (project / 'shaders/nova').mkdir(parents=True)
                (project / 'nova.json').write_text('{"name":"probe","entry":"main.ts"}', encoding='utf8')
                (project / 'main.ts').write_text('''import {createComputePipeline,fs} from "nova";
const build=(name:string,defines:string[]=[])=>createComputePipeline({file:"nova/dfg.slang",entry:"main",name,defines});
const base=build("probe-base"), one=build("probe-one",["UNUSED=1,FLAG"]), two=build("probe-two",["UNUSED=1","FLAG"]);
globalThis.groups=()=>[base,one,two].map(p=>p.threadGroup[0]);
fs.writeFile(".nova/groups.json",JSON.stringify(globalThis.groups()));''', encoding='utf8')
                return project

            def run(project, *options):
                code, _, log = run_engine(project, ['headless=1', 'res=64x64', 'frames=1', 'ctl=0', 'hot=0', *options])
                self.assertEqual(code, 0, log[-2000:])
                self.assertEqual(json.loads((project / '.nova/groups.json').read_text()), [8, 8, 8])
                return log

            run(make_project('seed'))
            second = make_project('shared')
            log = run(second)
            self.assertRegex(log, r'pipeline probe-base .*\(engine-cache\)')
            for variant in ('one', 'two'):
                self.assertRegex(log, rf'pipeline probe-{variant} .*\(compiled\)')
            # The project is self-contained even with engine caching disabled on subsequent runs.
            local = run(second, 'engine-cache=0')
            self.assertNotIn('(compiled)', local)
            self.assertNotIn('(engine-cache)', local)
            self.assertRegex(run(make_project('private'), 'engine-cache=0'), r'pipeline probe-base .*\(compiled\)')
            shader = second / 'shaders/nova/dfg.slang'
            engine = RunningEngine(second, ['headless=1', 'hot=1', 'res=64x64', 'fps=60'])
            try:
                def groups():
                    return engine.ctl.call('eval', {'code': 'groups()'})

                self.assertEqual(groups(), [8, 8, 8])
                shader.write_text('''struct Params { DescriptorHandle<RWTexture2D<float4>> output; };
ConstantBuffer<Params> p : register(b0);
#ifdef FLAG
#define SIZE 5
#else
#define SIZE 3
#endif
[shader("compute")][numthreads(SIZE,1,1)] void main(uint3 id : SV_DispatchThreadID) { p.output[id.xy]=float4(1,0,0,1); }
''', encoding='utf8')
                self.assertTrue(wait_for(lambda: groups() == [3, 3, 5], timeout=5), groups())
                shader.unlink()
                self.assertTrue(wait_for(lambda: groups() == [8, 8, 8], timeout=5), groups())
            finally:
                engine.finish()

    def test_shader_reload_reports_failure_and_uses_new_thread_group_immediately(self):
        with TemporaryDirectory(prefix='nova-shader-') as directory:
            project = Path(directory)
            (project / 'nova.json').write_text('{"name":"shader","entry":"main.ts"}', encoding='utf-8')
            (project / 'shaders').mkdir()
            shader = project / 'shaders/size.slang'
            source = '''struct Params { DescriptorHandle<RWTexture2D<float4>> output; };
ConstantBuffer<Params> p : register(b0);
[shader("compute")][numthreads(8,1,1)] void main(uint3 id : SV_DispatchThreadID) { p.output[id.xy]=float4(1,0,0,1); }
'''
            shader.write_text(source, encoding='utf8')
            (project / 'main.ts').write_text('''import {createComputePipeline,createTexture,TextureUsage,onFrame,fs} from "nova";
const kernel=createComputePipeline({file:"size.slang",entry:"main"});
const texture=createTexture({width:16,height:1,format:"rgba8unorm",usage:TextureUsage.Storage|TextureUsage.CopySrc});
globalThis.group=()=>kernel.threadGroup;
onFrame(()=>{
    if(!globalThis.runOnce) return;
    globalThis.runOnce=false;
    texture.clear([0,0,0,0]);
    kernel.dispatchThreads({output:texture.uav},[16,1,1]);
    texture.read().then(image=>fs.writeFile(".nova/row.bin",new Uint8Array(image.data).subarray(0,64)));
});''', encoding='utf8')
            engine = RunningEngine(project, ['headless=1', 'hot=0', 'ctl=1', 'fps=60', 'res=64x64'])
            try:
                call = engine.ctl.call
                call('time.pause')
                shader.write_text('invalid shader', encoding='utf8')
                failure = call('reload', dict(what='shaders'))
                self.assertEqual(failure['shaders']['failed'], 1)
                self.assertNotIn('shaders', failure['reloaded'])
                self.assertEqual(call('eval', dict(code='group()')), [8, 1, 1])
                shader.write_text(source.replace('8,1,1', '2,1,1'), encoding='utf8')
                success = call('reload', dict(what='shaders'))
                self.assertEqual(success['reloaded'], ['shaders'])
                self.assertEqual(success['shaders']['installed'], success['shaders']['matched'])
                call('eval', dict(code='globalThis.runOnce=true'))
                call('time.resume')
                row = project / '.nova/row.bin'
                self.assertTrue(wait_for(row.is_file, timeout=5), engine.stderr_text()[-800:])
                self.assertEqual(row.read_bytes(), bytes([255, 0, 0, 255]) * 16)
                shader.write_text(source, encoding='utf8')
                call('reload', dict(what='shaders'))
                self.assertEqual(call('eval', dict(code='group()')), [8, 1, 1])
            finally:
                engine.finish()

    def test_runtime_json_does_not_reload_but_imported_json_does(self):
        with TemporaryDirectory(prefix='nova-hotwatch-') as directory:
            project = Path(directory)
            (project / 'src').mkdir()
            (project / 'saves').mkdir()
            (project / 'settings.json').write_text('{"value":1}', encoding='utf-8')
            (project / 'nova.json').write_text('{"name":"hotwatch","entry":"src/main.ts"}', encoding='utf-8')
            (project / 'tsconfig.json').write_text(
                '{"extends":' + json.dumps((REPO / 'lib/tsconfig.base.json').as_posix())
                + ',"include":["src"]}', encoding='utf-8')
            (project / 'src/main.ts').write_text(
                'import config from "../settings.json"; import {onFrame,SaveGames} from "nova"; '
                'const h=globalThis as any; h.__novaHotData.loads=(h.__novaHotData.loads||0)+1; '
                'let once=false; onFrame(()=>{if(!once){new SaveGames().write("state",config.value);once=true;}});',
                encoding='utf-8')
            engine = RunningEngine(project, ['headless=1', 'hot=1', 'res=64x64', 'validation=0'])
            try:
                self.assertEqual(wait_for(lambda: engine.ctl.call('eval', {'code': '__novaHotData.loads'})
                                          if engine.alive() else None), 1)
                state = project / 'saves/state.json'
                self.assertTrue(wait_for(state.is_file))
                self.assertEqual(json.loads(state.read_text(encoding='utf-8'))['data'], 1)
                time.sleep(0.3)
                self.assertEqual(engine.ctl.call('eval', {'code': '__novaHotData.loads'}), 1)
                (project / 'settings.json').write_text('{"value":2}', encoding='utf-8')
                self.assertEqual(wait_for(lambda: 2 if engine.ctl.call('eval', {'code': '__novaHotData.loads'}) == 2 else None, timeout=5), 2)
                self.assertTrue(wait_for(lambda: json.loads(state.read_text(encoding='utf-8'))['data'] == 2))
            finally:
                engine.finish()


if __name__ == '__main__':
    unittest.main()
