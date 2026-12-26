from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from . import bench_branch
from .engine_run import exe_path, run_engine


class BranchTests(unittest.TestCase):
    def test_drift_before_intervention_is_not_a_branch_effect(self):
        a = [dict(png='a', state='0'), dict(png='b', state='0')]
        b = [dict(png='c', state='0'), dict(png='b', state='1')]
        delta = bench_branch.differences(a, b, 2)
        self.assertEqual(delta['png'], dict(first=1, count=1, before=1, first_at_or_after=None))
        self.assertEqual(delta['state'], dict(first=2, count=1, before=0, first_at_or_after=2))
        self.assertNotIn('mix', delta)

    @unittest.skipUnless(bench_branch.flip_path().is_file(), 'build nova_flip first')
    def test_png_samples_separate_repeat_prefix_and_intervention(self):
        from .pngio import write_png
        import numpy as np
        with TemporaryDirectory() as folder:
            root = Path(folder)
            original = np.zeros((16, 16, 4), dtype=np.uint8)
            for name in ('baseline', 'repeat', 'changed'):
                (root / name).mkdir()
                for frame in (1, 2):
                    pixels = original.copy()
                    if name != 'baseline':
                        pixels[3, 4, 3] = 1
                        if frame == 2:
                            pixels[5, 3, :3] = [7, 8, 240]
                    write_png(root / name / f'frame-{frame:04d}.png', pixels)
            delta = bench_branch.differences([dict(png=x, state='s') for x in 'ab'],
                                             [dict(png=x, state='s') for x in 'cd'], 2)
            item = {}
            for name in ('repeat', 'changed'):
                bench_branch.png_evidence(root, name, delta, item)
            self.assertEqual(item['repeat_png_flip']['rgba8']['max_channel_delta'], 1)
            self.assertEqual(item['first_png_flip']['rgba8']['changed_pixels'], 1)
            after = item['at_or_after_png_flip']
            self.assertEqual(after['frame'], 2)
            self.assertEqual(after['rgba8'], dict(changed_pixels=2, max_channel_delta=240, peak_xy=[3, 5],
                bounds_xywh=[3, 3, 2, 3], reference=[0]*4, test=[7, 8, 240, 0]))
            self.assertTrue((root / item['at_or_after_difference_image']).is_file())
            write_png(root / 'large.png', np.zeros((32, 32, 4), dtype=np.uint8))
            scaled = bench_branch.flip_compare(root / 'large.png', root / after['test'], ref_scale=2)
            self.assertEqual(scaled['result'], 'ok')
            self.assertNotIn('rgba8', scaled)

    def test_unobserved_prefix_never_hides_measured_drift(self):
        item = {}
        for observed, first, exact in [(True, 1, True), (True, 2, None), (False, 2, False), (None, 1, None)]:
            bench_branch.exactness(item, 'prefix', observed, first)
            self.assertIs(item['prefix_exact'], exact)
            self.assertIs(item['prefix_observed_exact'], observed)

    def test_timing_uses_measured_packets_not_readback_positions_or_missing_zeros(self):
        result = dict(perf=dict(vram_mb=9), timings=dict(
            simulation_order_packet_ms=[[1, 10], [3, 2], [4, 1]], gpu_by_packet_ms=[[4, 4], [1, 11]]))
        cost = bench_branch.costs(result, 2, 3)
        self.assertEqual((cost['gpu_samples'], cost['gpu_ms_p50'], cost['game_ms_p95']), (1, 4, 1))
        result['timings']['gpu_by_packet_ms'].clear()
        self.assertIsNone(bench_branch.costs(result, 2, 3)['gpu_ms_p50'])

    def test_branch_rejects_unbounded_or_external_outputs(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            (root / 'nova.json').write_text('{}')
            for args in (['branch=1:x=2'], ['branch=3:x=2', 'frames=2'], ['branch=2:x=2', 'frames=2', 'runs=2'],
                         ['branch=2:x=2', 'frames=2', 'prefix=skip'],
                         ['branch=2:x=1', 'frames=2', 'state-log=../bad'], ['branch=2:x=1', 'frames=2', 'entry=../bad']):
                with redirect_stdout(StringIO()):
                    self.assertEqual(bench_branch.branch(root, args), 5)
            for raw in ('[]', '[[]]', '[{}]', '[null]', '[2,NaN]', '[broken'):
                with redirect_stdout(StringIO()):
                    self.assertEqual(bench_branch.branch(root, ['branch=2:x=' + raw, 'frames=2']), 5)
            self.assertFalse((root / '.nova').exists())

    def test_values_stay_json_scalars_and_keep_the_same_key(self):
        self.assertEqual(bench_branch.interventions('7:x=[false,2.5,"a=b:c"]'),
                         {'changed-1':'7:x=false', 'changed-2':'7:x=2.5', 'changed-3':'7:x="a=b:c"'})
        self.assertEqual(bench_branch.interventions('7:x="[abc]"'), {'changed':'7:x="[abc]"'})

    @unittest.skipUnless(exe_path().is_file(), 'build Nova first')
    def test_multiple_values_share_controls_and_keep_other_candidates_on_partial_failure(self):
        with TemporaryDirectory(prefix='nova-branch-values-') as folder:
            root = Path(folder).resolve()
            (root / 'nova.json').write_text('{"name":"variants","entry":"main.ts"}')
            (root / 'main.ts').write_text('''import {onFrame, param, registerState, createTexture, TextureUsage, present} from "nova";
const p=param("gain",0);
registerState("value",()=>p.value);
const t=createTexture({width:64,height:64,usage:TextureUsage.Storage|TextureUsage.Sampled});
onFrame(()=>{t.clear([p.value,0,0,1]);present(t)});''')
            for values, status in [('[0,1]', 'ok'), ('[0,"invalid",1]', 'incomplete')]:
                with redirect_stdout(StringIO()) as out:
                    rc = bench_branch.branch(root, ['frames=4', 'branch=3:gain=' + values, 'res=64x64'])
                result = json.loads(out.getvalue())
                self.assertEqual(result['result'], status, result)
                self.assertEqual(rc == 0, status == 'ok')
                self.assertTrue(result['repeat_exact'] and result['original_unchanged'])
                self.assertEqual(len(result['runs']), 4)
                variants = result['variants']
                self.assertEqual(variants['changed-1']['change_delta']['png']['count'], 0)
                last = f'changed-{len(variants)}'
                self.assertTrue(variants[last]['prefix_exact'])
                self.assertEqual(variants[last]['change_delta']['png']['first'], 3)
                self.assertEqual(result['runs'][last]['set_at']['readback'], 1)
                if status == 'incomplete':
                    self.assertEqual(set(result['errors']), {'changed-2'})
                    self.assertNotIn('prefix_exact', result)
                else:
                    self.assertTrue(result['prefix_exact'])

    @unittest.skipUnless(exe_path().is_file(), 'build Nova first')
    def test_input_state_pixels_sound_and_save_are_isolated(self):
        with TemporaryDirectory(prefix='nova-branch-test-') as folder:
            root = Path(folder).resolve()
            (root / 'nova.json').write_text('{"name":"compare","entry":"main.ts"}')
            (root / 'main.ts').write_text('''import {onFrame, time, input, fs, param, registerState,
                AudioSystem, createTexture, TextureUsage, present} from "nova";
const p=param("gain",0), src=fs.readText("saves/slot");
const t=createTexture({width:64,height:64,format:"rgba8unorm",usage:TextureUsage.Storage|TextureUsage.Sampled});
const sound=new AudioSystem({device:false});
const tone=sound.createTone(440,0.2);
registerState("signal",()=>[src,p.value]);
onFrame(()=>{
    globalThis.held=input.isDown("w");
    if(time.frame===3 && p.value) sound.play(tone);
    t.clear([p.value,globalThis.held?1:0,src==="initial"?1:0,1]);present(t);
    fs.writeFile("saves/slot",String(p.value));
});''')
            (root / 'saves').mkdir()
            slot = root / 'saves/slot'
            slot.write_text('initial')
            plan = dict(version=1, seed=49, events=[dict(frame=f, type='key', key='w', down=d) for f,d in [(2,True),(5,False)]],
                        checks=[dict(frame=f, eval='globalThis.held', equals=v) for f,v in [(1,False),(3,True),(5,False)]])
            (root / 'test.json').write_text(json.dumps(plan))
            with redirect_stdout(StringIO()) as out:
                rc = bench_branch.branch(root, ['frames=6', 'branch=3:gain=1', 'res=64x64', 'input=test.json'])
            result = json.loads(out.getvalue())
            self.assertEqual(rc, 0, result)
            self.assertTrue(result['prefix_exact'] and result['repeat_exact'] and result['original_unchanged'])
            self.assertEqual(slot.read_text(), 'initial')
            for field in ('png', 'mix', 'state'):
                self.assertEqual(result['change_delta'][field]['first'], 3)
                self.assertEqual(result['repeat_delta'][field]['count'], 0)
            for run in result['runs'].values():
                self.assertEqual((run['cost']['gpu_samples'], run['cost']['first']), (4, 3))
                self.assertEqual((run['events'], run['checks'], run['seed']['value']), (2, 3, 49))
            self.assertEqual(result['runs']['changed']['set_at'], dict(before=0, key='gain', readback=1, requested=1, frame=3))
            self.assertTrue((Path(result['dir']) / 'changed/review.html').is_file())
            with redirect_stdout(StringIO()) as out:
                rc = bench_branch.branch(root, ['frames=6', 'branch=3:gain=1', 'res=64x64', 'input=test.json', 'prefix=signals'])
            window = json.loads(out.getvalue())
            self.assertEqual(rc, 0, window)
            self.assertTrue(window['repeat_observed_exact'] and window['prefix_observed_exact'])
            self.assertIsNone(window['prefix_exact'])
            self.assertIsNone(window['repeat_exact'])
            self.assertEqual(window['change_delta']['png']['unobserved_before'], 1)
            self.assertEqual(window['observed']['png_from'], 2)
            for name in window['runs']:
                current = Path(window['dir']) / name
                self.assertFalse((current / 'frame-0001.png').exists())
                rows = json.loads((current / 'signals.json').read_bytes())
                full = json.loads((Path(result['dir']) / name / 'signals.json').read_bytes())
                del full[0]['png']
                self.assertEqual(rows, full)
                self.assertIn('"held": 0', (current / 'review.html').read_text(encoding='utf8'))
            rc, response, _ = run_engine(root, ['res=64x64', 'headless=1','ctl=0','frames=2','set-at=1:missing=2'])
            self.assertNotEqual(rc, 0)
            self.assertIn('missing', response['message'])
            self.assertEqual(slot.read_text(), 'initial')
