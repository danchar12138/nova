"""nova package <project> [options]: turns a project into a folder that runs on a machine without any development tools.

What it does:
  1. requires a verified Shipping runtime;
  2. bundles and minifies the TypeScript (esbuild) into main.js;
  3. recording runs: the game runs from source (frames=N, default configuration and the "package.record" argument sets of nova.json,
     plus golden arguments and frozen verification replays) so that every pipeline it creates is compiled once and recorded (shadercache/ + pipelines.txt) and
     every model it cooks is listed (bakes.json);
  4. packs data/game.pak (project data, bundle, baked models, shader cache) and runs the packaged game once to produce the V8 code cache;
  5. copies the runtime DLLs (no compiler, no validation layer, no PDB), sets icon and version information, writes
     licenses/THIRD_PARTY.txt; the PDB goes next to the package (<out>.symbols/) for `nova package crash symbolize`.
  6. checks the candidate before publishing the game, debug symbols and receipt together. Failed checks retain their own evidence.
Options: --out DIR, --name NAME, --frames N, --no-record (reuse only an intact recording with matching game, runtime and shader inputs), --verify (run the finished package
in a clean copy with no dev tools on PATH and compare its picture with an optional golden image), --verify-replay FILE (also execute a project-authored gameplay replay), --soak SECONDS (long run, writes the result file).
The last stdout line is the JSON summary.
"""
import fnmatch
import hashlib
import json
import math
import os
import re
import stat
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from . import exe_resources
from .assessment import run_coverage, technical_assessment
from .common import LOCAL_TOOLS, EXIT_ENV, EXIT_ERROR, EXIT_USAGE, REPO, log, summary
from .contracts import PACKAGE_FRAMES, PACKAGE_RUNTIME
from .engine_run import default_seed, flip_compare, last_json
from .pak_writer import write_pak
from .project_inputs import file_digest

from .provenance import runtime_dir

SHIPPING_BIN = runtime_dir(REPO, "shipping") / "bin"
SKIP_DIRS = {".nova", ".git", "node_modules", "golden", "tests", "docs", "__pycache__"}
SKIP_SUFFIXES = {".ts", ".tsx", ".slang", ".slangh", ".map", ".md", ".pdb"}
SKIP_NAMES = {"tsconfig.json", "package.json", "package-lock.json"}
# Never part of a package: compiler, validation layer, debug files, tools.
RUNTIME_EXCLUDE = ("slang", "dxcompiler", "dxil", "d3d12sdklayers", "nova_tests", "nova_flip", "nova_gpu_probe", "nrd.lib")
LICENSE_DIRS = {"SDL3": "sdl", "NVRHI": "nvrhi", "enkiTS": "enkits", "efsw": "efsw", "nlohmann/json": "json", "stb": "stb", "Jolt Physics": "jolt",
                "Recast & Detour": "recast", "FreeType": "freetype", "RmlUi": "rmlui", "miniaudio": "miniaudio", "meshoptimizer": "meshoptimizer",
                "NRD": "nrd", "DirectX-Headers": "directx-headers", "Manifold": "manifold"}


def command_parser():
    from .contracts import Parser
    p = Parser(prog='nova package', description='Verify replays through the final check. Use audit or crash for distribution diagnostics.')
    p.add_argument('project', type=Path)
    p.add_argument('--config', default='shipping', choices=['shipping'])
    for name in ('--out', '--name', '--result'):
        p.add_argument(name)
    p.add_argument('--frames', type=int, help='Record this many frames per run. A shorter recording does not shorten the startup check. '
                   'Exercise new states via package.record or --verify-replay. Use renderConfig.packageRecording to prepare project pipelines.')
    p.add_argument('--soak', type=int, default=0)
    p.add_argument('--segment', type=int, default=600)
    for name in ('--also', '--merge'):
        p.add_argument(name, action='append', default=[])
    p.add_argument('--verify-replay', dest='replays', action='append', default=[], metavar='FILE')
    p.add_argument('--trial-delivery', action='store_true')
    p.add_argument('--verify', action='store_true', help='Check a clean copy before publishing. Run through the project startup '
                   f'span (package.frames, default {PACKAGE_FRAMES}), recorded default run and golden shot. Failed candidates leave the prior release intact.')
    p.add_argument('--no-record', action='store_false', dest='record', help='reuse only intact recordings with matching inputs')
    return p


def parse(argv):
    opts = vars(command_parser().parse_args(argv))
    opts['project'] = opts['project'].resolve()
    opts['verify'] |= opts['trial_delivery'] or bool(opts['replays'])
    if opts["frames"] is not None and opts["frames"] < 1:
        raise ValueError("--frames must be positive")
    if opts["trial_delivery"] and (not opts["record"] or opts["soak"] or opts["out"]):
        raise ValueError("--trial-delivery requires fresh recording and the default .nova package directory without --soak")
    if opts["replays"] and opts["soak"]:
        raise ValueError("--verify-replay cannot be combined with --soak")
    return opts


def find_esbuild():
    found = sorted((REPO / "third_party" / "_downloads" / "esbuild").rglob("esbuild.exe"))
    return found[0] if found else None


def bundle(project, entry, out_file):
    """esbuild with the flags the engine uses at development time, minified, without a source map."""
    esbuild = find_esbuild()
    if esbuild is None:
        raise RuntimeError("esbuild is missing: run nova fetch")
    nova_lib = str(REPO / "lib/nova")
    args = [str(esbuild), str(project / entry), "--bundle", "--format=esm", "--target=es2023", "--platform=neutral", "--main-fields=module,main",
            "--minify", "--external:nova-native", f"--alias:nova={nova_lib}",
            "--log-level=error", "--color=false", "--log-limit=0", '--tsconfig-raw={"compilerOptions":{"useDefineForClassFields":true}}']
    # Only publish after checking the files actually included by this minified build.
    with tempfile.TemporaryDirectory(dir=out_file.parent) as folder:
        metadata = Path(folder) / 'inputs.json'
        output = Path(folder) / out_file.name
        args.extend([f"--outfile={output}", f"--metafile={metadata}"])
        proc = subprocess.run(args, cwd=project, capture_output=True, encoding="utf-8", errors="replace", timeout=120)
        if proc.returncode != 0:
            raise RuntimeError("esbuild failed:\n" + (proc.stdout + proc.stderr)[-3000:])
        for name, info in json.loads(metadata.read_bytes())['inputs'].items():
            if name.startswith(('data:', '<')) or Path(name).suffix.lower() not in (
                    '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'):
                continue
            data = (project / name).read_bytes()
            if len(data) != info['bytes']:
                raise RuntimeError(f"script input changed during build: {name}; retry")
            try:
                data.decode('utf-8')
            except UnicodeDecodeError as exc:
                raise RuntimeError(f"NV-SCRIPT-0001 invalid UTF-8 sequence in '{name}' at byte offset {exc.start} "
                                   "(zero-based). Save the file as UTF-8 and retry.") from exc
        output.replace(out_file)


def run_exe(exe, args, env=None, timeout=600, cwd=None):
    """Runs an executable to completion. Returns (exit code, summary dict or None, stdout, stderr)."""
    try:
        proc = subprocess.run([str(exe), *args], capture_output=True, encoding="utf-8", errors="replace", timeout=timeout, env=env, cwd=cwd)
    except subprocess.TimeoutExpired as exc:
        return 124, None, "", f"timeout after {timeout}s {exc.stderr or ''}"
    return proc.returncode, last_json(proc.stdout), proc.stdout, proc.stderr


def project_files(project, extra_exclude, *, exclude=()):
    """The project's data files for the archive: everything except sources, dev folders and the excluded patterns."""
    files = {}
    for path in sorted(project.rglob("*")):
        if path.is_dir():
            continue
        if any(path == root or path.is_relative_to(root) for root in exclude):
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


def runtime_files(runtime=None):
    """(source, relative target) of every runtime file of the Shipping build that a player needs."""
    runtime = set(PACKAGE_RUNTIME if runtime is None else runtime)
    excluded = set(RUNTIME_EXCLUDE)
    if "streamline" not in runtime:
        excluded.update(("nvngx", "sl."))
    if "fsr" not in runtime:
        excluded.add("amd_fidelityfx")
    items = []
    from .provenance import ORIGIN, _read
    allowed = _read(SHIPPING_BIN.parent, 'shipping')['artifacts'] if (SHIPPING_BIN.parent / ORIGIN).is_file() else None
    for path in sorted(SHIPPING_BIN.rglob("*")):
        if path.is_dir():
            continue
        rel = path.relative_to(SHIPPING_BIN)
        if allowed is not None and rel.as_posix() not in allowed:
            continue
        lower = rel.as_posix().lower()
        if any(lower.startswith(prefix) or ("/" + prefix) in lower for prefix in excluded):
            continue
        if path.suffix.lower() in (".pdb", ".ilk", ".exp", ".lib", ".exe") or path.suffix.lower() == ".txt":
            continue
        items.append((path, rel))
    return items


def third_party_notice(name):
    """The text of licenses/THIRD_PARTY.txt: every shipped component, its version and license text."""
    lines = [f"{name} is built with Nova and the following third-party components.", ""]
    components = json.loads((REPO / "third_party" / "components.json").read_text(encoding="utf-8"))
    for row in components:
        component, version, license_name = row["name"], row["version"], row["license"]
        if row.get("development") or component in ("minishlab/potion-multilingual-128M", "Tracy", "doctest", "esbuild", "Node.js（便携）", "TypeScript", "NVIDIA FLIP", "ShaderMake", "MathLib", "DirectX Shader Compiler", "Slang"):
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


def startup_frames(spec):
    return spec.get('package', {}).get('frames', PACKAGE_FRAMES)


def graphics_config(spec, *, validate_render=True):
    if not isinstance(spec, dict):
        raise ValueError("nova.json must contain a JSON object")
    from .contracts import validate_project
    fields = validate_project(spec)
    graphics, pkg, render = (spec.get(k, {}) for k in ("graphics", "package", "render"))
    modes = graphics.get("modes", [])
    default = render.get("mode", "raster")
    if "modes" in graphics and default not in modes:
        raise ValueError(f"graphics.modes must include render.mode ({default}). See nova api nova.json.graphics.modes")
    if validate_render:
        from .cmd_check import render_contract_errors
        issues = render_contract_errors(spec)
        if issues:
            raise ValueError(issues[0]["message"])
    runtime = pkg.get("runtime", fields['package']['runtime']['default'])
    return {"modes": modes, "default": default, "runtime": runtime}


def recording_sets(spec):
    config = graphics_config(spec)
    sets = [[], *spec.get("package", {}).get("record", [])]
    for mode in config["modes"]:
        if mode != config["default"] and ["mode=" + mode] not in sets:
            sets.append(["mode=" + mode])
    golden = spec.get("golden")
    if golden:
        sets.append(["headless=1"] + list(golden.get("args", [])))
        for variant in (golden.get("variants") or {}).values():
            sets.append(["headless=1"] + list(golden.get("args", [])) + list(variant.get("args", [])))
    return sets


def record_runs(project, spec, stage, frames, probes=()):
    """Record into a new, private generation. No previous cache or bake list is modified."""
    exe = SHIPPING_BIN / "nova.exe"
    rec = stage / "rec"
    bakes = stage / "bakes.txt"
    sets = recording_sets(spec)
    config = graphics_config(spec)
    env = dict(os.environ, NOVA_RECORD_BAKES=str(bakes))
    stats = []

    def collect(extra, n, snapshot=None):
        n = int(next((arg[7:] for arg in reversed(extra) if arg.startswith('frames=')), n))
        args = [arg for arg in extra if not arg.startswith('frames=')]
        started = time.time()
        rc, result, out, err = run_exe(exe, ["run", str(project), f"frames={n}", "hot=0", *default_seed(extra), f"run-dir={rec}", *args], env=env)
        # A completed negative check is still a recording. Verify the actual archive independently.
        negative = snapshot is not None and rc == 2 and (result or {}).get("result") == "replay-failed"
        if rc != 0 and not negative:
            raise RuntimeError(f"recording run {' '.join(extra) or '(default)'} failed (exit {rc}): {(err or out)[-1500:]}")
        row = {"args": extra, "requested_frames": n, "frames": (result or {}).get("frames"),
               "sim_frames": (result or {}).get("sim_frames"), "seconds": round(time.time() - started, 1)}
        if type(row['sim_frames']) is not int or row['sim_frames'] < n:
            raise RuntimeError(f"incomplete recording {extra}: simulated {row['sim_frames']} of {n} frames")
        if snapshot is not None:
            row.update(args=["headless=1"], verification_replay_sha256=snapshot)
            if row["frames"] != n:
                raise RuntimeError(f"verification replay {snapshot} recorded {row['frames']} of {n} frames")
        if config["modes"]:
            expected = next((arg[5:] for arg in reversed(extra) if arg.startswith("mode=")), config["default"])
            row["graphics"] = (result or {}).get("graphics")
            if expected not in config["modes"] or (row["graphics"] or {}).get("mode") != expected:
                raise RuntimeError(f"graphics.modes: expected {expected} during recording; got {row['graphics']}")
        if any(arg.startswith("input=") for arg in extra):
            row["replay"] = checked_dispatch(result or {})
            if row["replay"] is None or bool(row["replay"]["failed"]) != negative:
                raise RuntimeError(f"incomplete input replay during recording: {extra}, frames={n}; check package.record and --frames")
        stats.append(row)

    for extra in sets:
        collect(extra, frames or startup_frames(spec))
    # Reuse exactly the requested bytes and frame range, not a second read of the mutable project file.
    # Repeated verification still runs each time, but a repeated identical recording adds no coverage.
    if probes:
        with tempfile.TemporaryDirectory(prefix="nova-record-input-") as tmp:
            frozen = Path(tmp) / "input.json"
            from .cmd_trial import dispatch_coverage
            for raw, (plan, n) in {raw: (plan, n) for raw, plan, n in probes}.items():
                frozen.write_bytes(raw)
                collect(["headless=1", f"input={frozen}"], n, hashlib.sha256(raw).hexdigest())
                if not dispatch_coverage(plan, stats[-1], 6) or frozen.read_bytes() != raw:
                    raise RuntimeError("verification replay changed or dispatch differs from recorded input")
    manifest = rec / "shadercache" / "pipelines.txt"
    pipelines = len(manifest.read_text(encoding="utf-8").splitlines()) if manifest.exists() else 0
    return rec / "shadercache", bakes, {"runs": stats, "pipelines": pipelines}


def recording_inputs(project, spec, resources):
    # Verification-only tests do not invalidate the recorded game. Project-authored recording inputs do.
    paths = {**resources, '/shipping': SHIPPING_BIN / 'nova.exe', 'nova.json': project / 'nova.json'}
    for args in recording_sets(spec):
        for arg in args:
            if arg.startswith('input='):
                paths['/record/' + arg[6:]] = project / arg[6:]
    for root, prefix in [(REPO / 'lib/shaders', '/engine/'), (project / 'shaders', 'shaders/')]:
        for path in root.rglob('*'):
            if path.is_file():
                paths[prefix + path.relative_to(root).as_posix()] = path
    return {key: file_digest(path) for key, path in paths.items()}


def recorded_files(take, project):
    # NSC2 prefixes each entry with the byte length of the portable image, excluding local source paths.
    files = {}
    cache = take / 'rec/shadercache'
    for path in sorted(cache.iterdir()):
        if path.name == 'pipelines.txt':
            files['shadercache/pipelines.txt'] = path.read_bytes()
        elif path.suffix == '.nsc':
            data = path.read_bytes()
            end = int.from_bytes(data[4:8], 'little')
            if data[:4] != b'NSC2' or not 8 < end < len(data):
                raise ValueError('invalid recorded shader: ' + str(path))
            files['shadercache/' + path.name] = data[:end]
    if not files:
        raise ValueError('no recorded shader cache: ' + str(cache))
    table = {}
    bakes = take / 'bakes.txt'
    if bakes.exists():
        for line in bakes.read_text(encoding='utf-8').splitlines():
            key, _, baked = line.partition('\t')
            path = Path(baked)
            if re.fullmatch(r'vt:[a-f0-9]{16}', key):
                reject_linked_path(path)
                if not path.is_file() or not path.resolve().is_relative_to(project / '.nova'):
                    raise ValueError('missing virtual texture bake: ' + line)
                with path.open('rb') as stream:
                    if stream.read(4) != b'NVT1':
                        raise ValueError('invalid virtual texture bake: ' + line)
                name = '/vt/' + key[3:] + '.nvt'
                previous = files.setdefault(name, path)
                if previous != path and file_digest(previous) != file_digest(path):
                    raise ValueError('conflicting virtual texture bakes: ' + key)
                continue
            if (not key or not path.is_file() or path.resolve().parent != project / '.nova/cache'
                    or path.suffix not in ('.nbake', '.nbtex')):
                raise ValueError('invalid or missing recorded bake: ' + line)
            rel = 'baked/' + path.name
            if table.setdefault(key, rel) != rel:
                raise ValueError('inconsistent recording for ' + key)
            files[rel] = path
    files['bakes.json'] = json.dumps(table, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()
    return files, len(table)


def require_matching(expected, actual):
    if not isinstance(expected, dict):
        raise ValueError('invalid recording manifest')
    for key in sorted(expected.keys() | actual.keys()):
        if expected.get(key) != actual.get(key):
            raise ValueError('changed recording input or output: ' + key)


def recording(opts, spec, stage, resources, probes):
    # Commit exactly one pointer after all runs succeed. A failed or killed run cannot mix two generations.
    project = opts['project']
    pointer = stage / 'recording.json'
    fresh = opts['record']
    inputs = recording_inputs(project, spec, resources)
    if fresh:
        take = Path(tempfile.mkdtemp(dir=stage, prefix='take-'))
        (take / '.recording').touch()
        log('recording shaders and models ...')
        _, _, stats = record_runs(project, spec, take, opts['frames'], probes)
        require_matching(inputs, recording_inputs(project, spec, resources))
    try:
        if not fresh:
            manifest = json.loads(pointer.read_bytes())
            if not isinstance(manifest, dict) or not re.fullmatch(r'take-[a-z0-9_]+', str(manifest.get('take'))):
                raise ValueError('invalid recording pointer')
            take = stage / manifest['take']
            stats = manifest['stats']
            require_matching(manifest['inputs'], inputs)
        reject_linked_path(take)
        files, count = recorded_files(take, project)
        outputs = {key: file_digest(value) if isinstance(value, Path) else hashlib.sha256(value).hexdigest()
                   for key, value in files.items()}
        if fresh:
            write_report(pointer, dict(take=take.name, inputs=inputs, outputs=outputs, stats=stats))
            # Only private recording scratch may be collected. Do not follow a relocated directory.
            for old in stage.glob('take-*/.recording'):
                if (old.parent != take and old.resolve() == old and old.parent.parent == stage.resolve()
                        and re.fullmatch(r'take-[a-z0-9_]+', old.parent.name)):
                    shutil.rmtree(old.parent, ignore_errors=True)
        else:
            require_matching(manifest['outputs'], outputs)
    except (ValueError, OSError, KeyError, TypeError) as exc:
        if fresh:
            raise
        raise ValueError(f'cannot reuse recording: {exc}; run without --no-record') from exc
    return files, count, dict(stats, reused=not fresh, manifest=str(pointer), generation=take.name), {**inputs, **outputs}


def reject_linked_path(path):
    """Check the lexical path before resolving it, including Windows junctions."""
    for part in (path, *path.parents):
        try:
            info = part.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            raise ValueError("package output cannot follow a symbolic link or reparse point: " + str(part))


def destination(opts, spec):
    """Resolve the explicitly selected output before building or deleting anything."""
    project = opts["project"].resolve()
    name = opts["name"] if opts["name"] is not None else spec.get("name", project.name)
    reserved = {"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", *[f"COM{i}" for i in range(1, 10)],
                *[f"LPT{i}" for i in range(1, 10)], *[f"{prefix}{digit}" for prefix in ("COM", "LPT") for digit in "鹿虏鲁"]}
    if (not isinstance(name, str) or not name or name in (".", "..") or name.rstrip(" .") != name
            or re.search(r'[<>:"/\\|?*\x00-\x1f]', name) or name.split(".")[0].upper() in reserved):
        raise ValueError("package name must be one valid Windows file name")
    raw = Path(os.path.abspath(opts["out"])) if opts["out"] else project / ".nova/package" / name
    reject_linked_path(raw)
    out = raw.resolve()
    stage = project / ".nova/package-stage"
    reject_linked_path(stage)
    entry = (project / spec.get("entry", "src/main.ts")).resolve()
    if (out == out.parent or project.is_relative_to(out) or REPO.is_relative_to(out)
            or entry.is_relative_to(out) or out.is_relative_to(stage) or stage.is_relative_to(out)
            or out.is_relative_to(SHIPPING_BIN) or SHIPPING_BIN.is_relative_to(out)):
        raise ValueError("package output overlaps project sources, staging, repository or runtime: " + str(out))
    for suffix in (".symbols", ".verify", ".package.json"):
        sidecar = out.parent / (name + suffix)
        reject_linked_path(sidecar)
        if entry.is_relative_to(sidecar) or project.is_relative_to(sidecar):
            raise ValueError("package sidecar overlaps project input: " + str(sidecar))
        if sidecar == out or sidecar.is_relative_to(out) or out.is_relative_to(sidecar):
            raise ValueError("package output overlaps its report, evidence or symbols: " + str(out))
    if out.exists():
        if not out.is_dir():
            raise ValueError("package output must be a directory: " + str(out))
        if any(out.iterdir()):
            archive = out / "data/game.pak"
            executable = out / (name + ".exe")
            reject_linked_path(archive)
            reject_linked_path(executable)
            if not archive.is_file() or not executable.is_file():
                raise ValueError("nonempty output is not an existing package; existing files preserved: " + str(out))
            with archive.open("rb") as source:
                if source.read(4) != b"NPK1":
                    raise ValueError("output has no valid package marker; existing files preserved: " + str(out))
    return out, name


def write_report(path, value):
    """Replace a JSON report only after its complete UTF-8 serialization succeeds."""
    raw = (json.dumps(value, indent=2, ensure_ascii=False, allow_nan=False) + "\n").encode("utf8")
    temporary = path.with_name(path.name + ".tmp")
    reject_linked_path(path)
    reject_linked_path(temporary)
    temporary.write_bytes(raw)
    temporary.replace(path)


def package_inventory(root):
    """Describe all shipped file bytes. This is local provenance, without a trust claim."""
    result = {}
    def failed(error):
        raise error
    for current, directories, names in os.walk(root, followlinks=False, onerror=failed):
        for name in [*directories, *names]:
            reject_linked_path(Path(current) / name)
        for name in sorted(names):
            path = Path(current) / name
            if not path.is_file():
                raise ValueError("package evidence needs regular files: " + str(path))
            result[path.relative_to(root).as_posix()] = {"bytes": path.stat().st_size, "sha256": file_digest(path)}
    return dict(sorted(result.items()))


def package(opts, probes=(), binding=None):
    project = opts["project"]
    spec = json.loads((project / "nova.json").read_text(encoding="utf-8"))
    config = graphics_config(spec)
    out, name = destination(opts, spec)
    pkg = spec.get("package", {})
    if config["modes"]:
        opts["verify"] = True
    stage = project / ".nova" / "package-stage"
    stage.mkdir(parents=True, exist_ok=True)
    started = time.time()
    report = {"name": name, "project": str(project), "out": str(out), "graphics": config,
              "runtime": str(SHIPPING_BIN / "nova.exe")}

    if not (SHIPPING_BIN / "nova.exe").exists():
        raise ValueError(f'missing {SHIPPING_BIN / "nova.exe"}. Restore the matching SDK or explicitly build Shipping.')

    from .version import source_version
    version = json.loads(subprocess.check_output([str(SHIPPING_BIN / "nova.exe"), "version"], timeout=15))
    if version.get("version") != source_version() or version.get("config") != "shipping":
        raise ValueError("rebuild Shipping for this version: nova build --config shipping")
    log("bundling ...")
    bundle(project, spec.get("entry", "src/main.ts"), stage / "main.js")
    excluded = (out, out.parent / f"{name}.symbols", out.parent / f"{name}.verify", out.parent / f"{name}.package.json", out.parent / f"{name}.package.json.tmp")
    # Verification inputs are development data even when outside tests/. Explicit package.include still owns the choice.
    private = tuple((project / item).resolve() for item in opts["replays"])
    excluded += (stage, *out.parent.glob('.nova-candidate-*'), *out.parent.glob('.nova-previous-*'))
    resources = project_files(project, [], exclude=excluded + private)
    files = {key: path for key, path in resources.items()
             if not any(fnmatch.fnmatch(key, pattern) for pattern in pkg.get('exclude', []))}
    for pattern in pkg.get("include", []):
        for path in project.glob(pattern):
            if path.is_file() and not any(path == root or path.is_relative_to(root) for root in excluded):
                files[path.relative_to(project).as_posix()] = path
    if opts.get("trial_delivery") and any(key.casefold().startswith(".nova/") for key in files):
        raise ValueError("--trial-delivery cannot ship private .nova history via package.include")
    files["main.js"] = stage / "main.js"
    if 'prelude.js' in files:
        raise ValueError('prelude.js is reserved for the engine startup script')
    files['prelude.js'] = REPO / 'lib/prelude.js'
    resources.update(files)

    recorded, report['baked_models'], report['recording'], expected = recording(opts, spec, stage, resources, probes)
    # Random access streams are recorded and verified like other outputs, but live beside the archive.
    streams = {k: recorded.pop(k) for k in list(recorded) if k.startswith('/vt/')}
    files.update(recorded)

    # Run the candidate before touching a previous build. A sibling directory permits same-volume renames.
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent, prefix=".nova-candidate-") as temp:
        candidate = Path(temp) / "game"
        # A verified copy runs through startup below. Otherwise use the existing code-cache launch for that check.
        default_run = next(iter(report['recording']['runs']), {})
        report['startup_frames'] = max(startup_frames(spec), default_run.get('requested_frames') or 0,
                                       default_run.get('sim_frames') or 0, opts.get('frames') or 0)
        if streams:
            folder = candidate / 'data/vt'
            folder.mkdir(parents=True)
            for key, source in streams.items():
                target = folder / Path(key).name
                shutil.copyfile(source, target)
                if file_digest(target) != expected[key]:
                    raise ValueError('virtual texture changed after recording: ' + key)
            report['virtual_textures'] = {'containers': len(streams), 'bytes': sum(p.stat().st_size for p in streams.values())}
        assemble(candidate, project, name, spec, stage, files, report, expected, opts['verify'])
        symbols = out.parent / f"{name}.symbols" / f"{name}.pdb"
        symbols.parent.mkdir(exist_ok=True)
        reject_linked_path(symbols)
        pdb = Path(temp) / symbols.name
        shutil.copyfile(SHIPPING_BIN / "nova.pdb", pdb)
        report.update(verification_status="not_run", published=False, assessment=technical_assessment())
        if opts['verify']:
            check_candidate(report, candidate, spec, probes, binding)
            if not report['verify']['ok']:
                report['seconds'] = round(time.time() - started, 1)
                folder = report['verify'].get('evidence_dir')
                if folder:
                    report['attempt_report'] = str(Path(folder) / 'candidate.json')
                    write_report(Path(report['attempt_report']), report)
                return report, spec
        report.update(exe=str(out / f"{name}.exe"), symbols=str(symbols), published=True,
                      seconds=round(time.time() - started, 1))
        receipt = Path(temp) / "package.json"
        write_report(receipt, report)
        if destination(opts, spec) != (out, name):
            raise ValueError("package destination changed during assembly")
        publish_package(candidate, out, pdb, symbols, receipt, out.parent / f"{name}.package.json")
    return report, spec


def publish_package(candidate, out, pdb, symbols, receipt, report):
    # Backups must survive even if the operating system also refuses rollback.
    backup = Path(tempfile.mkdtemp(dir=out.parent, prefix=".nova-previous-"))
    saved, installed = [], []
    try:
        for old, key in [(report, 'report'), (symbols, 'pdb'), (out, 'game')]:
            reject_linked_path(old)
            if old.exists():
                if old != out and not old.is_file():
                    raise ValueError(f"expected a regular package sidecar: {old}")
                old.rename(backup / key)
                saved.append((backup / key, old))
        for source, target in [(candidate, out), (pdb, symbols), (receipt, report)]:
            source.rename(target)
            installed.append((target, source))
    except BaseException:
        for target, source in reversed(installed):
            target.rename(source)
        for previous, old in reversed(saved):
            previous.rename(old)
        backup.rmdir()
        raise
    if backup.resolve() == backup and backup.parent == out.parent:
        shutil.rmtree(backup)


def assemble(out, project, name, spec, stage, files, report, expected, verify_requested):
    pkg = spec.get("package", {})
    runtime = report["graphics"]["runtime"]
    (out / "data").mkdir(parents=True, exist_ok=True)
    for source, rel in runtime_files(runtime):
        target = out / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
    exe = out / f"{name}.exe"
    shutil.copyfile(SHIPPING_BIN / "nova.exe", exe)
    notice = out / "licenses" / "THIRD_PARTY.txt"
    notice.parent.mkdir(parents=True)
    notice.write_text(third_party_notice(name), encoding="utf-8", newline="\n")

    log("writing game.pak ...")
    pak_path = out / "data" / "game.pak"
    report["pak"] = write_pak(pak_path, files, expected=expected)

    # The V8 code cache needs a run of the packaged game; the archive is written a second time with it.
    cache_file = stage / "main.jscache"
    cache_file.unlink(missing_ok=True)
    env = dict(os.environ, NOVA_CODE_CACHE_OUT=str(cache_file))
    frames = 30 if verify_requested else max(30, report['startup_frames'])
    run_dir = out.parent / 'run-cache'
    rc, result, text, err = run_exe(exe, [f"frames={frames}", "hot=0", "seed=1", f"run-dir={run_dir}"], env=env, cwd=out)
    result = result or {}
    observed = result.get('sim_frames', result.get('frames'))
    report['cache_launch'] = {'requested_frames': frames, 'sim_frames': observed}
    logs = (run_dir / 'logs/latest.jsonl')
    launch_log = logs.read_text(encoding='utf8', errors='replace') if logs.is_file() else ''
    missing = missing_shader(launch_log)
    if (rc != 0 or not cache_file.is_file() or result.get('result') != 'ok' or missing or
            type(observed) is not int or observed < frames):
        cause = result.get('message') or (err or text)[-1200:] or 'no code cache produced'
        # The candidate directory is temporary. Preserve the actionable cause before it disappears.
        for line in launch_log.splitlines():
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if isinstance(row, dict) and row.get('lvl') == 'error' and row.get('msg'):
                cause = f"{cause} [{row.get('code', row.get('cat', 'engine'))}] {str(row['msg'])[:600]}"
                break
        raise CandidateFailure(f"First launch failed at simulation frame {observed} of {frames} (exit {rc}). {cause}", missing)
    files["main.jscache"] = cache_file
    report["pak"] = write_pak(pak_path, files, expected=expected)

    version = str(pkg.get("version", spec.get("version", "1.0.0")))
    icon_path = pkg.get("icon")
    icon = (project / icon_path).read_bytes() if icon_path else None
    exe_resources.apply(exe, icon, version, {
        "ProductName": spec.get("window", {}).get("title", name), "FileDescription": pkg.get("description", name), "CompanyName": pkg.get("company", ""),
        "FileVersion": version, "ProductVersion": version, "InternalName": name, "OriginalFilename": f"{name}.exe",
        "LegalCopyright": pkg.get("copyright", "")})

    entries = [p for p in out.rglob("*") if p.is_file()]
    report.update(size_mb=round(sum(p.stat().st_size for p in entries) / 1e6, 1), files=len(entries))


class CandidateFailure(RuntimeError):
    def __init__(self, message, missing):
        super().__init__(message)
        self.missing = missing


def clean_env():
    """What a player's machine has: the system folders on PATH and nothing of this repository."""
    system_root = os.environ.get("SystemRoot", r"C:\Windows")
    return {"SystemRoot": system_root, "PATH": f"{system_root}\\System32;{system_root}", "TEMP": tempfile.gettempdir(), "TMP": tempfile.gettempdir()}


def checked_dispatch(result):
    """A zero exit status may describe a preview that ended before its input or checks."""
    replay = result.get("replay")
    fields = ("protocol", "events_planned", "events_queued", "events_frame_ack", "checks_planned", "checks", "failed")
    if (not isinstance(replay, dict) or replay.get("complete") is not True
            or any(type(replay.get(k)) is not int or replay[k] < 0 for k in fields)
            or replay["protocol"] != 1 or replay["events_planned"] != replay["events_queued"]
            or replay["events_frame_ack"] != replay["events_queued"]
            or replay["checks_planned"] != replay["checks"] or replay["failed"] > replay["checks"]
            or not isinstance(replay.get("results"), list) or len(replay["results"]) != replay["checks"]):
        return None
    return {k: replay[k] for k in (*fields, "complete")}


def verification_inputs(project, files):
    """Snapshot once, before packaging. Never add the probes to game.pak for verification."""
    if not files:
        return []
    from .cmd_trial import replay_frames
    probes = []
    for name in files:
        path = (project / name).resolve()
        if (Path(name).anchor or not path.is_relative_to(project) or path.suffix.lower() != ".json"
                or any(part.casefold() == ".nova" for part in path.relative_to(project).parts)):
            raise ValueError("--verify-replay needs a project-relative JSON file outside .nova")
        raw = path.read_bytes()
        plan = json.loads(raw.decode("utf-8-sig"))
        frames = replay_frames(plan)
        json.dumps(plan, allow_nan=False)
        probes.append((raw, plan, frames))
    return probes


def missing_shader(text):
    """Surface only the first failure and the closest recorded difference. Full switches stay in the log."""
    for line in text.splitlines():
        if 'missing_shader' not in line:
            continue
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if not isinstance(row, dict) or row.get('cat') != 'shader' or row.get('code') != 'NV-GPU-0007':
            continue
        data = row.get('data')
        if isinstance(data, dict) and data.get('kind') == 'missing_shader':
            nearest = data.get('nearest')
            if isinstance(nearest, dict):
                for key in ('added', 'removed'):
                    nearest[key] = [flag.partition('=')[0] for flag in nearest.get(key, []) if isinstance(flag, str)]
            return {'frame': row.get('f'), **{key: data.get(key) for key in ('file', 'pipeline', 'type', 'entries', 'nearest')}}
    return None


def verify_run(report, args, suffix, probe=None, *, evidence, manifest):
    """One fresh copy and user directory per run, with retained local execution evidence."""
    out = Path(report["out"])
    with tempfile.TemporaryDirectory(prefix="nova-package-verify-") as tmp:
        target = Path(tmp) / "game"
        shutil.copytree(out, target)
        if manifest is not None and package_inventory(target) != manifest:
            raise RuntimeError("verification copy differs from the recorded package")
        exe = target / Path(report["exe"]).name
        run_dir = Path(tmp) / "user"
        if probe:
            raw, plan, frames = probe
            replay = Path(tmp) / "input.json"
            replay.write_bytes(raw)
            args = [f"input={replay}", f"frames={frames}", f"autoshot={frames}"]
        started = time.time()
        executed = ["headless=1", "hot=0", f"run-dir={run_dir}", *args]
        rc, result, stdout, err = run_exe(exe, executed,
                                     env={**clean_env(), "NOVA_WARM_WAIT": "1"}, cwd=target)
        result = result or {}
        evidence.mkdir(parents=True, exist_ok=True)
        (evidence / "stdout.txt").write_text(stdout, encoding="utf8", newline="\n")
        (evidence / "stderr.txt").write_text(err, encoding="utf8", newline="\n")
        write_report(evidence / "engine.json", result)
        write_report(evidence / "arguments.json", executed)
        if probe:
            (evidence / "input.json").write_bytes(raw)
        if (run_dir / "logs").exists():
            shutil.copytree(run_dir / "logs", evidence / "logs")
        logs = sorted(run_dir.glob("logs/run-*.jsonl"))
        text = "".join(path.read_text(encoding="utf-8", errors="replace") for path in logs)
        capture_frame = int(next(arg[9:] for arg in reversed(args) if arg.startswith('autoshot=')))
        shot = next((Path(s) for s in result.get("shots", []) if isinstance(s, str)
                     and Path(s).name == f"f{capture_frame:04d}.png"), None)
        captured = bool(shot and shot.resolve().is_relative_to(run_dir.resolve()) and shot.is_file() and shot.stat().st_size)
        compilers = [p.name for p in target.rglob("*") if p.is_file() and p.suffix.lower() == ".dll"
                     and p.name.lower().startswith(("slang", "dxcompiler", "dxil."))]
        dispatch = checked_dispatch(result)
        row = {"assessment": technical_assessment(), "coverage": run_coverage(result),
               "graphics": result.get("graphics"), "exit": rc, "seconds": round(time.time() - started, 1), "frames": result.get("frames"),
               "slang_free": not any(p.lower().startswith("slang") for p in compilers), "compiler_dlls": sorted(compilers),
               "compiled_pipelines": text.count("(compiled)"), "warm_up": "shader warm-up finished" in text,
               "errors": text.count('"lvl":"error"') + text.count('"lvl":"fatal"'), "shot": str(shot) if captured else "",
               "gpu_command_errors": result.get("gpu_command_errors"), "replay_receipt": dispatch}
        requested = int(next(arg[7:] for arg in reversed(args) if arg.startswith('frames=')))
        observed = result.get('sim_frames', result.get('frames'))
        complete = type(observed) is int and (observed == requested if probe else observed >= requested)
        row.update(requested_frames=requested, sim_frames=observed, capture_frame=capture_frame if captured else None)
        missing = missing_shader(text)
        if missing:
            row.update(missing_shader=missing, message=f"Missing shader {missing['file']} at frame {missing['frame']}. "
                       "Record this state with --frames, package.record or --verify-replay.")
        elif result.get('message'):
            row['message'] = result['message']
        elif not complete:
            row['message'] = f"Expected {requested} simulation frames, got {observed}"
        elif not captured:
            row['message'] = f"Missing requested capture at simulation frame {capture_frame}"
        if captured:
            keep = evidence / "capture.png"
            shutil.copyfile(shot, keep)
            row.update(screenshot=str(keep), capture_sha256=hashlib.sha256(keep.read_bytes()).hexdigest())
        ok = (not missing and complete
              and rc == 0 and result.get("result") == "ok" and result.get("exit") == 0 and captured and not compilers
              and row["warm_up"] and row["compiled_pipelines"] == row["errors"] == 0 and result.get("script", {}).get("faulted") is False
              and result.get("validation", {}).get("errors") == 0 and type(row["gpu_command_errors"]) is int and row["gpu_command_errors"] == 0
              and dispatch is not None and dispatch["failed"] == 0)
        if probe:
            from .cmd_trial import diagnostics
            findings = diagnostics(plan, result, rc, frames, replay.read_bytes() == raw, captured)
            row.update(replay_sha256=hashlib.sha256(raw).hexdigest(), requested_frames=frames, findings=findings,
                       independent_evaluation=False)
            ok = ok and not findings
        if not ok and not result and not missing:
            row["message"] = err[-1000:] or "missing engine summary"
        row.update(ok=ok, evidence_dir=str(evidence), engine_summary=str(evidence / "engine.json"))
        write_report(evidence / "report.json", row)
        return row


def verify(report, spec, probes=(), *, candidate=None):
    """Clean-copy smoke test, optional project image regression, then all explicitly requested gameplay probes."""
    golden = spec.get("golden") or {}
    frame = int(golden.get("frame", 30))
    destination = Path(report["out"])
    out = candidate or destination
    if candidate is not None:
        report = dict(report, out=str(candidate), exe=str(candidate / f"{report['name']}.exe"))
    base = destination.parent / f"{report['name']}.verify"
    reject_linked_path(base)
    base.mkdir(parents=True, exist_ok=True)
    evidence = Path(tempfile.mkdtemp(prefix="run-", dir=base))
    try:
        manifest = package_inventory(out)
    except (OSError, ValueError) as exc:
        failure = {"ok": False, "message": str(exc), "evidence_dir": str(evidence), "independent_evaluation": False, "assessment": technical_assessment()}
        write_report(evidence / "report.json", failure)
        return failure
    write_report(evidence / "package-files.json", manifest)
    def run(args, label, probe=None):
        folder = evidence / label
        try:
            return verify_run(report, args, label, probe, evidence=folder, manifest=manifest)
        except (OSError, RuntimeError, ValueError) as exc:
            folder.mkdir(parents=True, exist_ok=True)
            row = {"ok": False, "message": str(exc), "evidence_dir": str(folder), "assessment": technical_assessment()}
            write_report(folder / "report.json", row)
            return row
    args = golden.get("args", [])
    smoke_args = [arg for arg in args if not arg.startswith(('autoshot=', 'frames='))]
    horizon = max(frame, report.get('startup_frames', startup_frames(spec)),
                  *(int(arg[7:]) for arg in args if arg.startswith('frames=')))
    # Keep the golden shot at its authored frame even when the rest of startup runs longer.
    def startup(args):
        return [*default_seed(args), *args, f"autoshot={frame}", f"frames={horizon}"]
    results = run(startup(smoke_args), "smoke")
    reference = Path(report["project"]) / "golden" / "default.png"
    if results.get("screenshot") and reference.exists():
        try:
            flip = flip_compare(reference, results["screenshot"], None, REPO, "dev")
            mean = flip.get("mean")
            limit = float(golden.get("flip_max", 0.01))
            if (flip.get("result") == "error" or type(mean) not in (int, float) or not math.isfinite(mean) or mean < 0
                    or not math.isfinite(limit) or limit < 0):
                raise ValueError(flip.get("message", "invalid FLIP result or limit"))
            results.update(flip_mean=mean, flip_limit=limit, ok=results["ok"] and mean <= limit)
        except (OSError, ValueError, TypeError, subprocess.SubprocessError) as exc:
            results.update(flip_error=str(exc), ok=False)
    config = graphics_config(spec)
    modes = config["modes"]
    if modes:
        variants = {}
        for mode in modes:
            # The unmodified smoke run already exercises the default. Keep an independent row (no self-reference).
            if mode == config["default"] and not smoke_args:
                row = dict(results)
            else:
                row = run(startup(["mode=" + mode]), "mode-" + mode)
            if (row.get("graphics") or {}).get("mode") != mode:
                row.update(ok=False, mode_error="expected presented mode=" + mode)
            variants[mode] = row
        results.update(modes=variants, ok=results["ok"] and all(row["ok"] for row in variants.values()))
    elif smoke_args:
        # A golden view can skip the actual launch sequence.
        results['default_run'] = run(startup([]), 'default')
        results['ok'] = results['ok'] and results['default_run']['ok']
    if probes:
        results["smoke_ok"] = results["ok"]
        results["replays"] = [run([], f"replay-{i}", probe) for i, probe in enumerate(probes, 1)]
        results["ok"] = results["smoke_ok"] and all(row["ok"] for row in results["replays"])
    try:
        stable = package_inventory(out) == manifest
    except (OSError, ValueError) as exc:
        stable = False
        results["package_error"] = str(exc)
    results.update(ok=results["ok"] and stable, stable_package_inputs=stable, evidence_dir=str(evidence),
                   package_manifest=str(evidence / "package-files.json"), independent_evaluation=False,
                   assessment=technical_assessment(),
                   verification_scope={"startup_frames": horizon, "capture_frame": frame, "startup_attempted": "engine_summary" in results, "project_replays": len(probes),
                                       "project_replays_with_receipt": sum(row.get("replay_receipt") is not None for row in results.get("replays", [])),
                                       "golden_compared": "flip_mean" in results,
                                       "golden_image": reference.exists(), "windowed": False, "hardware_audio": False})
    write_report(evidence / "report.json", results)
    return results


def main(args):
    try:
        opts = parse(list(args.rest))
        binding = None
        if opts["trial_delivery"]:
            from .trial_playtest import delivery_inputs
            binding = delivery_inputs(opts["project"])
            if binding["replay_path"] not in opts["replays"]:
                opts["replays"].append(binding["replay_path"])
        probes = verification_inputs(opts["project"], opts["replays"])
    except (ValueError, OSError) as exc:
        log(str(exc))
        return summary("package", "usage-error", EXIT_USAGE, message=str(exc))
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
                log(f"{exe.parent} is not a complete package (no data/game.pak): run nova package {project} again")
                return summary("package", "error", EXIT_ERROR, message=f"{exe.parent} is incomplete")
            exes.append(exe)
        result = package_soak.soak(exes, opts["soak"], opts["segment"], opts["result"] or REPO / "build" / "soak.json", clean_env(), opts["merge"])
        completed = result["crashes"] == 0
        return summary("package", "soak-recorded" if completed else "soak-failed", 0 if completed else 2,
                       memory_acceptance="not-evaluated", **{k: v for k, v in result.items() if k != "segments"})
    try:
        from .cmd_job import lease
        lock = opts['project'] / '.nova/package-stage/writer.lock'
        reject_linked_path(lock)
        lock.parent.mkdir(parents=True, exist_ok=True)
        with lease(lock) as acquired:
            if not acquired:
                raise ValueError('another package writer is active: ' + str(lock))
            return deliver(opts, probes, binding)
    except CandidateFailure as exc:
        log(str(exc))
        return summary('package', 'error', EXIT_ERROR, message=str(exc), published=False, missing_shader=exc.missing)
    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as exc:
        log(str(exc))
        message = str(exc)
        if len(message) > 1800:
            message = message[:600] + " ... " + message[-1200:]
        return summary("package", "error", EXIT_ERROR, message=message, published=False)


def check_candidate(report, candidate, spec, probes, binding):
    from .cmd_trial import runtime_identity
    from .trial_playtest import delivery_inputs
    log(f"verifying candidate in a clean copy and {len(probes)} replay(s) ...")
    try:
        checked = report['verify'] = verify(report, spec, probes, candidate=candidate)
        if binding and checked['ok']:
            if (delivery_inputs(Path(report['project'])) != binding or not any(
                    row['replay_sha256'] == binding['replay_sha256'] for row in checked['replays'])):
                checked.update(ok=False, message='delivery inputs changed during package verification')
                write_report(Path(checked['evidence_dir']) / 'report.json', checked)
            else:
                manifest = json.loads(Path(checked['package_manifest']).read_bytes())
                report['trial_delivery'] = {**binding, 'package_sha256': runtime_identity(manifest)}
    except (OSError, RuntimeError, ValueError) as exc:
        report['verify'] = {'ok': False, 'message': str(exc), 'assessment': technical_assessment()}
    report['verification_status'] = 'passed' if report['verify']['ok'] else 'failed'


def deliver(opts, probes, binding):
    report, _ = package(opts, probes, binding)
    if not report['published']:
        return summary('package', 'verify-failed', 2, **report)
    return summary('package', 'ok', 0, **report)
