"""Deterministic replay capture contracts without a device or graphics hardware."""
from contextlib import redirect_stdout
import math
import os
from io import StringIO
import json
import struct
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from PIL import Image
import wave

from . import cmd_record as record, record_audio as audio


def capture_dir(project, args):
    shots = project / next(a.partition('=')[2] for a in args if a.startswith('shots-dir='))
    shots.mkdir(parents=True, exist_ok=True)
    return shots


def publish_frame(folder, index, green, *, pad=0):
    # Match writePng: a live encoder may read the final name immediately after publication.
    pending = folder / 'writing.png'
    Image.new('RGB', (64, 64), (0, green, 0)).save(pending)
    if pad:
        pending.write_bytes(pending.read_bytes().ljust(pad, b'\0'))
    pending.rename(folder / f'frame-{index:04d}.png')


def replace_same_metadata(path, content):
    before = path.stat()
    if len(content) != before.st_size or content == path.read_bytes():
        raise AssertionError('expected a different payload of the same size')
    path.write_bytes(content)
    os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
    if record.file_stamp(path) != [before.st_ino, before.st_size, before.st_mtime_ns]:
        raise AssertionError('metadata changed')


class RecordAudio(unittest.TestCase):
    def test_overlap_uses_measured_resolution_and_duration(self):
        media = record.media_process
        self.assertFalse(media.overlaps(64 * 64, 50000))
        self.assertFalse(media.overlaps(720 * 360, 1799))
        self.assertTrue(media.overlaps(720 * 360, 1800))
        self.assertTrue(media.overlaps(1920 * 1080, 480))
        self.assertFalse(media.overlaps(1920 * 1080, 479))

    def test_publish_retries_transient_directory_lock_and_preserves_competing_output(self):
        with TemporaryDirectory() as folder:
            stage, target = (Path(folder).resolve() / name for name in ('media', 'record'))
            stage.mkdir()
            busy = PermissionError('enumeration')
            busy.winerror = 5
            with patch.object(Path, 'rename', side_effect=[busy, busy, None]) as move, patch.object(record.time, 'sleep'):
                record.publish_capture(stage, target)
                self.assertEqual(move.call_count, 3)
            with patch.object(Path, 'rename', side_effect=busy), patch.object(record.time, 'sleep', side_effect=lambda _: target.mkdir()):
                with self.assertRaises(FileExistsError):
                    record.publish_capture(stage, target)
            self.assertTrue(stage.exists() and target.exists())
            target.rmdir()
            record.publish_capture(stage, target)
            self.assertTrue(target.exists() and not stage.exists())

    def setUp(self):
        temp = TemporaryDirectory(prefix='回放-')
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        (self.root / 'nova.json').write_text('{}')

    def test_auto_never_guesses_when_mixer_evidence_is_missing_or_incomplete(self):
        exe = self.root / 'nova_mp4.exe'
        exe.touch()
        (self.root / 'src').mkdir()
        (self.root / 'src/main.ts').touch()
        old = self.root / '.nova/record/video.mp4'
        old.parent.mkdir(parents=True)
        old.write_bytes(b'previous')
        for usage in ({}, ['unknown'], dict(initializations=1, offline_sample_frames=0),
                      dict(initializations=0, offline_sample_frames=800),
                      dict(initializations=0, offline_sample_frames=0, plays=1),
                      dict(initializations=0, offline_sample_frames=0, capture_fill_frames=1),
                      dict(initializations=1, offline_sample_frames=800, capture_fill_frames=801)):
            def run(project, args, *, capture_log, timeout):
                shots = capture_dir(project, args)
                (shots / 'frame-0001.png').write_bytes(b'frame')
                return 0, dict(sim_frames=1, audio_usage=usage), ''
            with patch.object(record, 'exe_path', return_value=exe), patch.object(record, 'run_engine', side_effect=run) as engine,                     patch.object(record, 'encode_mp4') as encoder, redirect_stdout(StringIO()) as out:
                self.assertNotEqual(record.record([str(self.root), 'storage=separate', 'frames=1', 'audio=auto']), 0)
            result = json.loads(out.getvalue())
            self.assertEqual(result['result'], 'mix-error')
            self.assertEqual(json.loads(Path(result['manifest']).read_bytes())['audio_usage'], usage)
            engine.assert_called_once()
            encoder.assert_not_called()
            self.assertEqual(old.read_bytes(), b'previous')

    def test_missing_audio_verifier_preserves_recording_without_launch(self):
        exe = self.root / 'nova.exe'
        exe.touch()
        video = self.root / '.nova/record/video.mp4'
        video.parent.mkdir(parents=True)
        video.write_bytes(b'previous')
        with patch.object(record, 'exe_path', return_value=exe), patch.object(record, 'run_engine') as run, \
                redirect_stdout(StringIO()) as out:
            self.assertEqual(record.record([str(self.root), 'frames=600', 'audio=1']), record.EXIT_ENV)
        run.assert_not_called()
        self.assertIn('nova_mp4.exe', json.loads(out.getvalue())['message'])
        self.assertEqual(video.read_bytes(), b'previous')

    def test_encode_failure_keeps_previous_and_reports_separate_retry_frames(self):
        old = self.root / '.nova/record'
        old.mkdir(parents=True)
        names = ('video.mp4', 'frame-0001.png', 'frame-0002.png', 'mix.wav', 'mix.json', 'review.html', 'contact.png', 'notes.bin')
        for name in names:
            (old / name).write_bytes(b'previous')

        def run(project, args, *, capture_log, timeout):
            shots = capture_dir(project, args)
            (shots / 'frame-0001.png').write_bytes(b'new frame')
            return 0, dict(sim_frames=1), ''

        def encode(folder, fps, audio_path=None, *, live=None, mux_only=False):
            target = folder / 'video.mp4'
            target.write_bytes(b'partial' if fail else b'new video')
            return ('', 'encoder failed', None) if fail else (str(target), '', None)

        with patch.object(record, 'exe_path', return_value=self.root), patch.object(record, 'run_engine', run), \
                patch.object(record, 'encode_mp4', side_effect=encode):
            fail = True
            with redirect_stdout(StringIO()) as out:
                self.assertNotEqual(record.record([str(self.root), 'storage=separate', 'frames=1', 'audio=0']), 0)
            for name in names:
                self.assertEqual((old / name).read_bytes(), b'previous')
            failed = Path(json.loads(out.getvalue())['dir'])
            self.assertNotEqual(failed, old)
            self.assertEqual((failed / 'frame-0001.png').read_bytes(), b'new frame')
            self.assertFalse((failed / 'video.mp4').exists())
            fail = False
            with redirect_stdout(StringIO()) as out:
                self.assertEqual(record.record([str(self.root), 'storage=separate', 'frames=1', 'audio=0']), 0)
            self.assertEqual(Path(json.loads(out.getvalue())['dir']), old)
            self.assertEqual((old / 'video.mp4').read_bytes(), b'new video')
            self.assertEqual((old / 'frame-0001.png').read_bytes(), b'new frame')
            self.assertEqual((old / 'notes.bin').read_bytes(), b'previous')
            self.assertEqual({p.name for p in old.iterdir()}, {'video.mp4', 'frame-0001.png', 'notes.bin', 'capture.json'})

    def test_publish_error_rolls_back_managed_files(self):
        old = self.root / 'record'
        stage = self.root / 'capture-test/media'
        old.mkdir()
        stage.mkdir(parents=True)
        for name in ('frame-0001.png', 'video.mp4'):
            (old / name).write_bytes(b'old')
            (stage / name).write_bytes(b'new')
        replace = Path.replace

        def locked(path, target):
            if path == stage / 'video.mp4':
                raise PermissionError('video locked')
            return replace(path, target)

        with patch.object(Path, 'replace', locked), self.assertRaises(PermissionError):
            record.publish_capture(stage, old)
        for name in ('frame-0001.png', 'video.mp4'):
            self.assertEqual((old / name).read_bytes(), b'old')

    def test_publication_process_death_and_interrupted_rollback_preserve_both_generations(self):
        script = """
import os, sys
from pathlib import Path
from nova_tools import cmd_record as record
base = Path(sys.argv[1])
target, stage = base / 'record', base / 'capture-test/media'
replace = Path.replace
def interrupt(src, dst):
    result = replace(src, dst)
    if src == base / sys.argv[2]:
        os._exit(73)  # no except, finally or cleanup
    return result
Path.replace = interrupt
with record.capture_writer(base):
    if sys.argv[3] == 'publish':
        record.publish_capture(stage, target)
"""
        base = self.root / '.nova'
        target, stage = base / 'record', base / 'capture-test/media'
        target.mkdir(parents=True)
        stage.mkdir(parents=True)
        (target / 'notes.bin').write_bytes(b'user')
        old = {'frame-0001.png': b'old', 'video.mp4': b'original', 'mix.wav': b'old mix'}
        new = {'frame-0001.png': b'new', 'video.mp4': b'replacement', 'capture-input.json': b'{}', 'capture.json': b'{}'}
        for folder, files in ((target, old), (stage, new)):
            for name, data in files.items():
                (folder / name).write_bytes(data)

        def interrupt(path, mode):
            child = subprocess.run([sys.executable, '-c', script, str(base), path, mode],
                                   cwd=Path(__file__).resolve().parents[1], timeout=15)
            self.assertEqual(child.returncode, 73)

        def recover():
            with redirect_stdout(StringIO()) as out, patch.object(record, 'run_engine') as engine:
                self.assertEqual(record.record([str(self.root), 'recover']), 0)
                engine.assert_not_called()
            return json.loads(out.getvalue())['recovered']

        interrupt('capture-test/media/video.mp4', 'publish')
        self.assertEqual((target / 'video.mp4').read_bytes(), new['video.mp4'])
        self.assertFalse((target / 'capture.json').exists())
        interrupt('record/video.mp4', 'recover')
        self.assertFalse((target / 'video.mp4').exists())
        self.assertEqual(recover(), [dict(restored=str(target), interrupted_media=str(stage))])
        self.assertEqual(recover(), [])
        self.assertEqual({p.name: p.read_bytes() for p in target.iterdir()}, {**old, 'notes.bin': b'user'})
        self.assertEqual({p.name: p.read_bytes() for p in stage.iterdir()}, new)

    def test_automatic_recovery_precedes_replay_and_refuses_changed_files(self):
        base = self.root / '.nova'
        target, temp = base / 'probe', base / 'capture-test'
        stage, backup = temp / 'media', temp / 'previous'
        for path in (target, stage, backup):
            path.mkdir(parents=True)
        (backup / 'frame-0001.png').write_bytes(b'old')
        (target / 'capture-input.json').write_bytes(b'{"seed":73}')
        journal = temp / 'publish.json'
        journal.write_text(json.dumps(dict(target='probe', old=record.capture_files(backup), new=record.capture_files(target))))
        (backup / 'frame-0001.png').rename(backup / 'keep')
        (backup / 'frame-0001.png').write_bytes(b'wrong')
        args = [str(self.root), 'storage=separate', 'frames=1', 'audio=0', 'input=.nova/capture-test/media/capture-input.json']
        with patch.object(record, 'exe_path', return_value=self.root), patch.object(record, 'run_engine') as engine, \
                redirect_stdout(StringIO()):
            self.assertNotEqual(record.record(args), 0)
            engine.assert_not_called()
            self.assertTrue(journal.exists())
            self.assertTrue((target / 'capture-input.json').exists())
            (backup / 'keep').replace(backup / 'frame-0001.png')
            engine.return_value = 1, {}, 'stop after launch'
            self.assertNotEqual(record.record(args), 0)
            engine.assert_called_once()
        self.assertEqual((target / 'frame-0001.png').read_bytes(), b'old')
        self.assertEqual((stage / 'capture-input.json').read_bytes(), b'{"seed":73}')
        self.assertFalse(journal.exists())

    def test_media_timeout_only_extends_on_advancing_work_and_drains_both_pipes(self):
        program = """
import sys,time
print('a' * 200000, flush=True)
for i in range(10):
    print('frame=1', file=sys.stderr)
    print('pcm_frames=' + str(800 * i), file=sys.stderr, flush=True)
    time.sleep(.14)
"""
        with patch.object(record.media_process, 'IDLE_SECONDS', 1):
            proc, counters = record.media_process.run_media([sys.executable, '-c', program], self.root, 'MP4 decode')
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(len(proc.stdout.strip()), 200000)
            self.assertEqual(counters, dict(frame=1, pcm_frames=7200))
            # Repeated and regressing counters, unrelated log output and heartbeats must not keep a stuck job alive.
            stalled = """
import sys,time
for i in range(30):
    print('progress=continue', file=sys.stderr)
    print('frame=' + str(5 - i%2), file=sys.stderr)
    print('out_time_us=9000', file=sys.stderr)
    print('fps=' + str(i), file=sys.stderr, flush=True)
    time.sleep(.1)
"""
            with self.assertRaisesRegex(OSError, r'MP4 encode stalled.*frame=5, out_time_us=9000'):
                record.media_process.run_media([sys.executable, '-c', stalled], self.root, 'MP4 encode', ffmpeg=True)

    def test_closed_mix_restarts_without_replay_and_preserves_failed_checks(self):
        exe = self.root / 'nova_mp4.exe'
        exe.touch()
        checks = self.root / 'checks.json'
        checks.write_text('[{"start":1,"end":2,"minRms":0.1}]')
        old = self.root / '.nova/record/video.mp4'
        old.parent.mkdir(parents=True)
        old.write_bytes(b'previous')

        def capture(project, args, **kwargs):
            stage = capture_dir(project, args)
            for i in (1, 2):
                publish_frame(stage, i, 40)
            (stage / 'mix.f32').write_bytes(bytes(audio.BLOCK.size * 2))
            return 0, dict(sim_frames=2, audio_usage=dict(initializations=1, offline_sample_frames=1600)), ''

        def encode(stage, fps, wav, *, live=None, mux_only=False):
            self.assertEqual(record.pcm_signal(wav, 2), 'silent')
            target = stage / 'video.mp4'
            target.write_bytes(b'encoded')
            return str(target), '', dict(frames=2, video_pts_100ns=[0, 166667], audio_peak=0, audio_pcm_frames=1600)

        def invoke(args, code):
            with redirect_stdout(StringIO()) as out:
                self.assertEqual(record.record([str(self.root), *args]), code, out.getvalue())
            return json.loads(out.getvalue())

        with (patch.object(record, 'exe_path', return_value=exe), patch.object(record, 'run_engine', side_effect=capture) as engine,
              patch.object(record, 'encode_mp4', side_effect=encode) as encoder):
            with patch.object(audio, 'measure', side_effect=KeyboardInterrupt):
                info = invoke(['frames=2', 'audio-checks=checks.json', 'pipeline=serial'], 130)
                checks.unlink()
                plan = Path(info['manifest'])
                checkpoint = json.loads(plan.read_bytes())
                self.assertEqual(checkpoint['audio_mode'], 'auto')
                self.assertTrue(checkpoint['audio_required'])
                self.assertEqual(checkpoint['audio_usage']['offline_sample_frames'], 1600)
                retry = info['retry_args'][2:]
                self.assertEqual(info['scope'], 'mix-and-encode')
                self.assertEqual(invoke(['recover'], 0)['pending_encodes'][0]['resume_from'], 'mix')
                self.assertEqual(invoke(retry, 130)['scope'], 'mix-and-encode')
            raw = plan.parent / 'mix.f32'
            original = raw.read_bytes()
            replace_same_metadata(raw, b'X' + original[1:])
            self.assertIn('changed raw mix', invoke(['recover'], 0)['blocked'][0]['message'])
            invoke(retry, record.EXIT_USAGE)
            replace_same_metadata(raw, original)
            saved = raw.rename(raw.with_suffix('.saved'))
            raw.write_bytes(bytes(audio.BLOCK.size * 2))
            self.assertIn('changed raw mix', invoke(['recover'], 0)['blocked'][0]['message'])
            invoke(retry, record.EXIT_USAGE)
            saved.replace(raw)
            with patch.object(audio, 'measure', side_effect=OSError(28, 'disk full')):
                self.assertEqual(invoke(retry, 1)['retry_args'], info['retry_args'])
            conflict = plan.parent / 'media/mix.json'
            conflict.write_bytes(b'unrelated evidence')
            self.assertIn('mix.json', invoke(retry, record.EXIT_USAGE)['message'])
            self.assertEqual(conflict.read_bytes(), b'unrelated evidence')
            self.assertFalse((conflict.parent / 'mix.wav').exists())
            conflict.unlink()
            encoder.assert_not_called()
            result = invoke(retry, 2)
            self.assertEqual(result['audio_mode'], 'auto')
            self.assertTrue(result['audio_required'])
            self.assertEqual(result['mix_signal'], 'silent')
            self.assertEqual(result['audio_usage'], checkpoint['audio_usage'])
            self.assertEqual(result['result'], 'audio-check-failed')
            self.assertEqual(result['audio']['first_failure']['frame'], 1)
            self.assertEqual(json.loads(plan.read_bytes())['retry']['result'], result['result'])
            self.assertEqual(old.read_bytes(), b'previous')
            self.assertEqual(invoke(['recover'], 0)['pending_encodes'], [])
            engine.assert_called_once()

    def test_successful_reencoding_does_not_erase_failed_replay(self):
        def capture(project, args, **kwargs):
            publish_frame(capture_dir(project, args), 1, 80)
            return 2, dict(result='replay-failed', sim_frames=1, replay=dict(complete=True)), ''

        def encode(stage, *args, mux_only=False):
            target = stage / 'video.mp4'
            target.write_bytes(b'encoded')
            return str(target), '', None

        with (patch.object(record, 'exe_path', return_value=self.root), patch.object(record, 'run_engine', side_effect=capture) as engine):
            with patch.object(record, 'encode_capture', return_value=('', 'failed', None)), redirect_stdout(StringIO()) as out:
                self.assertEqual(record.record([str(self.root), 'storage=separate', 'frames=1', 'audio=0']), 1)
            retry = json.loads(out.getvalue())['retry_args']
            with patch.object(record, 'encode_capture', side_effect=encode), redirect_stdout(StringIO()) as out:
                self.assertEqual(record.record(retry[1:]), 2)
            self.assertEqual(json.loads(out.getvalue())['result'], 'replay-failed')
            engine.assert_called_once()

    def test_interrupted_encode_skips_live_owner_and_reuses_closed_inputs_only(self):
        def source(project, args, *, capture_log, timeout):
            (capture_dir(project, args) / 'frame-0001.png').write_bytes(b'complete')
            return 0, dict(sim_frames=1), ''

        def interrupt(stage, *args, live=None, mux_only=False):
            (stage / 'video.mp4').write_bytes(b'partial')
            self.assertEqual(record.recovery_options(self.root)['pending_encodes'], [])
            with redirect_stdout(StringIO()):
                self.assertNotEqual(record.record([str(self.root), 'retry=' + stage.parent.name]), 0)
            raise KeyboardInterrupt

        def retry(stage, *args, mux_only=False):
            self.assertEqual((stage / 'frame-0001.png').read_bytes(), b'complete')
            self.assertFalse((stage / 'video.mp4').exists())
            (stage / 'video.mp4').write_bytes(b'verified')
            return str(stage / 'video.mp4'), '', None

        with patch.object(record, 'run_engine', side_effect=source) as engine, patch.object(record, 'exe_path', return_value=self.root):
            with patch.object(record, 'encode_capture', side_effect=interrupt), redirect_stdout(StringIO()) as out:
                self.assertEqual(record.record([str(self.root), 'storage=separate', 'frames=1', 'audio=0']), 130)
            info = json.loads(out.getvalue())
            self.assertEqual(info['scope'], 'encode-only')
            self.assertEqual(record.recovery_options(self.root)['pending_encodes'][0]['retry_args'], info['retry_args'])
            with patch.object(record, 'encode_capture', side_effect=retry), redirect_stdout(StringIO()) as out:
                self.assertEqual(record.record(info['retry_args'][1:]), 0)
            self.assertEqual(Path(json.loads(out.getvalue())['video']).read_bytes(), b'verified')
            self.assertEqual(record.recovery_options(self.root)['pending_encodes'], [])
            engine.assert_called_once()

    @unittest.skipUnless(record.exe_path().with_name('nova_mp4.exe').is_file(), 'build nova_mp4 first')
    def test_process_death_during_decode_recovers_mux_without_replaying_or_publishing_over_success(self):
        self._recover_decode('overlap')

    @unittest.skipUnless(record.exe_path().with_name('nova_mp4.exe').is_file(), 'build nova_mp4 first')
    def test_process_death_during_serial_decode_reencodes_saved_frames(self):
        self._recover_decode('serial')

    def _recover_decode(self, pipeline):
        old = self.root / '.nova/record/video.mp4'
        old.parent.mkdir(parents=True)
        old.write_bytes(b'previous')
        script = """
from nova_tools import cmd_record as record
from nova_tools.test_record_audio import publish_frame
import os, sys

def capture(project, args, **kwargs):
    shots = project / next(a.partition('=')[2] for a in args if a.startswith('shots-dir='))
    shots.mkdir(exist_ok=True)
    for i in range(1, 61):
        publish_frame(shots, i, i * 3)
    (shots / 'mix.f32').write_bytes(bytes(record.record_audio.BLOCK.size * 60))
    return 0, dict(sim_frames=60, audio_usage=dict(initializations=1, offline_sample_frames=48000)), ''

original = record.media_process.run_media
def interrupt(cmd, *args, **kwargs):
    if '--verify' in cmd:
        os._exit(73)
    return original(cmd, *args, **kwargs)
record.run_engine = capture
record.media_process.run_media = interrupt
record.record([sys.argv[1], 'frames=60', 'audio=1', 'pipeline=' + sys.argv[2]])
"""
        child = subprocess.run([sys.executable, '-c', script, str(self.root), pipeline], cwd=Path(__file__).resolve().parents[1],
                               capture_output=True, timeout=30)
        self.assertEqual(child.returncode, 73, child.stdout + child.stderr)
        with patch.object(record, 'run_engine') as engine:
            with redirect_stdout(StringIO()) as out:
                self.assertEqual(record.record([str(self.root), 'recover']), 0)
            pending = json.loads(out.getvalue())['pending_encodes']
            self.assertEqual(len(pending), 1)
            self.assertEqual(pending[0]['resume_from'], 'mux' if pipeline == 'overlap' else 'encode')
            attempt = Path(pending[0]['manifest']).parent
            (attempt / 'media/video.mp4').write_bytes(b'ignore this unverified output')
            with redirect_stdout(StringIO()) as out:
                self.assertEqual(record.record(pending[0]['retry_args'][1:]), 0, out.getvalue())
            info = json.loads(out.getvalue())
            self.assertEqual(info['decoded']['frames'], 60)
            self.assertEqual(info['decoded']['pipeline'], 'mux-only' if pipeline == 'overlap' else 'serial')
            self.assertFalse((attempt / 'media' / record.MUX_SOURCE).exists())
            self.assertTrue(info['decoded']['has_audio'])
            self.assertEqual(info['decoded']['decoded_signal'], 'silent')
            self.assertEqual(Path(info['video']), attempt / 'video.mp4')
            self.assertEqual(old.read_bytes(), b'previous')
            engine.assert_not_called()

    def test_retry_death_after_video_rename_only_confirms_unchanged_video_once(self):
        script = """
from nova_tools import cmd_record as record
from pathlib import Path
import os, sys

def encode(stage, *args, mux_only=False):
    output = stage / 'video.mp4'
    output.write_bytes(b'complete')
    return str(output), '', dict(frames=1)
record.encode_capture = encode
record.confirm_retry = lambda *args: os._exit(73)
record.retry_encoding(Path(sys.argv[1]), sys.argv[2])
"""
        for name in ('capture-unchanged', 'capture-changed'):
            folder = self.root / '.nova' / name
            (folder / 'media').mkdir(parents=True)
            (folder / 'media/frame-0001.png').write_bytes(b'frame')
            plan = folder / 'attempt.json'
            record.save_plan(plan, dict(scope='encode-only', result='unconfirmed', frames=1, fps=60, audio=False,
                                        replay=dict(complete=False)))
            child = subprocess.run([sys.executable, '-c', script, str(self.root), name],
                                   cwd=Path(__file__).resolve().parents[1], timeout=15)
            self.assertEqual(child.returncode, 73)
            self.assertIn('retry_pending', json.loads(plan.read_bytes()))
        replace_same_metadata(folder / 'video.mp4', b'modified')
        with patch.object(record, 'run_engine') as launch, patch.object(record, 'encode_capture') as encode:
            result = record.recovery_options(self.root)
            self.assertEqual(result['pending_encodes'], [])
            self.assertEqual(len(result['confirmed_retries']), 1)
            self.assertEqual([item['dir'] for item in result['blocked']], [str(folder)])
            self.assertIn('changed retry video', result['blocked'][0]['message'])
            receipt = result['confirmed_retries'][0]
            self.assertEqual(receipt['result'], 'replay-incomplete')
            self.assertEqual(Path(receipt['video']).read_bytes(), b'complete')
            self.assertEqual(json.loads(Path(receipt['manifest']).read_bytes())['retry']['decoded'], dict(frames=1))
            self.assertEqual(record.recovery_options(self.root)['confirmed_retries'], [])
            self.assertNotIn('retry', json.loads(plan.read_bytes()))
            self.assertEqual((folder / 'video.mp4').read_bytes(), b'modified')
            launch.assert_not_called()
            encode.assert_not_called()

    def test_retry_uses_saved_frames_without_launch_or_overwriting_success(self):
        (self.root / 'src').mkdir()
        (self.root / 'src/main.ts').touch()
        old = self.root / '.nova/record/video.mp4'
        old.parent.mkdir(parents=True)
        old.write_bytes(b'previous success')

        def source(project, args, *, capture_log, timeout):
            self.assertIn('mix=1', args)
            self.assertFalse(any(a.startswith('entry=') for a in args))
            shots = capture_dir(project, args)
            (shots / 'mix.f32').write_bytes(bytes(audio.BLOCK.size * 2))
            for index in (1, 2):
                (shots / f'frame-{index:04d}.png').write_bytes(bytes([index]))
            return 0, dict(sim_frames=2, audio_usage=dict(initializations=1, offline_sample_frames=1600), replay=dict(complete=True)), ''

        def retry(folder, fps, audio_path, *, live=None, mux_only=False):
            self.assertEqual(fps, 60)
            self.assertEqual((folder / 'frame-0002.png').read_bytes(), bytes([2]))
            self.assertEqual(audio_path.read_bytes(), (failed / 'mix.wav').read_bytes())
            video = folder / 'video.mp4'
            video.write_bytes(b'encoded')
            return str(video), '', dict(frames=2, video_pts_100ns=[0, 166667], has_audio=True, audio_peak=0.0, audio_pcm_frames=1600)

        def invoke(args):
            with redirect_stdout(StringIO()) as out:
                rc = record.record(args)
            return rc, json.loads(out.getvalue())

        exe = self.root / 'nova_mp4.exe'
        exe.touch()
        with patch.object(record, 'exe_path', return_value=exe), patch.object(record, 'run_engine', side_effect=source) as engine:
            with patch.object(record, 'encode_mp4', return_value=('', 'mux failed', None)):
                rc, result = invoke([str(self.root), 'storage=separate', 'frames=2', 'audio=1'])
            self.assertNotEqual(rc, 0)
            failed = Path(result['dir'])
            args = result['retry_args'][1:]
            self.assertEqual(invoke([str(self.root), 'recover'])[1]['pending_encodes'][0]['retry_args'], result['retry_args'])
            self.assertEqual(args, [str(self.root), 'retry=' + failed.name])
            with patch.object(record, 'encode_mp4', side_effect=retry) as encoder:
                for bad in ('../record', 'record', failed.name + '/..', ''):
                    self.assertNotEqual(invoke([str(self.root), 'retry=' + bad])[0], 0)
                self.assertNotEqual(invoke([*args, 'audio=0'])[0], 0)
                wav = failed / 'mix.wav'
                unrelated = failed / 'capture.tmp'
                unrelated.write_bytes(b'private')
                data = wav.read_bytes()
                wav.unlink()
                self.assertEqual(invoke([str(self.root), 'recover'])[1]['pending_encodes'], [])
                self.assertNotEqual(invoke(args)[0], 0)
                wav.write_bytes(data)
                frame = failed / 'frame-0001.png'
                frame.unlink()
                self.assertEqual(invoke([str(self.root), 'recover'])[1]['pending_encodes'], [])
                self.assertNotEqual(invoke(args)[0], 0)
                frame.write_bytes(bytes([1]))
                encoder.assert_not_called()
                rc, result = invoke(args)
                self.assertEqual(rc, 0, result)
                self.assertEqual(result['scope'], 'encode-only')
                report = json.loads(Path(result['manifest']).read_bytes())
                self.assertEqual(report['retry']['scope'], 'encode-only')
                self.assertEqual(report['result'], 'encode-error')
                self.assertEqual(unrelated.read_bytes(), b'private')
                self.assertEqual(result['audio_mode'], '1')
                self.assertEqual(result['mix_signal'], 'silent')
                self.assertEqual(Path(result['video']), failed / 'video.mp4')
                self.assertEqual(Path(result['video']).read_bytes(), b'encoded')
                self.assertNotEqual(invoke(args)[0], 0)
                self.assertEqual(encoder.call_count, 1)
            self.assertEqual(engine.call_count, 1)
            self.assertEqual(old.read_bytes(), b'previous success')

    def test_lost_encoded_signal_protects_previous_video_and_retry_checks_saved_pcm(self):
        exe = self.root / 'nova_mp4.exe'
        exe.touch()
        (self.root / 'src').mkdir()
        (self.root / 'src/main.ts').touch()
        old = self.root / '.nova/record/video.mp4'
        old.parent.mkdir(parents=True)
        old.write_bytes(b'prior')

        def source(project, args, *, capture_log, timeout):
            self.assertIn('mix=1', args)
            self.assertFalse(any(a.startswith('entry=') for a in args))
            # Signal in only the last stereo sample, after a full silent second.
            shots = capture_dir(project, args)
            (shots / 'mix.f32').write_bytes(bytes(audio.BLOCK.size * 60) + audio.BLOCK.pack(*([0.0] * 1599 + [-0.5])))
            for i in range(1, 62):
                (shots / f'frame-{i:04d}.png').write_bytes(b'image')
            return 0, dict(sim_frames=61, audio_usage=dict(initializations=1, offline_sample_frames=48800), replay=dict(complete=True)), ''

        def encode(folder, fps, audio_path, *, live=None, mux_only=False):
            target = folder / 'video.mp4'
            target.write_bytes(b'encoded')
            return str(target), '', dict(frames=61, has_audio=True, audio_peak=peak, audio_pcm_frames=48800,
                                          video_pts_100ns=[round(i * 1e7 / 60) for i in range(61)])

        def invoke(args):
            with redirect_stdout(StringIO()) as out:
                rc = record.record(args)
            return rc, json.loads(out.getvalue())

        with (patch.object(record, 'exe_path', return_value=exe),
              patch.object(record, 'run_engine', side_effect=source) as engine,
              patch.object(record, 'encode_mp4', side_effect=encode)):
            peak = 0.0
            rc, result = invoke([str(self.root), 'storage=separate', 'frames=61', 'audio=1'])
            self.assertNotEqual(rc, 0)
            self.assertEqual(result['result'], 'encode-error')
            self.assertIn('silent', result['message'])
            self.assertEqual(result['mix_signal'], 'nonzero')
            self.assertEqual(result['encoding_evidence']['pcm_signal'], 'nonzero')
            self.assertEqual(result['encoding_evidence']['decoded_signal'], 'silent')
            folder = Path(result['dir'])
            self.assertTrue((folder / 'frame-0061.png').exists())
            self.assertTrue((folder / 'mix.wav').exists())
            args = result['retry_args'][1:]
            wav = folder / 'mix.wav'
            original = wav.read_bytes()
            for sample in (b'\0\0', b'\0\x40'):
                replace_same_metadata(wav, original[:-2] + sample)
                self.assertIn('mix.wav', record.recovery_options(self.root)['blocked'][0]['message'])
                self.assertIn('mix.wav', invoke(args)[1]['message'])
                self.assertFalse((folder / 'video.mp4').exists())
                self.assertEqual(old.read_bytes(), b'prior')
            replace_same_metadata(wav, original)
            for peak in (0.0, None, -1, True, float('nan'), float('inf')):
                rc, result = invoke(args)
                self.assertEqual(result['result'], 'encode-error')
                self.assertNotEqual(rc, 0)
                self.assertFalse((folder / 'video.mp4').exists())
            peak = 0.4
            rc, result = invoke(args)
            self.assertEqual(rc, 0, result)
            self.assertEqual(result['decoded']['decoded_signal'], 'nonzero')
            self.assertEqual(old.read_bytes(), b'prior')
            engine.assert_called_once()

    def test_local_loss_uses_video_pts_and_checks_channels_separately(self):
        path = self.root / 'mix.wav'
        with wave.open(str(path), 'wb') as sink:
            sink.setparams((2, 2, 48000, 0, 'NONE', 'not compressed'))
            sink.writeframesraw(audio.PCM.pack(*([255, -256] * 800)))
            sink.writeframesraw(audio.PCM.pack(*([256, 0] * 800)))
        for offset in (-500001, -500000, 500000, 500001):
            data = dict(frames=2, video_pts_100ns=[0, 2000000],
                        pcm_windows=[[83333, 0, 256], [2083333 + offset, 256, 0]])
            error = record.check_audio_windows(path, data)
            self.assertEqual(bool(error), abs(offset) > 500000)
            self.assertEqual(data['audio_windows']['checked_channel_frames'], 2)
            if error:
                self.assertEqual(data['audio_windows']['first_missing'], dict(frame=2, channel='left'))
        for broken in ({}, dict(frames=2, video_pts_100ns=[0, 0], pcm_windows=[[0, 1, 1]]),
                       dict(frames=2, video_pts_100ns=[0, 1], pcm_windows=[[0, True, 0]])):
            self.assertTrue(record.check_audio_windows(path, broken))

    @unittest.skipUnless((Path(__file__).resolve().parents[2] / 'build/native/dev/bin/nova_mp4.exe').is_file(),
                         'build nova_mp4 first')
    def test_timed_aac_omission_and_displacement_fail_even_with_matching_durations(self):
        mp4 = Path(__file__).resolve().parents[2] / 'build/native/dev/bin/nova_mp4.exe'
        events = (16, 91, 166)
        for i in range(1, 181):
            Image.new('RGB', (64, 64), 'white' if i in events else 'black').save(self.root / f'frame-{i:04d}.png')
        tone = b''.join(struct.pack('<hh', *([round(12000 * math.sin(2 * math.pi * 600 * n / 48000))] * 2))
                        for n in range(800))

        def track(name, markers):
            with wave.open(str(self.root / name), 'wb') as sink:
                sink.setparams((2, 2, 48000, 0, 'NONE', 'not compressed'))
                for frame in range(1, 181):
                    sink.writeframesraw(tone if frame in markers else bytes(3200))

        track('mix.wav', events)
        # Fault injection changes the mux input only. The verifier still compares with the original WAV.
        original = record.media_process.run_media

        def mux(args, *rest, **kwargs):
            if '--audio' in args:
                args = [x if x != 'mix.wav' else 'mux.wav' for x in args]
            return original(args, *rest, **kwargs)

        with (patch.object(record.shutil, 'which', return_value=None),
              patch.object(record, 'exe_path', return_value=mp4), patch.object(record.media_process, 'run_media', side_effect=mux)):
            for markers in (events, (16, 166), (16, 104, 166), (16, 91, 179)):
                track('mux.wav', markers)
                (self.root / 'video.mp4').unlink(missing_ok=True)
                video, why, media = record.encode_capture(self.root, 60, 180, True)
                self.assertIsNotNone(media, why)
                self.assertLess(abs(media['av_delta_s']), 0.05)
                self.assertGreater(media['audio_peak'], 0.1)
                self.assertNotIn('pcm_windows', media)
                self.assertNotIn('video_pts_100ns', media)
                report = media['audio_windows']
                self.assertEqual(report['checked_channel_frames'], 6)
                if markers == events:
                    self.assertTrue(video, why)
                    self.assertEqual(report['missing_channel_frames'], 0)
                else:
                    self.assertFalse(video, why)
                    self.assertEqual(report['missing_channel_frames'], 2)
                    self.assertEqual(report['first_missing']['frame'], 91 if 91 not in markers else 166)

            # Reuse the same source block, now with a low bed in both channels throughout.
            # Swapping channels must not pass merely because both have nonzero decoded PCM.
            samples = audio.PCM.unpack(tone)
            bed = audio.PCM.pack(*(v // 32 for v in samples))
            left = audio.PCM.pack(*(v if i % 2 == 0 else v // 32 for i, v in enumerate(samples)))
            right = audio.PCM.pack(*(v if i % 2 else v // 32 for i, v in enumerate(samples)))

            def stereo(name, middle):
                with wave.open(str(self.root / name), 'wb') as sink:
                    sink.setparams((2, 2, 48000, 0, 'NONE', 'not compressed'))
                    for frame in range(1, 181):
                        sink.writeframesraw({16: right, 91: middle, 166: left}.get(frame, bed))

            stereo('mix.wav', left)
            for middle in (left, bed, right):
                stereo('mux.wav', middle)
                (self.root / 'video.mp4').unlink(missing_ok=True)
                video, why, media = record.encode_capture(self.root, 60, 180, True)
                self.assertIsNotNone(media, why)
                report = media['audio_windows']
                self.assertEqual(report['checked_channel_frames'], 360)
                self.assertEqual(report['missing_channel_frames'], 0)
                self.assertEqual(bool(video), middle == left, why)
                if not video:
                    loss = report['first_attenuated']
                    self.assertEqual((loss['frame'], loss['channel']), (91, 'left'))
                    self.assertGreater(loss['decoded_peak'], 0)
                    self.assertEqual(loss['opposite_peak'] > 6000, middle == right)

            # Reorder the existing test block at equal peak level. Both channels stay active.
            alternate = samples[::4] * 2
            stereo_pair = audio.PCM.pack(*(v for pair in zip(samples[::2], alternate) for v in pair))
            swapped = audio.PCM.pack(*(v for pair in zip(alternate, samples[::2]) for v in pair))
            def continuous(name, middle):
                with wave.open(str(self.root / name), 'wb') as sink:
                    sink.setparams((2, 2, 48000, 0, 'NONE', 'not compressed'))
                    for frame in range(1, 181):
                        sink.writeframesraw(middle if 80 <= frame <= 101 else stereo_pair)

            continuous('mix.wav', stereo_pair)
            for middle in (stereo_pair, swapped, tone):
                continuous('mux.wav', middle)
                (self.root / 'video.mp4').unlink(missing_ok=True)
                video, why, media = record.encode_capture(self.root, 60, 180, True)
                self.assertIsNotNone(media, why)
                report = media['audio_windows']
                self.assertEqual(report['attenuated_channel_frames'], 0)
                self.assertEqual(report['missing_channel_frames'], 0)
                self.assertEqual(bool(video), middle == stereo_pair, (why, report))
                if not video:
                    self.assertIn('signal', why)
                    self.assertIn(report['first_signal_mismatch']['frame'], range(80, 102))

    @unittest.skipUnless((Path(__file__).resolve().parents[2] / 'build/native/dev/bin/nova_mp4.exe').is_file(),
                         'build nova_mp4 first')
    def test_native_frame_order_crosses_decimal_width_without_reordering_pixels(self):
        mp4 = Path(__file__).resolve().parents[2] / 'build/native/dev/bin/nova_mp4.exe'
        levels = [20, 85, 150, 220]
        for frame, value in zip([9998, 9999, 10000, 10001], levels):
            Image.new('RGB', (64, 64), (value,) * 3).save(self.root / f'frame-{frame:04d}.png')
        subprocess.run([str(mp4), '.', 'order.mp4', '--fps', '60'], cwd=self.root,
                       check=True, capture_output=True, timeout=60)
        result = subprocess.run([str(mp4), '--verify', 'order.mp4', '--markers'], cwd=self.root,
                                check=True, capture_output=True, timeout=60)
        decoded = json.loads(result.stdout)
        self.assertEqual(decoded['frames'], 4)
        actual = decoded['video_green8']
        self.assertEqual(len(actual), 4)
        self.assertTrue(all(abs(x - y) < 12 for x, y in zip(actual, levels)), actual)

    @unittest.skipUnless(record.exe_path().with_name('nova_mp4.exe').is_file(), 'build nova_mp4 first')
    def test_native_color_matrix_matches_samples_at_odd_and_hd_sizes(self):
        mp4 = record.exe_path().with_name('nova_mp4.exe')
        colors = [(224, 8, 5), (9, 202, 5), (18, 45, 232), (125, 145, 164)]
        for width, height in [(321, 181), (1280, 720)]:
            for i, color in enumerate(colors, 1):
                Image.new('RGB', (width, height), color).save(self.root / f'frame-{i:04d}.png')
            with patch.object(record.shutil, 'which', return_value=None):
                video, why, media = record.encode_capture(self.root, 60, len(colors), False)
            self.assertTrue(video, why)
            self.assertEqual(media['video_matrix'], 'bt709')
            self.assertEqual((media['width'], media['height']), (width + width % 2, height + height % 2))
            decoded = json.loads(subprocess.check_output([mp4, '--verify', video, '--markers'], timeout=60))
            self.assertEqual(len(decoded['video_green8']), len(colors))
            for actual, (_, green, _) in zip(decoded['video_green8'], colors):
                self.assertLessEqual(abs(actual - green), 6)
            Path(video).unlink()

    @unittest.skipUnless((Path(__file__).resolve().parents[2] / 'build/native/dev/bin/nova_mp4.exe').is_file(),
                         'build nova_mp4 first')
    def test_silent_capture_decodes_count_and_cadence_before_publication(self):
        for i in range(1, 7):
            Image.new('RGB', (64, 64), 'black').save(self.root / f'frame-{i:04d}.png')
        for fps in (24, 30, 60):
            for expected in (7, 6):
                (self.root / 'video.mp4').unlink(missing_ok=True)
                video, why, media = record.encode_capture(self.root, fps, expected, False)
                self.assertIsNotNone(media, why)
                self.assertNotIn('video_pts_100ns', media)
                if expected == 7:
                    self.assertFalse(video)
                    self.assertIn('frame count', why)
                else:
                    self.assertTrue(video, why)
                    self.assertTrue(media['video_timing_checked'])
                    self.assertFalse(media['has_audio'])
        for timestamps in ([0, 166667, 166667, 500000], [0, 166667, 420000, 500000], None):
            evidence = dict(frames=4, video_pts_100ns=timestamps)
            with patch.object(record, 'encode_mp4', return_value=('video.mp4', '', evidence)):
                video, why, _ = record.encode_capture(self.root, 60, 4, False)
            self.assertFalse(video)
            self.assertIn('time' if timestamps is None else 'frame 3', why)

    def test_chunk_boundary_and_first_missed_event(self):
        (self.root / 'mix.f32').write_bytes(bytes(audio.BLOCK.size * 60) + audio.BLOCK.pack(*([0.5, -0.5] * 800)))
        checks = [dict(start=60, end=61, maxPeak=0), dict(start=4, end=60, minRms=0.1),
                  dict(start=61, end=61, minRms=0.5, maxRms=0.5)]
        result = dict(frame=2, ok=False, actual='</script>untrusted')
        mix = audio.measure(self.root, self.root, 61, checks, [result])
        self.assertEqual((mix['failed'], mix['silent_frames'], mix['first_failure']['frame']), (2, 60, 4))
        timeline = json.loads(Path(mix['timeline']).read_text())
        self.assertEqual(timeline['levels'][-1], dict(frame=61, rms=0.5, peak=0.5, pcm_nonzero=True))
        self.assertEqual(timeline['wav_sha256'], mix['wav_sha256'])
        self.assertEqual(timeline['pcm_signal'], 'nonzero')
        html = Path(mix['review']).read_text(encoding='utf-8')
        self.assertNotIn('untrusted', html)
        self.assertIn('"game": true', html)
        self.assertIn('"sound": true', html)
        self.assertIn('回放复核', html)
        self.assertNotIn(chr(0xfffd), html)
        with wave.open(mix['wav']) as stream:
            self.assertEqual(stream.getparams()[:4], (2, 2, 48000, 61 * 800))
            stream.setpos(60 * 800)
            self.assertEqual(audio.PCM.unpack(stream.readframes(800))[:2], (16384, -16384))

    def test_pcm_signal_is_measured_after_quantization_and_detects_truncated_tail(self):
        (self.root / 'mix.f32').write_bytes(audio.BLOCK.pack(*([1e-9] * 1600)))
        mix = audio.measure(self.root, self.root, 1, [])
        self.assertGreater(mix['peak'], 0)
        self.assertTrue(mix['quantized_to_silence'])
        self.assertEqual(mix['pcm_signal'], 'silent')
        with patch.object(record, 'encode_mp4', return_value=('v.mp4', '', dict(
                frames=1, video_pts_100ns=[0], audio_peak=0.5, audio_pcm_frames=800))):
            video, why, measured = record.encode_capture(self.root, 60, 1, True)
        self.assertFalse(video)
        self.assertIn('digital silence', why)
        self.assertEqual(measured['decoded_signal'], 'nonzero')
        path = Path(mix['wav'])
        self.assertEqual(record.pcm_signal(path, 1), 'silent')
        path.write_bytes(path.read_bytes()[:-1])
        with self.assertRaisesRegex(ValueError, 'truncated'):
            record.pcm_signal(path, 1)

    def test_pcm_count_rejects_gaps_even_for_silent_audio_with_matching_timestamps(self):
        (self.root / 'mix.f32').write_bytes(bytes(audio.BLOCK.size * 60))
        audio.measure(self.root, self.root, 60, [])
        for delta in (-2401, 2401, -2400, 192, 128):
            media = dict(frames=60, video_pts_100ns=[round(i * 1e7 / 60) for i in range(60)],
                         has_audio=True, audio_peak=0, audio_pcm_frames=48000 + delta, av_delta_s=0, av_start_delta_s=0)
            with patch.object(record, 'encode_mp4', return_value=('video.mp4', '', media)):
                video, why, measured = record.encode_capture(self.root, 60, 60, True)
            self.assertEqual(bool(video), abs(delta) <= 2400, why)
            evidence = record.encoding_evidence(measured)
            self.assertEqual(evidence['audio_pcm_delta_frames'], delta)
            self.assertEqual(evidence['audio_source_frames'], 48000)
            self.assertEqual('audio_tail_note' in evidence, delta == 128)

    def test_float_and_pcm_activity_are_independent_of_play_count(self):
        def block(x):
            return audio.BLOCK.pack(*([x] * audio.SAMPLES))

        (self.root / 'mix.f32').write_bytes(block(0) + block(1e-9) + block(-0.25) + block(1e-9))
        mix = audio.measure(self.root, self.root, 4, [])
        self.assertEqual(mix['float_activity'], dict(first=2, last=4, frames=3))
        self.assertEqual(mix['pcm_activity'], dict(first=3, last=3, frames=1))
        self.assertFalse(mix['quantized_to_silence'])
        timeline = json.loads(Path(mix['timeline']).read_bytes())
        self.assertEqual([row['pcm_nonzero'] for row in timeline['levels']], [False, False, True, False])

    def test_late_mixer_cannot_claim_an_active_prefix_was_unmixed(self):
        (self.root / 'mix.f32').write_bytes(audio.BLOCK.pack(*([0.25] * audio.SAMPLES)) + bytes(audio.BLOCK.size))
        usage = dict(initializations=1, offline_sample_frames=800, capture_fill_frames=800)
        with self.assertRaisesRegex(OSError, 'before the first native'):
            audio.measure(self.root, self.root, 2, [], capture=dict(audio_usage=usage))

    def test_bad_sample_data(self):
        for data in (b'bad', audio.BLOCK.pack(*([float('nan')] * 1600))):
            (self.root / 'mix.f32').write_bytes(data)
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
        def run(project, args, *, capture_log, timeout):
            shots = capture_dir(project, args)
            (shots / 'frame-0001.png').write_bytes(b'frame')
            return rc, dict(result=result, sim_frames=1, replay=dict(complete=complete)), ''
        for rc, result, complete, expected in ((2, 'replay-failed', True, 'replay-failed'),
                                               (2, 'replay-incomplete', False, 'replay-incomplete'),
                                               (0, 'ok', False, 'replay-incomplete')):
            with patch.object(record, 'exe_path', return_value=self.root), patch.object(record, 'run_engine', run), \
                    patch.object(record, 'encode_mp4', return_value=('video.mp4', '', None)), redirect_stdout(StringIO()) as out:
                self.assertEqual(record.record([str(self.root), 'storage=separate', 'frames=1', 'audio=0']), 2)
            self.assertEqual(json.loads(out.getvalue())['result'], expected)
            self.assertEqual((self.root / '.nova/record/frame-0001.png').read_bytes(), b'frame')

    def test_probe_keeps_full_timeline_and_flags_failure_between_images(self):
        video = self.root / '.nova/record/video.mp4'
        video.parent.mkdir(parents=True)
        video.write_bytes(b'previous full recording')
        (self.root / 'src').mkdir()
        (self.root / 'src/main.ts').touch()
        (self.root / 'limits.json').write_text('[{"start":3,"end":4,"minRms":0.5}]')

        def run(project, args, *, capture_log, timeout):
            self.assertIn('frames=6', args)
            self.assertIn('shots=2:5:2:frame', args)
            self.assertIn('mix=1', args)
            self.assertFalse(any(a.startswith('entry=') for a in args))
            shots = capture_dir(project, args)
            (shots / 'mix.f32').write_bytes(bytes(audio.BLOCK.size * 6))
            (shots / 'frame-0002.png').write_bytes(b'F2')
            (shots / 'frame-0004.png').write_bytes(b'F4')
            return 0, dict(sim_frames=6, audio_usage=dict(initializations=1, offline_sample_frames=4800), replay=dict(complete=True)), ''
        with patch.object(record, 'exe_path', return_value=self.root), patch.object(record, 'run_engine', run), \
                patch.object(record, 'encode_mp4') as encode, redirect_stdout(StringIO()) as out:
            self.assertEqual(record.record([str(self.root), 'frames=6', 'probe=2:5:2', 'audio-checks=limits.json']), 2)
        encode.assert_not_called()
        result = json.loads(out.getvalue())
        self.assertEqual(result['first_failure'], dict(frame=3, captured=False, retry='probe=1:6:1'))
        self.assertEqual(result['audio']['samples_per_channel'], 4800)
        self.assertEqual(result['probe']['last'], 4)
        for key in ('capture_s', 'prepare_frames_s', 'mix_review_s'):
            self.assertGreaterEqual(result['media'][key], 0)
        self.assertEqual(result['media'], dict(capture='sampled-frames', video_fps=None, video_has_audio=None,
                                               prepare_frames_s=result['media']['prepare_frames_s'], mix_review_s=result['media']['mix_review_s'],
                                               capture_s=result['media']['capture_s'], sdr_png_bytes=4, audio='separate-offline-mix'))
        target = Path(result['dir'])
        self.assertEqual(target, self.root / '.nova/probe')
        self.assertEqual(video.read_bytes(), b'previous full recording')
        self.assertEqual(result['full_recording_args'], ['record', str(self.root), 'frames=6', 'audio-checks=limits.json'])
        self.assertEqual((target / 'frame-0004.png').read_bytes(), b'F4')
        self.assertFalse((target / 'frame-0003.png').exists())
        self.assertIn('"held": 2, "sound": true', (target / 'review.html').read_text(encoding='utf-8'))

    def test_capture_interruption_keeps_partial_evidence_and_reruns_frozen_inputs_from_start(self):
        old = self.root / '.nova/record/video.mp4'
        old.parent.mkdir(parents=True)
        old.write_bytes(b'previous')
        (self.root / 'src').mkdir()
        (self.root / 'src/main.ts').touch()
        events, checks = self.root / 'events.json', self.root / 'limits.json'
        events.write_text('{"seed":73}')
        checks.write_text('[{"start":1,"end":3,"maxPeak":0}]')

        def run(project, args, *, capture_log, timeout):
            shots = capture_dir(project, args)
            pending = json.loads((shots.parent / 'attempt.json').read_bytes())
            self.assertEqual(pending['result'], 'unconfirmed')
            self.assertEqual(pending['audio_mode'], 'auto')
            self.assertTrue(pending['audio_required'])
            self.assertIsNone(pending['audio_usage'])
            self.assertEqual(pending['images'], dict(first=1, step=2, expected=2))
            replay = project / next(a[6:] for a in args if a.startswith('input='))
            self.assertEqual(json.loads(replay.read_bytes()), dict(seed=73))
            (shots / 'frame-0001.png').write_bytes(b'first')
            (shots / 'frame-0001.pq.png').touch()
            if events.exists():
                raise KeyboardInterrupt
            (shots / 'frame-0003.png').write_bytes(b'last')
            (shots / 'mix.f32').write_bytes(bytes(audio.BLOCK.size * 3))
            return 0, dict(sim_frames=3, audio_usage=dict(initializations=1, offline_sample_frames=2400)), ''

        def invoke(args, code):
            with patch.object(record, 'exe_path', return_value=self.root), patch.object(record, 'run_engine', run), \
                    redirect_stdout(StringIO()) as out:
                self.assertEqual(record.record(args), code)
            return json.loads(out.getvalue())

        failed = invoke([str(self.root), 'frames=3', 'probe=1:3:2', 'audio-checks=limits.json', 'input=events.json'], 130)
        plan = Path(failed['manifest'])
        self.assertEqual(failed['image_files'], 1)
        self.assertIsNone(failed['audio_usage'])
        self.assertNotIn('mix_signal', failed)
        self.assertEqual(json.loads(plan.read_bytes())['result'], 'interrupted')
        self.assertFalse((self.root / '.nova/probe').exists())
        checks.unlink()
        events.unlink()
        recover = [str(self.root), 'recover']
        with record.attempt_lock(plan.parent) as acquired:
            self.assertTrue(acquired)
            self.assertEqual(invoke(recover, 0)['pending_captures'], [])
        data = json.loads(plan.read_bytes())
        record.save_plan(plan, dict(data, rerun_args=[*data['rerun_args'], 'retry=record-failed-x']))
        self.assertEqual(invoke(recover, 0)['pending_captures'], [])
        record.save_plan(plan, data)
        stopped = invoke(recover, 0)
        self.assertEqual(stopped['pending_encodes'], [])
        self.assertEqual(stopped['pending_captures'], [dict(manifest=str(plan), result='interrupted',
                         rerun_args=failed['rerun_args'], image_files=1, expected_images=2)])
        # A successful capture with a different intent must not hide the failed attempt.
        unrelated = [*failed['rerun_args'][1:], 'seed=73']
        invoke(unrelated, 0)
        self.assertEqual(invoke(recover, 0)['pending_captures'], stopped['pending_captures'])
        completed = invoke(stopped['pending_captures'][0]['rerun_args'][1:], 0)
        self.assertEqual(completed['audio']['checks'], 1)
        self.assertEqual((Path(completed['dir']) / 'frame-0003.png').read_bytes(), b'last')
        self.assertEqual(list(old.parent.parent.glob('capture-*/attempt.json')), [plan])
        recovered = invoke(recover, 0)
        self.assertEqual(recovered['pending_captures'], [])
        self.assertEqual(recovered['blocked'], [])
        self.assertEqual(json.loads(plan.read_bytes())['result'], 'superseded')
        self.assertEqual(old.read_bytes(), b'previous')

    def test_probe_rejects_short_run_or_missing_frame_even_if_count_matches(self):
        def run(project, args, *, capture_log, timeout):
            shots = capture_dir(project, args)
            (shots / 'frame-0002.png').touch()
            (shots / f'frame-{last:04d}.png').touch()
            return 0, dict(sim_frames=steps), ''
        for steps, last in ((4, 4), (5, 3)):
            with patch.object(record, 'exe_path', return_value=self.root), patch.object(record, 'run_engine', run), \
                    redirect_stdout(StringIO()) as out:
                self.assertEqual(record.record([str(self.root), 'frames=5', 'probe=2:4:2']), 1)
            self.assertEqual(json.loads(out.getvalue())['result'], 'incomplete')


    def test_audio_passes_the_measured_mix_to_encoder(self):
        (self.root / 'nova_mp4.exe').touch()
        (self.root / 'src').mkdir()
        (self.root / 'src/main.ts').touch()

        def run(project, args, *, capture_log, timeout):
            self.assertIn('mix=1', args)
            self.assertFalse(any(a.startswith('entry=') for a in args))
            shots = capture_dir(project, args)
            (shots / 'mix.f32').write_bytes(bytes(audio.BLOCK.size * 2))
            (shots / 'frame-0001.png').write_bytes(b'frame')
            (shots / 'frame-0002.png').write_bytes(b'frame')
            return 0, dict(sim_frames=2, audio_usage=dict(initializations=1, offline_sample_frames=1600), replay=dict(complete=True, results=[]),
                           script=dict(entry='src/main.ts', entry_source='default', loads=1)), ''

        def encode(out, fps, audio_path=None, *, live=None, mux_only=False):
            self.assertEqual(fps, 60)
            self.assertEqual(Path(audio_path), out / 'mix.wav')
            return str(out / 'video.mp4'), '', dict(frames=2, video_pts_100ns=[0, 166667], has_audio=True, audio_peak=0.0, audio_pcm_frames=1600,
                                                   video_duration_s=2 / 60,
                                                   audio_duration_s=2 / 60, av_delta_s=0.0, audio_rate=48000, audio_channels=2)

        with patch.object(record, 'exe_path', return_value=self.root / 'nova_mp4.exe'), patch.object(record, 'run_engine', run), \
                patch.object(record, 'encode_mp4', side_effect=encode), redirect_stdout(StringIO()) as out:
            self.assertEqual(record.record([str(self.root), 'storage=separate', 'frames=2', 'audio=1']), 0)
        result = json.loads(out.getvalue())
        self.assertEqual(result['script']['entry_source'], 'default')
        self.assertEqual(result['script']['entry'], 'src/main.ts')
        self.assertEqual(result['script']['loads'], 1)
        self.assertTrue(result['media']['video_has_audio'])
        self.assertEqual(result['audio']['samples_per_channel'], 1600)
        self.assertEqual(result['media']['av_delta_s'], 0.0)
        self.assertEqual(result['media']['decoded_signal'], 'silent')
        self.assertEqual(result['media']['pcm_signal'], 'silent')

    @unittest.skipUnless((Path(__file__).resolve().parents[2] / 'build/native/dev/bin/nova_mp4.exe').is_file(),
                         'build nova_mp4 first')
    def test_native_mp4_mux_and_silent_modes_have_expected_streams(self):
        mp4 = Path(__file__).resolve().parents[2] / 'build/native/dev/bin/nova_mp4.exe'
        frames = self.root / 'frames'
        frames.mkdir()
        for index in range(60):
            Image.new('RGB', (64, 64), ((index * 3) % 255, 70, 120)).save(frames / f'frame-{index + 1:04}.png')
        wav = self.root / 'tone.wav'
        with wave.open(str(wav), 'wb') as stream:
            stream.setparams((2, 2, 48000, 0, 'NONE', 'not compressed'))
            for start in range(0, 48000, 800):
                block = []
                for sample in range(start, min(48000, start + 800)):
                    value = round(7000 * math.sin(2 * math.pi * 440 * sample / 48000))
                    block.extend((value, value))
                stream.writeframesraw(struct.pack('<' + 'h' * len(block), *block))

        def run(*args):
            return subprocess.run([str(mp4), *args], cwd=self.root, capture_output=True, text=True, timeout=120)

        encoded = run('frames', 'silent.mp4', '--fps', '60')
        self.assertEqual(encoded.returncode, 0, encoded.stdout + encoded.stderr)
        silent = run('--verify', 'silent.mp4')
        self.assertEqual(silent.returncode, 0, silent.stdout + silent.stderr)
        self.assertFalse(json.loads(silent.stdout)['has_audio'])
        prior = (self.root / 'silent.mp4').read_bytes()
        alias = run('--mux', 'silent.mp4', 'silent.mp4', '--audio', wav.name)
        self.assertNotEqual(alias.returncode, 0)
        self.assertEqual((self.root / 'silent.mp4').read_bytes(), prior)
        cut = subprocess.run([str(mp4), 'frames', 'cut.mp4', '--follow', '60'], cwd=self.root,
                             input=b'F'*7, capture_output=True, timeout=15)
        self.assertNotEqual(cut.returncode, 0)
        self.assertIn(b'capture stopped', cut.stdout)

        encoded = run('frames', 'muxed.mp4', '--fps', '60', '--audio', wav.name)
        self.assertEqual(encoded.returncode, 0, encoded.stdout + encoded.stderr)
        checked = run('--verify', 'muxed.mp4')
        self.assertEqual(checked.returncode, 0, checked.stdout + checked.stderr)
        media = json.loads(checked.stdout)
        self.assertTrue(media['has_audio'])
        self.assertEqual((media['audio_rate'], media['audio_channels']), (48000, 2))
        self.assertGreater(media['audio_pcm_frames'], 47000)
        self.assertGreater(media['audio_peak'], 0.1)
        self.assertEqual(media['frames'], 60)
        self.assertLess(abs(media['av_start_delta_s']), 0.05)
        self.assertLess(abs(media['av_delta_s']), 0.05)
        bad = run('frames', 'short.mp4', '--fps', '30', '--audio', wav.name)
        self.assertNotEqual(bad.returncode, 0)
        self.assertIn('mix length', bad.stdout)
        Image.new('RGB', (63, 64)).save(frames / 'frame-0003.png')
        changed = run('frames', 'changed.mp4')
        self.assertNotEqual(changed.returncode, 0)
        self.assertIn('frame dimensions changed at frame-0003.png', changed.stdout)

    @unittest.skipUnless((Path(__file__).resolve().parents[2] / 'build/native/dev/bin/nova_mp4.exe').is_file()
                         and (Path(__file__).resolve().parents[2] / 'build/native/dev/bin/nova.exe').is_file(), 'build Nova first')
    def test_direct_retry_after_mux_error_needs_neither_png_nor_simulation(self):
        (self.root / 'nova.json').write_text(json.dumps(dict(name='retry',entry='src/main.ts',window=dict(width=64,height=64))))
        entry = self.root / 'src/main.ts'
        entry.parent.mkdir()
        entry.write_text('import { AudioSystem } from "nova";new AudioSystem({device:false});')
        original = record.media_process.run_media

        def fail_mux(cmd, *args, **kwargs):
            if '--mux' in cmd:
                raise OSError('injected failure')
            return original(cmd, *args, **kwargs)

        with patch.object(record.media_process, 'run_media', side_effect=fail_mux), redirect_stdout(StringIO()) as out:
            self.assertNotEqual(record.record([str(self.root),'frames=180','fps=30','speed=max']), 0)
        failed = json.loads(out.getvalue())
        self.assertEqual(failed['message'], 'injected failure')
        self.assertEqual(failed['display']['output']['capture']['contact_samples_planned'], 64)
        self.assertFalse(list(Path(failed['dir']).glob('frame-*.png')))
        self.assertEqual(record.recovery_options(self.root)['pending_encodes'][0]['resume_from'],'mux')
        with patch.object(record,'run_engine',side_effect=AssertionError('unexpected simulation')), redirect_stdout(StringIO()) as out:
            self.assertEqual(record.record(failed['retry_args'][1:]),0,out.getvalue())
        self.assertEqual(json.loads(out.getvalue())['decoded']['frames'],90)

    @unittest.skipUnless(record.exe_path().is_file() and record.exe_path().with_name('nova_mp4.exe').is_file(), 'build Nova first')
    def test_auto_audio_observes_real_late_mixer_silence_and_absence(self):
        (self.root / 'nova.json').write_text(json.dumps(dict(name='capture', entry='src/main.ts', window=dict(width=64, height=64))))
        entry = self.root / 'src/main.ts'
        entry.parent.mkdir()
        entry.write_text('import { AudioSystem, onFrameEnd, time, createTexture, TextureUsage, present, input } from "nova"; '
                         'import { native } from "nova-native"; globalThis.activeSeed=native.config.seed;'
                         'const t=createTexture({width:64,height:64,format:"rgba8unorm",usage:TextureUsage.Storage|TextureUsage.Sampled});'
                         'onFrameEnd(() => {globalThis.held=input.isDown("w");t.clear([0,globalThis.held?1:0,0,1]);present(t);'
                         'if (time.frame === 31) {const a=new AudioSystem({device:false});a.play(a.createTone(440,1));}});')
        args = [str(self.root), 'frames=60', 'seed=42']

        def invoke(*options):
            with redirect_stdout(StringIO()) as out:
                rc = record.record([*args, *options])
            result = json.loads(out.getvalue())
            self.assertEqual(rc, 0, result)
            return result

        for selection, later in [('60:60:1', 0), ('3:5:1', 3)]:
            batch = invoke('probe=' + selection, 'audio=0')
            deferred = batch['display']['output']['capture']['deferred_png']
            self.assertEqual(deferred['read_after_later_submit'], later)
            self.assertEqual(deferred['frames'], batch['captured_frames'])
        probe = invoke('probe=1:60:30')
        self.assertNotIn('deferred_png', probe['display']['output']['capture'])
        self.assertEqual(probe['mix_signal'], 'nonzero')
        self.assertEqual(probe['audio']['pcm_signal'], 'nonzero')
        self.assertFalse(probe['audio']['quantized_to_silence'])
        self.assertEqual(probe['audio_usage']['capture_fill_frames'], 24000)
        reference = Path(probe['audio']['wav']).read_bytes()
        self.assertEqual(invoke('probe=1:60:30', 'audio=0')['mix_signal'], 'not-requested')
        plan = self.root / 'events.json'
        source = dict(seed=73, events=[dict(frame=31, type='key', key='w', down=True)],
                      checks=[dict(frame=2, eval='activeSeed', equals=73), dict(frame=30, eval='held', equals=False),
                              dict(frame=31, eval='held', equals=True)])
        plan.write_text(json.dumps(source))
        args.pop()  # no explicit seed: record must not override the replay
        custom = entry.with_name('manual mix.ts')
        custom.write_text(entry.read_text().replace('}});', '} if(AudioSystem.current){AudioSystem.current.render(123);'
                                                   'AudioSystem.current.render(277);}});'))
        entry.write_text('throw new Error("wrong entry")')
        half = invoke('entry=src/manual mix.ts', 'speed=max', 'input=events.json', 'fps=30')
        self.assertEqual(half['media']['decode_progress']['frame'], 30)
        self.assertEqual(half['media']['stream_frames'], 30)
        self.assertEqual(half['media']['decoded_signal'], 'nonzero')
        self.assertEqual(half['media']['video_duration_s'], 1.0)
        self.assertEqual(Path(half['audio']['wav']).read_bytes(), reference)
        self.assertFalse(list(Path(half['dir']).glob('frame-*.png')))
        active = invoke('entry=src/manual mix.ts', 'speed=max', 'input=events.json', 'pipeline=overlap')
        self.assertEqual(active['media']['pipeline'], 'overlap')
        self.assertEqual(active['media']['video_matrix'], 'bt709')
        self.assertGreater(active['media']['temporary_video_bytes'], 0)
        self.assertGreaterEqual(active['media']['mux_s'], 0)
        self.assertEqual(active['script']['entry'], 'src/manual mix.ts')
        self.assertEqual(active['script']['entry_source'], 'override')
        self.assertEqual(active['script']['configured_entry'], 'src/main.ts')
        self.assertEqual(active['audio_mode'], 'auto')
        self.assertEqual(active['audio_usage']['capture_fill_frames'], 12000)
        self.assertEqual(active['audio_usage']['offline_sample_frames'], 24000)
        timeline = json.loads(Path(active['audio']['timeline']).read_bytes())
        self.assertEqual(timeline['audio_mode'], 'auto')
        self.assertEqual(timeline['audio_usage'], active['audio_usage'])
        self.assertEqual(timeline['leading_unmixed_frames'], 30)
        self.assertEqual(timeline['project_sample_frames'], 12000)
        self.assertEqual(timeline['float_activity']['first'], 31)
        self.assertEqual(timeline['pcm_activity']['first'], 31)
        self.assertEqual(Path(active['audio']['wav']).read_bytes(), reference)
        self.assertEqual(active['input']['startup_seed'], dict(source='replay', value=73))
        self.assertEqual(active['input']['replay'], dict(queued=1, frame_ack=1))
        self.assertEqual(active['replay']['checks'], 3)
        manifest = Path(active['manifest'])
        saved = manifest.read_bytes()
        self.assertEqual(json.loads(saved)['evidence']['replay'], active['replay'])
        plan.write_text('{}')
        self.assertEqual(json.loads(Path(active['input_snapshot']).read_bytes()), source)
        decoded = subprocess.run([str(record.exe_path().with_name('nova_mp4.exe')), '--verify', 'video.mp4', '--markers'],
                                 cwd=active['dir'], check=True, capture_output=True, timeout=60)
        markers = json.loads(decoded.stdout)
        self.assertEqual([v > 128 for v in markers['video_green8']], [False] * 30 + [True] * 30)
        onset = next(t for t, left, right in markers['pcm_windows'] if max(left, right) > 256)
        self.assertLessEqual(abs(onset - markers['video_pts_100ns'][30]), 500000)
        self.assertEqual(active['mix_signal'], 'nonzero')
        self.assertEqual(active['audio']['silent_frames'], 30)
        self.assertEqual(active['audio']['samples_per_channel'], 48000)
        self.assertTrue(active['media']['video_has_audio'])
        capture = active['display']['output']['capture']
        self.assertLessEqual(capture['peak_pending_png'], 8)
        self.assertGreater(capture['peak_pending_png'], 0)
        self.assertEqual(capture['frames'], 60)
        self.assertEqual(capture['deferred_png']['frames'], 60)
        self.assertEqual(capture['deferred_png']['read_after_later_submit'], 59)
        self.assertEqual(active['media']['sdr_png_bytes'], sum(p.stat().st_size for p in Path(active['dir']).glob('frame-*.png')))
        self.assertEqual(active['media']['encode_progress']['frame'], 60)
        self.assertEqual(active['media']['decode_progress'], dict(frame=60, pcm_frames=active['media']['audio_pcm_frames']))
        for key in ('capture_s', 'prepare_frames_s', 'mix_review_s', 'encode_s', 'decode_s'):
            self.assertGreaterEqual(active['media'][key], 0)
        self.assertGreater(active['media']['audio_peak'], 0.1)
        self.assertEqual(active['media']['pcm_signal'], 'nonzero')
        self.assertEqual(active['media']['decoded_signal'], 'nonzero')
        custom.write_text(custom.read_text().replace('render(277)', 'render(677)'))
        manual = invoke('entry=src/manual mix.ts', 'probe=1:60:30', 'audio=1')
        self.assertEqual(manual['audio_usage']['capture_fill_frames'], 0)
        self.assertEqual(Path(manual['audio']['wav']).read_bytes(), reference)
        self.assertIn('entry=src/manual mix.ts', manual['full_recording_args'])
        entry.write_text('import { AudioSystem } from "nova"; new AudioSystem({device:false});')
        quiet = invoke('audio=auto', 'speed=1', 'probe=1:60:30')
        self.assertEqual(manifest.read_bytes(), saved)
        self.assertEqual(quiet['mix_signal'], 'silent')
        self.assertIsNone(quiet['media']['video_has_audio'])
        self.assertTrue(Path(quiet['audio']['wav']).is_file())
        entry.write_text('import { AudioSystem } from "nova"; new AudioSystem({device:false}).render(801);')
        with redirect_stdout(StringIO()) as out:
            self.assertEqual(record.record(args), 1)
        failed = json.loads(out.getvalue())
        self.assertEqual(failed['result'], 'mix-error')
        self.assertIn('frame 1', failed['message'])
        self.assertIn('801', failed['message'])
        self.assertEqual(manifest.read_bytes(), saved)
        entry.write_text('export {};')
        direct = invoke()
        self.assertEqual(direct['media']['pipeline'], 'stream')
        self.assertFalse(list(Path(direct['dir']).glob('frame-*.png')))
        self.assertEqual(direct['media']['sdr_png_bytes'], 0)
        serial = invoke('storage=auto')
        self.assertEqual(serial['media']['pipeline'], 'serial')
        self.assertEqual(serial['media']['pipeline_requested'], 'auto')
        absent = invoke('pipeline=overlap')
        self.assertEqual(absent['media']['pipeline'], 'overlap')
        self.assertNotIn('mux_s', absent['media'])
        self.assertFalse(Path(active['input_snapshot']).exists())
        self.assertEqual(absent['mix_signal'], 'no-mixer')
        self.assertEqual(absent['script']['entry_source'], 'nova.json')
        self.assertFalse(absent['media']['video_has_audio'])
        self.assertTrue(absent['media']['video_timing_checked'])
        self.assertFalse((Path(absent['dir']) / 'mix.wav').exists())
        self.assertIsNone(absent['audio'])

    def test_live_frame_read_retries_a_brief_lock_but_not_replacement_or_cancellation(self):
        media = record.media_process
        folder = self.root / 'media'
        folder.mkdir()
        publish_frame(folder, 1, 240)
        path = folder / 'frame-0001.png'
        original = media.submitted_frame(path)
        live = media.LiveVideo('unused', folder, 60, 1, auto=False, may_mux=True)
        live.capture_finished(0)
        locked = PermissionError(13, 'locked', str(path))
        with patch.object(media, 'file_digest', side_effect=[locked, original[-1]]) as digest:
            live._feed(StringIO(), live.cancel)
            self.assertEqual(digest.call_count, 2)
            self.assertEqual(live.stamps, [original])
        with patch.object(media, 'file_digest', side_effect=locked) as digest, \
                patch.object(live.cancel, 'wait', return_value=False):
            with self.assertRaisesRegex(PermissionError, 'frame-0001.png'):
                live._feed(StringIO(), live.cancel)
            self.assertLessEqual(digest.call_count, 7)

        def replace_during_wait(_delay):
            path.write_bytes(b'changed')
            return False

        with patch.object(media, 'file_digest', side_effect=locked), \
                patch.object(live.cancel, 'wait', side_effect=replace_during_wait):
            with self.assertRaisesRegex(OSError, 'changed.*frame 1'):
                live._feed(StringIO(), live.cancel)
        with patch.object(media, 'frame_stamp', side_effect=locked), patch.object(live.cancel, 'wait', return_value=True):
            with self.assertRaisesRegex(OSError, 'capture stopped'):
                live._wait(1, live.cancel)
        self.assertEqual(live.stamps, [original])

    @unittest.skipUnless(record.exe_path().with_name('nova_mp4.exe').is_file(), 'build nova_mp4 first')
    def test_live_capture_waits_for_numeric_order_and_rejects_changed_inputs(self):
        import time
        folder = self.root / 'media'
        folder.mkdir()
        mp4 = record.exe_path().with_name('nova_mp4.exe')
        with record.media_process.LiveVideo(mp4, folder, 60, 8, auto=False) as live:
            for n in (2, 1, 4, 3, 5, 6, 8, 7):
                publish_frame(folder, n, 255 if n % 2 else 0)
            live.capture_finished(time.monotonic())
            _, counters, _ = live.finish()
            self.assertEqual(counters['frame'], 8)
            result = subprocess.run([str(mp4), '--verify', live.target.name, '--markers'], cwd=self.root,
                                    capture_output=True, timeout=30, check=True)
            self.assertEqual([n > 128 for n in json.loads(result.stdout)['video_green8']], [True, False] * 4)
            (folder / 'frame-0001.png').write_bytes(b'changed')
            with self.assertRaisesRegex(OSError, 'changed.*frame 1'):
                live.finish()
        self.assertFalse(live.target.exists())
        (folder / 'frame-0001.png').unlink()
        with record.media_process.LiveVideo(mp4, folder, 60, 9, auto=False) as pending:
            pending.capture_finished(time.monotonic())
            with self.assertRaises(OSError):
                pending.finish()
        self.assertFalse(pending.target.exists())

    @unittest.skipUnless(record.exe_path().with_name('nova_mp4.exe').is_file(), 'build nova_mp4 first')
    def test_failed_overlapped_mux_preserves_last_success_and_retries_with_no_simulation(self):
        old = self.root / '.nova/record/video.mp4'
        old.parent.mkdir(parents=True)
        old.write_bytes(b'previous')
        original = record.media_process.run_media

        def source(project, args, **kwargs):
            folder = capture_dir(project, args)
            for i in range(1, 31):
                publish_frame(folder, i, i * 6)
            (folder / 'mix.f32').write_bytes(struct.pack('<ff', .125, -.25) * 24000)
            return 0, dict(sim_frames=30, audio_usage=dict(initializations=1, offline_sample_frames=24000)), ''

        def fail_mux(cmd, *args, **kwargs):
            if '--mux' in cmd:
                raise OSError('injected mux failure')
            return original(cmd, *args, **kwargs)

        with patch.object(record, 'run_engine', side_effect=source) as engine, patch.object(record.shutil, 'which', return_value=None):
            with patch.object(record.media_process, 'run_media', side_effect=fail_mux), redirect_stdout(StringIO()) as out:
                self.assertNotEqual(record.record([str(self.root), 'frames=30', 'pipeline=overlap']), 0)
            result = json.loads(out.getvalue())
            self.assertEqual(result['message'], 'injected mux failure')
            self.assertFalse((Path(result['dir']) / 'video.mp4').exists())
            self.assertTrue((Path(result['dir']) / 'mix.wav').exists())
            self.assertEqual(old.read_bytes(), b'previous')
            stage = Path(result['dir'])
            retained = stage / record.MUX_SOURCE
            self.assertTrue(retained.is_file())
            self.assertEqual(record.recovery_options(self.root)['pending_encodes'][0]['resume_from'], 'mux')
            with patch.object(record.media_process, 'run_media', wraps=original) as calls, redirect_stdout(StringIO()) as out:
                self.assertEqual(record.record(result['retry_args'][1:]), 0, out.getvalue())
            self.assertEqual([call.args[0][1] for call in calls.call_args_list], ['--mux', '--verify'])
            self.assertFalse(retained.exists())
            decoded = json.loads(out.getvalue())['decoded']
            self.assertTrue(decoded['video_timing_checked'])
            self.assertEqual(decoded['frames'], 30)
            self.assertEqual(decoded['decoded_signal'], 'nonzero')
            self.assertEqual(decoded['pipeline'], 'mux-only')
            self.assertEqual(old.read_bytes(), b'previous')
            engine.assert_called_once()

    @unittest.skipUnless(record.exe_path().with_name('nova_mp4.exe').is_file(), 'build nova_mp4 first')
    def test_changed_mux_source_or_frame_retries_from_png_and_protects_unowned_files(self):
        original = record.media_process.run_media

        def source(project, args, **kwargs):
            folder = capture_dir(project, args)
            for i in range(1, 16):
                publish_frame(folder, i, 0, pad=512 if i == 3 else 0)
            (folder / 'mix.f32').write_bytes(bytes(audio.BLOCK.size * 15))
            return 0, dict(sim_frames=15, audio_usage=dict(initializations=1, offline_sample_frames=12000)), ''

        def fail_mux(cmd, *args, **kwargs):
            if '--mux' in cmd:
                raise OSError('injected mux failure')
            return original(cmd, *args, **kwargs)

        with patch.object(record, 'run_engine', side_effect=source) as engine, patch.object(record.shutil, 'which', return_value=None):
            for changed in ('frame', 'video', 'retry', 'same-frame', 'same-video'):
                with patch.object(record.media_process, 'run_media', side_effect=fail_mux), redirect_stdout(StringIO()) as out:
                    self.assertNotEqual(record.record([str(self.root), 'frames=15', 'pipeline=overlap']), 0)
                result = json.loads(out.getvalue())
                folder = Path(result['dir'])
                retained = folder / record.MUX_SOURCE
                if changed == 'frame':
                    (folder / 'frame-0003.png').unlink()
                    publish_frame(folder, 3, 255)
                elif changed == 'same-frame':
                    path = folder / 'frame-0003.png'
                    publish_frame(folder, 18, 255)
                    replace_same_metadata(path, (folder / 'frame-0018.png').read_bytes().ljust(path.stat().st_size, b'\0'))
                elif changed == 'same-video':
                    data = retained.read_bytes()
                    damaged = data[:-1] + bytes([data[-1] ^ 1])
                    replace_same_metadata(retained, damaged)
                elif changed == 'retry':
                    with patch.object(record.media_process, 'run_media', side_effect=fail_mux), redirect_stdout(StringIO()) as out:
                        self.assertNotEqual(record.record(result['retry_args'][1:]), 0)
                    retry = json.loads(out.getvalue())
                    self.assertEqual((retry['scope'], retry['resume_from']), ('mux-only', 'encode'))
                else:
                    retained.write_bytes(b'replacement')
                self.assertEqual(record.recovery_options(self.root)['pending_encodes'][0]['resume_from'], 'encode')
                with redirect_stdout(StringIO()) as out:
                    self.assertEqual(record.record(result['retry_args'][1:]), 0, out.getvalue())
                decoded = json.loads(out.getvalue())['decoded']
                self.assertEqual(decoded['pipeline'], 'serial')
                self.assertEqual(decoded['frames'], 15)
                if changed in ('frame', 'same-frame'):
                    check = subprocess.run([str(record.exe_path().with_name('nova_mp4.exe')), '--verify', 'video.mp4', '--markers'],
                                           cwd=folder, capture_output=True, timeout=30, check=True)
                    self.assertEqual([i for i,v in enumerate(json.loads(check.stdout)['video_green8']) if v > 128], [2])
                    self.assertFalse(retained.exists())
                elif changed in ('video', 'same-video'):
                    self.assertEqual(retained.read_bytes(), b'replacement' if changed == 'video' else damaged)
                else:
                    self.assertFalse(retained.exists())
            self.assertEqual(engine.call_count, 5)

    def test_auto_encoder_thresholds_come_from_actual_image_size_and_total_work(self):
        folder = self.root / 'media'
        folder.mkdir()
        for w, h, n, expected in [(1280,720,1200,False), (720,360,1799,False), (720,360,1800,True),
                                  (1920,1080,479,False), (1920,1080,480,True),
                                  (1920,1080,636,True), (3840,2160,119,False), (3840,2160,120,True), (2560,1440,300,True)]:
            Image.new('RGB', (w,h)).save(folder / 'frame-0001.png')
            with patch.object(record.media_process, 'run_media', side_effect=OSError('started')) as start:
                with record.media_process.LiveVideo('unused', folder, 60, n, auto=True) as live:
                    if expected:
                        with self.assertRaisesRegex(OSError, 'started'):
                            live.finish()
                    else:
                        self.assertIsNone(live.finish())
                    self.assertEqual(start.called, expected)

    def test_reject_conflicting_options(self):
        for option in ('fps=29', 'entry=manual.ts', 'speed=2', 'pipeline=wrong', 'shots=1', 'headless=0', 'frames=9',
                       'probe=1:2', 'probe=0:2:1', 'probe=1:3:1', 'probe=1:2:0', 'probe=2:1:1'):
            with redirect_stdout(StringIO()):
                self.assertEqual(record.record([str(self.root), 'frames=2', 'audio=1', option]), 5)
