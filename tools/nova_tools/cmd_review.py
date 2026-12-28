"""Report declared settings, runtime measurements and project-defined acceptance evidence.

Static inventory does not infer resource lifetime, visual quality or a required architecture.
Warnings and errors come from runtime diagnostics or explicit project conditions.
JSON goes to stdout and progress to stderr. A failed engine run remains a failure.
"""
import json
import struct
import time
from pathlib import Path

from .contracts import read_json
from .assessment import run_coverage
from .common import EXIT_ENV, EXIT_ERROR, EXIT_USAGE, REPO, log, summary
from .engine_run import EngineStartError, RunningEngine, default_seed, exe_path, run_engine
from .visual_review import shot_findings

EXIT_REVIEW = 3
SEVERITY_ORDER = {"error": 0, "warn": 1, "info": 2}
DOC_PERF = "tools/nova_tools/cmd_bench.py"
DOC_TOP = "tools/nova_tools/cmd_review.py"


class Finding:
    def __init__(self, id, severity, what, why, fix, doc, where=None):
        self.id, self.severity, self.what, self.why, self.fix, self.doc = id, severity, what, why, fix, doc
        self.where = where or []

    def as_dict(self):
        d = {"id": self.id, "severity": self.severity, "what": self.what, "why": self.why, "fix": self.fix, "doc": self.doc}
        if self.where:
            d["where"] = self.where
        return d


class Review:
    def __init__(self):
        self.findings = []
        self.metrics = {}

    def add(self, *args, **kwargs):
        self.findings.append(Finding(*args, **kwargs))


# ----------------------------------------------------------------------------------------------------------------------------------
# Static scan
# ----------------------------------------------------------------------------------------------------------------------------------

def project_sources(project):
    src = project / "src"
    files = sorted(src.rglob("*.ts")) if src.exists() else []
    return [f for f in files if ".nova" not in f.parts and not f.name.endswith(".d.ts")]


def image_size(path):
    """(width, height) of a PNG or JPEG file from its header, or None."""
    try:
        with open(path, "rb") as f:
            head = f.read(32)
            if head[:8] == b"\x89PNG\r\n\x1a\n":
                return struct.unpack(">II", head[16:24])
            if head[:2] == b"\xff\xd8":
                f.seek(2)
                while True:
                    marker = f.read(4)
                    if len(marker) < 4 or marker[0] != 0xFF:
                        return None
                    kind, length = marker[1], struct.unpack(">H", marker[2:4])[0]
                    if kind in (0xC0, 0xC1, 0xC2):
                        h, w = struct.unpack(">HH", f.read(5)[1:5])
                        return w, h
                    f.seek(length - 2, 1)
    except (OSError, struct.error):
        return None
    return None


def static_scan(project, review, config):
    """Inventory inputs without assigning defects from source-code patterns."""
    render = config.get("render", {})
    review.metrics["source_files"] = len(project_sources(project))
    review.metrics["declared_render"] = dict(render) if isinstance(render, dict) else {}
    review.metrics["test_files"] = len(list((project / "tests").rglob("*.test.ts")))
    review.metrics["replay_files"] = len(list((project / "replays").glob("*.json")))
    images = []
    for path in sorted(project.rglob("*")):
        if path.suffix.lower() not in (".png", ".jpg", ".jpeg") or any(
                part in {".nova", ".git", "node_modules"} for part in path.relative_to(project).parts):
            continue
        size = image_size(path)
        if size:
            images.append({"path": path.relative_to(project).as_posix(), "width": size[0], "height": size[1]})
    # On-disk dimensions do not establish compression, mip count or GPU residency.
    review.metrics["image_files"] = images


# ----------------------------------------------------------------------------------------------------------------------------------
# Run and read the data
# ----------------------------------------------------------------------------------------------------------------------------------

GATHER = r"""(()=>{
const r=globalThis.__novaRenderer; if(!r) return null;
return {mode:r.mode,upscaler:r.upscaler,quality:r.quality,denoiser:r.denoiser,frameGeneration:r.frameGeneration,
 renderScale:r.renderScale,frameBudget:r.frameBudget,width:r.width,height:r.height,
 renderWidth:r.renderWidth,renderHeight:r.renderHeight,
 graphics:r.graphicsSnapshot(),scene:r.sceneSnapshot(0,100),info:Object.assign({},r.info),vm:Object.assign({},r.videoMemory)};
})()"""


def poll_frame(ctl, target, deadline):
    while time.time() < deadline:
        if ctl.call("time.get").get("frame", 0) >= target:
            return True
        time.sleep(0.05)
    return False


def parse_log(path):
    """Distinct warnings and errors of the run's JSONL log: [(level, code, message, count)]."""
    seen = {}
    try:
        for line in Path(path).read_text(encoding="utf-8", errors="replace").splitlines():
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            level = rec.get("lvl")
            if level not in ("warn", "error"):
                continue
            key = (level, rec.get("code", ""), str(rec.get("msg", ""))[:160])
            seen[key] = seen.get(key, 0) + 1
    except OSError:
        pass
    return [(k[0], k[1], k[2], n) for k, n in sorted(seen.items())]




def failed_run(review, code, result):
    review.metrics["engine_failure"] = {"exit": code, "error": result.get("error"), "message": result.get("message")}
    if (result.get("script") or {}).get("faulted"):
        review.add("NR-V011", "error", "a script callback threw (script.faulted)", "the run is not valid performance evidence",
                   "read the first script exception in the project log", "native/core/include/nova/core/error_codes.def")
        return False
    review.add("NR-E006", "error", f"engine failed (exit {code}): {result.get('error', '')} {result.get('message', '')}",
               "failed runs are not performance measurements", "check the requested profile and environment; do not substitute a different backend", DOC_TOP)
    return False


def dynamic_review(project, review, config, frames, passthrough):
    if not exe_path(REPO).exists():
        review.add("NR-E001", "info", "engine not built: only the static scan ran", "restore the Dev runtime from the SDK or build Dev explicitly",
                   "`nova build`, then run `nova review` again", DOC_TOP)
        return False
    if any(arg.startswith("input=") for arg in passthrough):
        # A short replay can end before the first ctl connection. Use the final engine receipt.
        args = ["headless=1", "hot=0", "ctl=0", *passthrough]
        if frames is not None:
            args.append(f"frames={frames}")
        length = f"{frames} frames" if frames else "replay length"
        log(f"review: replaying {project.name} headless ({length}) ...")
        code, result, stderr = run_engine(project, args, timeout=120)
        if not result:
            return failed_run(review, code or EXIT_ERROR, {"message": stderr[-600:] or "missing engine summary"})
        review.metrics.update(coverage=run_coverage(result), graphics=result.get("graphics"), live_snapshot=False)
        if code or result.get("exit") or result.get("result") != "ok" or (result.get("script") or {}).get("faulted"):
            return failed_run(review, code or result.get("exit") or EXIT_ERROR, result)
        receipt = result.get("replay") or {}
        if (receipt.get("complete") is not True or receipt.get("failed") != 0
                or (frames is not None and result.get("sim_frames") != frames)):
            review.metrics["engine_failure"] = {"exit": code, "error": "incomplete-replay"}
            review.add("NR-E007", "error", "incomplete replay or frame count mismatch",
                       "the requested inputs, checks or simulation interval did not finish",
                       "compare metrics.coverage with the replay and requested frames", DOC_TOP)
            return False
        analyse(project, review, config, result, None, [], {}, frames)
        return True
    frames = frames or 120
    log(f"review: running {project.name} headless for {frames} frames (ctl open) ...")
    try:
        engine = RunningEngine(project, ["headless=1", "hot=0", *default_seed(passthrough), *passthrough])
    except EngineStartError as exc:
        return failed_run(review, exc.code, exc.result)
    except Exception as exc:
        review.metrics["engine_failure"] = {"exit": EXIT_ERROR, "message": str(exc)}
        review.add("NR-E002", "error", f"the project did not start: {exc}", "nothing can be measured", "run `nova run <project> headless=1 frames=60` and read the error", DOC_TOP)
        return False
    state, samples, extra = None, [], {}
    try:
        ctl = engine.ctl
        deadline = time.time() + 120
        reached = poll_frame(ctl, frames, deadline)
        if not reached:
            review.add("NR-E003", "warn", f"the project did not reach frame {frames} within 120 s",
                       "the requested measurement window was not reached",
                       "run `nova bench <project> frames=60` and look at game_ms / passes_gpu_ms", DOC_PERF)
        state = ctl.call("eval", {"code": GATHER})
        for _ in range(10):   # a few consecutive frames: is the TLAS rebuilt over and over?
            try:
                samples.append(ctl.call("eval", {"code": "(()=>{const r=globalThis.__novaRenderer;return r?r.accelStats:null})()"}))
            except Exception:
                break
        try:
            extra["perf"] = ctl.call("perf.get")
        except Exception:
            pass
    except Exception as exc:
        review.add("NR-E004", "warn", f"the control connection failed during the review: {exc}", "the dynamic data is incomplete", "run again", DOC_TOP)
    code, result = engine.finish()
    if not result:
        review.metrics["engine_failure"] = {"exit": code or EXIT_ERROR, "message": "no engine summary"}
        review.add("NR-E005", "error", f"the run produced no summary (exit {code})", "the engine crashed or was killed",
                   "run `nova run <project> headless=1 frames=60` and read stderr", DOC_TOP)
        return False
    review.metrics["coverage"] = run_coverage(result)
    if code or result.get("exit") or result.get("result") != "ok" or (result.get("script") or {}).get("faulted"):
        return failed_run(review, code or result.get("exit") or EXIT_ERROR, result)
    analyse(project, review, config, result, state, samples, extra, frames)
    return True


def analyse(project, review, config, result, state, samples, extra, frames):
    perf = result.get("perf", {})
    passes = sorted(((p["name"], p["gpu_ms"]) for p in perf.get("passes", [])), key=lambda x: -x[1])
    limit = (config.get("bench") or {}).get("gpu_ms_p95")
    budget = float(limit) if limit else None
    gpu_objects = (extra.get("perf") or {}).get("gpu_objects")
    review.metrics.update({
        "gpu_objects": gpu_objects, "frames": result.get("frames"), "adapter": result.get("adapter"), "game_ms_p50": perf.get("game_ms_p50"), "cpu_ms_p50": perf.get("cpu_ms_p50"),
        "gpu_ms_p50": perf.get("gpu_ms_p50"), "gpu_ms_p95": perf.get("gpu_ms_p95"), "frame_ms_max": perf.get("frame_ms_max"), "vram_mb": perf.get("vram_mb"),
        "budget_ms": budget, "top_passes": [[n, round(v, 3)] for n, v in passes[:5]],
    })
    gpu50, gpu95 = (perf.get(k, 0) or 0 for k in ("gpu_ms_p50", "gpu_ms_p95"))

    # Errors that are never fine.
    validation = result.get("validation") or {}
    if validation.get("errors"):
        review.add("NR-V010", "error", f"{validation['errors']} GPU validation error(s) in the run", "the debug layer found API misuse: it can become a device removal or black output on other drivers",
                   "run with `validation=1` and read the first message in `.nova/logs/latest.jsonl`", "native/core/include/nova/core/error_codes.def")
    script = result.get("script") or {}
    if script.get("faulted"):
        review.add("NR-V011", "error", "a script callback threw and the script was paused (script.faulted)", "the game stopped updating after the first exception",
                   "`nova ctl log.tail level=error` shows `NV-SCRIPT-0003` with file:line; fix it", "native/core/include/nova/core/error_codes.def")
    logs = parse_log(result.get("log", ""))
    if logs:
        review.add("NR-V012", "warn" if all(l[0] == "warn" for l in logs) else "error", f"{len(logs)} distinct warning/error message(s) in the log",
                   "inspect the original engine diagnostics and their codes",
                   "run `nova api NV-...` with the logged code", "native/core/include/nova/core/error_codes.def", where=[f"{c or lvl}: {m} (x{n})" for lvl, c, m, n in logs[:8]])

    # Frame time and the dominant pass.
    if budget is not None and (gpu50 > budget or gpu95 > budget):
        name, value = passes[0] if passes else ("?", 0)
        severity = "error"
        review.add("NR-P001", severity, f"GPU frame time p50 {gpu50:.1f} ms / p95 {gpu95:.1f} ms is over the {budget:.1f} ms budget; the `{name}` pass takes {value:.2f} ms (reported pass median)",
                   "this run exceeded the project's explicitly configured GPU time budget",
                   f"profile `{name}` with `nova ctl graph` at fixed quality; report any changed settings as a separate profile", DOC_PERF)
    if not state:
        return   # no renderer in this project
    st = state.get("scene") or {}
    review.metrics["renderer"] = {k: state[k] for k in ("mode", "upscaler", "quality", "denoiser", "frameGeneration", "renderScale", "renderWidth", "renderHeight", "frameBudget", "width", "height", "gi", "ao", "ssr", "rtShadows", "atmosphere") if k in state}
    review.metrics["tlas_build_samples"] = sum(1 for s in samples if s and s.get("tlas") == "build")
    review.metrics["scene"] = st
    review.metrics["graphics"] = state.get("graphics")
    review.metrics["video_memory"] = state.get("vm")
    review.metrics["resource_observations"] = extra


RESERVED = {'pixel', 'headless', 'hot', 'ctl', 'shots', 'shots-dir', 'share-shots', 'mix'}
EXTRA = {}
FLAGS = {'strict': None, 'no-run': None, 'shots': 'FILE', 'cohort': 'FILE'}
HELP = 'Use --shots with --cohort to measure project-declared budgets.'


def main(args):
    rest = list(args.rest)
    strict = "--strict" in rest
    no_run = "--no-run" in rest
    rest = [a for a in rest if a not in ("--strict", "--no-run")]
    if not rest or ("=" in rest[0] and not Path(rest[0]).is_dir()) or rest[0].startswith("-"):
        log("usage: nova review <project> [frames=120] [--strict] [--no-run] [key=value ...]")
        return summary("review", "usage-error", EXIT_USAGE)
    project = Path(rest.pop(0)).resolve()
    if not (project / "nova.json").exists():
        log(f"{project} has no nova.json")
        return summary("review", "usage-error", EXIT_USAGE, message="no nova.json")
    frames, passthrough, shots, cohort = None, [], None, None
    it = iter(rest)
    for a in it:
        if a.startswith("frames="):
            try:
                frames = int(a.split("=", 1)[1])
                if frames < 1:
                    raise ValueError
            except ValueError:
                return summary("review", "usage-error", EXIT_USAGE, message="frames must be a positive integer")
        elif a == "--shots":
            path = next(it, "")
            if not path or path.startswith("--"):
                return summary("review", "usage-error", EXIT_USAGE, message="--shots requires a manifest path")
            shots = Path(path).resolve()
        elif a == "--cohort":
            cohort = next(it, "")
            if not Path(cohort).is_file():
                return summary("review", "usage-error", EXIT_USAGE, message="expected metric limits JSON file")
        elif a.startswith("--"):
            return summary("review", "usage-error", EXIT_USAGE, message=f"unknown option {a}")
        else:
            passthrough.append(a)
    if cohort and not shots:
        return summary("review", "usage-error", EXIT_USAGE, message="--cohort requires --shots")
    try:
        config = read_json(project / 'nova.json')
    except ValueError as exc:
        log(f"nova.json is not valid JSON: {exc}")
        return summary("review", "error", EXIT_ERROR, message=str(exc))
    t0 = time.time()
    review = Review()
    static_scan(project, review, config)
    if shots:
        try:
            shot_findings(project, shots, review, cohort)
        except (OSError, ValueError, ImportError) as exc:
            return summary("review", "shot-evidence-error", EXIT_ERROR, message=str(exc))
    ran = False if no_run else dynamic_review(project, review, config, frames, passthrough)
    review.findings.sort(key=lambda f: (SEVERITY_ORDER[f.severity], f.id))
    counts = {s: sum(1 for f in review.findings if f.severity == s) for s in SEVERITY_ORDER}
    for f in review.findings:
        log(f"[{f.severity.upper()}] {f.id}: {f.what}")
        log(f"    why:  {f.why}")
        log(f"    fix:  {f.fix}")
        for w in f.where[:6]:
            log(f"    at:   {w}")
        log(f"    source: {f.doc}")
    m = review.metrics
    if ran and m.get("gpu_ms_p50") is not None:
        log(f"review: gpu p50 {m['gpu_ms_p50']:.2f} ms / p95 {m['gpu_ms_p95']:.2f} ms, game {m['game_ms_p50']:.2f} ms, render thread {m['cpu_ms_p50']:.2f} ms, "
            f"vram {m['vram_mb']} MB; top passes " + ", ".join(f"{n} {v}" for n, v in m["top_passes"][:3]))
    log(f"review: {counts['error']} error(s), {counts['warn']} warning(s), {counts['info']} note(s) in {time.time() - t0:.1f} s")
    if "engine_failure" in m:
        code = m["engine_failure"]["exit"]
        return summary("review", "environment" if code == EXIT_ENV else "error", EXIT_ENV if code == EXIT_ENV else EXIT_ERROR,
                       project=project.name, ran=False, counts=counts, findings=[f.as_dict() for f in review.findings], metrics=m)
    failed = strict and (counts["error"] or counts["warn"])
    return summary("review", "findings" if failed else "ok", EXIT_REVIEW if failed else 0, project=project.name, ran=ran, counts=counts,
                   findings=[f.as_dict() for f in review.findings], metrics=review.metrics)
