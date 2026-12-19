"""Capture an authored shot plan using isolated deterministic engine runs."""
import argparse
import json
import re
import shutil
import tempfile
from pathlib import Path

from .common import CONFIGS, EXIT_ENV, EXIT_ERROR, EXIT_USAGE, log, summary
from .engine_run import exe_path, run_engine

ROLES = {"hero", "establishing", "eye-level", "detail", "backlit", "alternate-light"}
DIAGNOSTICS = {"normal", "roughness", "ao", "instance", "albedo", "look-depth-ao", "look-instance", "look-material"}


class UsageError(ValueError):
    pass


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise UsageError(message)


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def read_plan(path):
    return validate_plan(read_json(path))


def validate_plan(plan):
    if not isinstance(plan, dict) or type(plan.get("version")) is not int or plan["version"] not in (1, 2) or not isinstance(plan.get("shots"), list):
        raise UsageError("expected a version 1 or 2 shot plan with a shots array")
    standard = plan["version"] == 1
    shots = plan["shots"]
    seen, roles = set(), set()
    for shot in shots:
        if not isinstance(shot, dict):
            raise UsageError("each shot must be an object")
        name, view, role = (shot.get(k) for k in ("id", "view", "role"))
        if not isinstance(name, str) or not re.fullmatch(r"[a-z][a-z0-9-]{0,47}", name) or name in seen:
            raise UsageError(f"invalid or duplicate shot id: {name!r}")
        if not isinstance(view, str) or not view.strip() or not isinstance(role, str) or not role.strip() or (standard and role not in ROLES):
            raise UsageError(f"{name}: expected a project view name and " + (f"one of {', '.join(sorted(ROLES))}" if standard else "a nonempty project-defined role"))
        if type(shot.get("frame", 30)) is not int or not 1 <= shot.get("frame", 30) <= 100000:
            raise UsageError(f"{name}: frame must be an integer in 1..100000")
        seen.add(name)
        roles.add(role)
    if not shots:
        raise UsageError("shot plan needs at least one authored view")
    if standard and (roles != ROLES or sum(s["role"] == "hero" for s in shots) < 2):
        raise UsageError("shot plan needs two hero shots and all five other standard roles")
    return shots


def instance_density(source, target):
    from PIL import Image, ImageDraw

    with Image.open(source) as raw:
        ids = raw.convert("RGB")
    preview = Image.new("RGB", ids.size)
    draw = ImageDraw.Draw(preview)
    w, h = ids.size
    for y in range(0, h, 32):
        for x in range(0, w, 32):
            x1, y1 = min(w, x+32), min(h, y+32)
            colors = ids.crop((x, y, x1, y1)).getcolors(maxcolors=1024)
            t = min(1.0, sum(c != (0, 0, 0) for _, c in colors) / 16)
            draw.rectangle((x, y, x1-1, y1-1), fill=(round(255*t), round(180*t*(1-t)), round(255*(1-t)) if t else 0))
    preview.save(target)


def main(args):
    p = Parser(prog="nova shots", description=__doc__)
    p.add_argument("project", type=Path)
    p.add_argument("--plan", type=Path, help="shot plan (default: <project>/shots.json)")
    p.add_argument("--out", type=Path, help="output parent (default: <project>/.nova/look-shots)")
    p.add_argument("--config", choices=CONFIGS, default="dev")
    p.add_argument("--res", default="960x540")
    p.add_argument("--mode", choices=("raster", "hybrid", "pt"), default="raster", help="beauty/clay render mode")
    p.add_argument("--seed", type=int, default=1)
    p.add_argument("--only", action="append", help="capture named shot(s); omitted captures all roles")
    p.add_argument("--diagnostic", action="append", choices=sorted(DIAGNOSTICS), help="replace default diagnostic list")
    p.add_argument("--reference-spp", type=int, default=0, help="also render with mode=reference; static scenes only")
    try:
        opts = p.parse_args(args.rest)
        project = opts.project.resolve()
        if not (project / "nova.json").is_file():
            raise UsageError(f"missing project nova.json in {project}")
        width, height = (int(x) for x in opts.res.split("x"))
        if not (64 <= width <= 4096 and 64 <= height <= 4096 and 0 <= opts.seed < 2**64 and 0 <= opts.reference_spp <= 1000000):
            raise UsageError("expected res dimensions in 64..4096, seed in uint64 and reference spp in 0..1000000")
        plan_path = (opts.plan or project / "shots.json").resolve()
        plan_data = read_json(plan_path)
        shots = validate_plan(plan_data)
        selected = set(opts.only or (s["id"] for s in shots))
        if selected - {s["id"] for s in shots}:
            raise UsageError(f"unknown shot id(s): {', '.join(sorted(selected - {s['id'] for s in shots}))}")
        if opts.reference_spp and any(s["id"] in selected and s.get("frame", 30) < 2 for s in shots):
            raise UsageError("reference accumulation requires shot frame >= 2")
    except (OSError, ValueError) as exc:
        log(str(exc))
        return summary("shots", "usage-error", EXIT_USAGE, message=str(exc))
    if not exe_path(config=opts.config).is_file():
        log(f"build the engine first: nova build --config {opts.config}")
        return summary("shots", "not-built", EXIT_ENV)

    diagnostics = list(dict.fromkeys(opts.diagnostic or
                       ("normal", "roughness", "ao", "instance", "look-depth-ao", "look-instance", "look-material")))
    if "look-instance" in diagnostics:
        try:
            from PIL import ImageDraw  # noqa: F401 -- check before starting any captures
        except ImportError:
            log("instance density requires Pillow: python -m pip install Pillow")
            return summary("shots", "missing-dependency", EXIT_ENV)
    parent = (opts.out or project / ".nova" / "look-shots").resolve()
    out = None
    try:
        parent.mkdir(parents=True, exist_ok=True)
        out = Path(tempfile.mkdtemp(prefix="batch-", dir=parent))
        captures = []
        variants = [("beauty", opts.mode, None), ("clay", opts.mode, "clay")]
        variants.extend((v, "raster", v) for v in diagnostics)
        if opts.reference_spp:
            variants.append(("reference", "reference", None))
        with tempfile.TemporaryDirectory(prefix="nova-shots-") as runs:
            for shot in shots:
                name = shot["id"]
                if name not in selected:
                    continue
                folder = out / name
                folder.mkdir()
                images = {}
                for variant, mode, debug in variants:
                    frame = shot.get("frame", 30)
                    log(f"shots: {name}/{variant} (frame {frame})")
                    engine_args = ["headless=1", "hot=0", "ctl=0", "hdr=off", "upscaler=off", "framegen=off",
                                   f"seed={opts.seed}", f"res={width}x{height}", f"view={shot['view']}", f"mode={mode}",
                                   f"autoshot={frame}", f"run-dir={Path(runs) / name / variant}"]
                    if debug:
                        engine_args.append(f"debug={debug}")
                    if mode == "reference":
                        engine_args.append(f"spp={opts.reference_spp}")
                    rc, result, err = run_engine(project, engine_args, config=opts.config, timeout=900)
                    found = result.get("shots", []) if result else []
                    if rc or not found or result.get("script", {}).get("faulted") or "NV-RENDER-0001" in err:
                        raise RuntimeError(f"{name}/{variant}: capture failed (engine exit {rc})\n{err[-2000:]}")
                    target = folder / f"{variant}.png"
                    shutil.copyfile(found[-1], target)
                    images[variant] = target.relative_to(out).as_posix()
                if "look-instance" in images:
                    target = folder / "instance-density.png"
                    instance_density(out / images["look-instance"], target)
                    images["instance-density"] = target.relative_to(out).as_posix()
                captures.append({**shot, "frame": frame, "images": images})
        manifest = out / "shots.json"
        manifest.write_text(json.dumps({"version": plan_data["version"], "project": str(project), "source_plan": str(plan_path),
                                        "size": [width, height], "seed": opts.seed, "mode": opts.mode,
                                        "reference_spp": opts.reference_spp, "shots": captures},
                                       indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
        return summary("shots", "ok", 0, manifest=str(manifest), shots=len(captures))
    except (OSError, RuntimeError) as exc:
        log(str(exc))
        return summary("shots", "error", EXIT_ERROR, message=str(exc), partial_output=str(out) if out else None)
