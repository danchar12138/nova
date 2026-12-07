"""nova record <project> frames=N [fps=60] [key=value ...]: a PNG sequence, a contact sheet (for AI reviewers) and an H.264 mp4 (for people).

Runs the engine headless and deterministic (seed=1, fixed 1/60 s steps) so a recording is repeatable. Output goes to
<project>/.nova/record/: frame-0001.png ..., contact.png (every frame as a labelled grid) and video.mp4 (encoded by nova_mp4.exe with the Windows Media Foundation H.264 encoder; ffmpeg is used instead when it is on PATH).
Extra key=value arguments are passed to `nova run` (for example input=replays/move-right.json).
"""
import shutil
import subprocess
from pathlib import Path

from .common import EXIT_ENV, EXIT_ERROR, EXIT_USAGE, REPO, log, summary
from .engine_run import exe_path, run_engine


def main(args):
    rest = list(args.rest)
    if not rest or "=" in rest[0]:
        log("usage: nova record <project> frames=N [fps=60] [key=value ...]")
        return summary("record", "usage-error", EXIT_USAGE)
    project = Path(rest.pop(0)).resolve()
    frames, fps, passthrough = None, 60, []
    for a in rest:
        if a.startswith("frames="):
            frames = int(a.split("=", 1)[1])
        elif a.startswith("fps="):
            fps = int(a.split("=", 1)[1])
        else:
            passthrough.append(a)
    if not frames or frames < 1:
        log("nova record needs frames=N (N >= 1)")
        return summary("record", "usage-error", EXIT_USAGE)
    if not exe_path(REPO).exists():
        log("build the engine first: nova build")
        return summary("record", "not-built", EXIT_ENV)
    shots = project / ".nova" / "shots"
    for old in shots.glob("contact*.png"):
        old.unlink()
    rc, result, err = run_engine(project, ["headless=1", "hot=0", "ctl=0", "seed=1", f"shots=1:{frames}:1", f"frames={frames}", *passthrough])
    if rc != 0 or not result:
        log(f"the engine run failed (exit {rc}): {err[-600:]}")
        return summary("record", "error", EXIT_ERROR, exit_code=rc)
    out = project / ".nova" / "record"
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    frames_written = sorted(p for p in shots.glob("contact-*.png") if p.stem != "contact")
    for i, p in enumerate(frames_written, 1):
        shutil.copyfile(p, out / f"frame-{i:04d}.png")
    contact = shots / "contact.png"
    if contact.exists():
        shutil.copyfile(contact, out / "contact.png")
    video = ""
    if frames_written:
        target = out / "video.mp4"
        ffmpeg = shutil.which("ffmpeg")
        mp4 = exe_path(REPO).with_name("nova_mp4.exe")
        if ffmpeg:
            proc = subprocess.run([ffmpeg, "-y", "-loglevel", "error", "-framerate", str(fps), "-i", str(out / "frame-%04d.png"),
                                   "-c:v", "libx264", "-pix_fmt", "yuv420p", str(target)], capture_output=True, text=True)
            ok, why = proc.returncode == 0, proc.stderr.strip()[:300]
        elif mp4.exists():
            proc = subprocess.run([str(mp4), str(out), str(target), "--fps", str(fps)], capture_output=True, text=True)
            ok, why = proc.returncode == 0, (proc.stdout.strip() or proc.stderr.strip())[:300]
        else:
            ok, why = False, "nova_mp4.exe is missing; run nova build"
        if ok:
            video = str(target)
        else:
            log(f"the mp4 was not written: {why}")
    return summary("record", "ok", 0, frames=len(frames_written), dir=str(out), contact=str(out / "contact.png"), video=video)
