"""Q-Displace suite (docs/roadmap-quality.md, Q9; ADR 0032): a wall displaced at bake time into virtual geometry (`VirtualGeometry.bakeDisplaced`)
against the same displaced triangles as an ordinary mesh, on bench/scenes/q-displace.

    python tools/nova_tools/displace_suite.py                # views face and edge, raster and reference
    python tools/nova_tools/displace_suite.py --spp 256      # samples per pixel of the reference path tracer (default 512)

Rows: `raster` is the FLIP of the virtual mesh against the dense mesh with the normal (hybrid raster) renderer, `reference` the same pair rendered by the
path tracer (`mode=reference`, the geometry only: same lighting model on both sides), `virt_vs_ref` / `dense_vs_ref` the raster image of the virtual / dense mesh against the path traced dense mesh (render mode difference included), `flat` the FLIP of the undisplaced wall against the dense mesh (how
much the relief changes the picture; a baked displacement that did nothing would score about this). Limit for the first two: 0.05.
"""
import argparse
import json
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "tools"))
from nova_tools.engine_run import flip_compare, run_engine  # noqa: E402

PROJECT = REPO / "bench" / "scenes" / "q-displace"
OUT = REPO / "build" / "quality" / "q-displace"
LIMIT = 0.05


def render(view, name, extra, frames):
    args = ["headless=1", "hot=0", "ctl=0", "seed=1", "res=1280x720", f"view={view}", f"frames={frames}", f"autoshot={frames}", *extra]
    rc, result, err = run_engine(PROJECT, args, REPO, timeout=3600)
    shots = [s for s in (result or {}).get("shots", []) if s.endswith(".png")]
    if rc != 0 or not shots:
        print(f"  run failed: exit {rc} {err[-300:]}", file=sys.stderr)
        return None
    OUT.mkdir(parents=True, exist_ok=True)
    dst = OUT / name
    dst.write_bytes(Path(shots[0]).read_bytes())
    return dst


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--spp", type=int, default=512)
    ap.add_argument("--err", type=int, default=25, help="virtual geometry error in hundredths of a pixel (default 25 = errorPixels 0.25 as in ADR 0032 and example 50; 0: the renderer default of 1 pixel, which fails the face view with 0.065)")
    ap.add_argument("--edge", type=int, default=20, help="maximum edge length in mm")
    ap.add_argument("--extra", nargs="*", default=[], help="extra key=value options for every engine run (for example tonemap=aces)")
    a = ap.parse_args()
    e = f"e{a.edge}" + (f"-err{a.err}" if a.err else "")
    summary = {}
    for view in ("face", "edge"):
        row = {}
        for mode, extra, frames in (("raster", ["mode=raster", *a.extra], 120), ("reference", ["mode=reference", f"spp={a.spp}", *a.extra], 2)):
            virt = render(f"{view}-{e}", f"{view}-{mode}-virt.png", extra, frames)
            dense = render(f"{view}-dense-e{a.edge}", f"{view}-{mode}-dense.png", extra, frames)
            if virt and dense:
                row[mode] = flip_compare(dense, virt, OUT / f"{view}-{mode}-flip.png").get("mean")
        # The raster image against the path traced one of the same dense mesh: the displacement's share is the difference between the two rows.
        ref = OUT / f"{view}-reference-dense.png"
        for tag, src in (("virt_vs_ref", OUT / f"{view}-raster-virt.png"), ("dense_vs_ref", OUT / f"{view}-raster-dense.png")):
            if ref.exists() and src.exists():
                row[tag] = flip_compare(ref, src, OUT / f"{view}-{tag}.png").get("mean")
        flat = render(f"{view}-flat", f"{view}-raster-flat.png", ["mode=raster", *a.extra], 120)
        dense = OUT / f"{view}-raster-dense.png"
        if flat and dense.exists():
            row["flat"] = flip_compare(dense, flat, OUT / f"{view}-flat-flip.png").get("mean")
        row["ok"] = all(row.get(k) is not None and row[k] <= LIMIT for k in ("raster", "reference"))
        summary[view] = row
        print(view, json.dumps(row))
    print(json.dumps(summary))
    return 0 if all(v["ok"] for v in summary.values()) else 1


if __name__ == "__main__":
    sys.exit(main())
