"""Soak test of packaged games (PLAN P14-3, section 11.4): `nova package <project> --soak SECONDS [--also <project>] [--segment SECONDS]`.

The packaged games run one after the other (B2 and B7 alternate) in segments; the window of each is closed at the end of its segment and the
process must exit with code 0. The engine logs its private memory, working set and video memory every 30 seconds ("stats:" lines); the growth of
a counter is the median of its last quarter against the median of its second quarter (the first quarter is start-up). The result is written
as JSON (docs/acceptance/P14-soak.json by default) and checked by the P14 acceptance suite.
"""
import ctypes
import json
import re
import shutil
import subprocess
import tempfile
import time
from ctypes import wintypes
from pathlib import Path

from .common import log
from .engine_run import last_json

STATS_RE = re.compile(r"stats: frame (\d+) private_mb ([\d.]+) working_set_mb ([\d.]+) vram_mb ([\d.]+)(?: v8_mb ([\d.]+) gpu_objects (\d+))?")
# The first minutes fill the caches (terrain, vegetation, pipelines, streaming pools): growth is measured after this many seconds of a segment.
WARMUP_SECONDS = 600


def close_windows(pid):
    """Asks every top level window of the process to close (the engine then ends its run normally)."""
    user32 = ctypes.WinDLL("user32")
    found = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def visit(hwnd, _):
        owner = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid:
            found.append(hwnd)
        return True

    user32.EnumWindows(visit, 0)
    for hwnd in found:
        user32.PostMessageW(hwnd, 0x0010, 0, 0)  # WM_CLOSE
    return len(found)


def segment(exe, seconds, run_dir, env, extra_args):
    """Runs one packaged game for `seconds` and reads the memory samples of its log. Returns a dict."""
    run_dir.mkdir(parents=True, exist_ok=True)
    proc = subprocess.Popen([str(exe), "hot=0", f"run-dir={run_dir}", *extra_args], cwd=Path(exe).parent, env=env, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, encoding="utf-8", errors="replace")
    started = time.time()
    ended_early = False
    while time.time() - started < seconds:
        if proc.poll() is not None:
            ended_early = True
            break
        time.sleep(1.0)
    if not ended_early:
        close_windows(proc.pid)
    try:
        out, _ = proc.communicate(timeout=60)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.communicate()
        return {"exe": Path(exe).name, "seconds": round(time.time() - started), "exit": -1, "error": "the game did not close when its window was closed", "samples": []}
    samples = []
    logs = sorted(run_dir.glob("logs/run-*.jsonl"))
    for line in (logs[-1].read_text(encoding="utf-8", errors="replace").splitlines() if logs else []):
        try:
            record = json.loads(line)
        except ValueError:
            continue
        m = STATS_RE.search(record.get("msg", ""))
        if m:
            samples.append({"t": record["t"], "frame": int(m[1]), "private_mb": float(m[2]), "working_set_mb": float(m[3]), "vram_mb": float(m[4]),
                            "v8_mb": float(m[5]) if m[5] else 0.0, "gpu_objects": int(m[6]) if m[6] else 0})
    crash_dir = run_dir / "crash"
    return {"exe": Path(exe).name, "seconds": round(time.time() - started), "exit": proc.returncode, "ended_early": ended_early,
            "crash_report": crash_dir.exists() and any(crash_dir.glob("*.txt")), "samples": samples, "summary": last_json(out)}


def growth_percent(samples, key):
    """Growth of a counter after the warm-up: the median of the last quarter of the samples against the median of the first quarter, in percent
    (None when there are too few samples)."""
    samples = [x for x in samples if x["t"] >= WARMUP_SECONDS]
    n = len(samples)
    if n < 8:
        return None
    early = sorted(x[key] for x in samples[: n // 4])
    late = sorted(x[key] for x in samples[3 * n // 4:])
    a, b = early[len(early) // 2], late[len(late) // 2]
    return round((b - a) / a * 100.0, 3) if a > 0 else None


def soak(exes, total_seconds, segment_seconds, result_file, env, merge=()):
    """Alternates the packaged games for `total_seconds`; writes `result_file` and returns the result dict."""
    started = time.time()
    segments = []
    scratch = Path(tempfile.mkdtemp(prefix="nova-soak-"))
    try:
        index = 0
        while time.time() - started < total_seconds:
            remaining = total_seconds - (time.time() - started)
            seconds = min(segment_seconds, remaining)
            if seconds < 90 and segments:
                break
            exe = exes[index % len(exes)]
            log(f"soak segment {index + 1}: {Path(exe).name} for {seconds:.0f} s")
            segments.append(segment(exe, seconds, scratch / f"run{index}", env, ["res=1920x1080", "fps=60"]))
            index += 1
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    rows = []
    for s in segments:
        rows.append({"exe": s["exe"], "seconds": s["seconds"], "exit": s["exit"], "samples": len(s["samples"]), "crash_report": s.get("crash_report", False),
                     "ended_early": s.get("ended_early", False), "private_growth_pct": growth_percent(s["samples"], "private_mb"),
                     "vram_growth_pct": growth_percent(s["samples"], "vram_mb"),
                     "private_mb_last": s["samples"][-1]["private_mb"] if s["samples"] else None,
                     "vram_mb_last": s["samples"][-1]["vram_mb"] if s["samples"] else None,
                     "v8_mb_last": s["samples"][-1]["v8_mb"] if s["samples"] else None, "gpu_objects_last": s["samples"][-1]["gpu_objects"] if s["samples"] else None,
                     "gpu_objects_growth_pct": growth_percent(s["samples"], "gpu_objects")})
    # Segments of earlier runs (each segment is its own process and its own measurement); segments that never produced samples are not evidence.
    merged = []
    for earlier in merge:
        for row in json.loads(Path(earlier).read_text(encoding="utf-8"))["segments"]:
            if row["samples"] > 0:
                merged.append(row)
    rows = merged + rows
    private = [r["private_growth_pct"] for r in rows if r["private_growth_pct"] is not None]
    vram = [r["vram_growth_pct"] for r in rows if r["vram_growth_pct"] is not None]
    result = {"total_seconds": sum(r["seconds"] for r in rows), "run_seconds": round(time.time() - started), "merged_segments": len(merged), "segments": rows,
              "crashes": sum(1 for r in rows if r["exit"] != 0 or r["crash_report"] or r["ended_early"]),
              "max_private_growth_pct": max(private) if private else None, "max_vram_growth_pct": max(vram) if vram else None,
              "games": sorted({Path(e).name for e in exes} | {r["exe"] for r in merged}), "finished": time.strftime("%Y-%m-%d %H:%M:%S")}
    Path(result_file).parent.mkdir(parents=True, exist_ok=True)
    Path(result_file).write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf-8")
    return result
