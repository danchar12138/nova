"""Q-VT suite (docs/roadmap-quality.md, Q9; ADR 0032): 200 PBR materials of 4096 x 4096 texels (600 virtual textures) on bench/scenes/q-vt, drawn from
virtual textures and from fully resident BC7 textures.

    python tools/nova_tools/vt_suite.py                       # still views near/close/far/floor, fly-through, resident versus virtual
    python tools/nova_tools/vt_suite.py --views near,floor    # a subset of the still views
    python tools/nova_tools/vt_suite.py --skip-fly            # without the flight
    python tools/nova_tools/vt_suite.py --flags cpu           # extra view flags (see bench/scenes/q-vt/src/main.ts), e.g. cpu, poolN

Per view: `flip` is the mean FLIP of the virtual image against the resident one (limit 0.02), `gpu_ms` the GPU time of the frame (p50) with its difference
(limit 1 ms) and `vram_mb` the process video memory. The flight (`fly`) prints, over the frames the camera moves, the share of the sampled screen
pixels that were shown from a coarser mip than they needed (`coarse`) and from the always resident tail because no page of the texture was there
(`none`), and how many frames after the camera stopped the share fell below 0.1 % (`recover`). The last line is a JSON summary.
"""
import argparse
import json
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "tools"))
from nova_tools.engine_run import flip_compare, run_engine  # noqa: E402

PROJECT = REPO / "bench" / "scenes" / "q-vt"
BASE = ["headless=1", "hot=0", "ctl=0", "seed=1", "res=1280x720", "mode=raster"]
OUT = REPO / "build" / "quality" / "q-vt"
VIEWS = ["near", "close", "far", "floor"]
FLIP_LIMIT = 0.02
MS_LIMIT = 1.0
BUDGET_MB = 300


def render(view, frames, shot_name, log=False):
    """One run; returns (png path or None, summary dict)."""
    extra = ["log"] if log else []
    args = [*BASE, "view=" + "-".join([view, *extra]), f"frames={frames}", f"autoshot={frames}"]
    rc, result, err = run_engine(PROJECT, args, REPO, timeout=3600)
    result = result or {}
    shots = [s for s in result.get("shots", []) if s.endswith(".png")]
    if rc != 0 or not shots:
        print(f"  run failed: exit {rc} {err[-200:]}", file=sys.stderr)
        return None, result
    OUT.mkdir(parents=True, exist_ok=True)
    dst = OUT / shot_name
    dst.write_bytes(Path(shots[0]).read_bytes())
    return dst, result


def vtstats(result):
    rows = []
    for line in Path(result["log"]).read_text(encoding="utf-8", errors="replace").splitlines():
        if "VTSTAT" not in line:
            continue
        msg = json.loads(line).get("msg", "")
        rows.append(json.loads(msg[msg.index("{"):]))
    return rows


def perf(result):
    p = result.get("perf", {})
    return {"gpu_ms": p.get("gpu_ms_p50"), "vram_mb": p.get("vram_mb")}


def still(views, flags):
    out = {}
    for view in views:
        v = f"{view}-{flags}" if flags else view
        ref, rr = render(v + "-res", 120, f"{view}-res.png")
        vt, vr = render(v, 120, f"{view}-vt.png", log=True)
        if not ref or not vt:
            out[view] = {"error": "run failed"}
            continue
        f = flip_compare(ref, vt, OUT / f"{view}-flip.png")
        last = vtstats(vr)[-1]
        a, b = perf(rr), perf(vr)
        row = {"flip": f.get("mean"), "flip_max": f.get("max"), "gpu_ms_res": a["gpu_ms"], "gpu_ms_vt": b["gpu_ms"], "d_ms": round(b["gpu_ms"] - a["gpu_ms"], 3),
               "vram_res_mb": a["vram_mb"], "vram_vt_mb": b["vram_mb"], "resident_pages": last["resident"], "coarse": last["coarse"], "none": last["none"], "backend": last["backend"]}
        row["ok"] = bool(f.get("mean") is not None and f["mean"] <= FLIP_LIMIT and row["d_ms"] <= MS_LIMIT)
        out[view] = row
        print(f"{view:6s} flip {row['flip']} (max {row['flip_max']})  gpu {a['gpu_ms']:.2f} -> {b['gpu_ms']:.2f} ms ({row['d_ms']:+.2f})  vram {a['vram_mb']} -> {b['vram_mb']} MB  "
              f"pages {last['resident']} coarse {last['coarse']} none {last['none']} {last['backend']}")
    return out


def fly(flags, speed, stop, tail):
    v = "fly" + (f"-{flags}" if flags else "") + f"-v{speed}-stop{stop}"
    frames = stop + tail
    _, vr = render(v, frames, "fly-vt.png", log=True)
    if "log" not in vr:
        return {"error": "run failed"}
    rows = vtstats(vr)
    moving = [r for r in rows if 40 <= r["frame"] <= stop]
    bad = [r["coarse"] + r["none"] for r in moving]
    after = [r for r in rows if r["frame"] > stop]
    recover = next((r["frame"] - stop for r in after if r["coarse"] + r["none"] < 0.001), None)
    row = {"speed_mps": speed, "frames_moving": len(moving), "coarse_mean": round(sum(r["coarse"] for r in moving) / len(moving), 5),
           "coarse_max": max(r["coarse"] for r in moving), "none_mean": round(sum(r["none"] for r in moving) / len(moving), 5), "none_max": max(r["none"] for r in moving),
           "bad_p95": round(sorted(bad)[int(len(bad) * 0.95)], 5), "recover_frames": recover, "loaded": rows[-1]["loaded"], "evicted": rows[-1]["evicted"],
           "gpu_ms_p99": vr.get("perf", {}).get("gpu_ms_p99"), "frame_ms_max": vr.get("perf", {}).get("frame_ms_max"), "vram_mb": vr.get("perf", {}).get("vram_mb")}
    # FLIP of the image mid flight (moving) and after the camera stopped, against the resident render of the same frames.
    for tag, frame in (("moving", stop // 2), ("steady", stop + tail)):
        ref, _ = render(v + "-res", frame, f"fly-{tag}-res.png")
        vt, _ = render(v, frame, f"fly-{tag}-vt.png")
        if ref and vt:
            row[f"flip_{tag}"] = flip_compare(ref, vt, OUT / f"fly-{tag}-flip.png").get("mean")
    print("fly   ", json.dumps(row))
    return row


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--views", default=",".join(VIEWS))
    ap.add_argument("--flags", default="")
    ap.add_argument("--skip-fly", action="store_true")
    ap.add_argument("--speed", type=int, default=14)
    ap.add_argument("--stop", type=int, default=400)
    ap.add_argument("--tail", type=int, default=120)
    a = ap.parse_args()
    summary = {"budget_mb": BUDGET_MB, "views": still([v for v in a.views.split(",") if v], a.flags)}
    if not a.skip_fly:
        summary["fly"] = fly(a.flags, a.speed, a.stop, a.tail)
    print(json.dumps(summary))
    return 0 if all(v.get("ok") for v in summary["views"].values()) else 1


if __name__ == "__main__":
    sys.exit(main())
