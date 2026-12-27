"""Capture one deterministic stereo mix block per simulation frame, from the native mixer."""
import json
import math
import struct
import wave

from .assessment import technical_assessment
from .project_inputs import file_digest


RATE, FPS = 48000, 60
STEP = RATE // FPS
SAMPLES = STEP * 2
BLOCK = struct.Struct(f'<{SAMPLES}f')
PCM = struct.Struct(f'<{SAMPLES}h')
LIMITS = {'minRms', 'maxRms', 'maxPeak'}


def checks_for(project, name, frames):
    if name is None:
        return []
    path = (project / name).resolve()
    if not path.is_relative_to(project) or not path.is_file():
        raise ValueError('audio-checks needs a JSON file in the project')
    checks = json.loads(path.read_text(encoding='utf-8-sig'))
    return validate_checks(checks, frames)


def validate_checks(checks, frames):
    if not isinstance(checks, list) or not checks:
        raise ValueError('audio-checks must be a non-empty array')
    for check in checks:
        if (not isinstance(check, dict) or set(check) - LIMITS - {'start', 'end'} or not LIMITS.intersection(check)
                or any(type(check.get(k)) is not int for k in ('start', 'end'))
                or not 1 <= check['start'] <= check['end'] <= frames):
            raise ValueError('each audio check needs start..end (1-based inclusive) and minRms, maxRms or maxPeak')
        for k in LIMITS.intersection(check):
            v = check[k]
            if type(v) not in (int, float) or not 0 <= v < math.inf:
                raise ValueError('audio limits must be finite nonnegative numbers')
    return checks


def mixer_active(usage, folder, frames, required=False):
    if not isinstance(usage, dict):
        raise ValueError('missing native AudioSystem usage for capture')
    initializations = usage.get('initializations')
    rendered = usage.get('offline_sample_frames')
    if type(initializations) is not int or type(rendered) is not int:
        raise ValueError('missing native AudioSystem usage for capture')
    filled = usage.get('capture_fill_frames', 0)
    plays = usage.get('plays', 0)
    if (type(filled) is not int or not 0 <= filled <= rendered or type(plays) is not int or plays < 0
            or usage.get('device_open', False) is not False):
        raise ValueError('inconsistent offline AudioSystem usage for capture')
    raw = folder / 'mix.f32'
    if raw.is_symlink():
        raise ValueError('linked capture mix.f32')
    if initializations == rendered == plays == 0 and not raw.exists():
        if required:
            raise ValueError('audio=1 or audio-checks requires an AudioSystem')
        return False
    if initializations < 1 or not 0 < rendered <= frames * STEP or rendered % STEP:
        raise ValueError('inconsistent AudioSystem usage for capture')
    if not raw.is_file() or raw.stat().st_size != frames * BLOCK.size:
        raise ValueError('missing or incomplete captured 48 kHz stereo mix.f32')
    return True


def measure(temp, out, frames, checks, replay_results=(), selected=None, *, capture=None):
    rows = []
    failures = []
    wav = out / 'mix.wav'
    raw = temp / 'mix.f32'
    if raw.stat().st_size != frames * BLOCK.size:
        raise OSError('unexpected length of captured 48 kHz stereo mix')
    zero_block, zero_pcm = bytes(BLOCK.size), bytes(PCM.size)
    with raw.open('rb') as stream, wave.open(str(wav), 'wb') as sink:
        sink.setparams((2, 2, RATE, 0, 'NONE', 'not compressed'))
        for start in range(0, frames, FPS):
            end = min(frames, start + FPS)
            data = stream.read((end - start) * BLOCK.size)
            if len(data) != (end - start) * BLOCK.size:
                raise OSError('missing or truncated audio at frame ' + str(end))
            for frame in range(start + 1, end + 1):
                offset = (frame - start - 1) * BLOCK.size
                # Only exact digital zero. Quiet signals, NaNs and negative zero use the normal conversion.
                if data.startswith(zero_block, offset):
                    rows.append(dict(frame=frame, peak=0.0, rms=0.0, pcm_nonzero=False))
                    sink.writeframesraw(zero_pcm)
                    continue
                samples = BLOCK.unpack_from(data, offset)
                rms = math.sqrt(sum(x*x for x in samples) / SAMPLES)
                if not math.isfinite(rms):
                    raise OSError('non-finite audio at frame ' + str(frame))
                peak = max(map(abs, samples))
                pcm = PCM.pack(*(max(-32768, min(32767, round(x * 32768))) for x in samples))
                rows.append(dict(frame=frame, peak=peak, rms=rms, pcm_nonzero=pcm != zero_pcm))
                sink.writeframesraw(pcm)
    for i, check in enumerate(checks):
        for row in rows[check['start'] - 1:check['end']]:
            if not (check.get('minRms', 0) <= row['rms'] <= check.get('maxRms', math.inf)
                    and row['peak'] <= check.get('maxPeak', math.inf)):
                failures.append(dict(check=i, **row))
                break
    # Digital activity is measured separately on either side of PCM16 rounding.
    def activity(key):
        active = [row['frame'] for row in rows if row[key]]
        return dict(frames=len(active), first=active[0] if active else None, last=active[-1] if active else None)

    raw_activity, pcm_activity = activity('peak'), activity('pcm_nonzero')
    signals = dict(mix_signal='nonzero' if raw_activity['frames'] else 'silent',
                   pcm_signal='nonzero' if pcm_activity['frames'] else 'silent',
                   quantized_to_silence=bool(raw_activity['frames'] and not pcm_activity['frames']),
                   float_activity=raw_activity, pcm_activity=pcm_activity, wav_sha256=file_digest(wav))
    if capture and 'audio_usage' in capture:
        usage = capture['audio_usage']
        rendered = usage['offline_sample_frames']
        signals['leading_unmixed_frames'] = frames - rendered // STEP
        if raw_activity['frames'] and raw_activity['first'] <= signals['leading_unmixed_frames']:
            raise OSError('nonzero mix before the first native AudioSystem block')
        if 'capture_fill_frames' in usage:
            signals['project_sample_frames'] = rendered - usage['capture_fill_frames']
    path = out / 'mix.json'
    timeline = dict(assessment=technical_assessment(), sample_rate=RATE, channels=2, fps=FPS, checks=checks,
                    failures=failures, levels=rows, **signals, **(capture or {}))
    path.write_text(json.dumps(timeline, allow_nan=False) + '\n', encoding='utf-8', newline='\n')
    review = out / 'review.html'
    # Only numeric indices from the replay may enter the HTML (never the project's expressions or values).
    failed_frames = {r['frame'] for r in replay_results if not r['ok'] and type(r['frame']) is int}
    audio_frames = {r['frame'] for r in failures}
    last_image = 0
    for row in rows:
        frame = row['frame']
        if selected is not None and frame not in selected:
            row['held'] = last_image
        else:
            last_image = frame
        if frame in failed_frames:
            row['game'] = True
        if frame in audio_frames:
            row['sound'] = True
    review.write_text(PLAYER.replace('/*levels*/', json.dumps(rows)).replace('/*stream*/false',
                      'true' if (capture or {}).get('stream') else 'false'), encoding='utf-8', newline='\n')
    return dict(**signals, wav=str(wav), timeline=str(path), review=str(review), frames=frames, samples_per_channel=frames * STEP,
                peak=max(r['peak'] for r in rows), silent_frames=frames - raw_activity['frames'],
                checks=len(checks), failed=len(failures), first_failure=min(failures, key=lambda x: x['frame'], default=None))


# All embedded data are finite, numeric frame measurements. The WAV is the playback clock.
PLAYER = '''<!doctype html><meta charset="utf-8"><title>Nova · 回放复核</title>
<style>body{margin:2vh auto;width:min(96vw,1280px);color:#eff;background:#13202b;font:16px system-ui}
img,video{width:100%;max-height:70vh;object-fit:contain}input,audio{width:100%}button{padding:6px 16px}b{color:#94edce}</style>
<video muted hidden playsinline></video><img alt="录制画面" hidden><audio controls src="mix.wav"></audio>
<input type="range" min="1" value="1" aria-label="模拟帧"><button id="prev">上一张</button>
<button id="next">下一张</button> <button id="slow">切换慢放</button> <button id="fail" hidden></button>　<b></b>
<script>
const rows=/*levels*/, el=s=>document.querySelector(s), audio=el('audio'), slider=el('input');
slider.max=rows.length;
const video=el('video'), stream=/*stream*/false;
if(stream){
 video.hidden=false;video.src='video.mp4';
 audio.addEventListener('play',()=>{video.currentTime=audio.currentTime;video.play();});
 audio.onpause=()=>video.pause();audio.onratechange=()=>video.playbackRate=audio.playbackRate;
 audio.onseeking=()=>video.currentTime=audio.currentTime;
}
const images=rows.filter(r=>r.held===undefined).map(r=>r.frame);
const failed=rows.filter(r=>r.game||r.sound), jump=el('#fail');
if(failed.length){
 jump.hidden=false;jump.textContent=`定位失败帧 (${failed.length})`;
 jump.onclick=()=>seek((failed.find(r=>r.frame>current)||failed[0]).frame);
}
let current=0, shown=0;
function show(n){
 n=Math.max(1,Math.min(rows.length,n));if(n===current)return;
 current=n;slider.value=n;const r=rows[n-1];
 const image=el('img'), source=r.held??n;
 if(stream && Math.abs(video.currentTime-audio.currentTime)>.08)video.currentTime=audio.currentTime;
 if(!stream && source && shown!==source){image.src=`frame-${String(source).padStart(4,'0')}.png`;shown=source;}
 image.hidden=stream||!source;
 el('b').textContent=`帧 ${n}/${rows.length}　${source===n?"":source?`本帧未截图，停留在 F${source}`:"本帧未截图"}　浮点峰值 ${r.peak.toPrecision(4)}　RMS ${r.rms.toPrecision(4)}　WAV ${r.pcm_nonzero?"非零":r.peak?"量化为静音":"静音"} ${r.game?"操作断言失败":""} ${r.sound?"音频断言失败":""}`;
}
function seek(n){audio.pause();show(n);audio.currentTime=(current-0.5)/60;}
function tick(){if(!audio.paused){show(1+Math.floor(audio.currentTime*60));requestAnimationFrame(tick);}}
slider.oninput=()=>seek(+slider.value);el('#prev').onclick=()=>seek(images.findLast(n=>n<current)??images[0]);
el('#next').onclick=()=>seek(images.find(n=>n>current)??images[images.length-1]);
el('#slow').onclick=()=>audio.playbackRate=audio.playbackRate===1?0.5:1;
audio.onplay=tick;audio.onseeked=()=>show(1+Math.floor(audio.currentTime*60));audio.onended=()=>show(rows.length);
const first=failed.length?failed[0].frame:images[0];show(first);
if(first>1){if(audio.readyState)seek(first);else audio.onloadedmetadata=()=>seek(first);}
</script>'''
