"""nova package <project> [options]: turns a project into a folder that runs on a machine without any development tools (PLAN P14).

What it does:
  1. builds the Shipping configuration if it is missing;
  2. bundles and minifies the TypeScript (esbuild) into main.js;
  3. recording runs: the game runs from source (frames=N, default configuration and the "package.record" argument sets of nova.json,
     plus the golden arguments) so that every pipeline it creates is compiled once and recorded (shadercache/ + pipelines.txt) and
     every model it cooks is listed (bakes.json);
  4. packs data/game.pak (project data, bundle, baked models, shader cache) and runs the packaged game once to produce the V8 code cache;
  5. copies the runtime DLLs (no compiler, no validation layer, no PDB), sets icon and version information, writes
     licenses/THIRD_PARTY.txt; the PDB goes next to the package (<out>.symbols/) for `nova crash symbolize`.
Options: --out DIR, --name NAME, --frames N, --no-record (reuse the shader cache of the last recording), --verify (run the finished package
in a clean copy with no dev tools on PATH and compare its picture with the golden image), --soak SECONDS (long run, writes the result file).
The last stdout line is the JSON summary.
"""
import fnmatch
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from . import exe_resources
from .common import EXIT_ENV, EXIT_ERROR, EXIT_USAGE, REPO, log, summary
from .engine_run import flip_compare, last_json
from .pak_writer import write_pak

SHIPPING_BIN = REPO / "build" / "shipping" / "bin"
SKIP_DIRS = {".nova", ".git", "node_modules", "golden", "tests", "docs", "__pycache__"}
SKIP_SUFFIXES = {".ts", ".tsx", ".slang", ".slangh", ".map", ".md", ".pdb"}
SKIP_NAMES = {"tsconfig.json", "package.json", "package-lock.json"}
# Never part of a package: compiler, validation layer, debug files, tools.
RUNTIME_EXCLUDE = ("slang", "dxcompiler", "dxil", "d3d12sdklayers", "nova_tests", "nova_flip", "nova_gpu_probe", "nrd.lib")
LICENSE_DIRS = {"SDL3": "sdl", "NVRHI": "nvrhi", "enkiTS": "enkits", "efsw": "efsw", "nlohmann/json": "json", "stb": "stb", "Jolt Physics": "jolt",
                "Recast & Detour": "recast", "FreeType": "freetype", "RmlUi": "rmlui", "miniaudio": "miniaudio", "meshoptimizer": "meshoptimizer",
                "NRD": "nrd", "DirectX-Headers": "directx-headers"}


def parse(argv):
    opts = {"merge": [], "also": [], "segment": 600, "result": None, "project": None, "out": None, "name": None, "frames": None, "record": True, "verify": False, "soak": 0, "config": "shipping"}
    i = 0
    while i < len(argv):
        a = argv[i]
        if a in ("--out", "--name", "--frames", "--soak", "--config", "--also", "--segment", "--result", "--merge"):
            if i + 1 >= len(argv):
                raise ValueError(f"{a} needs a value")
            value = argv[i + 1]
            i += 1
            key = a[2:]
            if key in ("also", "merge"):
                opts[key].append(value)
            else:
                opts[key] = int(value) if key in ("frames", "soak", "segment") else value
        elif a == "--no-record":
            opts["record"] = False
        elif a == "--verify":
            opts["verify"] = True
        elif a.startswith("-"):
            raise ValueError(f"unknown option {a}")
        elif opts["project"] is None:
            opts["project"] = Path(a).resolve()
        else:
            raise ValueError(f"unexpected argument {a}")
        i += 1
    if opts["project"] is None:
        raise ValueError("usage: nova package <project> [--out DIR] [--name NAME] [--frames N] [--no-record] [--verify] [--soak SECONDS]")
    return opts


def find_esbuild():
    found = sorted((REPO / "third_party" / "_downloads" / "esbuild").rglob("esbuild.exe"))
    return found[0] if found else None


def bundle(project, entry, out_file):
    """esbuild with the flags the engine uses at development time, minified, without a source map."""
    esbuild = find_esbuild()
    if esbuild is None:
        raise RuntimeError("esbuild is missing: run nova fetch")
    lib = REPO / "lib"
    nova_lib = str(lib / "nova")
    args = [str(esbuild), str(project / entry), "--bundle", "--format=esm", "--target=es2023", "--platform=neutral", "--main-fields=module,main",
            "--minify", f"--outfile={out_file}", "--external:nova-native", f"--alias:nova={nova_lib}", f"--alias:three={nova_lib}",
            f"--alias:three/addons/controls/OrbitControls.js={lib / 'nova' / 'controls'}", f"--alias:three/examples/jsm/controls/OrbitControls.js={lib / 'nova' / 'controls'}",
            f"--alias:three/addons/loaders/GLTFLoader.js={lib / 'nova' / 'assets'}", f"--alias:three/examples/jsm/loaders/GLTFLoader.js={lib / 'nova' / 'assets'}",
            "--log-level=error", "--color=false", "--log-limit=0", '--tsconfig-raw={"compilerOptions":{"useDefineForClassFields":true}}']
    proc = subprocess.run(args, cwd=project, capture_output=True, encoding="utf-8", errors="replace", timeout=120)
    if proc.returncode != 0:
        raise RuntimeError("esbuild failed:\n" + (proc.stdout + proc.stderr)[-3000:])


def run_exe(exe, args, env=None, timeout=600, cwd=None):
    """Runs an executable to completion. Returns (exit code, summary dict or None, stdout, stderr)."""
    try:
        proc = subprocess.run([str(exe), *args], capture_output=True, encoding="utf-8", errors="replace", timeout=timeout, env=env, cwd=cwd)
    except subprocess.TimeoutExpired as exc:
        return 124, None, "", f"timeout after {timeout}s {exc.stderr or ''}"
    return proc.returncode, last_json(proc.stdout), proc.stdout, proc.stderr


def project_files(project, extra_exclude):
    """The project's data files for the archive: everything except sources, dev folders and the excluded patterns."""
    files = {}
    for path in sorted(project.rglob("*")):
        if path.is_dir():
            continue
        rel = path.relative_to(project)
        if any(part in SKIP_DIRS for part in rel.parts[:-1]) or path.name in SKIP_NAMES or path.suffix.lower() in SKIP_SUFFIXES:
            continue
        if path.name.endswith(".d.ts"):
            continue
        posix = rel.as_posix()
        # The task brief may contain a private user request. Explicit package.include can opt back in.
        if posix.casefold() == "brief.json":
            continue
        if any(fnmatch.fnmatch(posix, pattern) for pattern in extra_exclude):
            continue
        files[posix] = path
    return files


def runtime_files():
    """(source, relative target) of every runtime file of the Shipping build that a player needs."""
    items = []
    for path in sorted(SHIPPING_BIN.rglob("*")):
        if path.is_dir():
            continue
        rel = path.relative_to(SHIPPING_BIN)
        lower = rel.as_posix().lower()
        if any(lower.startswith(prefix) or ("/" + prefix) in lower for prefix in RUNTIME_EXCLUDE):
            continue
        if path.suffix.lower() in (".pdb", ".ilk", ".exp", ".lib", ".exe") or path.suffix.lower() == ".txt":
            continue
        items.append((path, rel))
    return items


def third_party_notice(name):
    """The text of licenses/THIRD_PARTY.txt: every shipped component, its version and license text."""
    lines = [f"{name} is built with nova (https://github.com/nova-engine) and the following third-party components.", ""]
    table = (REPO / "third_party" / "VERSIONS.md").read_text(encoding="utf-8")
    for row in table.splitlines():
        cells = [c.strip() for c in row.strip().strip("|").split("|")]
        if len(cells) < 6 or cells[0] in ("名称", "---") or cells[0].startswith("-"):
            continue
        component, version, license_name = cells[0], cells[1], cells[3]
        if component in ("Tracy", "doctest", "esbuild", "Node.js（便携）", "TypeScript", "NVIDIA FLIP", "ShaderMake", "MathLib", "DirectX Shader Compiler", "Slang"):
            continue  # development tools: not part of a package
        lines += ["=" * 78, f"{component} {version}", f"License: {license_name}", ""]
        directory = LICENSE_DIRS.get(component)
        if directory:
            for candidate in sorted((REPO / "third_party" / directory).glob("*")):
                if candidate.is_file() and candidate.stem.upper() in ("LICENSE", "LICENCE", "COPYING", "LICENSE-MIT", "LICENSE.MIT", "FTL"):
                    lines += [candidate.read_text(encoding="utf-8", errors="replace").strip(), ""]
                    break
    for extra in sorted(SHIPPING_BIN.glob("*.license.txt")):
        lines += ["=" * 78, extra.name.replace(".license.txt", ""), "", extra.read_text(encoding="utf-8", errors="replace").strip(), ""]
    return "\n".join(lines)


def record_runs(project, spec, stage, frames):
    """Runs the game from source with the Shipping executable: fills stage/rec/shadercache and stage/bakes.txt."""
    exe = SHIPPING_BIN / "nova.exe"
    rec = stage / "rec"
    shutil.rmtree(rec, ignore_errors=True)
    bakes = stage / "bakes.txt"
    bakes.unlink(missing_ok=True)
    sets = [[]] + [list(s) for s in (spec.get("package", {}).get("record") or [])]
    golden = spec.get("golden")
    if golden:
        sets.append(["headless=1"] + list(golden.get("args", [])))
        for variant in (golden.get("variants") or {}).values():
            sets.append(["headless=1"] + list(golden.get("args", [])) + list(variant.get("args", [])))
    env = dict(os.environ, NOVA_RECORD_BAKES=str(bakes))
    stats = []
    for extra in sets:
        n = frames if frames else int(spec.get("package", {}).get("frames", 90))
        started = time.time()
        rc, result, out, err = run_exe(exe, ["run", str(project), f"frames={n}", "hot=0", "seed=1", f"run-dir={rec}", *extra], env=env)
        if rc != 0:
            raise RuntimeError(f"recording run {' '.join(extra) or '(default)'} failed (exit {rc}): {(err or out)[-1500:]}")
        stats.append({"args": extra, "seconds": round(time.time() - started, 1)})
    manifest = rec / "shadercache" / "pipelines.txt"
    pipelines = len(manifest.read_text(encoding="utf-8").splitlines()) if manifest.exists() else 0
    return rec / "shadercache", bakes, {"runs": stats, "pipelines": pipelines}


def read_bakes(bakes_file, project):
    """bakes.json (source|scale -> baked file relative to the project) and the baked files to pack."""
    table, files = {}, {}
    if bakes_file.exists():
        for line in bakes_file.read_text(encoding="utf-8").splitlines():
            if "\t" not in line:
                continue
            key, _, baked = line.partition("\t")
            # A packaged game's project directory and engine directory are the same folder: both name a model by its relative path.
            key = key.removeprefix("@engine/")
            path = Path(baked)
            if not path.exists():
                continue
            rel = f"baked/{path.name}"  # not under .nova/: the packaged game maps that folder to the user's data directory
            table[key] = rel
            files[rel] = path
    return table, files


def package(opts):
    project = opts["project"]
    spec = json.loads((project / "nova.json").read_text(encoding="utf-8"))
    name = opts["name"] or spec.get("name") or project.name
    pkg = spec.get("package", {})
    out = Path(opts["out"]).resolve() if opts["out"] else project / ".nova" / "package" / name
    stage = project / ".nova" / "package-stage"
    stage.mkdir(parents=True, exist_ok=True)
    started = time.time()
    report = {"name": name, "project": str(project), "out": str(out)}

    if not (SHIPPING_BIN / "nova.exe").exists():
        from . import cmd_build
        log("building the Shipping configuration ...")
        code, details = cmd_build.build("shipping")
        if code != 0:
            raise RuntimeError("the Shipping build failed: " + details.get("log_tail", ""))

    log("bundling ...")
    bundle(project, spec.get("entry", "src/main.ts"), stage / "main.js")
    files = {k: v for k, v in project_files(project, pkg.get("exclude", [])).items()}
    for pattern in pkg.get("include", []):
        for path in project.glob(pattern):
            if path.is_file():
                files[path.relative_to(project).as_posix()] = path
    files["main.js"] = stage / "main.js"

    if opts["record"]:
        log("recording the shaders and models the game uses ...")
        cache_dir, bakes_file, record = record_runs(project, spec, stage, opts["frames"])
        report["recording"] = record
        shutil.rmtree(stage / "shadercache", ignore_errors=True)
        shutil.copytree(cache_dir, stage / "shadercache")
    cache_dir = stage / "shadercache"
    if not cache_dir.exists():
        raise RuntimeError("no shader cache: run without --no-record at least once")
    for path in sorted(cache_dir.iterdir()):
        files[f"shadercache/{path.name}"] = path
    bakes_table, baked_files = read_bakes(stage / "bakes.txt", project)
    files.update(baked_files)
    files["bakes.json"] = json.dumps(bakes_table, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    report["baked_models"] = len(bakes_table)

    # Assemble the package folder.
    shutil.rmtree(out, ignore_errors=True)
    (out / "data").mkdir(parents=True)
    for source, rel in runtime_files():
        target = out / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
    exe = out / f"{name}.exe"
    shutil.copyfile(SHIPPING_BIN / "nova.exe", exe)
    notice = out / "licenses" / "THIRD_PARTY.txt"
    notice.parent.mkdir(parents=True)
    notice.write_text(third_party_notice(name), encoding="utf-8", newline="\n")

    pak_path = out / "data" / "game.pak"
    report["pak"] = write_pak(pak_path, files)

    # The V8 code cache needs a run of the packaged game; the archive is written a second time with it.
    cache_file = stage / "main.jscache"
    cache_file.unlink(missing_ok=True)
    env = dict(os.environ, NOVA_CODE_CACHE_OUT=str(cache_file))
    rc, result, text, err = run_exe(exe, ["frames=30", "hot=0", "seed=1", f"run-dir={stage / 'run-cache'}"], env=env, cwd=out)
    if rc != 0 or not cache_file.exists():
        raise RuntimeError(f"the packaged game failed its first run (exit {rc}): {(err or text)[-1500:]}")
    files["main.jscache"] = cache_file
    report["pak"] = write_pak(pak_path, files)

    version = str(pkg.get("version", spec.get("version", "1.0.0")))
    icon_path = pkg.get("icon")
    icon = (project / icon_path).read_bytes() if icon_path else exe_resources.default_icon(name)
    exe_resources.apply(exe, icon, version, {
        "ProductName": spec.get("window", {}).get("title", name), "FileDescription": pkg.get("description", name), "CompanyName": pkg.get("company", ""),
        "FileVersion": version, "ProductVersion": version, "InternalName": name, "OriginalFilename": f"{name}.exe",
        "LegalCopyright": pkg.get("copyright", ""), "Comments": "Made with the nova engine"})

    # The PDB stays out of the package: it symbolizes crash reports (nova crash symbolize).
    symbols = out.parent / f"{name}.symbols"
    symbols.mkdir(exist_ok=True)
    shutil.copyfile(SHIPPING_BIN / "nova.pdb", symbols / f"{name}.pdb")

    total = sum(p.stat().st_size for p in out.rglob("*") if p.is_file())
    report.update({"size_mb": round(total / 1e6, 1), "files": sum(1 for p in out.rglob("*") if p.is_file()), "seconds": round(time.time() - started, 1),
                   "exe": str(exe), "symbols": str(symbols / f"{name}.pdb")})
    (out.parent / f"{name}.package.json").write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    return report, spec


def clean_env():
    """What a player's machine has: the system folders on PATH and nothing of this repository."""
    system_root = os.environ.get("SystemRoot", r"C:\Windows")
    return {"SystemRoot": system_root, "PATH": f"{system_root}\\System32;{system_root}", "TEMP": tempfile.gettempdir(), "TMP": tempfile.gettempdir()}


def verify(report, spec):
    """Copies the package to a clean place and checks that it starts, renders the golden picture and needs no compiler."""
    out = Path(report["out"])
    results = {}
    with tempfile.TemporaryDirectory(prefix="nova-package-verify-") as tmp:
        target = Path(tmp) / "game"
        shutil.copytree(out, target)
        exe = target / Path(report["exe"]).name
        golden = spec.get("golden") or {}
        frame = int(golden.get("frame", 30))
        run_dir = Path(tmp) / "user"
        started = time.time()
        rc, result, text, err = run_exe(exe, ["headless=1", "hot=0", "seed=1", f"autoshot={frame}", f"run-dir={run_dir}", *golden.get("args", [])],
                                    # the run ends after N frames: NOVA_WARM_WAIT lets the background warm-up of every recorded pipeline finish (and be logged) before the exit
                                    env={**clean_env(), "NOVA_WARM_WAIT": "1"}, cwd=target)
        results["exit"] = rc
        results["seconds"] = round(time.time() - started, 1)
        results["slang_free"] = not any(p.name.lower().startswith("slang") for p in target.rglob("*.dll"))
        log_text = ""
        logs = sorted(run_dir.glob("logs/run-*.jsonl"))
        for path in logs:
            log_text += path.read_text(encoding="utf-8", errors="replace")
        results["compiled_pipelines"] = log_text.count("(compiled)")
        results["warm_up"] = "shader warm-up finished" in log_text
        results["errors"] = log_text.count('"lvl":"error"') + log_text.count('"lvl":"fatal"')
        shots = [s for s in (result or {}).get("shots", []) if s.endswith(".png")]
        results["shot"] = shots[0] if shots else ""
        reference = Path(report["project"]) / "golden" / "default.png"
        if shots and reference.exists():
            flip = flip_compare(reference, shots[0], None, REPO, "dev")
            results["flip_mean"] = flip.get("mean")
            results["flip_limit"] = float(golden.get("flip_max", 0.01))
        results["ok"] = (rc == 0 and bool(shots) and results["warm_up"] and results["compiled_pipelines"] == 0 and results["errors"] == 0
                         and (results.get("flip_mean") is None or results["flip_mean"] <= results["flip_limit"]))
        if shots:
            keep = out.parent / f"{report['name']}.verify.png"
            shutil.copyfile(shots[0], keep)
            results["screenshot"] = str(keep)
    return results


def main(args):
    try:
        opts = parse(list(args.rest))
    except ValueError as exc:
        log(str(exc))
        return summary("package", "usage-error", EXIT_USAGE)
    if not (opts["project"] / "nova.json").exists():
        log(f"{opts['project']} has no nova.json")
        return summary("package", "usage-error", EXIT_USAGE)
    if opts["soak"]:
        from . import package_soak
        exes = []
        for project in [opts["project"]] + [Path(p).resolve() for p in opts["also"]]:
            spec = json.loads((project / "nova.json").read_text(encoding="utf-8"))
            name = spec.get("name") or project.name
            exe = project / ".nova" / "package" / name / f"{name}.exe"
            if not exe.exists():
                log(f"{exe} does not exist: run nova package {project} first")
                return summary("package", "error", EXIT_ERROR, message=f"{exe} is missing")
            if not (exe.parent / "data" / "game.pak").exists():
                log(f"{exe.parent} is not a complete package (no data\game.pak): run nova package {project} again")
                return summary("package", "error", EXIT_ERROR, message=f"{exe.parent} is incomplete")
            exes.append(exe)
        result = package_soak.soak(exes, opts["soak"], opts["segment"], opts["result"] or REPO / "docs" / "acceptance" / "P14-soak.json", clean_env(), opts["merge"])
        ok = result["crashes"] == 0 and (result["max_private_growth_pct"] or 0) < 2 and (result["max_vram_growth_pct"] or 0) < 2
        return summary("package", "soak-ok" if ok else "soak-failed", 0 if ok else 2, **{k: v for k, v in result.items() if k != "segments"})
    try:
        report, spec = package(opts)
    except (RuntimeError, OSError, ValueError) as exc:
        log(str(exc))
        return summary("package", "error", EXIT_ERROR, message=str(exc)[-1500:])
    code = 0
    if opts["verify"]:
        report["verify"] = verify(report, spec)
        if not report["verify"]["ok"]:
            code = 2
    return summary("package", "ok" if code == 0 else "verify-failed", code, **report)
