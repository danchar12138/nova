"""Fixed-time renderer for project camera sequences (one converged DXR capture per output frame)."""
import argparse
import hashlib
import json
import math
from pathlib import Path
import re
import shutil
import sys
import tempfile

from .cmd_record import encode_mp4
from .common import EXIT_ENV, EXIT_ERROR, EXIT_USAGE, REPO, log, summary
from .engine_run import exe_path, run_engine


def main(args):
    parser = argparse.ArgumentParser(prog="nova cinema", exit_on_error=False)
    parser.add_argument("project", type=Path, nargs="?")
    parser.add_argument("--out", type=Path)
    parser.add_argument("--frames", type=int, default=1)
    parser.add_argument("--fps", type=int, default=24)
    parser.add_argument("--start", type=float, default=0)
    parser.add_argument("--spp", type=int, default=256)
    parser.add_argument("--spf", type=int, default=0)
    parser.add_argument("--res", default="1280x720")
    parser.add_argument("--video", action="store_true")
    if args.rest in (["-h"], ["--help"]):
        parser.print_help(file=sys.stderr)
        return summary("cinema", "help", 0)
    try:
        opts, unknown = parser.parse_known_args(args.rest)
        if (unknown or not opts.project or not opts.out or not 1 <= opts.frames <= 9999 or not 1 <= opts.fps <= 240
            or not 1 <= opts.spp <= 65536 or not 0 <= opts.spf <= opts.spp or not math.isfinite(opts.start) or opts.start < 0
            or not re.fullmatch(r"[1-9]\d{0,3}x[1-9]\d{0,3}", opts.res) or (opts.video and opts.frames < 2)):
            raise ValueError("see nova cinema --help; --out must name a new directory")
        project, out = opts.project.resolve(), opts.out.resolve()
        if out.exists():
            raise ValueError("output exists; supply a new directory")
        config = json.loads((project / "nova.json").read_text(encoding="utf-8"))
        if config.get("cinema") is not True:
            raise ValueError('project must consume CinemaSequence.requestedTime and set "cinema": true in nova.json')
    except (argparse.ArgumentError, ValueError, OSError, AttributeError) as exc:
        log(str(exc))
        return summary("cinema", "usage-error", EXIT_USAGE)
    if not exe_path(REPO).is_file():
        return summary("cinema", "not-built", EXIT_ENV)

    try:
        out.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".cinema-", dir=out.parent) as temporary:
            staging = Path(temporary) / "output"
            staging.mkdir()
            frames = []
            for index in range(opts.frames):
                seconds = f"{opts.start + index / opts.fps:.9f}"
                rc, result, stderr = run_engine(project, ["headless=1", "hot=0", "ctl=0", "seed=1",
                    "mode=reference", f"view=cinema@{seconds}", "autoshot=2", f"spp={opts.spp}",
                    f"spf={opts.spf}", f"res={opts.res}"])
                shots = (result or {}).get("shots", [])
                png = next((Path(path) for path in shots if Path(path).suffix.lower() == ".png"), None)
                if rc or not result or result.get("script", {}).get("faulted") is not False or not png or not png.is_file():
                    log(stderr[-1600:])
                    return summary("cinema", "capture-failed", EXIT_ERROR, engine_exit=rc, frame=index + 1)
                target = staging / f"frame-{index + 1:04d}.png"
                shutil.copyfile(png, target)
                frames.append({"seconds": float(seconds), "file": target.name, "sha256": hashlib.sha256(target.read_bytes()).hexdigest()})
                log(f"cinema {index + 1}/{opts.frames} at {seconds}s")
            if opts.video:
                video, why = encode_mp4(staging, opts.fps)
                if not video:
                    log(why)
                    return summary("cinema", "encode-failed", EXIT_ERROR)
            (staging / "cinema.json").write_text(json.dumps({"project": project.name, "fps": opts.fps, "spp": opts.spp,
                "resolution": opts.res, "frames": frames}, indent=2) + "\n", encoding="utf-8")
            if out.exists():
                raise FileExistsError(out)
            staging.rename(out)
    except OSError as exc:
        log(str(exc))
        return summary("cinema", "io-error", EXIT_ERROR)
    return summary("cinema", "ok", 0, frames=opts.frames, manifest=str(out / "cinema.json"),
                   video=str(out / "video.mp4") if opts.video else None)
