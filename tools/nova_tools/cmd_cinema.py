"""Fixed-time reference requests with HDR captures, provenance and verified resumable frames."""
import hashlib
import json
import math
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time

from .cmd_record import encode_mp4
from .contracts import Parser, UsageError, read_json
from .common import EXIT_ENV, EXIT_ERROR, EXIT_USAGE, REPO, log, summary
from .engine_run import exe_path, run_engine
from .project_inputs import EXCLUDED_ROOTS, file_digest, inventory
from .version import source_version


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf8")).hexdigest()


def save_manifest(out, manifest):
    temporary = out / "cinema.json.tmp"
    target = out / "cinema.json"
    if temporary.is_symlink() or target.is_symlink():
        raise UsageError("cinema manifest cannot follow a link")
    temporary.write_bytes((json.dumps(manifest, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode("utf8"))
    temporary.replace(target)


def frame_time(settings, index):
    return f'{settings["start"] + index / settings["fps"]:.9f}'


def verify_frames(out, manifest):
    frames = manifest.get("frames")
    if not isinstance(frames, list) or len(frames) > manifest["settings"]["frames"]:
        raise UsageError("invalid cinema frame history")
    for index, row in enumerate(frames):
        if not isinstance(row, dict) or row.get("seconds") != float(frame_time(manifest["settings"], index)):
            raise UsageError("inconsistent cinema frame ordering")
        wanted = {"png": f"frame-{index + 1:04d}.png"}
        if manifest["settings"]["hdr"] == "scrgb":
            wanted["exr"] = f"frame-{index + 1:04d}.exr"
        if set(row.get("files", {})) != set(wanted):
            raise UsageError("missing cinema frame formats")
        for kind, name in wanted.items():
            entry = row["files"][kind]
            path = out / name
            if (not isinstance(entry, dict) or entry.get("file") != name or path.is_symlink() or
                    not path.is_file() or entry.get("sha256") != file_digest(path)):
                raise UsageError("saved cinema frame has changed: " + name)
    video = manifest.get("video")
    if video:
        path = out / "video.mp4"
        if video.get("file") != path.name or path.is_symlink() or not path.is_file() or video.get("sha256") != file_digest(path):
            raise UsageError("saved cinema video has changed")
    return len(frames)


def capture_files(project, result, hdr, resolution):
    from PIL import Image
    selected = {}
    for value in result.get("shots", []):
        path = Path(value)
        extension = path.suffix.lower()
        kind = "png" if extension == ".png" and not path.name.endswith(".pq.png") else "exr" if extension == ".exr" else None
        if kind is None:
            continue
        if (not path.is_absolute() or not path.resolve().is_relative_to(project / ".nova") or
                path.is_symlink() or not path.is_file() or path.stat().st_size == 0):
            raise UsageError("cinema needs nonempty engine-internal captures")
        selected[kind] = path
    if "png" not in selected or hdr == "scrgb" and "exr" not in selected:
        raise UsageError("engine did not produce the requested PNG/HDR captures")
    with Image.open(selected["png"]) as image:
        image.load()
        if image.size != tuple(map(int, resolution.split("x"))):
            raise UsageError("capture resolution differs from the request")
    if hdr == "scrgb" and selected["exr"].read_bytes()[:4] != bytes.fromhex("762f3101"):
        raise UsageError("HDR capture has an invalid OpenEXR signature")
    return {kind: path for kind, path in selected.items() if kind == "png" or hdr == "scrgb"}


def command_parser():
    parser = Parser(prog="nova cinema", description=__doc__, allow_abbrev=False)
    parser.add_argument("project", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--frames", type=int, default=1)
    parser.add_argument("--fps", type=int, default=24)
    parser.add_argument("--start", type=float, default=0)
    parser.add_argument("--spp", type=int, default=256)
    parser.add_argument("--spf", type=int, default=0)
    parser.add_argument("--res", default="1280x720")
    parser.add_argument("--hdr", choices=("scrgb", "off"), default="scrgb", help="preserve scRGB display-linear EXR alongside PNG, default scrgb")
    parser.add_argument("--timeout", type=float, default=0, help="per-frame wall-clock timeout in seconds, 0 means unlimited")
    parser.add_argument("--resume", action="store_true", help="verify inputs and existing captures before continuing this exact job (核实已有帧，断点续渲，接着出图)")
    parser.add_argument("--video", action="store_true")
    return parser


def main(args):
    parser = command_parser()
    if args.rest in (["-h"], ["--help"]):
        parser.print_help(file=sys.stderr)
        return summary("cinema", "help", 0)
    out = manifest = None
    try:
        opts = parser.parse_args(args.rest)
        if (not 1 <= opts.frames <= 9999 or not 1 <= opts.fps <= 240 or not 1 <= opts.spp <= 0xffffffff
                or not 0 <= opts.spf <= opts.spp or not math.isfinite(opts.start) or opts.start < 0
                or not math.isfinite(opts.timeout) or opts.timeout < 0
                or not re.fullmatch(r"[1-9]\d{0,4}x[1-9]\d{0,4}", opts.res)
                or any(value > 16384 for value in map(int, opts.res.split("x")))
                or opts.video and opts.frames < 2):
            raise UsageError("invalid cinema settings; see nova cinema --help")
        project, out = opts.project.resolve(), opts.out.resolve()
        if opts.out.is_symlink() or out == project or out == REPO or out in project.parents:
            raise UsageError("output must be a dedicated directory")
        if opts.resume and not out.is_dir() or not opts.resume and out.exists():
            raise UsageError("use a new output directory, or --resume for an existing v2 job")
        config = read_json(project / "nova.json")
        if config.get("cinema") is not True:
            raise UsageError('project must consume CinemaSequence.requestedTime and set "cinema": true')
        settings = {key: getattr(opts, key) for key in ("frames", "fps", "start", "spp", "spf", "res", "hdr", "video")}
        timestamps = [frame_time(settings, index) for index in range(opts.frames)]
        if len(set(timestamps)) != len(timestamps) or any(not math.isfinite(float(value)) for value in timestamps):
            raise UsageError("frame times must remain finite and distinguishable at nanosecond text precision")
        if not exe_path().is_file():
            return summary("cinema", "not-built", EXIT_ENV)
        version = source_version()
        binary = json.loads(subprocess.check_output([str(exe_path()), "version"], timeout=15))
        if binary.get("version") != version:
            return summary("cinema", "rebuild-required", EXIT_ENV, source=version, binary=binary.get("version"))
        inputs = {"project": inventory(project, exclude=(out,)), "library": inventory(REPO / "engine"),
                  "binary_sha256": file_digest(exe_path()), "version": version}
        identity = fingerprint({"settings": settings, "inputs": inputs, "project": str(project)})
        if opts.resume:
            saved = read_json(out / "cinema.json")
            if (not isinstance(saved, dict) or saved.get("schema") != 2 or saved.get("identity") != identity
                    or saved.get("inputs") != inputs or saved.get("settings") != settings):
                raise UsageError("resume inputs or settings differ. Preserve this job and choose a new output directory")
            verify_frames(out, saved)
            manifest = saved
        else:
            out.mkdir(parents=True, exist_ok=False)
            manifest = {"schema": 2, "identity": identity, "project": str(project), "settings": settings,
                        "inputs": inputs, "excluded_project_roots": list(EXCLUDED_ROOTS),
                        "dependency_scope": "project-owned files, engine library and executable, with installed packages and other external dependencies outside full coverage",
                        "requested_render_mode": "reference", "integrator_confirmation": "project-owned with independent verification pending",
                        "exr_encoding": "scRGB display-linear Rec.709, 1.0 = 80 nits, including project exposure and tone mapping",
                        "independent_evaluation": False, "frames": [], "attempts": [], "result": "incomplete"}
            save_manifest(out, manifest)
        resumed = len(manifest["frames"])
        for index in range(resumed, opts.frames):
            seconds = timestamps[index]
            flags = ["headless=1", "hot=0", "ctl=0", "seed=1", "mode=reference", "upscaler=off", "framegen=1x",
                     "hdr=on" if opts.hdr == "scrgb" else "hdr=off", f"view=cinema@{seconds}", "autoshot=2",
                     f"spp={opts.spp}", f"spf={opts.spf}", f"res={opts.res}"]
            start = time.monotonic()
            rc, result, stderr = run_engine(project, flags, timeout=opts.timeout or None)
            log_name = f"attempt-{len(manifest['attempts']) + 1:06d}.log"
            if (out / log_name).is_symlink():
                raise UsageError("cinema log cannot follow a link")
            (out / log_name).write_bytes(stderr.encode("utf8"))
            attempt = {"frame": index + 1, "flags": flags, "engine_exit": rc, "engine_result": result,
                       "timeout_seconds": opts.timeout, "elapsed_s": round(time.monotonic() - start, 4), "log": log_name}
            manifest["attempts"].append(attempt)
            manifest["result"] = "incomplete"
            save_manifest(out, manifest)
            result = result or {}
            if (rc != 0 or result.get("exit") != 0 or result.get("result") != "ok" or result.get("frames", 0) < 2
                    or result.get("script", {}).get("faulted") is not False or result.get("deterministic") is not True
                    or result.get("validation", {}).get("errors") != 0):
                manifest["result"] = "failed"
                manifest["failure"] = {"kind": "engine_execution", "frame": index + 1}
                save_manifest(out, manifest)
                return summary("cinema", "capture-failed", EXIT_ERROR, engine_exit=rc, frame=index + 1,
                               completed_frames=len(manifest["frames"]), manifest=str(out / "cinema.json"))
            current = {"project": inventory(project, exclude=(out,)), "library": inventory(REPO / "engine"),
                       "binary_sha256": file_digest(exe_path()), "version": source_version()}
            if current != inputs:
                raise UsageError("cinema inputs changed during rendering; keep this evidence and start a new job")
            captures = capture_files(project, result, opts.hdr, opts.res)
            files = {}
            for kind, source in captures.items():
                target = out / f"frame-{index + 1:04d}.{kind}"
                if target.is_symlink():
                    raise UsageError("cinema frame cannot follow a link")
                shutil.copyfile(source, target)
                files[kind] = {"file": target.name, "sha256": file_digest(target)}
            manifest["frames"].append({"seconds": float(seconds), "files": files, "attempt": len(manifest["attempts"])})
            manifest.pop("failure", None)
            save_manifest(out, manifest)
            log(f"cinema {index + 1}/{opts.frames} at {seconds}s, completed evidence saved")
        if opts.video and not manifest.get("video"):
            video, why, _ = encode_mp4(out, opts.fps)
            if not video:
                raise OSError("video encoding failed: " + why)
            manifest["video"] = {"file": "video.mp4", "sha256": file_digest(Path(video))}
        verify_frames(out, manifest)
        manifest["result"] = "complete"
        manifest.pop("failure", None)
        save_manifest(out, manifest)
        return summary("cinema", "ok", 0, frames=opts.frames, completed_frames=len(manifest["frames"]),
                       resumed_frames=resumed, manifest=str(out / "cinema.json"),
                       video=str(out / "video.mp4") if opts.video else None, independent_evaluation=False)
    except UsageError as exc:
        log(str(exc))
        if manifest is not None:
            manifest["result"] = "failed"
            manifest["failure"] = {"kind": "inputs_or_capture", "message": str(exc)}
            try:
                save_manifest(out, manifest)
            except (OSError, UsageError):
                pass
        return summary("cinema", "usage-error", EXIT_USAGE, message=str(exc),
                       manifest=str(out / "cinema.json") if manifest is not None else None)
    except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError) as exc:
        log(str(exc))
        if manifest is not None:
            manifest["result"] = "failed"
            manifest["failure"] = {"kind": "execution", "message": str(exc)}
            try:
                save_manifest(out, manifest)
            except (OSError, UsageError):
                pass
        return summary("cinema", "error", EXIT_ERROR, message=str(exc),
                       manifest=str(out / "cinema.json") if manifest is not None else None)
