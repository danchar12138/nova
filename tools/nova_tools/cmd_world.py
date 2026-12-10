"""nova world bake|stats: metric height-field preparation."""
import argparse
from pathlib import Path

from .common import EXIT_ERROR, EXIT_USAGE, log, summary


def main(args):
    from .world_bake import bake, ecology_statistics, statistics, write_world
    import numpy as np
    from PIL import Image

    parser = argparse.ArgumentParser(prog="nova world")
    sub = parser.add_subparsers(dest="verb", required=True)
    for verb in ("stats", "bake"):
        command = sub.add_parser(verb)
        command.add_argument("source", type=Path, help="2-D .npy or single-band TIFF elevation in meters")
        command.add_argument("--cell", type=float, required=True, help="grid spacing in meters")
        if verb == "bake":
            command.add_argument("--out", type=Path, required=True)
            command.add_argument("--steps", type=int, default=4)
            command.add_argument("--treeline", type=float, default=2550, help="baseline treeline elevation in meters")
            command.add_argument("--ecology-stats", action="store_true", help="sample canopy pair counts and aspect-conditioned treeline")
            command.add_argument("--road", type=Path, help="2-D .npy road mask (0..1)")
            command.add_argument("--building", type=Path, help="2-D .npy building mask (0..1)")
    try:
        opts = parser.parse_args(args.rest)
    except SystemExit as exc:
        return summary("world", "usage-error" if exc.code else "help", EXIT_USAGE if exc.code else 0)
    try:
        source = opts.source.resolve()
        if source.suffix.lower() == ".npy":
            height = np.load(source, allow_pickle=False)
        elif source.suffix.lower() in (".tif", ".tiff"):
            with Image.open(source) as raster:
                height = np.asarray(raster, dtype=np.float64)
        else:
            raise ValueError("height source must be .npy or .tif/.tiff")
        height = height.astype(np.float64, copy=False)
        if opts.verb == "stats":
            return summary("world", "ok", 0, statistics=statistics(height, opts.cell))
        road = np.load(opts.road, allow_pickle=False) if opts.road else None
        building = np.load(opts.building, allow_pickle=False) if opts.building else None
        target = opts.out.resolve()
        if target in {source, *(p.resolve() for p in (opts.road, opts.building) if p)}:
            raise ValueError("output must be separate from all inputs")
        maps = bake(height, opts.cell, opts.steps, road=road, building=building, treeline=opts.treeline)
        info = statistics(maps["height"], opts.cell)
        target.parent.mkdir(parents=True, exist_ok=True)
        write_world(target, opts.cell, maps)
        ecology = ecology_statistics(maps["height"], maps, opts.cell, opts.treeline) if opts.ecology_stats else None
        return summary("world", "ok", 0, output=str(target), size=len(height), statistics=info, ecology=ecology)
    except (OSError, ValueError, TypeError) as exc:
        log(str(exc))
        return summary("world", "error", EXIT_ERROR)
