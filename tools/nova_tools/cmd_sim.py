"""nova sim <project> [--runs=N] [--speed=max] [--frames=N] [--seed=S] [--jobs=J] [--out=file.json] [key=value ...]

Runs the game N times headless and deterministic with seeds S, S+1, ... (default 1..N), in J parallel processes, and prints
statistics of what the game reports with `sim.report({...})` (lib/nova/sim.ts). The game ends a run with `sim.finish()` or runs to
`--frames` (default: nova.json "sim": {"frames": N}, else 3600). Numbers get mean, standard deviation, min, max and percentiles;
booleans a rate; strings a count per value. Extra key=value arguments go to `nova run`. The last line of stdout is the JSON
statistics; a run that fails to start or whose script faulted counts as failed and is listed.
"""
import json
import math
import os
import shutil
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from .common import EXIT_CHECK_FAILED, EXIT_ENV, EXIT_ERROR, EXIT_USAGE, REPO, log, summary
from .engine_run import exe_path, run_engine


def flatten(value, prefix=""):
    out = {}
    if isinstance(value, dict):
        for k, v in value.items():
            out.update(flatten(v, f"{prefix}{k}."))
    elif prefix:
        out[prefix[:-1]] = value
    return out


def percentile(sorted_values, q):
    if not sorted_values:
        return None
    i = q * (len(sorted_values) - 1)
    lo, hi = math.floor(i), math.ceil(i)
    return sorted_values[lo] + (sorted_values[hi] - sorted_values[lo]) * (i - lo)


def aggregate(results):
    """Statistics per reported metric over the list of flattened result dicts."""
    keys = []
    for r in results:
        for k in r:
            if k not in keys:
                keys.append(k)
    stats = {}
    for k in keys:
        values = [r[k] for r in results if k in r]
        if all(isinstance(v, bool) for v in values):
            stats[k] = {"type": "bool", "n": len(values), "rate": sum(values) / len(values)}
        elif all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in values):
            s = sorted(values)
            mean = sum(s) / len(s)
            var = sum((x - mean) ** 2 for x in s) / len(s)
            stats[k] = {"type": "number", "n": len(s), "mean": mean, "std": math.sqrt(var), "min": s[0], "max": s[-1],
                        "p50": percentile(s, 0.5), "p95": percentile(s, 0.95)}
        else:
            counts = {}
            for v in values:
                counts[str(v)] = counts.get(str(v), 0) + 1
            stats[k] = {"type": "category", "n": len(values), "counts": counts}
    return stats


RESERVED = {'pixel', 'headless', 'hot', 'ctl', 'sim', 'run-dir'}
EXTRA = {'runs': 'uint:1..', 'jobs': 'uint:1..', 'out': 'FILE'}
PREFIXED = set(EXTRA) | {'frames', 'seed', 'speed'}
HELP = 'Each run increments the initial seed (default 1). Default: 100 runs.'


def main(args):
    rest = list(args.rest)
    if not rest or rest[0].startswith("-") or ("=" in rest[0] and not Path(rest[0]).is_dir()):
        log("usage: nova sim <project> [--runs=N] [--speed=max] [--frames=N] [--seed=S] [--jobs=J] [--out=file.json] [key=value ...]")
        return summary("sim", "usage-error", EXIT_USAGE)
    project = Path(rest.pop(0)).resolve()
    runs, speed, frames, seed0, jobs, out_file, passthrough = 100, "max", None, 1, None, None, []
    for a in rest:
        if a.startswith("--runs="):
            runs = int(a.split("=", 1)[1])
        elif a.startswith("--speed="):
            speed = a.split("=", 1)[1]
        elif a.startswith("--frames="):
            frames = int(a.split("=", 1)[1])
        elif a.startswith("--seed="):
            seed0 = int(a.split("=", 1)[1])
        elif a.startswith("--jobs="):
            jobs = int(a.split("=", 1)[1])
        elif a.startswith("--out="):
            out_file = Path(a.split("=", 1)[1])
        elif a.startswith("--"):
            log(f"unknown option {a}")
            return summary("sim", "usage-error", EXIT_USAGE)
        else:
            passthrough.append(a)
    if runs < 1 or seed0 < 0 or (frames is not None and frames < 1) or (jobs is not None and jobs < 1):
        return summary("sim", "usage-error", EXIT_USAGE, message="positive runs, jobs and frames and nonnegative seed required")
    if not exe_path(REPO).exists():
        log("build the engine first: nova build")
        return summary("sim", "not-built", EXIT_ENV)
    try:
        cfg = json.loads((project / "nova.json").read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return summary("sim", "usage-error", EXIT_USAGE, message=str(exc))
    if not isinstance(cfg, dict) or not isinstance(cfg.get("sim", {}), dict):
        return summary("sim", "usage-error", EXIT_USAGE, message="expected nova.json and sim to be objects")
    if frames is None:
        frames = cfg.get("sim", {}).get("frames", 3600)
        if type(frames) is not int or frames < 1:
            return summary("sim", "usage-error", EXIT_USAGE, message="sim.frames must be a positive integer")
    jobs = jobs or max(1, min(8, (os.cpu_count() or 4) // 2))
    work = Path(tempfile.mkdtemp(prefix="nova-sim-"))
    started = time.time()
    done = 0

    def one(i):
        nonlocal done
        seed = seed0 + i
        run_dir = work / f"run{i}"
        rc, result, err = run_engine(project, ["headless=1", "hot=0", "ctl=0", "sim=1", f"seed={seed}", f"speed={speed}", f"frames={frames}",
                                               f"run-dir={run_dir}", *passthrough], timeout=1800)
        entry = {"seed": seed, "exit": rc}
        if rc != 0 or not result:
            entry["error"] = (err or "no summary")[-300:]
        else:
            entry["frames"] = result.get("sim_frames")
            entry["state_hash"] = result.get("state_hash")
            entry["script_faulted"] = bool(result.get("script", {}).get("faulted"))
            entry["sim"] = result.get("sim")
        done += 1
        if done % max(1, runs // 10) == 0 or done == runs:
            log(f"  {done}/{runs} runs done ({time.time() - started:.0f} s)")
        return entry

    log(f"nova sim: {runs} runs of {project.name}, seeds {seed0}..{seed0 + runs - 1}, {jobs} parallel, speed={speed}, up to {frames} frames each")
    with ThreadPoolExecutor(max_workers=jobs) as pool:
        entries = list(pool.map(one, range(runs)))
    shutil.rmtree(work, ignore_errors=True)
    failed = [e for e in entries if e["exit"] != 0 or e.get("script_faulted") or "error" in e]
    reported = [flatten(e["sim"]) for e in entries if isinstance(e.get("sim"), dict) and e not in failed]
    hashes = {e["state_hash"] for e in entries if e.get("state_hash") and e not in failed}
    total_frames = sum(e.get("frames") or 0 for e in entries)
    stats = {
        "project": project.name, "runs": runs, "ok": runs - len(failed), "failed": len(failed), "seeds": [seed0, seed0 + runs - 1],
        "frames_total": total_frames, "frames_mean": total_frames / runs, "distinct_final_states": len(hashes),
        "seconds": round(time.time() - started, 1), "metrics": aggregate(reported),
    }
    if failed:
        stats["failures"] = [{k: v for k, v in e.items() if k != "sim"} for e in failed[:10]]
    if out_file:
        out_file.parent.mkdir(parents=True, exist_ok=True)
        out_file.write_text(json.dumps(stats, indent=2, ensure_ascii=False), encoding="utf-8")
    if failed:
        log(f"{len(failed)} of {runs} runs failed; first: {failed[0].get('error', failed[0])}")
    return summary("sim", "ok" if not failed else "failed", 0 if not failed else EXIT_CHECK_FAILED if len(failed) < runs else EXIT_ERROR, **{"stats": stats})
