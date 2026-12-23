"""Capture one deterministic stereo mix block per simulation frame, through public TS APIs."""
import json
import math
import struct
import wave

from .assessment import technical_assessment


SAMPLES = 800 * 2
BLOCK = struct.Struct('<1600f')
PCM = struct.Struct('<1600h')
LIMITS = {'minRms', 'maxRms', 'maxPeak'}


def checks_for(project, name, frames):
    if name is None:
        return []
    path = (project / name).resolve()
    if not path.is_relative_to(project) or not path.is_file():
        raise ValueError('audio-checks needs a JSON file in the project')
    checks = json.loads(path.read_text(encoding='utf-8-sig'))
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


def entry_option(project, temp, frames, optional=False):
    config = json.loads((project / 'nova.json').read_text(encoding='utf-8-sig'))
    entry = (project / config.get('entry', 'src/main.ts')).resolve()
    if not entry.is_relative_to(project) or not entry.is_file():
        raise ValueError('audio recording needs a local entry module')
    source = json.dumps('../../' + entry.relative_to(project).as_posix())
    folder = temp.relative_to(project).as_posix()
    # Batch at most a second per file; do not retain a whole recording on the JS heap.
    code = f'''import {source};
import {{ AudioSystem, onFrameEnd, time }} from "nova";
import {{ writeFile }} from "nova/fs";
let previous: AudioSystem | undefined;
let expected = 0;
const chunk = new Float32Array(60 * 1600);
onFrameEnd((dt) => {{
    const audio = AudioSystem.current;
    if (Math.abs(dt - 1/60) > 1e-7) throw new Error("record needs 60 Hz simulation");
    const offset = ((time.frame - 1) % 60) * 1600;
    if (audio) {{
        if (previous !== audio) expected = 0;
        if (audio.hasDevice || audio.renderedFrames !== expected) throw new Error("record needs exclusive offline audio.render");
        const samples = audio.render(800);
        if (samples.length !== 1600) throw new Error("short offline audio block");
        chunk.set(samples, offset);
        expected += 800;
        previous = audio;
    }} else {{
        chunk.fill(0, offset, offset + 1600);
        if (time.frame === {frames} && {"false" if optional else "true"}) throw new Error("record audio=1 needs an AudioSystem");
    }}
    if (time.frame % 60 === 0 || time.frame === {frames}) {{
        writeFile("{folder}/" + time.frame + ".f32", chunk.subarray(0, offset + 1600));
    }}
}});
'''
    (temp / 'entry.ts').write_text(code, encoding='utf-8', newline='\n')
    return 'entry=' + folder + '/entry.ts'


def measure(temp, out, frames, checks, replay_results=(), selected=None):
    rows = []
    failures = []
    wav = out / 'mix.wav'
    with wave.open(str(wav), 'wb') as sink:
        sink.setparams((2, 2, 48000, 0, 'NONE', 'not compressed'))
        for start in range(0, frames, 60):
            end = min(frames, start + 60)
            data = (temp / f'{end}.f32').read_bytes()
            if len(data) != (end - start) * BLOCK.size:
                raise OSError('missing or truncated audio at frame ' + str(end))
            for frame, samples in enumerate(BLOCK.iter_unpack(data), start + 1):
                rms = math.sqrt(sum(x*x for x in samples) / SAMPLES)
                if not math.isfinite(rms):
                    raise OSError('non-finite audio at frame ' + str(frame))
                peak = max(map(abs, samples))
                rows.append(dict(frame=frame, peak=peak, rms=rms))
                sink.writeframesraw(PCM.pack(*(max(-32768, min(32767, round(x * 32768))) for x in samples)))
    for i, check in enumerate(checks):
        for row in rows[check['start'] - 1:check['end']]:
            if not (check.get('minRms', 0) <= row['rms'] <= check.get('maxRms', math.inf)
                    and row['peak'] <= check.get('maxPeak', math.inf)):
                failures.append(dict(check=i, **row))
                break
    path = out / 'mix.json'
    path.write_text(json.dumps(dict(assessment=technical_assessment(), sample_rate=48000, channels=2, fps=60, checks=checks, failures=failures,
                                    levels=rows), allow_nan=False) + '\n', encoding='utf-8', newline='\n')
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
    review.write_text(PLAYER.replace('/*levels*/', json.dumps(rows)), encoding='utf-8', newline='\n')
    return dict(wav=str(wav), timeline=str(path), review=str(review), frames=frames, samples_per_channel=frames * 800,
                peak=max(r['peak'] for r in rows), silent_frames=sum(r['peak'] == 0 for r in rows),
                checks=len(checks), failed=len(failures), first_failure=min(failures, key=lambda x: x['frame'], default=None))


# All embedded data are finite, numeric frame measurements. The WAV is the playback clock.
PLAYER = '''<!doctype html><meta charset="utf-8"><title>Nova · 回放复核</title>
<style>body{margin:2vh auto;width:min(96vw,1280px);color:#eff;background:#13202b;font:16px system-ui}
img{width:100%;max-height:70vh;object-fit:contain}input,audio{width:100%}button{padding:6px 16px}b{color:#94edce}</style>
<img alt="录制画面" hidden><audio controls src="mix.wav"></audio>
<input type="range" min="1" value="1" aria-label="模拟帧"><button id="prev">上一张</button>
<button id="next">下一张</button> <button id="slow">切换慢放</button> <button id="fail" hidden></button>　<b></b>
<script>
const rows=/*levels*/, el=s=>document.querySelector(s), audio=el('audio'), slider=el('input');
slider.max=rows.length;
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
 if(source && shown!==source){image.src=`frame-${String(source).padStart(4,'0')}.png`;shown=source;}
 image.hidden=!source;
 el('b').textContent=`帧 ${n}/${rows.length}　${source===n?"":source?`本帧未截图，停留在 F${source}`:"本帧未截图"}　峰值 ${r.peak.toFixed(4)}　RMS ${r.rms.toFixed(4)} ${r.game?"操作断言失败":""} ${r.sound?"音频断言失败":""}`;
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
