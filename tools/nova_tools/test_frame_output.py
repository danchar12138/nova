"""Exercise actual headless submissions without inferring visibility from image brightness."""
from pathlib import Path
from tempfile import TemporaryDirectory
import json
import unittest

from .common import REPO
from .engine_run import run_engine


@unittest.skipUnless((REPO / 'build/native/dev/bin/nova.exe').is_file()
                     and (REPO / 'build/dependencies/esbuild/package/esbuild.exe').is_file(),
                     'build Nova and fetch esbuild first')
class FrameOutputTests(unittest.TestCase):
    def test_script_bundle_rejects_non_utf8_imported_source_before_runtime(self):
        with TemporaryDirectory(prefix='nova-script-encoding-') as directory:
            project = Path(directory).resolve()
            (project / 'nova.json').write_text('{"name":"encoding","entry":"main.ts"}', encoding='utf-8')
            (project / 'main.ts').write_text('import {label} from "./labels"; globalThis.label = label;', encoding='utf-8')
            (project / 'labels.ts').write_bytes(b'export const label = "' + bytes([0xd6, 0xd0, 0xce, 0xc4]) + b'";')
            rc, result, err = run_engine(project, ['headless=1', 'hot=0', 'ctl=0', 'frames=1', 'res=64x64'])
            self.assertEqual(rc, 1, err)
            self.assertEqual(result['result'], 'script-error')
            self.assertEqual(result['error'], 'NV-SCRIPT-0001')
            self.assertIn('labels.ts', result['message'])
            self.assertIn('byte offset 22', result['message'])
            self.assertIn('Save the file as UTF-8', result['message'])
            self.assertEqual((result['script']['loads'], result['frames'], result['shots']), (0, 0, []))
            from .cmd_package import bundle
            packed = project / 'output.js'
            packed.write_bytes(b'previous')
            with self.assertRaisesRegex(RuntimeError, r'NV-SCRIPT-0001 .*labels.ts.*byte offset 22'):
                bundle(project, 'main.ts', packed)
            self.assertEqual(packed.read_bytes(), b'previous')
            (project / 'unused.ts').write_bytes(b'\xff')
            (project / 'labels.ts').write_text('export const label = "中文🌐";', encoding='utf-8')
            bundle(project, 'main.ts', packed)
            self.assertNotEqual(packed.read_bytes(), b'previous')
            rc, result, err = run_engine(project, ['headless=1', 'hot=1', 'ctl=0', 'frames=1', 'res=64x64'])
            self.assertEqual((rc, result['script']['loads']), (0, 1), err)

    def test_parallel_capture_does_not_publish_or_count_failed_writes(self):
        with TemporaryDirectory() as folder:
            project = Path(folder).resolve()
            (project / 'src').mkdir()
            (project / 'nova.json').write_text('{"name":"frames","entry":"src/main.ts"}')
            (project / 'src/main.ts').write_text('export {};')
            shots = project / '.nova/images'
            (shots / 'contact-0002.png').mkdir(parents=True)
            rc, result, err = run_engine(project, ['headless=1', 'hot=0', 'ctl=0', 'frames=4', 'hdr=off',
                                                   'speed=max', 'res=64x64', 'shots=1:4:1', 'shots-dir=.nova/images'])
            self.assertEqual(rc, 1, err)
            self.assertEqual(result['result'], 'output-error')
            self.assertIn('contact-0002.png', result['message'])
            self.assertEqual(result['display']['output']['capture']['frames'], 3)
            self.assertFalse((shots / 'contact.png').exists())
            self.assertTrue((shots / 'contact-0004.png').is_file())

    def test_project_dependency_is_not_redirected_to_an_engine_subset(self):
        from .cmd_check import node_exe, run_tsc
        from .cmd_package import bundle
        import subprocess
        with TemporaryDirectory(prefix='nova-import-') as directory:
            project = Path(directory).resolve()
            (project / 'src').mkdir()
            (project / 'nova.json').write_text('{"name":"module","entry":"src/main.ts"}', encoding='utf-8')
            config = project / 'tsconfig.json'
            config.write_text(json.dumps({'extends': (REPO / 'engine/tsconfig.base.json').as_posix(),
                                          'include': ['src']}), encoding='utf-8')
            # A local fixture, not the third-party library. The runtime must preserve both root and subpath imports.
            package = project / 'node_modules/three'
            addon = package / 'addons/controls'
            addon.mkdir(parents=True)
            (package / 'package.json').write_text('{"name":"three","main":"index.js"}', encoding='utf-8')
            for module, key in [(package / 'index', 'root'), (addon / 'OrbitControls', 'subpath')]:
                module.with_suffix('.js').write_text(f'export const {key} = "project-{key}";', encoding='utf-8')
                module.with_suffix('.d.ts').write_text(f'export declare const {key}: string;', encoding='utf-8')
            (project / 'src/main.ts').write_text(
                'import {root} from "three"; import {subpath} from "three/addons/controls/OrbitControls.js";'
                'if (root !== "project-root" || subpath !== "project-subpath") throw Error("dependency replaced");',
                encoding='utf-8')
            self.assertEqual(run_tsc(config, project, inspect=True, entry='src/main.ts'), [])
            rc, result, err = run_engine(project, ['headless=1', 'hot=0', 'ctl=0', 'res=64x64', 'frames=1'])
            self.assertEqual(rc, 0, err[-900:])
            self.assertEqual(result['script']['loads'], 1)
            packed = project / 'bundle.mjs'
            bundle(project, 'src/main.ts', packed)
            subprocess.run([str(node_exe()), str(packed)], cwd=project, check=True, timeout=15)

    def test_pointer_replay_matches_visible_texels_across_client_sizes(self):
        with TemporaryDirectory(prefix='nova-pointer-') as directory:
            project = Path(directory)
            (project / 'nova.json').write_text('{"name":"pointer","entry":"main.ts"}', encoding='utf-8')
            (project / 'main.ts').write_text('''
import { UI, Renderer, input, fs, onFrame, time } from "nova";
const renderer = new Renderer({width:64,height:48,present:false,upscaler:"off"});
const ui = new UI(renderer, {scale:2});
const doc = ui.load('<rml><head><style>div{display:block;position:absolute;left:10dp;top:6dp;width:4dp;height:4dp;background-color:#fff;}</style></head><body><div id="t"></div></body></rml>');
const clicks: number[] = [], positions: number[][] = [];
doc.on("click", "t", () => clicks.push(time.frame));
onFrame(() => {
    ui.update(0);
    if(time.frame === 1) {
        ui.draw();
        ui.texture.read().then(shot => {
            const alpha = (x:number,y:number) => new Uint8Array(shot.data)[y*shot.rowPitch+x*4+3];
            fs.writeFile(".nova/alpha.json", JSON.stringify([alpha(19,12),alpha(20,12),alpha(27,19),alpha(28,19)]));
        });
    }
    const {x,y,dx,dy,clientWidth,clientHeight} = input.mouse;
    positions.push([x,y,dx,dy,clientWidth,clientHeight]);
    if(time.frame === 9) fs.writeFile(".nova/trace.json", JSON.stringify({clicks,positions,box:doc.element("t").box}));
});
''', encoding='utf-8')
            events = []
            for frame, (x, y) in enumerate([(48, 32), (24, 16), (48, 32), (0, 0), (39.9, 24), (40, 24), (55.9, 39.9), (56, 38)], 2):
                pos = dict(x=x, y=y)
                if frame == 4:
                    events.append(dict(frame=frame, type='mouse_move', dx=0, dy=0, **pos))
                    pos = {}
                for down in [True, False]:
                    events.append(dict(frame=frame, type='mouse_button', button=1, down=down, **pos))
            (project / 'in.json').write_text(json.dumps(dict(version=1, events=events)), encoding='utf-8')
            for args in [['res=128x96', 'input=in.json', 'record-input=out.json'], ['res=80x144', 'input=out.json']]:
                rc, result, err = run_engine(project, ['headless=1', 'ctl=0', 'hot=0', 'frames=10', 'validation=1', *args])
                self.assertEqual(rc, 0, err[-900:])
                self.assertEqual(result['input']['replay'], dict(queued=len(events), frame_ack=len(events)))
                self.assertEqual(result['replay']['events_frame_ack'], len(events))
                self.assertTrue(result['replay']['complete'])
                trace = json.loads((project / '.nova/trace.json').read_bytes())
                self.assertEqual(trace['box'], dict(x=10, y=6, width=4, height=4, found=True))
                self.assertEqual(json.loads((project / '.nova/alpha.json').read_bytes()), [0, 255, 255, 0])
                self.assertEqual(trace['clicks'], [2, 4, 7, 8])
                self.assertEqual(trace['positions'][1:5], [[x, y, 0, 0, 128, 96] for x, y in [(48, 32), (24, 16), (48, 32), (0, 0)]])
                (project / '.nova/trace.json').unlink()
                (project / '.nova/alpha.json').unlink()
            recorded = json.loads((project / 'out.json').read_bytes())['events']
            self.assertNotIn('x', recorded[5])
            self.assertNotIn('y', recorded[6])
            self.assertEqual(recorded[7]['x'], 0)

    def test_output_failures_run_length_and_live_recovery(self):
        from .engine_run import RunningEngine
        from .ctl_client import CtlError
        with TemporaryDirectory(prefix='nova-out-') as directory:
            project = Path(directory)
            (project / 'nova.json').write_text('{"name":"output","entry":"main.ts"}', encoding='utf-8')
            (project / 'main.ts').write_text('import {onFrame} from "nova"; onFrame(()=>{});', encoding='utf-8')
            (project / 'blocked').write_text('keep')
            (project / 'in.json').write_text(json.dumps(dict(version=1, events=[], seed=321,
                checks=[dict(frame=3, eval='1', equals=1)])), encoding='utf-8')
            flags = ['headless=1', 'hot=0', 'res=64x64', 'validation=0']
            for extra, code, status in [(['record-input=blocked/replay.json'], 1, 'output-error'),
                                        (['shots=1:2:1', 'shots-dir=blocked'], 1, 'output-error'),
                                        (['input=in.json'], 2, 'replay-incomplete'),
                                        (['autoshot=1'], 0, 'ok')]:
                rc, result, err = run_engine(project, [*flags, 'ctl=0', 'frames=2', *extra])
                self.assertIsNotNone(result, err[-900:])
                self.assertEqual((rc, result['result'], result['sim_frames']), (code, status, 2), result)
                if not code:
                    self.assertEqual(Path(result['shots'][0]).name, 'f0001.png')
                elif code == 1:
                    self.assertIn('blocked', result['message'])
                    self.assertEqual(result['error'], 'NV-IO-0001')
                else:
                    self.assertFalse(result['replay']['complete'])
                    self.assertEqual(result['input']['startup_seed']['value'], 321)
            engine = RunningEngine(project, [*flags, 'ctl=1'])
            try:
                call = engine.ctl.call
                call('time.pause')
                before = call('time.get')['frame']
                with self.assertRaises(CtlError) as failed:
                    call('screenshot', dict(path='blocked/screen.png'))
                self.assertIn('blocked', str(failed.exception))
                self.assertEqual(failed.exception.nv_code, 'NV-IO-0001')
                self.assertEqual(call('time.get')['frame'], before)
                self.assertTrue(Path(call('screenshot', dict(path='retry.png'))['path']).is_file())
                with self.assertRaisesRegex(CtlError, 'advancing frames'):
                    call('capture', dict(frames=1))
                call('input.replay', dict(file='in.json'))
                self.assertTrue(call('perf.get')['input']['replay_active'])
                call('time.step', dict(frames=3))
                self.assertFalse(call('perf.get')['input']['replay_active'])
                call('time.resume')
                with self.assertRaises(CtlError):
                    call('capture', dict(frames=-1))
                cells = call('capture', dict(frames=2, every=3))['cells']
                self.assertEqual(len(cells), 2)
                self.assertEqual(int(cells[1]['label'][1:]) - int(cells[0]['label'][1:]), 3)
                self.assertTrue(all(Path(cell['path']).is_file() for cell in cells))
            finally:
                rc, result = engine.finish()
            self.assertEqual(rc, 0, result)
            self.assertEqual((project / 'blocked').read_text(), 'keep')

    def test_queued_events_are_not_frame_acknowledgements(self):
        from .engine_run import RunningEngine
        from .ctl_client import CtlError
        with TemporaryDirectory(prefix='nova-input-') as directory:
            project = Path(directory)
            (project / 'nova.json').write_text('{"name":"input","entry":"main.ts"}', encoding='utf-8')
            event = dict(type='key', key='W', down=True)
            (project / 'in.json').write_text(json.dumps(dict(version=1, events=[dict(frame=1, **event)])), encoding='utf-8')
            flags = ['headless=1', 'hot=0', 'res=64x64']
            for source in ['globalThis.empty = true;', 'import {input} from "nova"; input.onEvent(() => {throw Error("interrupted")});']:
                (project / 'main.ts').write_text(source, encoding='utf-8')
                rc, result, err = run_engine(project, [*flags, 'ctl=0', 'input=in.json', 'frames=2'])
                self.assertIsNotNone(result, err[-900:])
                self.assertEqual(result['replay']['events_queued'], 1)
                self.assertEqual(result['replay']['events_frame_ack'], 0)
                self.assertFalse(result['replay']['complete'])
            (project / 'main.ts').write_text('import {input} from "nova"; globalThis.held = () => input.isDown("W");', encoding='utf-8')
            engine = RunningEngine(project, [*flags, 'ctl=1'])
            try:
                call = engine.ctl.call
                call('time.pause')
                for invalid in [dict(x=4), dict(x=1, y=2, clientWidth=3), dict(x=1, y=2, clientWidth=0, clientHeight=1)]:
                    with self.assertRaises(CtlError):
                        call('input.send', dict(events=[event, dict(type='mouse_button', **invalid)]))
                call('input.send', dict(events=[event]))
                self.assertEqual(call('perf.get')['input']['injected'], dict(queued=1, pending=1, frame_ack=0))
                self.assertIs(call('eval', dict(code='held()')), False)
                call('time.step', dict(frames=1))
                self.assertIs(call('eval', dict(code='held()')), True)
                self.assertEqual(call('perf.get')['input']['injected'], dict(queued=1, pending=0, frame_ack=1))
            finally:
                rc, result = engine.finish()
            self.assertEqual(rc, 0)
            self.assertEqual(result['input']['injected'], dict(queued=1, pending=0, frame_ack=1))

    def test_project_hdr_composition_matches_renderer_before_and_after_resize(self):
        import math
        import struct
        with TemporaryDirectory(prefix='nova-hdr-') as directory:
            project = Path(directory)
            (project / 'src').mkdir()
            (project / 'nova.json').write_text('{"name":"hdr","entry":"src/main.ts"}', encoding='utf-8')
            (project / 'src/main.ts').write_text('''
import { Renderer, Scene, PerspectiveCamera, Color, RenderGraph, UiComposite, createTexture, TextureUsage, onFrame, fs } from "nova";
const r = new Renderer({width:32, height:32, present:false, upscaler:"off"});
const camera = new PerspectiveCamera(), scene = new Scene(), composite = new UiComposite();
scene.background = new Color(0);
let count = 0;
const graph = new RenderGraph().present(() => r.outputTexture).present(() => {count++; return r.hdrOutputTexture!;});
const w = 35, h = 19;
let frame = 0;
onFrame(() => {
    ++frame;
    if (frame === 1) {
        if (r.hdrHudlessTexture !== null) throw Error("unexpected layer");
        r.render(scene, camera);
        graph.execute();
        return;
    }
    if (frame !== 2) return;
    const old = r.hdrOutputTexture!;
    r.resize(w, h);
    if (!old.disposed || r.hdrOutputTexture === old) throw Error("stale output");
    const layer = createTexture({width:w,height:h,format:"rgba8unorm",usage:TextureUsage.CopyDst|TextureUsage.Sampled});
    const manual = createTexture({width:w,height:h,format:"rgba16float",usage:TextureUsage.Storage|TextureUsage.Sampled});
    const pixels = new Uint8Array(w*h*4);
    for (let i=0;i<w*h;i++) pixels.set([255,255,255,[0,128,255][i%3]],i*4);
    layer.write(pixels); r.ui = layer;
    r.render(scene, camera);
    const base = r.hdrHudlessTexture!, auto = r.hdrOutputTexture!;
    composite.dispatch(base,layer,manual,{mode:r.hdrFormat,paperWhiteNits:r.paperWhiteNits});
    graph.describe(); graph.execute();
    if (count !== 2) throw Error("unexpected dynamic texture access");
    fs.writeFile(".nova/hdr.json",JSON.stringify(r.graphicsSnapshot()!.hdr));
    for (const [name,tex] of [["auto", auto],["manual",manual],["base",base]] as const) {
        tex.read().then(image => {
            const bytes = new Uint8Array(image.data), rows = new Uint8Array(w*h*8);
            for(let y=0;y<h;y++) rows.set(bytes.subarray(y*image.rowPitch,y*image.rowPitch+w*8),y*w*8);
            fs.writeFile(`.nova/${r.hdrFormat}-${name}.bin`,rows);
        });
    }
});
''', encoding='utf-8')
            for mode, fmt, paper in [('on', 'scrgb', 320), ('pq', 'pq', 203)]:
                with self.subTest(mode=mode):
                    rc, result, err = run_engine(project, ['headless=1', 'hot=0', 'ctl=0', 'res=64x64', 'validation=1',
                                                           'frames=9', f'hdr={mode}', f'paper-white={paper}', 'peak-nits=1200'])
                    self.assertEqual(rc, 0, err[-1400:])
                    folder = project / '.nova'
                    hdr = json.loads((folder / 'hdr.json').read_text('utf-8'))
                    self.assertEqual(hdr, {'format': fmt, 'paperWhiteNits': paper, 'peakNits': 1200})
                    self.assertEqual(result['display']['present']['hdr']['source_name'], 'nova canvas hdr')
                    auto, manual, base = [(folder / f'{fmt}-{name}.bin').read_bytes() for name in ('auto', 'manual', 'base')]
                    self.assertEqual(len(auto), 35 * 19 * 8)
                    self.assertTrue(auto == manual, 'different visible bytes across the two HDR paths')
                    self.assertNotEqual(auto, base)

                    def nits(x):
                        self.assertTrue(math.isfinite(x))
                        if mode == 'on':
                            return x * 80
                        p = x ** (32 / 2523)
                        return 10000 * (max(p - 3424 / 4096, 0) / (2413 / 128 - 2392 / 128 * p)) ** (16384 / 2610)
                    worst = 0
                    for i, (pixel, scene) in enumerate(zip(struct.iter_unpack('<4e', auto), struct.iter_unpack('<4e', base), strict=True)):
                        a = (0, 128 / 255, 1)[i % 3]
                        for value, original in zip(pixel[:3], scene[:3]):
                            expected = nits(original) * (1 - a) + paper * a
                            worst = max(worst, abs(nits(value) - expected))
                    self.assertLess(worst, 1.5 if mode == 'pq' else 0.2)

    def capture(self, source, frames=1):
        with TemporaryDirectory(prefix='nova-frame-') as directory:
            project = Path(directory)
            (project / 'src').mkdir()
            (project / 'nova.json').write_text('{"name":"output","entry":"src/main.ts"}', encoding='utf-8')
            (project / 'tsconfig.json').write_text(json.dumps({
                'extends': (REPO / 'engine/tsconfig.base.json').as_posix(), 'include': ['src']}), encoding='utf-8')
            (project / 'src/main.ts').write_text(
                'import { Renderer, Scene, PerspectiveCamera, RenderGraph, TextureUsage, createTexture, onFrame } from "nova"; '
                + source, encoding='utf-8')
            rc, result, err = run_engine(project, ['headless=1', 'hot=0', 'ctl=0', 'res=64x64', 'validation=0',
                                                    f'frames={frames}', f'shots={frames}:{frames}:1'])
            self.assertEqual(rc, 0, err[-900:])
            from PIL import Image
            with Image.open(project / '.nova/shots/contact-0001.png') as shot:
                pixel = shot.convert('RGB').getpixel((32, 32))
            return result['display'], pixel

    def test_record_matches_only_sampled_sdr_submissions_not_neighbouring_frames(self):
        from contextlib import redirect_stdout, redirect_stderr
        from io import StringIO
        import subprocess
        from PIL import Image
        from .cmd_record import record
        with TemporaryDirectory(prefix='nova-capture-') as directory:
            project = Path(directory).resolve()
            (project / 'src').mkdir()
            (project / 'nova.json').write_text('{"name":"frames","entry":"src/main.ts","window":{"width":64,"height":64}}')
            entry = project / 'src/main.ts'
            entry.write_text(
                'import { RenderGraph, TextureUsage, createTexture, onFrame } from "nova"; '
                'const t=createTexture({width:64,height:64,format:"rgba8unorm",usage:TextureUsage.Storage|TextureUsage.Sampled}); '
                'const graph=new RenderGraph().present(t);let n=0;onFrame(()=>{++n;if(n===2||n===4){'
                't.clear([0,n===4?1:0,0,1]);graph.execute();graph.execute();}});', encoding='utf-8')

            def run(*options, blits=2):
                with redirect_stdout(StringIO()) as out, redirect_stderr(StringIO()) as err:
                    rc = record([str(project), 'frames=5', *options])
                result = json.loads(out.getvalue())
                self.assertEqual(rc, 0, result)
                output = result['display']['output']
                self.assertEqual(output['blit_frames'], blits)
                stats = output['capture']
                self.assertIsNone(stats['first_shifted_request'])
                self.assertEqual(stats['rejected_blit_frames'], 0)
                return stats, Path(result['dir']), err.getvalue()

            shots = project / '.nova/shots'
            shots.mkdir(parents=True)
            before = {'contact-user.png': b'private', 'contact.png': b'previous', 'contact-0001.png': b'old'}
            for name, data in before.items():
                (shots / name).write_bytes(data)
            missed, _, warning = run('probe=1:5:2')
            self.assertIn('no project SDR blit', warning)
            self.assertEqual(missed['no_blit_frames'], 3)
            self.assertIsNone(missed['first_sdr_blit'])
            self.assertEqual(missed['first_without_sdr_blit'], 1)
            hit, folder, log = run('probe=2:5:2', 'hdr=pq')
            self.assertNotIn('no project SDR blit', log)
            self.assertEqual(hit['frames'], 2)
            self.assertEqual(hit['sdr_blit_frames'], 2)
            self.assertEqual(hit['hdr_only_frames'], 0)
            self.assertEqual(hit['first_sdr_blit'], 2)
            self.assertIsNone(hit['first_without_sdr_blit'])
            for number, green in ((2, 0), (4, 255)):
                with Image.open(folder / f'frame-{number:04d}.png') as image:
                    self.assertEqual(image.convert('RGB').getpixel((32, 32)), (0, green, 0))
            self.assertEqual(sorted(x.name for x in folder.glob('hdr-*')), ['hdr-0002.pq.png', 'hdr-0004.pq.png'])
            full, folder, _ = run('hdr=pq')
            self.assertEqual({f.name: f.read_bytes() for f in shots.iterdir()}, before)
            self.assertEqual(len(list(folder.glob('hdr-*.pq.png'))), 5)
            self.assertEqual(full['frames'], 5)
            self.assertEqual(full['sdr_blit_frames'], 2)
            self.assertEqual(full['no_blit_frames'], 3)
            decoded = subprocess.run([str(REPO / 'build/native/dev/bin/nova_mp4.exe'), '--verify', 'video.mp4', '--markers'],
                                     cwd=folder, check=True, capture_output=True, timeout=60)
            markers = json.loads(decoded.stdout)['video_green8']
            self.assertEqual(len(markers), 5)
            self.assertLess(markers[1], 12)
            self.assertGreater(markers[3], 243)
            entry.write_text(entry.read_text(encoding='utf-8').replace('rgba8unorm', 'rgba16float'), encoding='utf-8')
            hdr, _, warning = run('probe=2:5:2', 'hdr=pq')
            self.assertIn('no project SDR blit', warning)
            self.assertEqual(hdr['hdr_only_frames'], 2)
            self.assertEqual(hdr['no_blit_frames'], 0)
            entry.write_text('export {};', encoding='utf-8')
            empty, _, warning = run('probe=1:5:1', blits=0)
            self.assertEqual(empty['no_blit_frames'], 5)
            self.assertIn('no project SDR blit', warning)

    def native_run(self, code, mode='off'):
        temp = TemporaryDirectory(prefix='nova-native-')
        self.addCleanup(temp.cleanup)
        project = Path(temp.name).resolve()
        (project / 'src').mkdir()
        (project / 'nova.json').write_text('{"name":"native","entry":"src/main.ts","window":{"width":64,"height":64}}')
        (project / 'src/main.ts').write_text(
            'import { Renderer, Scene, PerspectiveCamera, nativePass, onFrame, createTexture, TextureUsage, RenderGraph } from "nova";' + code,
            encoding='utf-8')
        rc, result, err = run_engine(project, ['headless=1', 'hot=0', 'ctl=0', 'res=64x64', 'frames=1',
                                               'validation=0', 'upscaler=' + mode])
        self.assertIsNotNone(result, err[-600:])
        return project, rc, result

    def test_missing_native_is_not_a_call_or_texture_writer_and_record_keeps_diagnostic(self):
        from contextlib import redirect_stdout
        from io import StringIO
        from .cmd_record import record
        project, rc, result = self.native_run(
            'const t=createTexture({width:64,height:64,format:"rgba8unorm",usage:TextureUsage.Storage|TextureUsage.Sampled});'
            'const g=new RenderGraph().present(t);onFrame(()=>{t.clear([0,0,0,1]);nativePass("unknown.test",[t],[]);'
            'nativePass("unknown.test",[],[]);g.execute();});')
        self.assertNotEqual(rc, 0)
        self.assertEqual(result['gpu_command_errors'], 2)
        output = result['display']['output']
        self.assertEqual(output['last']['native_calls'], 0)
        row, = output['native']
        self.assertEqual((row['name'], row['requested'], row['missing_handler'], row['handled']), ('unknown.test', 2, 2, 0))
        self.assertEqual(row['first_failure_frame'], 1)
        self.assertEqual(row['error'], result['error'])
        self.assertEqual(result['display']['present']['sdr']['trace'][0]['op'], 'clear')
        with redirect_stdout(StringIO()) as out:
            self.assertNotEqual(record([str(project), 'frames=1', 'probe=1:1:1']), 0)
        failed = json.loads(out.getvalue())
        self.assertEqual(failed['error'], result['error'])
        self.assertEqual(failed['display']['output']['native'], [row])

    def test_registered_native_failure_is_not_success_or_missing(self):
        for name in ('nrd.denoise', 'fsr.frame', 'streamline.frame'):
            _, rc, result = self.native_run('onFrame(()=>nativePass(' + json.dumps(name) + ',[],[]));')
            self.assertNotEqual(rc, 0, name)
            row, = result['display']['output']['native']
            self.assertEqual((row['requested'], row['handled'], row['failed']), (1, 1, 1))
            self.assertEqual((row['returned_ok'], row['unknown'], row['missing_handler'], row['missing_texture']), (0, 0, 0, 0))
            self.assertEqual((row['name'], row['first_failure_frame'], row['error']), (name, 1, result['error']))

    def test_script_selection_and_load_are_distinct(self):
        with TemporaryDirectory(prefix='nova entry ') as directory:
            project = Path(directory).resolve()
            (project / 'src').mkdir()
            (project / 'tsconfig.json').write_text(json.dumps({
                'extends': (REPO / 'engine/tsconfig.base.json').as_posix(), 'include': ['src']}), encoding='utf-8')
            config = project / 'nova.json'
            config.write_text('{"name":"entry"}', encoding='utf-8')
            (project / 'src/main.ts').write_text('export {};', encoding='utf-8')
            alternate = project / 'src/alternate.ts'
            alternate.write_text('export {};', encoding='utf-8')

            def capture(*options):
                rc, result, err = run_engine(project, ['headless=1', 'hot=0', 'ctl=0', 'res=64x64',
                                                       'validation=0', 'frames=1', *options])
                self.assertEqual(rc, 0, err[-800:])
                return result['script']

            default = capture()
            self.assertEqual(default['entry'], 'src/main.ts')
            self.assertEqual(default['entry_source'], 'default')
            self.assertEqual(default['loads'], 1)
            config.write_text('{"name":"entry","entry":"src/alternate.ts"}', encoding='utf-8')
            configured = capture()
            self.assertEqual(configured['entry_source'], 'nova.json')
            self.assertEqual(configured['entry'], 'src/alternate.ts')
            self.assertEqual(configured['loads'], 1)
            overridden = capture('entry=src/main.ts')
            self.assertEqual(overridden['entry_source'], 'override')
            self.assertEqual(overridden['entry'], 'src/main.ts')
            self.assertEqual(overridden['loads'], 1)
            self.assertEqual(overridden['configured_entry'], 'src/alternate.ts')
            self.assertEqual(json.loads(config.read_text(encoding='utf-8'))['entry'], 'src/alternate.ts')
            alternate.unlink()
            rc, failed, _ = run_engine(project, ['headless=1', 'hot=0', 'ctl=0', 'res=64x64', 'frames=1'])
            self.assertEqual((rc, failed['result']), (1, 'script-error'))
            self.assertIn('src/alternate.ts', failed['message'])
            self.assertEqual(failed['script']['loads'], 0)

    def test_perspective_minification_matches_linear_light_area_at_each_camera_position(self):
        from PIL import Image
        from .cmd_api import lookup
        source = """
import {Renderer, PerspectiveCamera, Scene, Color, Mesh, PlaneGeometry, MeshBasicMaterial,
        NoToneMapping, onFrame, AreaDownsample, present} from 'nova';
const scene=new Scene(), camera=new PerspectiveCamera(52, 1.5, 0.05, 600);
scene.background=new Color(0);
const mat=new MeshBasicMaterial({color:0xffffff}), strip=new PlaneGeometry(0.4, 8);
for (let i=-60;i<=60;i++) {
    const mesh=new Mesh(strip,mat);
    mesh.position.set(i*1.25, 0, -28-Math.abs(i)*0.8);
    scene.add(mesh);
}
const r=new Renderer({width:288,height:192,present:false,upscaler:'off'});
r.toneMapping=NoToneMapping; r.gi.enabled=r.ao.enabled=r.caustics.enabled=false;
const filter=new AreaDownsample(); let frame=0;
onFrame(()=>{
    camera.position.x=frame++*0.21;
    r.render(scene,camera);
    if (direct) present(r.outputTexture); else filter.presentSrgb(r.outputTexture);
});
"""
        with TemporaryDirectory(prefix='nova-perspective-') as folder:
            project = Path(folder)
            (project / 'nova.json').write_text('{"entry":"main.ts"}', encoding='utf8')

            def capture(direct, resolution):
                (project / 'main.ts').write_text('const direct=' + json.dumps(direct) + ';' + source, encoding='utf8')
                rc, result, err = run_engine(project, ['headless=1', 'hot=0', 'ctl=0', 'hdr=off', 'validation=1',
                    'speed=max', 'seed=1', 'frames=3', 'shots=1:3:1', 'res=' + resolution])
                self.assertEqual(rc, 0, err[-1000:])
                self.assertEqual(result['validation']['errors'], 0)
                frames = []
                for n in range(1, 4):
                    with Image.open(project / f'.nova/shots/contact-{n:04}.png') as im:
                        frames.append(im.getchannel('R').tobytes())
                return result['display']['present']['sdr'], frames

            same, high = capture(False, '288x192')
            self.assertFalse(same['scaled'])
            self.assertFalse(any('area_downsample' in row.get('shader', '') for row in same['trace']))
            blit, direct = capture(True, '96x64')
            self.assertEqual(blit['minification'], 'linear-sampler')
            command, symbol = blit['if_opaque_srgb_rgba8_args']
            self.assertEqual((command, lookup(symbol)['mode']), ('api', 'exact'))
            reduced, filtered = capture(False, '96x64')
            self.assertNotIn('minification', reduced)
            self.assertTrue(reduced['trace'][0]['shader'].endswith('area_downsample.slang'))
            self.assertEqual(len(set(high)), 3)
            linear = [v/12.92 if v <= 0.04045 else ((v+0.055)/1.055)**2.4 for v in (i/255 for i in range(256))]
            for original, point, area in zip(high, direct, filtered):
                errors = []
                for i in range(96*64):
                    y, x = divmod(i, 96)
                    offset = 3*(y*288+x)
                    expected = sum(linear[original[offset+dy*288+dx]] for dy in range(3) for dx in range(3))/9
                    errors.append(abs(linear[area[i]] - expected))
                self.assertLess(max(errors), 0.005)
                self.assertGreater(sum(abs(a-b) for a,b in zip(area,point)), 1000)

    def test_custom_gpu_area_reduction_across_three_stripe_phases(self):
        source = (
            'import { AreaDownsample } from "nova"; const pass=new AreaDownsample(); '
            'const input=createTexture({width:192,height:192,format:"rgba8unorm",'
            'usage:TextureUsage.Sampled|TextureUsage.CopyDst}); '
            'const output=createTexture({width:64,height:64,format:"rgba8unorm",'
            'usage:TextureUsage.Sampled|TextureUsage.Storage}); '
            'const data=new Uint8Array(192*192*4);const graph=new RenderGraph().present(output); '
            'let phase=0;onFrame(()=>{for(let y=0;y<192;y++)for(let x=0;x<192;x++){'
            'const k=4*(y*192+x);data[k]=(x+phase)%3===1?255:0;data[k+1]=(x+y+phase)%2===0?255:0;data[k+3]=255;}'
            'input.write(data);pass.dispatch(input,output);graph.execute();phase++;});')
        for frames in (1, 2, 3):
            display, pixel = self.capture(source, frames)
            self.assertEqual(pixel, (85, 142 if frames % 2 else 113, 0))
            self.assertFalse(display['present']['sdr']['scaled'])
            self.assertEqual(display['requested'], dict(mode='headless', size_px=[64, 64]))
            self.assertNotIn('window', display)
            self.assertEqual(display['output']['last']['target_px'], [64, 64])
            self.assertEqual(display['output']['last']['dispatches'], 1)
            path = display['present']['sdr']
            self.assertEqual([s['op'] for s in path['trace']], ['dispatch', 'upload'])
            self.assertTrue(path['trace'][0]['shader'].endswith('area_downsample.slang'))
            self.assertEqual(path['trace'][0]['texture'], path['source_id'])
            self.assertEqual(path['trace'][0]['inputs'], [1])
            self.assertFalse(path['trace_truncated'])

    def test_supersampled_scene_reduces_before_tone_mapping_at_display_size(self):
        for mode in ('taa', 'off'):
            display, _ = self.capture(
                'const r=new Renderer({width:64,height:64,upscaler:' + json.dumps(mode) + '});'
                'r.renderScale=2; const s=new Scene(),c=new PerspectiveCamera();onFrame(()=>r.render(s,c));', 2)
            path = display['present']['sdr']
            self.assertFalse(path['scaled'])
            shaders = [Path(step.get('shader', '')).name for step in path['trace']]
            self.assertEqual(shaders[:2], ['tonemap.slang', 'area_downsample.slang'])
            self.assertEqual('taa.slang' in shaders, mode == 'taa', path)

    def test_last_submission_tracks_dependencies_not_merely_configured_upscaler(self):
        for mode in ('taa', 'off'):
            display, _ = self.capture(
                'const r=new Renderer({width:64,height:64,upscaler:' + json.dumps(mode) + '});'
                'const s=new Scene(), c=new PerspectiveCamera();onFrame(()=>r.render(s,c));', 2)
            trace = display['present']['sdr']['trace']
            self.assertTrue(trace[0]['shader'].endswith('tonemap.slang'), trace)
            shaders = [Path(s.get('shader', '')).name for s in trace]
            self.assertEqual('taa.slang' in shaders, mode == 'taa', trace)
            for step in trace:
                for index in step.get('inputs', []):
                    self.assertLess(index, len(trace))

    def test_whole_texture_copy_keeps_the_recorded_source_before_later_writes(self):
        for size, levels, value in [(64, [0], 30), (128, [1], 130), (192, [1, 2], 189), (256, [2], 230), (512, [2], 230)]:
            display, pixel = self.capture(
                'import {copyTexture} from "nova";const n=' + str(size) + ';'
                'const desc={width:n,height:n,mipLevels:3,usage:TextureUsage.Sampled|TextureUsage.CopySrc|TextureUsage.CopyDst};'
                'const src=createTexture(desc), dst=createTexture(desc), graph=new RenderGraph().present(dst);'
                'onFrame(()=>{for(let mip=0;mip<3;mip++)src.write(new Uint8Array((n>>mip)**2*4).fill(30+mip*100),{mip});'
                'copyTexture(src,dst);src.write(new Uint8Array(n*n*4));graph.execute();});')
            # Hardware may approximate implicit derivatives and trilinear weights.
            self.assertTrue(all(abs(v - value) <= (3 if len(levels) > 1 else 1) for v in pixel), (size, pixel))
            path = display['present']['sdr']
            trace = path['trace']
            self.assertFalse(path['trace_truncated'])
            roots = [step for step in trace if 'estimated_blit_mip' in step]
            self.assertEqual([step['estimated_blit_mip'] for step in roots], levels)
            for root in roots:
                self.assertEqual(root['op'], 'copy')
                self.assertEqual(len(root['inputs']), 1)
                upload = trace[root['inputs'][0]]
                self.assertEqual(upload['op'], 'upload')
                self.assertEqual(upload.get('mip', 0), root['estimated_blit_mip'])
                self.assertNotEqual(upload['texture'], path['source_id'])

    def test_scaled_present_never_attributes_retained_mip_to_new_base_upload(self):
        display, pixel = self.capture(
            'const t=createTexture({width:128,height:128,mipLevels:2,usage:TextureUsage.Sampled|TextureUsage.CopyDst});'
            'const graph=new RenderGraph().present(t);let first=true;onFrame(()=>{'
            'if(first)t.write(new Uint8Array(64*64*4).fill(173),{mip:1});first=false;'
            't.write(new Uint8Array(128*128*4).fill(31));graph.execute();});', 2)
        self.assertEqual(pixel, (173, 173, 173))
        root = display['present']['sdr']['trace'][0]
        self.assertEqual((root['estimated_blit_mip'], root['op'], root['write_frame']), (1, 'upload', 1))

    def test_last_blit_excludes_unrelated_work_and_dates_the_retained_clear(self):
        source = ('const t=createTexture({width:64,height:64,format:"rgba8unorm",name:"project final",'
                  'usage:TextureUsage.Storage|TextureUsage.Sampled}); const graph=new RenderGraph().present(t);'
                  'const r=new Renderer({width:64,height:64,upscaler:"taa"});const s=new Scene(),c=new PerspectiveCamera();'
                  'let n=0;onFrame(()=>{r.render(s,c);if(++n===1)t.clear([1,0,0,1]);graph.execute();});')
        for frame in (1, 2):
            display, pixel = self.capture(source, frame)
            self.assertEqual(pixel, (255, 0, 0))
            self.assertGreater(display['output']['last']['dispatches'], 0)
            final = display['present']['sdr']
            self.assertEqual(final['source_name'], 'project final')
            self.assertEqual(final['blits'], 2 * frame)
            step, = final['trace']
            self.assertEqual((step['texture'], step['op'], step['write_frame']), (final['source_id'], 'clear', 1))
            self.assertGreaterEqual(step['command_index'], 0)

    def test_retained_copy_freezes_input_before_overwrite_disposal_and_slot_reuse(self):
        display, pixel = self.capture(
            'import {copyTexture} from "nova";const desc={width:64,height:64,usage:TextureUsage.Storage|'
            'TextureUsage.Sampled|TextureUsage.CopySrc|TextureUsage.CopyDst};'
            'const a=createTexture(desc),b=createTexture(desc),c=createTexture(desc);'
            'const graph=new RenderGraph().present(c);let n=0;onFrame(()=>{++n;'
            'if(n===1){a.clear([1,0,0,1]);copyTexture(a,b);a.clear([0,1,0,1]);a.dispose()}'
            'if(n===3){copyTexture(b,c);b.dispose();createTexture(desc).clear([0,0,1,1])}'
            'if(n>3)graph.execute()});', 18)
        self.assertEqual(pixel, (255, 0, 0))
        blit = display['present']['sdr']
        self.assertEqual(blit['last_frame'], 18)
        trace = blit['trace']
        self.assertEqual([(s['write_frame'], s['op']) for s in trace], [(3, 'copy'), (1, 'copy'), (1, 'clear')])
        self.assertEqual(trace[2]['command_index'], 0)
        self.assertLess(trace[2]['command_index'], trace[1]['command_index'])
        self.assertEqual(len({s['texture'] for s in trace}), 3)
        self.assertFalse(blit['trace_truncated'])

    def test_overwritten_inputs_expire_without_retargeting_long_lived_outputs(self):
        display, pixel = self.capture(
            'import {copyTexture} from "nova";const desc={width:1,height:1,usage:TextureUsage.Storage|'
            'TextureUsage.Sampled|TextureUsage.CopySrc|TextureUsage.CopyDst};'
            'const a=createTexture(desc),b=createTexture(desc),g=new RenderGraph().present(b);'
            'let n=0;onFrame(()=>{if(++n===1){a.clear([1,0,0,1]);copyTexture(a,b)}'
            'for(let i=0;i<128;i++)a.clear([0,1,0,1]);g.execute()});', 36)
        self.assertEqual(pixel, (255, 0, 0))
        blit = display['present']['sdr']
        self.assertEqual([s['op'] for s in blit['trace']], ['copy', 'expired'])
        self.assertEqual(blit['trace'][0]['write_frame'], 1)
        self.assertTrue(blit['trace_truncated'])

    def test_depth_test_and_blend_retain_the_prior_frame_without_writing_depth(self):
        from PIL import Image
        with TemporaryDirectory(prefix='nova-depth-') as directory:
            project = Path(directory)
            (project / 'nova.json').write_text('{"name":"depth","entry":"main.ts"}')
            (project / 'shaders').mkdir()
            (project / 'shaders/draw.slang').write_text('''
[shader("vertex")]
float4 vsMain(uint id : SV_VertexID) : SV_Position {
    return float4(id == 2 ? 3 : -1, id == 1 ? 3 : -1, 0.5, 1);
}
[shader("pixel")]
float4 psMain() : SV_Target { return float4(1,0,0,0.5); }
''')
            (project / 'main.ts').write_text('''import {createGraphicsPipeline,createTexture,TextureUsage,onFrame,present} from "nova";
const pass=createGraphicsPipeline({file:"draw.slang",vertexEntry:"vsMain",pixelEntry:"psMain",cull:"none",
    depthTest:true,depthWrite:false,depthFormat:"depth32float",blend:"alpha"});
const color=createTexture({width:64,height:64,usage:TextureUsage.RenderTarget|TextureUsage.Sampled});
const depth=createTexture({width:64,height:64,format:"depth32float",usage:TextureUsage.DepthStencil});
let n=0;onFrame(()=>{
    if(++n===1){color.clear([0,0,1,1]);depth.clear([0,0,0,1],1);}
    else pass.draw(undefined,{targets:[color],depth,vertexCount:3});
    present(color);
});''')
            rc, result, err = run_engine(project, ['headless=1','hot=0','ctl=0','frames=3','res=64x64','shots=3:3:1'])
            self.assertEqual(rc, 0, err[-1000:])
            with Image.open(project / '.nova/shots/contact-0001.png') as shot:
                red, green, blue = shot.convert('RGB').getpixel((32, 32))
            self.assertTrue(abs(red - 191) <= 2 and green == 0 and abs(blue - 64) <= 2, (red, green, blue))
            trace = result['display']['present']['sdr']['trace']
            self.assertEqual(len(trace), 4, trace)
            self.assertEqual([(s['write_frame'], s['op']) for s in trace], [(3,'draw'),(1,'clear'),(2,'draw'),(1,'clear')])
            self.assertEqual(trace[0]['inputs'], [1,2])
            self.assertEqual(trace[2]['inputs'], [1,3])
            for step in (trace[0], trace[2]):
                self.assertEqual(step['depth_test_input'], 1)
                self.assertEqual(step['blend_inputs'], step['inputs'][1:])
            self.assertEqual(trace[3]['texture'], trace[0]['texture'])
            self.assertNotEqual(trace[1]['texture'], trace[0]['texture'])

            self.assertNotIn('pixel', result)
            flags = ['headless=1', 'hot=0', 'ctl=0', 'frames=3', 'res=64x64', 'validation=1']
            probe = trace[0]['pixel_arg'].replace('X:Y', '32:32')
            rc, measured, err = run_engine(project, [*flags, probe])
            self.assertEqual(rc, 0, (measured.get('pixel'), err[-1500:]))
            sample = measured['pixel']
            self.assertEqual((sample['state'], sample['op'], sample['version']), ('changed', 'draw', 1))
            self.assertTrue(sample['shader'].endswith('draw.slang'), sample)
            self.assertAlmostEqual(sample['before'][0], 128, delta=1)
            self.assertEqual(sample['after'][:3], [red, green, blue])
            src = project / 'main.ts'
            src.write_text(src.read_text().replace('depth.clear([0,0,0,1],1)', 'depth.clear([0,0,0,1],0)'))
            rc, occluded, err = run_engine(project, [*flags, probe])
            self.assertEqual(rc, 0, err[-1200:])
            sample = occluded['pixel']
            self.assertEqual((sample['state'], sample['op']), ('unchanged', 'draw'))
            self.assertEqual(sample['before'], [0, 0, 255, 255])
            self.assertEqual(sample['after'], sample['before'])
            rc, depth, _ = run_engine(project, [*flags, f"pixel=1:1:{trace[1]['texture']}:0:32:32"])
            self.assertEqual((rc, depth['pixel']['state']), (2, 'unsupported_texture'))

    def test_pixel_is_mip_local_and_rejects_unmatched_commands(self):
        with TemporaryDirectory(prefix='nova-texel-') as directory:
            project = Path(directory)
            (project / 'nova.json').write_text('{"name":"texel","entry":"main.ts"}')
            (project / 'main.ts').write_text('''import {createTexture,TextureUsage,onFrame,present} from "nova";
const t=createTexture({width:128,height:128,mipLevels:2,usage:TextureUsage.Sampled|TextureUsage.CopyDst});
const data=new Uint8Array(64*64*4).fill(11);
data.set([37,51,173,222],(5*64+63)*4);
onFrame(()=>{t.write(data,{mip:1});present(t)});''')
            flags = ['headless=1', 'hot=0', 'ctl=0', 'frames=2', 'res=64x64', 'validation=1']
            rc, base, err = run_engine(project, flags)
            self.assertEqual(rc, 0, err[-1200:])
            step = base['display']['present']['sdr']['trace'][0]
            tex = step['texture']
            self.assertEqual((step['command_index'], step['mip']), (0, 1))
            for frame, state in [(1, 'no_prior_write'), (2, 'unchanged')]:
                rc, observed, err = run_engine(project, [*flags, f'pixel={frame}:0:{tex}:1:63:5'])
                self.assertEqual(rc, 0, (observed.get('pixel'), err[-1200:]))
                pixel = observed['pixel']
                self.assertEqual((pixel['state'], pixel['mip_px']), (state, [64, 64]))
                self.assertEqual(pixel['after'], [37, 51, 173, 222])
                self.assertEqual(pixel.get('before'), pixel['after'] if frame == 2 else None)
            for arg, reason in [(f'2:1:{tex}:1:0:0', 'no_matching_write'), (f'2:0:{tex}:1:64:5', 'xy_out_of_range'),
                                (f'2:0:{tex}:2:0:0', 'mip_out_of_range'), (f'2:99:{tex}:0:0:0', 'command_out_of_range')]:
                rc, failed, err = run_engine(project, [*flags, 'pixel=' + arg])
                self.assertEqual((rc, failed['result'], failed['pixel']['state']), (2, 'pixel-error', reason))
                self.assertNotIn('after', failed['pixel'])

    def test_clear_and_offscreen_do_not_claim_output(self):
        display, _ = self.capture('onFrame(() => {});')
        trace = display['output']
        self.assertEqual(trace['engine_clear_frames'], 1)
        self.assertEqual(trace['work_without_blit_frames'], 0)
        self.assertIsNone(trace['first_blit'])
        self.assertEqual(trace['last']['dispatches'], 0)
        display, _ = self.capture(self.scene(False))
        trace = display['output']
        self.assertEqual(trace['work_without_blit_frames'], 1)
        self.assertGreater(trace['last']['dispatches'], 0)
        self.assertIsNone(trace['first_blit'])

    @staticmethod
    def scene(present):
        return ('const scene = new Scene(), camera = new PerspectiveCamera(45,1,0.01,10); '
                'const renderer = new Renderer({width:64,height:64,upscaler:"off",present:'
                + json.dumps(present) + '}); onFrame(() => renderer.render(scene,camera));')

    def test_renderer_submission_is_not_display_confirmation(self):
        display, _ = self.capture(self.scene(True))
        trace = display['output']
        self.assertEqual(trace['first_blit']['frame'], 1)
        self.assertGreater(trace['first_blit']['elapsed_ms'], 0)
        self.assertEqual(trace['last']['sdr_blits'], 1)
        self.assertGreater(trace['last']['dispatches'], 0)
        self.assertIsNone(trace['first_swapchain_blit'])
        self.assertEqual(trace['swapchain'], 'none')

    def test_delayed_project_color_and_black_are_counted_by_frame(self):
        for color, expected in [('1,0,0,1', (255, 0, 0)), ('0,0,0,1', (0, 0, 0))]:
            with self.subTest(color=color):
                display, pixel = self.capture(
                    'const t=createTexture({width:64,height:64,format:"rgba8unorm",'
                    'usage:TextureUsage.Storage|TextureUsage.Sampled}); '
                    'const graph=new RenderGraph().present(t); let n=0; '
                    'onFrame(()=>{if(++n===3){t.clear([' + color + ']);graph.execute();graph.execute();}});', 3)
                self.assertEqual(pixel, expected)
                trace = display['output']
                self.assertEqual(trace['first_blit']['frame'], 3)
                self.assertEqual(trace['blit_frames'], 1)
                self.assertEqual(trace['capture']['frames'], 1)
                self.assertEqual(trace['capture']['first_sdr_blit'], 3)
                self.assertEqual(trace['engine_clear_frames'], 3)
                self.assertEqual(trace['last']['frame'], 3)
                self.assertEqual(trace['last']['sdr_blits'], 2)
                self.assertEqual(trace['last']['texture_clears'], 1)
                self.assertEqual(trace['last']['draws'], 0)
                self.assertEqual(display['present']['sdr']['blits'], 2)
