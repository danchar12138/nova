"""Exercise actual headless submissions without inferring visibility from image brightness."""
from pathlib import Path
from tempfile import TemporaryDirectory
import json
import unittest

from .common import REPO
from .engine_run import run_engine


@unittest.skipUnless((REPO / 'build/dev/bin/nova.exe').is_file()
                     and (REPO / 'third_party/_downloads/esbuild/package/esbuild.exe').is_file(),
                     'build Nova and fetch esbuild first')
class FrameOutputTests(unittest.TestCase):
    def capture(self, source, frames=1):
        with TemporaryDirectory(prefix='nova-frame-') as directory:
            project = Path(directory)
            (project / 'src').mkdir()
            (project / 'nova.json').write_text('{"name":"output","entry":"src/main.ts"}', encoding='utf-8')
            (project / 'tsconfig.json').write_text(json.dumps({
                'extends': (REPO / 'lib/tsconfig.base.json').as_posix(), 'include': ['src']}), encoding='utf-8')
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

    def test_script_selection_and_load_are_distinct(self):
        with TemporaryDirectory(prefix='nova entry ') as directory:
            project = Path(directory).resolve()
            (project / 'src').mkdir()
            (project / 'tsconfig.json').write_text(json.dumps({
                'extends': (REPO / 'lib/tsconfig.base.json').as_posix(), 'include': ['src']}), encoding='utf-8')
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
            self.assertEqual(display['output']['last']['dispatches'], 1)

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
                self.assertEqual(trace['engine_clear_frames'], 3)
                self.assertEqual(trace['last']['frame'], 3)
                self.assertEqual(trace['last']['sdr_blits'], 2)
                self.assertEqual(trace['last']['texture_clears'], 1)
                self.assertEqual(trace['last']['draws'], 0)
                self.assertEqual(display['present']['sdr']['blits'], 2)
