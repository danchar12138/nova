"""Deterministic replay capture contracts without a device or graphics hardware."""
from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import wave

from . import cmd_record as record, record_audio as audio


class RecordAudio(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory(prefix='回放-')
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        (self.root / 'nova.json').write_text('{}')

    def test_chunk_boundary_and_first_missed_event(self):
        (self.root / '60.f32').write_bytes(bytes(audio.BLOCK.size * 60))
        (self.root / '61.f32').write_bytes(audio.BLOCK.pack(*([0.5, -0.5] * 800)))
        checks = [dict(start=60, end=61, maxPeak=0), dict(start=4, end=60, minRms=0.1),
                  dict(start=61, end=61, minRms=0.5, maxRms=0.5)]
        result = dict(frame=2, ok=False, actual='</script>untrusted')
        mix = audio.measure(self.root, self.root, 61, checks, [result])
        self.assertEqual((mix['failed'], mix['silent_frames'], mix['first_failure']['frame']), (2, 60, 4))
        timeline = json.loads(Path(mix['timeline']).read_text())
        self.assertEqual(timeline['levels'][-1], dict(frame=61, rms=0.5, peak=0.5))
        html = Path(mix['review']).read_text(encoding='utf-8')
        self.assertNotIn('untrusted', html)
        self.assertIn('"game": true', html)
        self.assertIn('"sound": true', html)
        with wave.open(mix['wav']) as stream:
            self.assertEqual(stream.getparams()[:4], (2, 2, 48000, 61 * 800))
            stream.setpos(60 * 800)
            self.assertEqual(audio.PCM.unpack(stream.readframes(800))[:2], (16384, -16384))

    def test_bad_sample_data(self):
        for data in (b'bad', audio.BLOCK.pack(*([float('nan')] * 1600))):
            (self.root / '1.f32').write_bytes(data)
            with self.assertRaises(OSError):
                audio.measure(self.root, self.root, 1, [])

    def test_check_validation(self):
        check = dict(start=1, end=2, minRms=0.1)
        path = self.root / 'checks.json'
        for update in (dict(start=True), dict(end=3), dict(minRms=-1), dict(maxPeak=float('inf')),
                       dict(maxRMS=1), dict(start=0), dict(end=1.1)):
            path.write_text(json.dumps([{**check, **update}]))
            with self.assertRaises(ValueError):
                audio.checks_for(self.root, path.name, 2)
        path.write_text(json.dumps([check]))
        self.assertEqual(audio.checks_for(self.root, path.name, 2), [check])

    def test_failed_and_incomplete_replays_keep_images(self):
        def run(project, args):
            shots = project / '.nova' / 'shots'
            shots.mkdir(exist_ok=True)
            (shots / 'contact-0001.png').write_bytes(b'frame')
            return rc, dict(result=result, replay=dict(complete=complete)), ''
        for rc, result, complete, expected in ((2, 'replay-failed', True, 'replay-failed'),
                                               (0, 'ok', False, 'replay-incomplete')):
            with patch.object(record, 'exe_path', return_value=self.root), patch.object(record, 'run_engine', run), \
                    patch.object(record, 'encode_mp4', return_value=('video.mp4', '')), redirect_stdout(StringIO()) as out:
                self.assertEqual(record.record([str(self.root), 'frames=1']), 2)
            self.assertEqual(json.loads(out.getvalue())['result'], expected)
            self.assertEqual((self.root / '.nova/record/frame-0001.png').read_bytes(), b'frame')

    def test_reject_conflicting_options(self):
        for option in ('fps=30', 'entry=manual.ts', 'speed=max', 'shots=1', 'headless=0'):
            with redirect_stdout(StringIO()):
                self.assertEqual(record.record([str(self.root), 'frames=2', 'audio=1', option]), 5)
