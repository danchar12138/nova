from pathlib import Path
from tempfile import TemporaryDirectory
import json
import time
import unittest

from .common import REPO
from .engine_run import RunningEngine, run_engine, wait_for


@unittest.skipUnless((REPO / 'build/native/dev/bin/nova.exe').is_file()
                     and (REPO / 'build/dependencies/esbuild/package/esbuild.exe').is_file(),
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

    def test_import_override_reaches_builtin_pixels_across_cache_and_reload(self):
        with TemporaryDirectory(prefix='nova-import-') as directory:
            def make_project(name):
                project = Path(directory) / name
                (project / 'shaders/nova').mkdir(parents=True)
                (project / 'nova.json').write_text('{"name":"probe","entry":"main.ts"}', encoding='utf8')
                (project / 'main.ts').write_text('''import {createComputePipeline,createTexture,TextureUsage,onFrame,shaderSources,present} from "nova";
const pipeline=createComputePipeline({file:"nova/hybrid_composite.slang",name:"import-probe"});
const desc={width:1,height:1,format:"rgba32float"};
const src=createTexture({...desc,usage:TextureUsage.Sampled|TextureUsage.CopyDst});
const dst=createTexture({...desc,usage:TextureUsage.Storage|TextureUsage.CopySrc|TextureUsage.Sampled});
src.write(new Float32Array([1,1,1,1]));
let pending=false;
globalThis.active=()=>shaderSources("nova/hybrid_composite.slang").find(p=>p.id===pipeline.id);
globalThis.red=-1;
onFrame(()=>{
    if(pending)return;
    const issue=()=>pipeline.dispatchThreads({diffuse:src,specular:src,diffuseFactor:src,specularFactor:src,emission:src,viewZ:src,output:dst.uav,size:[1,1]},[1,1]);
    issue(); issue();
    present(dst);
    issue(); // after this blit, excluded from its program count
    pending=true;
    dst.read().then(r=>{globalThis.red=new Float32Array(r.data)[0];pending=false;});
});''', encoding='utf8')
                return project

            def check(project, expected, *, reload=False):
                options = ['engine-cache=0'] if reload else []
                engine = RunningEngine(project, ['headless=1', 'hot=1', 'res=64x64', 'fps=60', *options])
                try:
                    def check_red(value):
                        def read():
                            return engine.ctl.call('eval', {'code': 'globalThis.red'})
                        self.assertTrue(wait_for(lambda: read() == value, timeout=5), read())
                        installed = engine.ctl.call('eval', {'code': 'active()'})
                        prefix = 'engine:' if value == 3 else ''
                        self.assertEqual(installed['sources'][0], 'engine:shaders/nova/hybrid_composite.slang')
                        self.assertIn(prefix + 'shaders/nova/hybrid.slang', installed['sources'])
                        self.assertNotIn(('' if prefix else 'engine:') + 'shaders/nova/hybrid.slang', installed['sources'])
                        def trace(expand):
                            response = engine.ctl.call('perf.get', {'sources': expand})
                            return response['display']['present']['sdr']
                        self.assertNotIn('programs', trace(False))
                        blit = trace(True)
                        step = blit['trace'][0]
                        self.assertEqual(step['op'], 'dispatch')
                        program = blit['programs'][step['program']]
                        self.assertEqual(program['commands'], 2)
                        self.assertEqual(program['pipeline'], str(installed['id']))
                        for key in ('sources', 'defines', 'version'):
                            self.assertEqual(program[key], installed[key])
                        return installed

                    first = check_red(expected)
                    if reload:
                        path = override(project, 5)
                        changed = check_red(11)
                        self.assertGreater(changed['version'], first['version'])
                        override(project, 3)
                        reverted = check_red(7)
                        self.assertEqual(reverted['origin'], 'cache')
                        self.assertGreater(reverted['version'], changed['version'])
                        path.unlink()
                        restored = check_red(3)
                        self.assertGreater(restored['version'], reverted['version'])
                        path.write_text('invalid_module_text', encoding='utf8')
                        self.assertTrue(wait_for(lambda: 'previous version keeps running' in engine.stderr_text(), timeout=5))
                        self.assertEqual(check_red(3), restored)
                        override(project, 6)
                        self.assertGreater(check_red(13)['version'], restored['version'])
                finally:
                    engine.finish()

            def override(project, value):
                path = project / 'shaders/nova/hybrid.slang'
                path.write_text(f'float3 nrdYCoCgToLinear(float3 c) {{ return float3({value}); }}', encoding='utf8')
                return path

            # The unmodified engine entry multiplies two signals by unit factors and adds one.
            project = make_project('local')
            check(project, 3)
            override(project, 3)
            check(project, 7)
            check(project, 7, reload=True)
            shared = make_project('shared')
            override(shared, 4)
            check(shared, 9)
            check(make_project('clean'), 3)

    def test_retained_program_survives_hot_reload_until_new_pixels_are_written(self):
        from .api_sources import presentation
        with TemporaryDirectory(prefix='nova-retained-') as directory:
            project = Path(directory)
            (project / 'shaders').mkdir()
            (project / 'nova.json').write_text('{"name":"retained","entry":"main.ts"}')
            (project / 'main.ts').write_text('''import {createComputePipeline,createTexture,TextureUsage,onFrame,shaderSources,present} from "nova";
const pass=createComputePipeline({file:"held.slang"});
const tex=createTexture({width:1,height:1,usage:TextureUsage.Storage|TextureUsage.CopySrc|TextureUsage.Sampled});
globalThis.active=()=>shaderSources("held.slang")[0].version;
globalThis.issue=true;globalThis.red=-1;
onFrame(()=>{
    if(globalThis.issue){globalThis.issue=false;pass.dispatchThreads({target:tex.uav},[1,1]);}
    present(tex);
    tex.read().then(r=>globalThis.red=new Uint8Array(r.data)[0]);
});''')
            def change(level):
                (project / 'shaders/held.slang').write_text('''struct Params { DescriptorHandle<RWTexture2D<float4>> target; };
ConstantBuffer<Params> p : register(b0);
[numthreads(1,1,1)] void main() { p.target[uint2(0,0)] = float4(LEVEL,0,0,1); }
'''.replace('LEVEL', str(level)))
            change(1)
            engine = RunningEngine(project, ['headless=1', 'hot=1', 'res=64x64', 'fps=60'])
            try:
                def read(code):
                    return engine.ctl.call('eval', {'code': code})
                def evidence():
                    perf = engine.ctl.call('perf.get', {'sources': True})
                    return presentation(perf, {}, 'held.slang')['targets']['sdr']
                self.assertTrue(wait_for(lambda: read('red') == 255, timeout=6))
                first = read('active()')
                change(0)
                self.assertTrue(wait_for(lambda: read('active()') > first, timeout=6))
                old = evidence()
                self.assertEqual(read('red'), 255)
                match, = old['matches']
                self.assertEqual((match['version'], match['commands']), (first, 0))
                writer, = match['writers']
                self.assertLess(writer['write_frame'], old['frame'])
                self.assertGreaterEqual(writer['command_index'], 0)
                read('globalThis.issue=true')
                self.assertTrue(wait_for(lambda: read('red') == 0, timeout=6))
                new, = evidence()['matches']
                self.assertEqual(new['version'], read('active()'))
                self.assertGreater(new['writers'][0]['write_frame'], writer['write_frame'])
            finally:
                engine.finish()

    def test_shader_undo_reuses_only_current_inputs_and_publishes_the_restored_program(self):
        from .cmd_package import recorded_files
        with TemporaryDirectory(prefix='nova-shader-undo-') as directory:
            take = Path(directory)
            project = take / 'project'
            (project / 'shaders').mkdir(parents=True)
            (project / 'nova.json').write_text('{"name":"undo","entry":"main.ts"}')
            script = '''import {createComputePipeline} from "nova";
const p=createComputePipeline({file:"probe.slang",entry:"main",name:"probe-undo"});
if(p.threadGroup[0]!==EXPECTED) throw new Error("stale layout");'''
            source = project / 'shaders/probe.slang'
            cache = take / 'rec/shadercache'
            def run(size, origin):
                (project / 'main.ts').write_text(script.replace('EXPECTED', str(size)))
                source.write_text(f'[shader("compute")][numthreads({size},1,1)] void main() {{}}')
                rc, result, log = run_engine(project, ['headless=1', 'hot=0', 'ctl=0', 'frames=1', 'res=64x64',
                                                      'engine-cache=0', f'run-dir={take / "rec"}'])
                self.assertEqual(rc, 0, (result.get('message'), log[-1200:]))
                self.assertRegex(log, rf'pipeline probe-undo .*\({origin}\)')
                return recorded_files(take, project)
            a = run(2, 'compiled')
            b = run(3, 'compiled')
            self.assertNotEqual(a, b)
            self.assertEqual(run(2, 'cache'), a)
            self.assertEqual(run(3, 'cache'), b)
            self.assertEqual(len(list(cache.glob('*.previous'))), 1)
            run(4, 'compiled')
            self.assertEqual(run(2, 'compiled'), a)  # evicted after B then C
            self.assertEqual(len(list(cache.glob('*.previous'))), 1)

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
                '{"extends":' + json.dumps((REPO / 'engine/tsconfig.base.json').as_posix())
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
