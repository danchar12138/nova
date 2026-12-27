"""Full recordings and sampled probes are separate evidence. Audio uses the same 60 Hz simulation."""
from array import array
from bisect import bisect_left, bisect_right
from contextlib import contextmanager, ExitStack
import hashlib
import json
import sys
import math
import os
import re
import shutil
import subprocess
import tempfile
import time
import wave
from pathlib import Path

from . import media_process, record_audio
from .assessment import run_coverage, technical_assessment

from .common import EXIT_ENV, EXIT_ERROR, EXIT_USAGE, REPO, log, progress, rename_new, summary
from .engine_run import default_seed, exe_path, run_engine
from .project_inputs import file_digest


@contextmanager
def capture_folder(base):
    """A pending attempt survives cancellation. Only clean a private, finished staging folder."""
    temp = Path(tempfile.mkdtemp(dir=base, prefix='capture-'))
    try:
        with attempt_lock(temp) as acquired:
            if not acquired:
                raise OSError(f'capture already active: {temp}')
            yield temp
    finally:
        if (temp.resolve() == temp and temp.parent == base and not (temp / 'attempt.json').exists()
                and not (temp / 'publish.json').exists()):
            shutil.rmtree(temp)


def check_audio_windows(path, media, fps=60):
    """Compare PCM16 activity with decoded windows on the actual video clock. Not a fidelity test."""
    stamps = media.get('video_pts_100ns')
    windows = media.pop('pcm_windows', None)
    shape = media.pop('pcm_shape', None)
    if (not isinstance(stamps, list) or not stamps or len(stamps) != media.get('frames')
            or not all(type(t) is int for t in stamps) or stamps[0] != 0
            or any(a >= b for a, b in zip(stamps, stamps[1:]))
            or not isinstance(windows, list) or not windows):
        return 'missing or invalid decoded audio/video timeline; run nova build'
    for row in windows:
        if (not isinstance(row, list) or len(row) != 3 or not all(type(x) is int for x in row)
                or not all(0 <= x <= 32768 for x in row[1:])):
            return 'invalid decoded PCM window'
    if shape is not None:
        if (not isinstance(shape, list) or len(shape) != len(windows)
                or not all(isinstance(row, list) and len(row) == 2 and
                           all(type(value) is int and -1000 <= value <= 1001 for value in row) for row in shape)):
            return 'invalid decoded PCM shape'
        windows = [row + pair for row, pair in zip(windows, shape)]
    windows.sort()
    times = [row[0] for row in windows]
    # Conservative peak bound, not waveform identity: nearby events can mask each other.
    report = dict(peak_floor_pcm16=256, tolerance_ms=50, min_peak_ratio=0.125,
                  checked_channel_frames=0, missing_channel_frames=0, attenuated_channel_frames=0)
    media['audio_windows'] = report
    streak = [0, 0]
    if shape is not None:
        report.update(lag_samples=40, rms_floor_pcm16=512, minimum_run=4, signal_compared=0,
                      signal_inconclusive=0, opposite_threshold=600)
    zero_pcm = bytes(record_audio.PCM.size)
    with wave.open(str(path), 'rb') as wav:
        # Preserve one source and decoded activity check per simulation tick even at half-rate video.
        ticks = ((pts + offset * 10000000 // 60) for pts in stamps for offset in range(60 // fps))
        for frame, pts in enumerate(ticks, 1):
            block = wav.readframes(record_audio.STEP)
            if block == zero_pcm:
                if shape is not None:
                    report['signal_inconclusive'] += 2
                    streak = [0, 0]
                continue
            samples = array('h', block)
            if len(samples) != record_audio.SAMPLES:
                return f'mix.wav shorter than decoded video at frame {frame}'
            if sys.byteorder != 'little':
                samples.byteswap()
            # Compare centres of 1/60 s source frames and <=800-sample decoded blocks.
            centre = pts + 83333
            radius = report['tolerance_ms'] * 10000
            nearby = windows[bisect_left(times, centre - radius):bisect_right(times, centre + radius)]
            peaks = [max((row[i] for row in nearby), default=0) for i in (1, 2)]
            for channel, name in enumerate(('left', 'right')):
                values = samples[channel::2]
                source = max(map(abs, values))
                if shape is not None:
                    # Gain-independent lag correlation, not a waveform identity or perceptual score.
                    # Reject only sustained strong reversals across every usable nearby decoded block.
                    lag = report['lag_samples']
                    evidence = [row[3 + channel] for row in nearby if row[3 + channel] != 1001]
                    score = None
                    if source >= report['rms_floor_pcm16'] and len(evidence) >= 2:
                        a, b = values[lag:], values[:-lag]
                        energy = sum(map(int.__mul__, a, a)) + sum(map(int.__mul__, b, b))
                        if energy >= 2 * len(a) * report['rms_floor_pcm16'] ** 2:
                            score = round(2000 * sum(map(int.__mul__, a, b)) / energy)
                    limit = report['opposite_threshold']
                    if score is None or abs(score) < limit:
                        report['signal_inconclusive'] += 1
                        streak[channel] = 0
                    else:
                        report['signal_compared'] += 1
                        opposite = max(evidence) <= -limit if score > 0 else min(evidence) >= limit
                        streak[channel] = streak[channel] + 1 if opposite else 0
                        if streak[channel] == report['minimum_run']:
                            report.setdefault('first_signal_mismatch', dict(frame=frame, channel=name,
                                              source=score, decoded_min=min(evidence), decoded_max=max(evidence)))
                if source < report['peak_floor_pcm16']:
                    continue
                report['checked_channel_frames'] += 1
                if not peaks[channel]:
                    report['missing_channel_frames'] += 1
                    report.setdefault('first_missing', dict(frame=frame, channel=name))
                elif peaks[channel] < source * report['min_peak_ratio']:
                    report['attenuated_channel_frames'] += 1
                    report.setdefault('first_attenuated', dict(frame=frame, channel=name, source_peak=source,
                                      decoded_peak=peaks[channel], opposite_peak=peaks[1 - channel]))
    if report['missing_channel_frames']:
        first = report['first_missing']
        return (f"decoded audio silent within 50 ms of video frame {first['frame']} ({first['channel']}) "
                'despite mix.wav activity; inspect event timing or retry')
    if report['attenuated_channel_frames']:
        first = report['first_attenuated']
        return (f"decoded {first['channel']} peak {first['decoded_peak']} within 50 ms of video frame {first['frame']} "
                f"below 1/8 of mix.wav peak {first['source_peak']} (opposite peak {first['opposite_peak']}); "
                'check encoding, timing and channel routing')
    if 'first_signal_mismatch' in report:
        first = report['first_signal_mismatch']
        return (f"decoded {first['channel']} signal differs from mix.wav through video frame {first['frame']}; "
                'inspect channel routing and event timing')
    return ''


MUX_SOURCE = 'mux-source.mp4'


def frame_signature(stamps):
    # Bind the ordered sequence submitted to the live encoder, without retaining one digest per frame on disk.
    digest = hashlib.sha256()
    for stamp in stamps:
        digest.update(('%d,%d,%d,%s\n' % tuple(stamp)).encode('ascii'))
    return digest.hexdigest()


def retain_video(live, fps):
    # Called only after the encoder closed, accounted for every PNG and checked for edits.
    path = live.folder / MUX_SOURCE
    plan = live.folder.parent / 'attempt.json'
    if plan.resolve() != plan or live.target.resolve() != live.target:
        raise OSError('linked video or recording plan')
    data = json.loads(plan.read_bytes())
    receipt = dict(video=content_stamp(live.target), frames=live.frames, fps=fps, inputs=frame_signature(live.stamps))
    live.target.rename(path)
    data['mux_input'] = receipt
    save_plan(plan, data)
    live.mux_input = receipt


def matching_video(inputs, data):
    receipt = data.get('mux_input')
    if (not isinstance(receipt, dict) or receipt.get('failed') or (not data['audio'] and not data.get('stream'))
            or receipt.get('fps') != data['fps']
            or receipt.get('frames') != data['frames']):
        return None
    video = inputs / MUX_SOURCE
    try:
        if video.resolve() != video or not video.is_file() or content_stamp(video) != receipt.get('video'):
            return None
        if data.get('stream'):
            return video if receipt.get('stream') is True else None
        stamps = (media_process.submitted_frame(inputs / f'frame-{i:04d}.png') for i in range(1, data['frames'] + 1))
        return video if frame_signature(stamps) == receipt.get('inputs') else None
    except OSError:
        return None


def encode_mp4(out, fps, audio_path=None, *, live=None, mux_only=False):
    """Return path, error and optional decoded media measurements."""
    target = out / "video.mp4"
    ffmpeg = shutil.which("ffmpeg")
    mp4 = exe_path(REPO).with_name("nova_mp4.exe")
    if (audio_path or live) and not mp4.is_file():
        return "", "nova_mp4.exe is required for audio verification or overlapped encoding; run nova build", None
    extra = {}
    started = time.monotonic()
    encoded_video = live.finish() if live else None
    if encoded_video:
        proc, submitted, ended = encoded_video
        extra = dict(video_encode_s=round(ended - live.started, 3),
                     capture_overlap_s=round(max(0, min(ended, live.capture_end) - live.started), 3),
                     temporary_video_bytes=live.target.stat().st_size)
        if audio_path:
            retain_video(live, fps)
    if mux_only and not audio_path:
        shutil.copyfile(out / MUX_SOURCE, target)
        proc = subprocess.CompletedProcess([], 0, '', '')
        submitted = {}
    elif mux_only or (encoded_video and audio_path):
        cmd = [str(mp4), '--mux', MUX_SOURCE, target.name, '--fps', str(fps), '--audio', Path(audio_path).name, '--progress']
        mux_start = time.monotonic()
        proc, submitted = media_process.run_media(cmd, out, 'MP4 audio mux')
        extra['mux_s'] = round(time.monotonic() - mux_start, 3)
        extra['temporary_video_bytes'] = (out / MUX_SOURCE).stat().st_size
    elif encoded_video:
        live.target.rename(target)
    elif ffmpeg:
        cmd = [ffmpeg, "-y", "-loglevel", "error", "-nostats", "-progress", "pipe:2", "-framerate", str(fps), "-i", "frame-%04d.png"]
        if audio_path:
            cmd += ["-i", Path(audio_path).name, "-map", "0:v:0", "-map", "1:a:0"]
        width, height = media_process.png_size(out / 'frame-0001.png')
        filters = []
        if width % 2 or height % 2:
            # Pad in RGB before chroma subsampling, matching native edge replication.
            filters.extend(['format=rgb24', f'pad={width + width % 2}:{height + height % 2}:0:0',
                            f'fillborders=right={width % 2}:bottom={height % 2}:mode=smear'])
        filters.extend(['scale=out_color_matrix=bt709:out_range=tv',
                        'setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709'])
        cmd += ["-vf", ','.join(filters), "-c:v", "libx264", "-pix_fmt", "yuv420p"]
        if audio_path:
            cmd += ["-c:a", "aac"]
        cmd.append(target.name)
    elif mp4.exists():
        # The native encoder accepts narrow argv. Keep Unicode directory names out of it.
        cmd = [str(mp4), ".", "./" + target.name, "--fps", str(fps)]
        if audio_path:
            cmd += ["--audio", Path(audio_path).name]
        cmd.append("--progress")
    else:
        return "", "nova_mp4.exe is missing; run nova build", None
    if not encoded_video and not mux_only:
        proc, submitted = media_process.run_media(cmd, out, 'MP4 encode', ffmpeg=bool(ffmpeg))
    encoded = time.monotonic()
    if proc.returncode != 0 or not target.is_file():
        return "", (proc.stderr.strip() or proc.stdout.strip() or f"encoder exit {proc.returncode}; check output file")[:300], None
    media = None
    if mp4.is_file():
        log('decoding MP4 to verify audio and video ...' if audio_path else 'decoding MP4 to verify video ...')
        checked, decoded = media_process.run_media(
            [str(mp4), "--verify", target.name, "--timeline", "--progress"], out, 'MP4 decode')
        try:
            media = json.loads(checked.stdout)
        except json.JSONDecodeError:
            media = None
        if checked.returncode or not isinstance(media, dict) or media.get("result") != "ok":
            return "", (checked.stderr.strip() or checked.stdout.strip() or "cannot verify encoded MP4")[:300], None
        media.update(encoder='ffmpeg' if ffmpeg and not (encoded_video or mux_only) else 'nova_mp4', encode_progress=submitted, decode_progress=decoded,
                     pipeline='mux-only' if mux_only else 'overlap' if encoded_video else 'serial', **extra,
                     encode_s=round(encoded - started, 3), decode_s=round(time.monotonic() - encoded, 3))
        if not audio_path:
            if media.get('has_audio') is not False:
                return '', 'unexpected or unknown audio stream in silent MP4', None
            media.pop('pcm_windows', None)
            media.pop('pcm_shape', None)
            return str(target), '', media
        if media.get('has_audio') is not True or (media.get('audio_rate'), media.get('audio_channels')) != (48000, 2):
            return "", "expected decodable stereo 48 kHz MP4 audio", media
        for key in ('av_delta_s', 'av_start_delta_s'):
            value = media.get(key)
            if type(value) not in (float, int) or not math.isfinite(value) or abs(value) > 0.05:
                return "", f"audio/video mismatch: {key}={value} (limit 0.05s)", media
        # Preserve the stronger whole-track test in encode_capture, including tiny PCM signals.
        if media.get('audio_peak'):
            if not isinstance(media.get('pcm_shape'), list):
                return '', 'missing decoded PCM shape; run nova build', media
            problem = check_audio_windows(audio_path, media, fps)
            if problem:
                return '', problem, media
        else:
            media.pop('pcm_windows', None)
            media.pop('pcm_shape', None)
    return str(target), (proc.stderr.strip() or proc.stdout.strip())[:300], media


RESERVED = set('pixel headless hot ctl shots shots-dir share-shots mix run-dir autoshot deterministic'.split())
RECOVER_HELP = ('Roll back interrupted publication and finish verified retry receipts. For pending_captures use '
                'rerun_args from frame 1 with current project code and saved replay inputs. For pending_encodes use '
                'retry_args to finish a saved mix, mux closed video with WAV or encode from PNG without replay. Changed audio is blocked. Active attempts are skipped.')
RECOVER_FIELDS = dict(recovered='rolled-back publications', confirmed_retries='completed retry receipts',
                      pending_captures='interrupted capture plans, file counts are not verified frames',
                      pending_encodes='retry_args and resume_from (mix, mux or encode) for closed inputs',
                      blocked='attempts requiring inspection before recovery')
RESULT_FIELDS = dict(manifest='attempt or published capture JSON', video='MP4 when encoded, see media for verification',
                     media='timing, verification, capture_s including sheet, prepare_frames_s, mix_review_s, sdr_png_bytes, '
                           'encoder, pipeline_requested and actual pipeline, encode_progress/decode_progress, encode_s (remaining after capture and mix), decode_s, '
                           'video_encode_s (encoder start through video completion including waits), capture_overlap_s, mux_s, temporary_video_bytes, '
                           'storage_active, shared_frames, shared_png_bytes (logical byte savings), sharing_skipped',
                     dir='capture directory', audio='offline mix when available', mix_signal='float mix before quantization: nonzero, silent, no-mixer or not-requested. See audio.pcm_signal for WAV and media.decoded_signal for MP4',
                     lastCallbackFailure='script failure if observed', rerun_args='repeat from frame 1',
                     retry_args='retry closed inputs', resume_from='next retry stage after an encode failure', full_recording_args='encode from a fresh full run')
SHARE_FROM = 600
EXTRA = {'preview': 'off|mp3', 'storage': 'stream|auto|separate', 'pipeline': 'auto|serial|overlap', 'audio': 'auto|1|0', 'audio-checks': 'FILE', 'probe': 'FIRST:LAST:STEP', 'retry': 'NAME', 'fps': 'uint:1..1000'}
DEFAULT_AUDIO = 'auto'
HALF_FPS = record_audio.FPS // 2
CAPTURE_IDLE_TIMEOUT = 300
MIX_SPEEDS = ('1', 'max')
BINDINGS = {'preview': dict(default='off', description='Optional preview.mp4 with MP3 for AAC-limited players. Requires FFmpeg with libmp3lame on PATH. Keeps verified AAC master.'),
            'frames': dict(required_unless=['retry', 'recover']),
            'fps': dict(default=record_audio.FPS, mixed_stream_fps=[record_audio.FPS, HALF_FPS],
                        mixed_sequence_fps=[record_audio.FPS], description='Streaming fps=30 needs an even tick count. Simulation stays at 60 Hz. Mixed PNG sequences require fps=60.'),
            'speed': dict(with_mix=MIX_SPEEDS),
            'storage': dict(default='stream', share_from_frames=SHARE_FROM,
                            description='Stream SDR to H.264. auto retains and shares byte-identical PNGs within a long recording via hard links. Replace instead of editing in place. Use separate for independent files.'),
            'pipeline': dict(default='auto', native_overlap_min_frame_pixels=media_process.MIN_FRAME_PIXELS,
                             native_overlap_min_total_pixels=media_process.MIN_TOTAL_PIXELS,
                             or_long_sequence=dict(min_frame_pixels=media_process.LONG_FRAME_PIXELS, min_frames=media_process.LONG_SEQUENCE)),
            'probe': dict(description='抽帧。Save selected PNGs in .nova/probe separately from full recording. '
                                      'No MP4. Audio follows the full simulation interval.', requires=['frames'],
                          fps=record_audio.FPS),
            'audio': dict(default=DEFAULT_AUDIO, lookup_args=['api', 'AudioSystem.render'],
                          description='混音采集。Auto follows AudioSystem initialization, 1 requires a mixer, 0 forces silence. '
                                      'A mixed full recording includes WAV and AAC in MP4.',
                          mix=dict(fps=record_audio.FPS, speed=MIX_SPEEDS, sample_rate=record_audio.RATE,
                                   sample_frames_per_step=record_audio.STEP, channels=2, device=False)),
            'audio-checks': dict(requires_audio=True, description='混音断言。Project JSON array of inclusive start/end '
                                 'simulation frames with one or more limits.', limits=sorted(record_audio.LIMITS))}
MIX_CONTRACT = (f"Mix requires fps={record_audio.FPS} (also 30 for even-length streams), speed={'|'.join(MIX_SPEEDS)} and an offline "
                f"{record_audio.RATE} Hz mixer. Use audio=0 for other rates.")
HELP = (f'Default audio={DEFAULT_AUDIO} mixes an initialized AudioSystem, 1 requires it, 0 forces silence. '
        f'{MIX_CONTRACT} Up to {record_audio.STEP} stereo sample frames per step are reused. Capture fills the remainder. '
        'SDR streams directly by default without frame PNGs. storage=auto|separate retains lossless frames. '
        f'For PNGs pipeline=auto overlaps native H.264 encoding without FFmpeg at >= {media_process.MIN_FRAME_PIXELS} pixels/frame '
        f'and >= {media_process.MIN_TOTAL_PIXELS} total (first PNG x frames), or >= {media_process.LONG_FRAME_PIXELS} pixels/frame '
        f'and >= {media_process.LONG_SEQUENCE} frames. '
        'overlap forces native encoding. With audio=auto or 1 it reads each PNG for recovery and may retain temporary video. serial waits for capture. '
        f'storage=auto shares identical PNGs by hard link within a full recording from {SHARE_FROM} frames. Use storage=separate to edit in place. '
        'Full recording writes SDR MP4 (BT.709, 4:2:0, odd dimensions repeat the last column or row) and capture.json, '
        'plus WAV and embedded AAC with mixing. Probe writes samples only. Use recover after interruption. '
        'retry=NAME verifies saved audio bytes against the measured mix. Changed frames or video force PNG encoding. Restore changed audio or record again. '
        f'Capture stops after {CAPTURE_IDLE_TIMEOUT}s without observed frame or sheet progress. '
        f'MP4 encode and decode stop after {media_process.IDLE_SECONDS}s without advancing video frames, PCM frames or FFmpeg output time.')


def main(args):
    return record(list(args.rest))


def record(rest, destination=None):
    try:
        return capture(rest, destination)
    except (ValueError, OverflowError) as exc:
        return summary('record', 'usage-error', EXIT_USAGE, message=str(exc))
    except (OSError, subprocess.SubprocessError) as exc:
        return summary('record', 'error', EXIT_ERROR, message=str(exc))


def file_stamp(path):
    info = path.stat()
    return [info.st_ino, info.st_size, info.st_mtime_ns]


def content_stamp(path):
    return [*file_stamp(path), file_digest(path)]


def checked_wav(inputs, mix):
    wav = inputs / 'mix.wav'
    if not isinstance(mix, dict) or not mix.get('wav_sha256'):
        raise ValueError('mix.wav has no saved content digest. Record again to measure the audio')
    if wav.resolve() != wav or not wav.is_file() or file_digest(wav) != mix['wav_sha256']:
        raise ValueError('missing, linked or changed mix.wav. Restore the measured file or record again')
    return wav


def capture_files(folder):
    owned = {'contact.png', 'video.mp4', 'preview.mp4', 'mix.wav', 'mix.json', 'review.html', 'capture.json', 'capture-input.json'}
    files = {}
    for path in folder.iterdir():
        if path.name not in owned and not re.fullmatch(r'(?:frame-[0-9]{4,}\.png|hdr-[0-9]{4,}\.(?:pq\.png|exr))', path.name):
            continue
        if not path.is_file() or path.is_symlink():
            raise ValueError(f'not a regular recording file: {path}')
        files[path.name] = file_stamp(path)
    return files


def publication_order(name):
    # Readers must not see a success receipt until the referenced files have arrived.
    return {'video.mp4': 1, 'capture.json': 2}.get(name, 0)


def rollback_capture(journal):
    """Undo only known renames. A second interruption can restart this same operation."""
    folder = journal.parent
    base = folder.parent
    if journal.resolve() != journal or not re.fullmatch(r'capture-[a-z0-9_]+', folder.name):
        raise ValueError(f'invalid recording journal: {journal}')
    plan = json.loads(journal.read_bytes())
    if not isinstance(plan, dict) or plan.get('target') not in ('record', 'probe'):
        raise ValueError(f'invalid recording journal: {journal}')
    target, stage, backup = base / plan['target'], folder / 'media', folder / 'previous'
    if any(path.resolve() != path or not path.is_dir() for path in (target, stage, backup)):
        raise ValueError(f'missing or linked recording directory: {journal}')
    current, pending, saved = map(capture_files, (target, stage, backup))
    # Validate both generations before moving anything. Never use paths supplied by a journal.
    for key, partial in [('new', pending), ('old', saved)]:
        expected = plan.get(key)
        if (not isinstance(expected, dict) or not partial.keys() <= expected.keys()
                or any(partial.get(k, current.get(k)) != v or v is None for k, v in expected.items())):
            raise ValueError(f'changed {key} recording; preserve files and inspect {journal}')
    installed = plan['new'].keys() - pending.keys()
    if (saved.keys() & current.keys()) - installed:
        raise ValueError(f'conflicting recording files; inspect {journal}')
    for name in sorted(installed, key=publication_order, reverse=True):
        (target / name).replace(stage / name)
    for name in sorted(saved, key=publication_order):
        (backup / name).replace(target / name)
    journal.unlink()
    log(f'restored {target}; interrupted media retained in {stage}')
    return dict(restored=str(target), interrupted_media=str(stage))


@contextmanager
def capture_writer(base):
    from .cmd_job import lease
    lock = base / 'record.lock'
    if lock.resolve() != lock:
        raise ValueError(f'linked recording lock: {lock}')
    with lease(lock) as acquired:
        if not acquired:
            raise OSError(f'recording publication in progress: {base}')
        yield [rollback_capture(p) for p in base.glob('capture-*/publish.json')]


def publish_capture(stage, target):
    """Caller holds capture_writer. A new job or failed encode has its own fresh destination."""
    if target.resolve() != target or stage.resolve() != stage:
        raise ValueError('expected unlinked recording directories')
    if not target.exists():
        rename_new(stage, target)
        return
    if target.name.startswith('record-failed-'):
        target.rmdir()  # empty, privately allocated by this attempt
        rename_new(stage, target)
        return
    if target.name not in ('record', 'probe') or stage.parent.parent != target.parent or stage.name != 'media':
        raise ValueError('expected a local recording stage and destination')
    # These names were previously unreserved. Don't adopt unrelated user files on the first recording.
    prior = {}
    meta = target / 'capture.json'
    if meta.exists() or (target / 'capture-input.json').exists():
        if meta.is_symlink() or not meta.is_file():
            raise ValueError(f'unrecognized capture files in {target}')
        prior = json.loads(meta.read_bytes())
        if not isinstance(prior, dict) or prior.get('schema') != 1 or not isinstance(prior.get('evidence'), dict):
            raise ValueError(f'not a Nova recording: {meta}')
    if (target / 'preview.mp4').exists() and not prior.get('evidence', {}).get('preview'):
        raise ValueError('refusing to replace unowned preview.mp4')
    previous, incoming = capture_files(target), capture_files(stage)
    backup = stage.parent / 'previous'
    backup.mkdir()
    journal = stage.parent / 'publish.json'
    tmp = journal.with_suffix('.tmp')
    tmp.write_text(json.dumps(dict(target=target.name, old=previous, new=incoming)), encoding='utf-8')
    tmp.replace(journal)
    try:
        for name in sorted(previous, key=publication_order, reverse=True):
            (target / name).replace(backup / name)
        for name in sorted(incoming, key=publication_order):
            (stage / name).replace(target / name)
        journal.unlink()  # commit; capture_folder removes the private backup only after success
    except BaseException:
        if journal.exists():
            rollback_capture(journal)
        raise


def pcm_signal(path, frames):
    """Check the actual 16-bit encoder input, not the pre-quantization float mix or playback calls."""
    with wave.open(str(path), 'rb') as wav:
        if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth(), wav.getnframes()) != (48000, 2, 2, frames * 800):
            raise ValueError('expected stereo 48 kHz PCM16 mix.wav with 800 samples per channel per frame')
        remaining = frames * 800
        signal = False
        while remaining:
            count = min(48000, remaining)
            block = wav.readframes(count)
            if len(block) != count * 4:
                raise ValueError('truncated mix.wav')
            if not signal and block.count(0) != len(block):
                signal = True
            remaining -= count
        return 'nonzero' if signal else 'silent'


def encode_capture(folder, fps, frames, audio, *, live=None, mux_only=False):
    try:
        if audio:
            try:
                source_signal = pcm_signal(folder / 'mix.wav', frames)
            except (wave.Error, EOFError, ValueError) as exc:
                return '', f'invalid mix.wav: {exc}', None
        video, why, media = encode_mp4(folder, fps, folder / 'mix.wav' if audio else None, live=live, mux_only=mux_only)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return '', str(exc), None
    # Timelines are verifier scratch data, even when an earlier stream check failed.
    if media is not None:
        stamps = media.pop('video_pts_100ns', None)
        media.pop('pcm_windows', None)
        media.pop('pcm_shape', None)
    video_frames = frames // 2 if mux_only and fps == HALF_FPS else frames
    if video and media is not None:
        if type(media.get('frames')) is not int or media['frames'] != video_frames:
            return '', f"decoded MP4 frame count {media.get('frames')} differs from recording ({video_frames})", media
        if (not isinstance(stamps, list) or len(stamps) != video_frames or not all(type(t) is int for t in stamps)
                or stamps[0] != 0):
            return '', 'missing or invalid decoded video timestamps; run nova build', media
        # Times are 100 ns relative to first video PTS. Allow container rounding up to 1 ms.
        for index, stamp in enumerate(stamps):
            if (index and stamp <= stamps[index - 1]) or abs(stamp * fps - index * 10000000) > fps * 10000:
                return '', f'decoded MP4 timing differs at frame {index + 1} (expected {fps} fps)', media
        media['video_timing_checked'] = True
    if video and audio and media is None:
        return '', 'missing decoded MP4 evidence', None
    if video and audio:
        peak, samples = media.get('audio_peak'), media.get('audio_pcm_frames')
        if (type(peak) not in (int, float) or not math.isfinite(peak) or peak < 0
                or type(samples) is not int or samples <= 0):
            return '', 'cannot verify decoded MP4 audio peak or PCM frame count', None
        # A plausible PTS span alone does not prove continuous PCM, especially for silent mixes.
        delta = samples - frames * record_audio.STEP
        media = dict(media, pcm_signal=source_signal, decoded_signal='nonzero' if peak else 'silent',
                     audio_source_frames=frames * record_audio.STEP, audio_pcm_delta_frames=delta)
        if 0 < delta < 1024 and samples % 1024 == 0:
            media['audio_tail_note'] = ('Decoded length is consistent with AAC frame padding. '
                                        'Use mix.wav for exact source length. This does not verify trailing silence.')
        if abs(delta) > record_audio.RATE // 20:
            return '', f'decoded PCM differs from mix.wav by {delta} sample frames (limit 50 ms)', media
        if source_signal == 'silent' and peak:
            return '', 'decoded MP4 has a nonzero signal despite digital silence in mix.wav', media
        if source_signal == 'nonzero' and not peak:
            return '', 'decoded MP4 audio is silent despite nonzero mix.wav; check AAC encoding or retry', media
    return video, why, media


def encoding_evidence(media):
    # Never echo untrusted decoder values (for example NaN) into JSON on failure.
    fields = ('pcm_signal', 'decoded_signal', 'audio_windows', 'encoder', 'encode_progress', 'decode_progress',
              'encode_s', 'decode_s', 'pipeline', 'capture_overlap_s', 'video_encode_s', 'mux_s', 'temporary_video_bytes',
              'audio_source_frames', 'audio_pcm_delta_frames', 'audio_tail_note')
    evidence = {key: media[key] for key in fields if media and key in media}
    if media:
        if media.get('has_audio') is True:
            for key in ('audio_pcm_frames', 'audio_rate', 'audio_channels', 'av_delta_s', 'av_start_delta_s'):
                value = media.get(key)
                if type(value) in (float, int) and math.isfinite(value):
                    evidence[key] = value
        for key in ('width', 'height'):
            if type(media.get(key)) is int and media[key] > 0:
                evidence[key] = media[key]
        if media.get('video_matrix') in ('bt709', 'bt601', 'unknown'):
            evidence['video_matrix'] = media['video_matrix']
    return evidence


def attempt_lock(folder):
    from .cmd_job import lease
    path = folder / 'record.lock'
    if path.resolve() != path:
        raise ValueError(f'linked attempt lock: {path}')
    return lease(path)


def images(stage):
    # One directory snapshot supplies file sizes on Windows and locates optional HDR sidecars.
    files, sidecars = {}, set()
    if stage.is_dir():
        with os.scandir(stage) as entries:
            for entry in entries:
                if not entry.is_file(follow_symlinks=False):
                    continue
                if re.fullmatch(r'frame-[0-9]{4,}\.png', entry.name):
                    files[entry.name] = entry.stat(follow_symlinks=False).st_size
                elif entry.name.startswith('frame-') and entry.name.endswith(('.pq.png', '.exr')):
                    sidecars.add(entry.name)
    return files, sidecars


ATTEMPT_NAME = re.compile(r'(?:record-failed|capture)-[a-z0-9_]+')


def saved_plan(folder):
    pending = folder.name.startswith('capture-')
    manifest = folder / ('attempt.json' if pending else 'capture.json')
    inputs = folder / 'media' if pending else folder
    if (manifest.resolve() != manifest or not manifest.is_file() or inputs.resolve() != inputs
            or not inputs.is_dir() or (folder / 'publish.json').exists()):
        raise ValueError(f'missing, linked or publishing recording: {folder}')
    config = json.loads(manifest.read_bytes())
    if not isinstance(config, dict) or (not pending and (config.get('schema') != 1 or config.get('result') != 'encode-error')):
        raise ValueError('invalid recording metadata')
    return manifest, inputs, config


def encoding_settings(config, pending):
    if pending and (config.get('scope') not in ('encode-only', 'mix-and-encode') or config.get('result') != 'unconfirmed'):
        raise ValueError('capture not ready for encoding')
    frames, fps, audio = (config.get(key) for key in ('frames', 'fps', 'audio'))
    if (type(frames) is not int or frames < 1 or type(fps) is not int or fps < 1
            or type(audio) is not bool or (audio and fps != 60 and not (config.get('stream') and fps == HALF_FPS and frames % 2 == 0))):
        raise ValueError('invalid recording frame count, fps or audio mode')
    return frames, fps, audio


def save_plan(plan, data):
    # A retry directory can contain unrelated files, including a pre-existing capture.tmp.
    stream = tempfile.NamedTemporaryFile(dir=plan.parent, delete=False)
    update = Path(stream.name)
    try:
        with stream:
            stream.write((json.dumps(data, ensure_ascii=False, allow_nan=False) + '\n').encode('utf-8'))
        update.replace(plan)
    finally:
        update.unlink(missing_ok=True)


def capture_intent(project, args):
    if not isinstance(args, list) or not all(isinstance(arg, str) for arg in args) or len(args) < 2:
        return None
    options = {}
    for arg in args[2:]:
        key, separator, value = arg.partition('=')
        if not separator or key in options:
            return None
        if key in ('input', 'audio-checks'):
            path = (project / value).resolve()
            if path == project or not path.is_file():
                return None
            options[key] = ('file', file_digest(path))
        else:
            options[key] = ('value', value)
    return args[0], args[1], tuple(sorted(options.items()))


def supersede_captures(base, intent, replacement):
    """Keep interrupted evidence, but stop reporting it after an equivalent rerun succeeds."""
    for folder in sorted(base.glob('capture-*')):
        if folder == replacement or not folder.is_dir():
            continue
        try:
            with attempt_lock(folder) as acquired:
                if not acquired:
                    continue
                manifest = folder / 'attempt.json'
                if manifest.resolve() != manifest or not manifest.is_file():
                    continue
                data = json.loads(manifest.read_bytes())
                if (not isinstance(data, dict) or data.get('scope') != 'rerun-from-start' or
                        data.get('result') == 'superseded'):
                    continue
                saved = stopped_capture(base.parent, manifest, folder / 'media', data)
                if capture_intent(base.parent, saved['rerun_args']) != intent:
                    continue
                data['result'] = 'superseded'
                data['superseded_by'] = str(replacement / 'capture.json')
                save_plan(manifest, data)
        except (OSError, TypeError, ValueError, json.JSONDecodeError) as exc:
            log(f'cannot close superseded capture {folder}: {exc}')


def confirm_retry(manifest, config, target):
    intent = config.pop('retry_pending')
    if (not isinstance(intent, dict) or target.resolve() != target or not target.is_file()
            or intent.get('stamp') != content_stamp(target)):
        raise ValueError(f'changed retry video, inspect {manifest}')
    config['retry'] = dict(scope=intent.get('scope', 'encode-only'), result=intent.get('result', 'ok'),
                           video=target.name, decoded=intent.get('decoded'))
    receipt = config.pop('mux_input', None)
    save_plan(manifest, config)
    if isinstance(receipt, dict):
        inputs = manifest.parent / 'media' if manifest.name == 'attempt.json' else manifest.parent
        retained = inputs / MUX_SOURCE
        try:
            if retained.is_file() and retained.resolve() == retained and content_stamp(retained) == receipt.get('video'):
                retained.unlink()
        except OSError as exc:
            log(f'verified video saved, cannot remove temporary mux input: {exc}')


def stopped_capture(project, manifest, inputs, data):
    from .cli import normalize
    args, layout = data.get('rerun_args'), data.get('images')
    if (data.get('result') not in ('unconfirmed', 'interrupted', 'error', 'incomplete', 'mix-error')
            or not isinstance(args, list) or args[:2] != ['record', str(project)]
            or not isinstance(layout, dict) or type(layout.get('expected')) is not int
            or not all(isinstance(a, str) and '=' in a for a in args[2:])
            or normalize('record', args[1:]) != args[1:]):
        raise ValueError('invalid saved capture options')
    options = dict(arg.split('=', 1) for arg in args[2:])
    if 'frames' not in options or 'retry' in options:
        raise ValueError('missing recording length or conflicting retry')
    for key, path in frozen_inputs(inputs).items():
        if key in options and (options[key] != path.relative_to(project).as_posix()
                               or path.resolve() != path or not path.is_file()):
            raise ValueError('missing or invalid replay snapshot')
    return dict(manifest=str(manifest), result=data['result'], rerun_args=args,
                image_files=len(images(inputs)[0]), expected_images=layout['expected'])


def frozen_inputs(stage):
    return {'input': stage / 'capture-input.json', 'audio-checks': stage.parent / 'checks.json'}


def check_saved_mix(folder, data, frames):
    raw = folder / 'mix.f32'
    if (data.get('audio') is not True or raw.resolve() != raw or not raw.is_file()
            or raw.stat().st_size != frames * record_audio.BLOCK.size or content_stamp(raw) != data.get('mix_stamp')):
        raise ValueError('missing, linked or changed raw mix')
    if 'audio_usage' in data:
        record_audio.mixer_active(data['audio_usage'], folder, frames, required=True)
    if not isinstance(data.get('timings'), dict):
        raise ValueError('invalid saved mix timings')
    checks = data.get('checks')
    if checks != []:
        record_audio.validate_checks(checks, frames)
    replay = data.get('replay')
    rows = replay.get('results', []) if isinstance(replay, dict) else None
    if not isinstance(rows, list) or not all(isinstance(row, dict) and 'ok' in row and 'frame' in row for row in rows):
        raise ValueError('invalid saved replay results')


def audio_context(saved):
    # Older interrupted plans may lack native counters. Never infer them from a silent WAV.
    return {k: saved[k] for k in ('audio_mode', 'audio_required', 'audio_usage') if k in saved}


def prepare_saved_mix(folder, plan, data):
    # Restart conversion from the closed float stream, never append to a partially written WAV.
    inputs = folder / 'media'
    check_saved_mix(folder, data, data['frames'])
    started = time.monotonic()
    with tempfile.TemporaryDirectory(dir=folder, prefix='mix-') as work:
        mix = record_audio.measure(folder, Path(work), data['frames'], data['checks'], data['replay'].get('results', []),
                                   capture=dict(audio_context(data), stream=True) if data.get('stream') else audio_context(data))
        check_saved_mix(folder, data, data['frames'])
        # A prior conversion may have stopped between renames. Reuse identical outputs only.
        pending = []
        for key in ('wav', 'timeline', 'review'):
            src = Path(mix[key])
            target = inputs / src.name
            if target.resolve() != target or (target.exists() and
                    (not target.is_file() or file_digest(target) != file_digest(src))):
                raise ValueError(f'refusing to replace linked or changed mix output: {target}')
            if not target.exists():
                pending.append((src, target))
            mix[key] = str(target)
        for src, target in pending:
            src.rename(target)
    data.update(scope='encode-only', mix=mix, mix_signal=mix['mix_signal'])
    data['timings']['mix_review_s'] = round(time.monotonic() - started, 3)
    raw_stamp = data.pop('mix_stamp')
    del data['checks']
    save_plan(plan, data)
    # The durable encode-only checkpoint now depends exclusively on the measured WAV.
    raw = folder / 'mix.f32'
    try:
        checked_wav(inputs, mix)
        if raw.resolve() == raw and content_stamp(raw) == raw_stamp:
            raw.unlink()
    except (OSError, ValueError) as exc:
        log(f'keeping temporary float mix: {exc}')
    return mix


def recovery_options(project):
    captures, encodes, confirmed, blocked = [], [], [], []
    for folder in sorted((project / '.nova').iterdir()):
        pending = folder.name.startswith('capture-')
        if (not ATTEMPT_NAME.fullmatch(folder.name) or folder.resolve() != folder or not folder.is_dir()
                or (pending and not (folder / 'record.lock').is_file())
                or (not pending and not (folder / 'capture.json').is_file())):
            continue
        try:
            with attempt_lock(folder) as acquired:
                if not acquired:
                    continue
                manifest, inputs, data = saved_plan(folder)
                target = folder / 'video.mp4'
                if target.exists() or target.is_symlink():
                    if 'retry_pending' in data:
                        encoding_settings(data, pending)
                        confirm_retry(manifest, data, target)
                        confirmed.append(dict(manifest=str(manifest), video=str(target), result=data['retry']['result']))
                    continue
                if pending and data.get('result') == 'superseded':
                    continue
                if pending and data.get('scope') == 'rerun-from-start':
                    captures.append(stopped_capture(project, manifest, inputs, data))
                    continue
                frames, _, audio = encoding_settings(data, pending)
                files, _ = images(inputs)
                if data.get('stream'):
                    if not matching_video(inputs, data):
                        raise ValueError('missing or changed stream, rerun the recording')
                elif len(files) < frames or not all(files.get(f'frame-{i:04d}.png') for i in range(1, frames + 1)):
                    raise ValueError('missing, linked or empty PNG frames')
                prepare = pending and data['scope'] == 'mix-and-encode'
                if prepare:
                    check_saved_mix(folder, data, frames)
                elif audio:
                    saved = data if pending else data.get('evidence')
                    checked_wav(inputs, saved.get('mix' if pending else 'audio') if isinstance(saved, dict) else None)
                resume = 'mix' if prepare else 'mux' if matching_video(inputs, data) else 'encode'
                encodes.append(dict(manifest=str(manifest), frames=frames, audio=audio, resume_from=resume,
                                    retry_args=['record', str(project), 'retry=' + folder.name]))
        except (OSError, ValueError) as exc:
            blocked.append(dict(dir=str(folder), message=str(exc)))
    return dict(pending_captures=captures, pending_encodes=encodes, confirmed_retries=confirmed, blocked=blocked)


def retry_encoding(project, name):
    """Re-encode a failed capture without launching the game or replacing a later recording."""
    if not ATTEMPT_NAME.fullmatch(name):
        raise ValueError('use retry_args from encode-error or record PROJECT recover')
    folder = project / '.nova' / name
    if folder.resolve() != folder or not folder.is_dir():
        raise ValueError('expected an unlinked failed recording directory')

    with attempt_lock(folder) as acquired:
        if not acquired:
            raise OSError(f'recording or retry still active: {folder}')
        return encode_saved(project, folder)


def recording_status(replay, mix, engine_status=None):
    if not isinstance(replay, dict) or (mix is not None and not isinstance(mix, dict)):
        raise ValueError('invalid saved assertion results')
    if replay.get('complete') is False or engine_status == 'replay-incomplete':
        return 'replay-incomplete', 2
    if replay.get('failed') or engine_status == 'replay-failed':
        return 'replay-failed', 2
    if mix and mix.get('failed'):
        return 'audio-check-failed', 2
    return 'ok', 0


def encode_saved(project, folder):
    manifest, inputs, config = saved_plan(folder)
    frames, fps, audio = encoding_settings(config, inputs != folder)

    def source(filename):
        path = inputs / filename
        if path.resolve() != path or not path.is_file() or not path.stat().st_size:
            raise ValueError(f'missing, linked or empty recording input: {path}')
        return path

    target = folder / 'video.mp4'
    if target.exists() or target.is_symlink():
        raise ValueError(f'refusing to replace existing video: {target}')
    if audio and not exe_path(REPO).with_name('nova_mp4.exe').is_file():
        return summary('record', 'not-built', EXIT_ENV, message='nova_mp4.exe is required; run nova build')
    # Only supply the exact sequence to the encoder; never include stray frames from a later run.
    retry_args = ['record', str(project), 'retry=' + folder.name]
    scope = config['scope'] if inputs != folder else 'encode-only'
    if scope == 'mix-and-encode':
        try:
            prepare_saved_mix(folder, manifest, config)
        except OSError as exc:
            return summary('record', 'mix-error', EXIT_ERROR, message=str(exc), scope=scope,
                           manifest=str(manifest), retry_args=retry_args)
        except KeyboardInterrupt:
            return summary('record', 'interrupted', 130, scope=scope, manifest=str(manifest), retry_args=retry_args)
    saved = config if inputs != folder else config.get('evidence', {})
    if not isinstance(saved, dict):
        raise ValueError('invalid recording evidence')
    replay = saved.get('replay') or {}
    mix = saved.get('mix' if inputs != folder else 'audio')
    context = audio_context(saved)
    if 'mix_signal' in saved:
        context['mix_signal'] = saved['mix_signal']
    status, code = recording_status(replay, mix, saved.get('engine_status'))
    wav = checked_wav(inputs, mix) if audio else None
    with tempfile.TemporaryDirectory(dir=folder, prefix='encode-') as work:
        stage = Path(work)

        def link(path):
            try:
                os.link(path, stage / path.name)
            except OSError:
                shutil.copyfile(path, stage / path.name)

        if wav:
            link(wav)
        retained = matching_video(inputs, config)
        if config.get('stream') and not retained:
            raise ValueError('missing or changed stream, rerun the recording')
        if retained:
            link(retained)
            scope = 'mux-only'
            log(f'muxing saved video ({frames} frames) with WAV without simulation or video encoding ...')
        else:
            for index in range(1, frames + 1):
                link(source(f'frame-{index:04d}.png'))
            log(f'encoding {frames} saved frames without simulation ...')
        try:
            video, why, media = encode_capture(stage, fps, frames, audio, mux_only=bool(retained))
            if video and audio:
                checked_wav(inputs, mix)
            if video and retained and not matching_video(inputs, config):
                return summary('record', 'encode-error', EXIT_ERROR, scope=scope, message='saved video or frames changed during mux',
                               dir=str(folder), retry_args=retry_args)
        except KeyboardInterrupt:
            return summary('record', 'interrupted', 130, scope=scope, manifest=str(manifest), retry_args=retry_args)
        if not video:
            if retained and not config.get('stream'):
                # A closed stream can still fail decoding. Avoid an endless retry of the same bitstream.
                config['mux_input']['failed'] = True
                save_plan(manifest, config)
            return summary('record', 'encode-error', EXIT_ERROR, scope=scope, message=why, resume_from='encode',
                           dir=str(folder), retry_args=retry_args, encoding_evidence=encoding_evidence(media), **context)
        # Publish only the finished file, never a partial stream. Windows rename refuses an existing target.
        video_file = stage / 'video.mp4'
        config['retry_pending'] = dict(stamp=content_stamp(video_file), decoded=media, scope=scope, result=status)
        save_plan(manifest, config)
        video_file.rename(target)
        try:
            confirm_retry(manifest, config, target)
        except (OSError, ValueError) as exc:
            return summary('record', 'unconfirmed', EXIT_ERROR, manifest=str(manifest), message=str(exc),
                           next={'recover': ['record', str(project), 'recover']})
    return summary('record', status, code, scope=scope, dir=str(folder), video=str(target), audio=mix, replay=replay,
                   frames=frames, fps=fps, audio_requested=audio, decoded=media, manifest=str(manifest), **context)


def capture(rest, destination):
    if not rest or ("=" in rest[0] and not Path(rest[0]).is_dir()):
        raise ValueError('nova record PROJECT frames=N [fps=60] [audio=auto|1|0] [audio-checks=FILE] [probe=START:END:STEP]')
    project = Path(rest[0]).resolve()
    base = project / '.nova'
    if base.resolve() != base or not (project / 'nova.json').is_file():
        raise ValueError('expected project and unlinked recording directories')
    recover = rest[1:] == ['recover'] and destination is None
    if recover or (base.is_dir() and any(base.glob('capture-*/publish.json'))):
        base.mkdir(exist_ok=True)
        with capture_writer(base) as restored:
            if recover:
                return summary('record', 'ok', 0, scope='recover-publication', recovered=restored,
                               **recovery_options(project))
    if any(a.startswith('retry=') for a in rest[1:]):
        if destination is not None or len(rest) != 2:
            raise ValueError('retry uses the saved recording settings; pass only PROJECT retry=NAME')
        return retry_encoding(project, rest[1][6:])
    opts, passthrough = {}, []
    seen = set()
    for arg in rest[1:]:
        key, sep, value = arg.partition('=')
        if not sep or key in RESERVED:
            raise ValueError('invalid or reserved recording option: ' + arg)
        if key in seen:
            raise ValueError('duplicate recording option: ' + key)
        seen.add(key)
        if key in EXTRA or key in ('frames', 'input'):
            opts[key] = value
        else:
            passthrough.append(arg)
    frames, fps = int(opts.get('frames', 0)), int(opts.get('fps', record_audio.FPS))
    mode = opts.get('audio', DEFAULT_AUDIO)
    if frames < 1 or fps < 1 or mode not in EXTRA['audio'].split('|'):
        raise ValueError('expected positive frames and fps; audio=auto, 0 or 1')
    if 'audio-checks' in opts and mode == '0':
        raise ValueError('audio-checks requires audio; omit audio=0')
    preview = opts.get('preview', 'off')
    if preview not in ('mp3', 'off') or (preview == 'mp3' and (mode == '0' or 'probe' in opts)):
        raise ValueError('preview=mp3 requires a full recording with audio')
    ffmpeg = shutil.which('ffmpeg') if preview == 'mp3' else None
    if preview == 'mp3' and not ffmpeg:
        return summary('record', 'not-built', EXIT_ENV, message='preview=mp3 needs FFmpeg with libmp3lame on PATH. Omit preview to use review.html with WAV.')
    required = mode == '1' or 'audio-checks' in opts or preview == 'mp3'
    optional = mode == 'auto' and not required
    audio = required or optional
    speed = next((a[6:] for a in passthrough if a.startswith('speed=')), '1')
    probe = 'probe' in opts
    pipeline = opts.get('pipeline', 'auto')
    config = json.loads((project / 'nova.json').read_text(encoding='utf-8-sig'))
    render = config.get('render') if isinstance(config, dict) else None
    hdr_mode = next((a[4:] for a in passthrough if a.startswith('hdr=')), render.get('hdr') if isinstance(render, dict) else None)
    can_stream = not probe and pipeline == 'auto' and hdr_mode not in ('on', 'pq')
    storage = opts.get('storage', 'stream' if can_stream else 'auto')
    stream = storage == 'stream'
    if stream and not can_stream:
        raise ValueError('storage=stream requires a full SDR recording with pipeline=auto')
    half_rate = stream and fps == HALF_FPS
    if half_rate and frames % 2:
        raise ValueError('fps=30 needs an even number of 60 Hz simulation frames')
    if audio and ((fps != record_audio.FPS and not half_rate) or (speed not in MIX_SPEEDS and float(speed) != float(MIX_SPEEDS[0]))):
        raise ValueError(MIX_CONTRACT)
    for arg in passthrough:
        if arg.startswith('entry='):
            path = (project / arg[6:]).resolve()
            if not path.is_relative_to(project) or not path.is_file():
                raise ValueError('entry needs a local project file')
    if storage not in EXTRA['storage'].split('|'):
        raise ValueError('expected storage=stream|auto|separate')
    share = not stream and storage == 'auto' and not probe and frames >= SHARE_FROM
    if pipeline not in EXTRA['pipeline'].split('|') or (probe and pipeline != 'auto'):
        raise ValueError('expected pipeline=auto|serial|overlap for full recordings only')
    mp4 = exe_path(REPO).with_name('nova_mp4.exe')
    overlap = not stream and not probe and (pipeline == 'overlap' or (pipeline == 'auto' and mp4.is_file()
                             and not shutil.which('ffmpeg')))
    start, end, step = 1, frames, 2 if half_rate else 1
    if probe:
        parts = opts['probe'].split(':')
        if len(parts) != 3 or not all(p.isascii() and p.isdecimal() for p in parts):
            raise ValueError('probe needs START:END:STEP in simulation frames')
        start, end, step = map(int, parts)
        if not 1 <= start <= end <= frames or not 1 <= step <= 0xffffffff or fps != 60:
            raise ValueError('probe needs 1 <= START <= END <= frames, positive STEP and default fps')
    selected = range(start, end + 1, step)
    checks = record_audio.checks_for(project, opts.get('audio-checks'), frames)
    if not exe_path(REPO).exists():
        return summary('record', 'not-built', EXIT_ENV)
    # Audio probes only write a WAV. Full audio recordings require native verification even with ffmpeg.
    if (audio or overlap or stream) and not probe and not mp4.is_file():
        return summary('record', 'not-built', EXIT_ENV,
                       message='nova_mp4.exe is required for audio verification or overlapped encoding; run nova build')
    out = destination or base / ('probe' if probe else 'record')
    if out.resolve() != out:
        raise ValueError('expected project and unlinked recording directories')
    base.mkdir(exist_ok=True)
    with capture_folder(base) as temp, ExitStack() as jobs:
        if audio:
            passthrough.append('mix=1')
        # Keep caches and logs in place, but never enumerate or delete another run's screenshots.
        stage = temp / 'media'
        stage.mkdir()
        frozen = frozen_inputs(stage)
        if 'input' in opts:
            original = project / opts['input']
            if not original.is_file():
                raise ValueError(f'expected replay file: {original}')
            snapshot = frozen['input']
            shutil.copyfile(original, snapshot)
            passthrough.append('input=' + snapshot.relative_to(project).as_posix())
        # Save the plan BEFORE starting the child. A hard kill can leave partial files but no receipt.
        plan = temp / 'attempt.json'
        if 'audio-checks' in opts:
            frozen['audio-checks'].write_text(json.dumps(checks), encoding='utf-8')
        rerun_args = ['record', str(project)]
        for arg in rest[1:]:
            key = arg.partition('=')[0]
            rerun_args.append(key + '=' + frozen[key].relative_to(project).as_posix() if key in frozen else arg)
        context = dict(audio_mode=mode, audio_required=required, audio_usage=None)
        attempt = dict(scope='rerun-from-start', result='unconfirmed', rerun_args=rerun_args,
                       images=dict(first=start, step=step, expected=len(selected)), **context)

        save_plan(plan, attempt)
        started = time.monotonic()

        def capture_progress():
            if stream:
                return f'RGBA to H.264, {len(selected)} frames planned'
            files, _ = images(stage)
            elapsed = max(0.001, time.monotonic() - started)
            size = sum(files.values())
            return (f'{len(files)}/{len(selected)} SDR files present, {len(files) / elapsed:.2f} files/s, '
                    f'{size / 1048576:.1f} MiB')

        def failed(status, code=EXIT_ERROR, **details):
            details.update(context)
            evidence = dict(attempt, result=status, elapsed_s=round(time.monotonic() - started, 3),
                            image_files=len(images(stage)[0]), **details)
            save_plan(plan, evidence)
            links = {'audio': ['api', 'AudioSystem']} if status == 'mix-error' or 'AudioSystem' in details.get('message', '') else {}
            return summary('record', status, code, manifest=str(plan), rerun_args=rerun_args, next=links,
                           image_files=evidence['image_files'], elapsed_s=evidence['elapsed_s'], **details)

        log(f'capturing {len(selected)} images over {frames} frames, audio={mode}, pending {plan.relative_to(project).as_posix()}')
        try:
            live = None
            if share:
                passthrough.append('share-shots=1')
            if stream:
                live = jobs.enter_context(media_process.DirectVideo(mp4, stage, fps, len(selected)))
            elif overlap:
                live = jobs.enter_context(media_process.LiveVideo(mp4, stage, fps, frames, auto=pipeline == 'auto',
                                                                  may_mux=audio))
            with progress('capture', capture_progress):
                rc, result, err = run_engine(project, ['headless=1', 'hot=0', 'ctl=0', *default_seed(passthrough),
                                                      f'shots={start}:{end}:{step}:frame', 'shots-dir=' + stage.relative_to(project).as_posix(),
                                                      f'frames={frames}', *passthrough], timeout=CAPTURE_IDLE_TIMEOUT,
                                             capture_log=temp / 'engine.stderr.log',
                                             **({'video_pipe': live.writer()} if stream else {}))
            capture_end = time.monotonic()
            capture_s = capture_end - started
            if live:
                live.capture_finished(capture_end)
        except KeyboardInterrupt:
            return failed('interrupted', 130, message='capture interrupted; rerun starts at frame 1')
        except (OSError, subprocess.SubprocessError) as exc:
            return failed('error', message=str(exc))
        # Failed assertions still produce useful, complete frames and mix data.
        replay = (result or {}).get('replay') or {}
        context['audio_usage'] = (result or {}).get('audio_usage')
        if not result or (rc and not (rc == 2 and result.get('result') in ('replay-failed', 'replay-incomplete'))):
            if err:
                (temp / 'engine.stderr.log').write_text(err, encoding='utf-8', newline='')
            reason = err.splitlines()[0] if rc == 124 and err.startswith('timeout after') else f'engine exited ({rc})'
            if err:
                reason += '; see engine.stderr.log next to attempt.json'
            return failed('mix-error' if (result or {}).get('result') == 'mix-error' else 'error',
                           2 if rc == 2 else EXIT_ERROR, engine_exit=rc, script=(result or {}).get('script'),
                           lastCallbackFailure=(result or {}).get('lastCallbackFailure'),
                           error=(result or {}).get('error'), display=(result or {}).get('display'),
                           input_source=opts.get('input'), input=(result or {}).get('input'),
                           gpu_command_errors=(result or {}).get('gpu_command_errors'),
                           message=(result or {}).get('message') or reason)
        # The native capture writes simulation frame numbers directly, including sparse probe selections.
        frames_written, sidecars = images(stage)
        output = (result.get('display') or {}).get('output') or {}
        capture_stats = output.get('capture')
        if stream and (not capture_stats or capture_stats.get('scope') != 'video-sdr-rgba-pipe' or frames_written):
            return failed('incomplete', message='expected direct SDR video readback, check native build')
        if capture_stats and capture_stats.get('scope') in ('shots-sdr-png-readbacks', 'video-sdr-rgba-pipe'):
            if capture_stats.get('frames') != len(selected) or capture_stats.get('first_shifted_request') is not None:
                return failed('incomplete', expected_images=len(selected),
                               captured_frames=len(frames_written), capture=capture_stats,
                               message='SDR readback count or simulation frame differs from requested capture')
            if capture_stats.get('sdr_blit_frames') == 0:
                log('no project SDR blit in captured frames; check present() and display.output.capture')
        if (result.get('sim_frames') != frames or (not stream and (len(frames_written) != len(selected)
                or any(not frames_written.get(f'frame-{i:04d}.png') for i in selected)))):
            return failed('incomplete', expected=frames, frames=result.get('sim_frames'),
                           expected_images=len(selected), captured_frames=len(frames_written))
        png_bytes = sum(frames_written.values())
        if audio:
            try:
                audio = record_audio.mixer_active(context['audio_usage'], stage, frames, required)
            except ValueError as exc:
                return failed('mix-error', script=result.get('script'), message=str(exc))
        if not audio:
            context['mix_signal'] = 'no-mixer' if optional else 'not-requested'
        hdr = {}
        for name in sidecars:
            # Keep HDR sidecars out of the native encoder's frame-*.png sequence.
            match = re.fullmatch(r'frame-([0-9]{4,})(\.pq\.png|\.exr)', name)
            if not match or f'frame-{match[1]}.png' not in frames_written:
                return failed('incomplete', message=f'unmatched HDR sidecar: {name}')
            (stage / name).replace(stage / ('hdr-' + name[6:]))
            hdr[match[2]] = hdr.get(match[2], 0) + 1
        contact = stage / 'contact.png'
        if audio and (stage / 'mix.f32').is_file():
            (stage / 'mix.f32').replace(temp / 'mix.f32')
        prepared = time.monotonic()
        timings = dict(capture_s=round(capture_s, 3), prepare_frames_s=round(prepared - started - capture_s, 3),
                       sdr_png_bytes=png_bytes)
        engine_status = result.get('result')
        if not probe:
            timings['pipeline_requested'] = pipeline
            retry_args = ['record', str(project), 'retry=' + temp.name]
            checkpoint = dict(attempt, scope='encode-only', retry_args=retry_args, frames=frames, fps=fps,
                              audio=audio, timings=timings, replay=replay, engine_status=engine_status,
                              assessment=technical_assessment(), **context)
        mix = None
        closed = False
        try:
            if stream:
                try:
                    _, counts, ended = live.finish()
                except OSError as exc:
                    return failed('error', message=f'video encoder: {exc}')
                timings.update(video_encode_s=round(ended - live.started, 3), stream_frames=counts['frame'],
                               temporary_video_bytes=live.target.stat().st_size)
                live.target.rename(stage / MUX_SOURCE)
                live.mux_input = dict(stream=True, video=content_stamp(stage / MUX_SOURCE), frames=frames, fps=fps)
                checkpoint.update(stream=True, mux_input=live.mux_input)
            if not probe:
                if audio:
                    raw = temp / 'mix.f32'
                    if raw.stat().st_size != frames * record_audio.BLOCK.size:
                        raise OSError('unexpected length of captured 48 kHz stereo mix')
                    checkpoint.update(scope='mix-and-encode', mix_stamp=content_stamp(raw), checks=checks)
                save_plan(plan, checkpoint)
                closed = True
                if audio:
                    mix = prepare_saved_mix(temp, plan, checkpoint)
            elif audio:
                mix = record_audio.measure(temp, stage, frames, checks, replay.get('results', []), selected, capture=context)
        except KeyboardInterrupt:
            if not closed:
                return failed('interrupted', 130, message='capture interrupted; rerun starts at frame 1')
            return summary('record', 'interrupted', 130, scope=checkpoint['scope'], manifest=str(plan), retry_args=retry_args)
        except OSError as exc:
            # File-system failures can be retried from the raw stream. Invalid sample data needs a new run.
            if closed and exc.errno is not None:
                return summary('record', 'mix-error', EXIT_ERROR, message=str(exc), scope='mix-and-encode',
                               manifest=str(plan), retry_args=retry_args)
            return failed('mix-error', message=str(exc))
        if mix:
            context['mix_signal'] = mix['mix_signal']
        if mix and mix['quantized_to_silence']:
            log('float mix is nonzero but PCM16 mix.wav is silent after quantization. Check project gain.')
        timings.setdefault('mix_review_s', round(time.monotonic() - prepared, 3))
        video = ''
        verified_media = None
        if not probe:
            log('finishing overlapped video ...' if live and live.started is not None else 'encoding video ...')
            try:
                video, why, verified_media = encode_capture(stage, fps, frames, audio, live=None if stream else live,
                                                           mux_only=stream)
                if stream and verified_media:
                    verified_media.update(pipeline='stream', encode_progress=counts)
                if video and audio:
                    try:
                        checked_wav(stage, mix)
                    except ValueError as exc:
                        video, why = '', str(exc)
                if video and live and live.mux_input:
                    retained = stage / MUX_SOURCE
                    if content_stamp(retained) == live.mux_input['video']:
                        retained.unlink()
                    else:
                        video, why = '', 'saved video changed during mux'
                jobs.close()  # Stop readers before moving any capture directory, including on early WAV rejection.
            except KeyboardInterrupt:
                return summary('record', 'interrupted', 130, scope='mux-only' if live and live.mux_input else 'encode-only', manifest=str(plan), retry_args=retry_args)
        if share:
            actual = (capture_stats or {}).get('storage') or {}
            timings.update(storage_active=actual.get('active', False), shared_frames=actual.get('shared_frames', 0),
                           shared_png_bytes=actual.get('shared_png_bytes', 0), sharing_skipped=actual.get('sharing_skipped', 0),
                           edit='Shared PNGs are immutable evidence. Replace a file to edit one frame, or use storage=separate.')
        if not probe and not video:
            # A failed or unverifiable bitstream must not look like a finished recording.
            (stage / 'video.mp4').unlink(missing_ok=True)
            out = Path(tempfile.mkdtemp(dir=base, prefix='record-failed-'))
        if video and ffmpeg:
            # Separate preview, never transcode video or feed lossy master audio back to the encoder.
            proc, _ = media_process.run_media([ffmpeg, '-nostdin', '-v', 'error', '-nostats', '-progress', 'pipe:2',
                '-i', 'video.mp4', '-i', 'mix.wav', '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'libmp3lame',
                '-b:a', '192k', 'preview.mp4'], stage, 'MP3 preview', ffmpeg=True)
            if proc.returncode or not (stage / 'preview.mp4').is_file():
                return failed('error', message='MP3 preview failed: ' + proc.stderr[:300], master=str(stage / 'video.mp4'))
            context['preview'] = str(out / 'preview.mp4')
        if video:
            video = str(out / 'video.mp4')
        if mix:
            for key in ('wav', 'timeline', 'review'):
                mix[key] = str(out / Path(mix[key]).name)
        media = dict(**timings, capture='sampled-frames' if probe else 'direct-video' if stream else 'frame-sequence', video_fps=fps if video else None,
                     video_has_audio=bool(audio) if video else None,
                     audio=('aac-and-offline-mix' if video else 'separate-offline-mix') if mix else None)
        if video and verified_media:
            media.update({k: verified_media.get(k) for k in ('video_duration_s', 'audio_duration_s', 'av_delta_s',
                          'av_start_delta_s', 'audio_rate', 'audio_channels', 'audio_pcm_frames', 'audio_peak')})
            media.update(encoding_evidence(verified_media))
            if not audio:
                for key in ('audio_duration_s', 'av_delta_s', 'av_start_delta_s', 'audio_rate', 'audio_channels',
                            'audio_pcm_frames', 'audio_peak'):
                    media.pop(key, None)
            if audio and media['audio_peak'] == 0:
                log('decoded audio track is silent; check project playback, routing and the capture interval')
        if video:
            media['video_timing_checked'] = bool(verified_media and verified_media.get('video_timing_checked'))
            if not media['video_timing_checked']:
                log('MP4 not decoded: build nova_mp4 to verify silent video timing and frame count')
        evidence = dict(frames=frames, dir=str(out), contact=str(out / 'contact.png') if contact.exists() else '', media=media,
                        video=video, audio=mix, coverage=run_coverage(result), replay=replay, captured_frames=len(selected),
                        state_hash=result.get('state_hash'), gpu_command_errors=result.get('gpu_command_errors'),
                        display=result.get('display'), graphics=result.get('graphics'), script=result.get('script'),
                        **context)
        if 'set_at' in result:
            evidence['set_at'] = result['set_at']
        # Suggested reruns consume the frozen plan, not an input file that may have changed since the probe.
        rerun = [str(project), *('input=' + (out / 'capture-input.json').relative_to(project).as_posix()
                                if a.startswith('input=') else a for a in rest[1:] if not a.startswith('probe='))]
        if probe:
            evidence['full_recording_args'] = ['record', *rerun]
            log('sampled PNGs only; use full_recording_args to encode MP4 in a new run')
            evidence['probe'] = dict(start=start, end=end, step=step, last=selected[-1])
            failures = [r['frame'] for r in replay.get('results', []) if not r['ok']]
            if mix and mix['failed']:
                failures.append(mix['first_failure']['frame'])
            if failures:
                first = min(failures)
                evidence['first_failure'] = dict(frame=first, captured=first in selected,
                                                 retry=f'probe={max(1, first-3)}:{min(frames, first+3)}:1')
        elif optional and not audio and video:
            log('audio=auto: no AudioSystem initialized; MP4 has no audio track')
        evidence.update(manifest=str(out / 'capture.json'), input=result.get('input'), input_source=opts.get('input'),
                        input_snapshot=str(out / 'capture-input.json') if 'input' in opts else None)
        if hdr:
            media['hdr_sidecars'] = hdr
        status, code = recording_status(replay, mix, engine_status)
        if not probe and not video:
            evidence['engine_status'] = engine_status
            log(f'the mp4 was not written: {why}')
            status, code = 'encode-error', EXIT_ERROR
            evidence.update(message=why, resume_from='mux' if live and live.mux_input else 'encode', retry_args=['record', str(project), 'retry=' + out.name],
                            encoding_evidence=encoding_evidence(verified_media))
        manifest = dict(schema=1, frames=frames, fps=fps, audio=audio, args=rest[1:], result=status,
                        assessment=technical_assessment(), evidence=evidence)
        if not video and live and live.mux_input:
            manifest['mux_input'] = live.mux_input
            if stream:
                manifest['stream'] = True
        (stage / 'capture.json').write_text(json.dumps(manifest, ensure_ascii=False, allow_nan=False) + '\n',
                                            encoding='utf-8', newline='\n')
        intent = capture_intent(project, rerun_args) if code == 0 else None
        with capture_writer(base):
            publish_capture(stage, out)
            if intent is not None:
                supersede_captures(base, intent, out)
        plan.unlink()
    return summary('record', status, code, **evidence)
