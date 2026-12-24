"""Run project-owned generators in fresh staging directories and publish validated files."""
import json
import math
import os
import tempfile
import shutil
import struct
import subprocess
import sys
import time
from pathlib import Path

from .assessment import technical_assessment
from .asset_validate import collect, validate
from .common import EXIT_CHECK_FAILED, EXIT_ERROR, EXIT_OK, EXIT_USAGE, REPO, log, summary

KINDS = {"texture": (".png", ".jpg", ".jpeg"), "model": (".gltf", ".glb"), "audio": (".wav",)}


def find_generator(name):
    p = Path(name)
    return p.resolve() if p.is_file() else None


def check_request(req):
    problems = []
    if not isinstance(req, dict):
        return ["the request must be a JSON object"]
    if not isinstance(req.get("id"), str) or not req["id"].replace("_", "").replace("-", "").isalnum():
        problems.append("'id' must be a name made of letters, digits, '-' and '_'")
    if not isinstance(req.get("type"), str) or req["type"] not in KINDS:
        problems.append(f"'type' must be one of {', '.join(KINDS)}")
    if not isinstance(req.get("prompt"), str) or not req["prompt"].strip():
        problems.append("'prompt' must be a non empty string")
    return problems


def parse_manifest(text):
    lines = (text or "").strip().splitlines()
    try:
        return json.loads(lines[-1]) if lines else None
    except ValueError:
        return None


def report_target(name, inputs):
    target = Path(name)
    if (target.suffix.lower() != ".json" or target.resolve() != Path(os.path.abspath(target)) or
            any(target.resolve() == p.resolve() or (target.exists() and p.exists() and target.samefile(p)) for p in inputs)):
        raise ValueError("report must be a separate, unlinked JSON file")
    return target


def print_report(reports):
    for r in reports:
        rep = r.to_json()
        log(f"{r.path}: {rep['counts']['error']} errors, {rep['counts']['warning']} warnings, {rep['counts']['info']} notes")
        for f in r.findings:
            log(f"  [{f['severity']}] {f['code']} @ {f['where']}: {f['message']}")
            if f.get("fix"):
                log(f"    fix: {f['fix']} ({f['doc']})")


def cmd_inspect(rest):
    from .asset_structure import describe
    command = "asset inspect"
    if len(rest) != 1 and not (len(rest) == 3 and rest[1] == "--report"):
        return summary(command, "usage-error", EXIT_USAGE, message="nova asset inspect FILE [--report out.json]")
    try:
        path = Path(rest[0])
        data = describe(path)
        encoded = json.dumps({"assessment": technical_assessment(), **data}, allow_nan=False, indent=1)
        if len(rest) == 3:
            output = report_target(rest[2], [path])
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text(encoded, encoding="utf-8", newline="\n")
            data.update(report=str(output), nodes=len(data["nodes"]), meshes=len(data["meshes"]),
                        skins=[len(s["joints"]) for s in data["skins"]], materials=len(data["materials"]))
            for scene in data["scenes"]:
                del scene["instances"], scene["roots"]
    except (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError, OverflowError, struct.error) as exc:
        return summary(command, "error", EXIT_ERROR, message=str(exc))
    return summary(command, "ok", EXIT_OK, **data)


def cmd_validate(rest, extended=False):
    report_path = None
    paths = []
    command = "asset doctor" if extended else "asset validate"
    it = iter(rest)
    for a in it:
        if a == "--report" and report_path is None:
            report_path = next(it, "")
            if not report_path or report_path.startswith("--"):
                return summary(command, "usage-error", EXIT_USAGE, message="--report needs a path")
        elif a.startswith("-"):
            return summary(command, "usage-error", EXIT_USAGE, message=f"unknown option {a}")
        else:
            paths.append(a)
    if not paths:
        log(f"usage: nova {command} <file|dir> ... [--report out.json]")
        return summary(command, "usage-error", EXIT_USAGE)
    files = collect(paths)
    if not files:
        log("no glTF, PNG, JPEG or WAV files found")
        return summary(command, "no-files", EXIT_ERROR)
    if report_path:
        try:
            report_path = report_target(report_path, files)
        except ValueError as exc:
            return summary(command, "usage-error", EXIT_USAGE, message=str(exc))
    check = validate
    if extended:
        from .asset_doctor import doctor
        check = doctor
    reports = [check(f) for f in files]
    print_report(reports)
    out = {"assessment": technical_assessment(), "files": [r.to_json() for r in reports]}
    out["errors"] = sum(len(r.errors) for r in reports)
    out["warnings"] = sum(1 for r in reports for f in r.findings if f["severity"] == "warning")
    if report_path:
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(json.dumps(out, indent=1), encoding="utf-8", newline="\n")
    code = EXIT_CHECK_FAILED if out["errors"] else EXIT_OK
    return summary(command, "failed" if out["errors"] else "ok", code, files=len(files), errors=out["errors"], warnings=out["warnings"],
                   **({"findings": out["files"]} if extended else {}))


GEN_OPTIONS = {"--project": "DIR", "--out": "NEW-STAGING-DIR", "--timeout": "SECONDS", "--doctor": None}


def cmd_gen(rest):
    try:
        return generate(rest)
    except ValueError as exc:
        return summary("asset gen", "usage-error", EXIT_USAGE, message=str(exc))
    except (OSError, subprocess.SubprocessError) as exc:
        return summary("asset gen", "error", EXIT_ERROR, message=str(exc))


def generate(rest):
    positional, options = [], {}
    it = iter(rest)
    for a in it:
        if not a.startswith("-"):
            positional.append(a)
            continue
        if a not in GEN_OPTIONS or a in options:
            raise ValueError(f"unknown or duplicate generator option {a}")
        value = next(it, "") if GEN_OPTIONS[a] else True
        if not value or (isinstance(value, str) and value.startswith("--")):
            raise ValueError(f"{a} needs {GEN_OPTIONS[a]}")
        options[a] = value
    timeout = float(options.get("--timeout", 600))
    if not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("--timeout needs positive finite seconds")
    gate = "--doctor" in options
    if len(positional) != 2:
        raise ValueError("expected generator and request.json; see nova asset gen --help")
    generator = find_generator(positional[0])
    if generator is None:
        log(f"generator '{positional[0]}' not found (provide the project generator path)")
        return summary("asset gen", "no-generator", EXIT_ERROR)
    try:
        req = json.loads(Path(positional[1]).read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        log(f"cannot read the request: {e}")
        return summary("asset gen", "bad-request", EXIT_ERROR)
    problems = check_request(req)
    if problems:
        for p in problems:
            log(f"request: {p}")
        return summary("asset gen", "bad-request", EXIT_ERROR, problems=problems)
    project_dir = Path(options.get("--project", Path(positional[1]).resolve().parent)).resolve()
    dest = project_dir / "assets" / "generated" / req["id"]
    if dest.resolve() != dest or dest.exists():
        raise ValueError(f"asset destination already exists or is linked: {dest}; choose a new request id")
    if "--out" in options:
        work = Path(os.path.abspath(options["--out"]))
        if work != work.resolve() or work.exists() or work.is_relative_to(dest) or dest.is_relative_to(work):
            raise ValueError(f"--out must be a new unlinked staging directory separate from {dest}: {work}")
        work.mkdir(parents=True)
    else:
        parent = project_dir / ".nova/generated"
        if parent.resolve() != parent:
            raise ValueError(f"linked staging directory: {parent}")
        parent.mkdir(parents=True, exist_ok=True)
        work = Path(tempfile.mkdtemp(prefix=req["id"] + "-", dir=parent))
    log(f"generator staging: {work}")
    try:
        return import_generated(generator, req, project_dir, dest, work, timeout, gate)
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        return summary("asset gen", "error", EXIT_ERROR, staging=str(work), message=str(exc))


def import_generated(generator, req, project_dir, dest, work, timeout, gate):
    send = dict(req)
    send["output_dir"] = str(work.resolve())
    cmd = [sys.executable, str(generator)] if generator.suffix == ".py" else [str(generator)]
    t0 = time.time()
    try:
        proc = subprocess.run(cmd, input=json.dumps(send), capture_output=True, encoding="utf-8", errors="replace", timeout=timeout)
    except subprocess.TimeoutExpired:
        log(f"the generator did not finish within {timeout:.0f} s")
        return summary("asset gen", "timeout", EXIT_ERROR, staging=str(work))
    manifest = parse_manifest(proc.stdout)
    if proc.stderr.strip():
        log(proc.stderr.strip()[-600:])
    if proc.returncode:
        return summary("asset gen", "generator-failed", EXIT_ERROR, generator_exit=proc.returncode, staging=str(work))
    if not isinstance(manifest, dict):
        log("the generator printed no JSON manifest on its last stdout line")
        return summary("asset gen", "no-manifest", EXIT_ERROR, staging=str(work), generator_exit=proc.returncode)
    if manifest.get("ok") is not True:
        log(f"the generator failed: {manifest.get('error', 'no reason given')}")
        return summary("asset gen", "generator-failed", EXIT_ERROR, staging=str(work), error=manifest.get("error", ""))
    files = manifest.get("files") or []
    if not isinstance(files, list) or not files or not all(isinstance(f, dict) for f in files):
        log("the manifest lists no files")
        return summary("asset gen", "empty-manifest", EXIT_ERROR, staging=str(work))
    root = work.resolve()
    if root != work:
        raise ValueError("generator replaced its staging directory")
    manifested = set()
    for f in files:
        name = f.get("path", "")
        if not isinstance(name, str) or not name or Path(name).anchor or ":" in name or ".." in Path(name).parts:
            return summary("asset gen", "bad-manifest", EXIT_ERROR, staging=str(work), path=name)
        target = (root / name).resolve()
        if (root not in target.parents or not target.is_file() or target in manifested or target != root / name
                or target in {root / f"{req['id']}.{kind}.json" for kind in ("validation", "meta")}):
            log(f"the manifest names '{f.get('path')}' which is not a file inside the output directory")
            return summary("asset gen", "bad-manifest", EXIT_ERROR, staging=str(work), path=f.get("path"))
        manifested.add(target)
    primary = sorted(p for p in manifested if p.suffix.lower() in KINDS[req["type"]])
    if not primary:
        return summary("asset gen", "bad-manifest", EXIT_ERROR, staging=str(work), expected=KINDS[req["type"]])
    if gate:
        from .asset_doctor import doctor
        unlisted = [p.name for p in primary if p.with_name(p.name + ".asset.json").exists() and p.with_name(p.name + ".asset.json").resolve() not in manifested]
        checked = [doctor(p) for p in primary]
        print_report(checked)
        errors = sum(len(r.errors) for r in checked)
        if unlisted or errors:
            return summary("asset gen", "failed-doctor", EXIT_CHECK_FAILED, errors=errors, unlisted_declarations=unlisted,
                           staging=str(root))
    # Validate a private sibling before publishing. Never clear a caller-supplied directory.
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.resolve() != dest:
        raise ValueError(f"linked asset destination: {dest}")
    with tempfile.TemporaryDirectory(dir=dest.parent, prefix=".import-") as temp:
        candidate = Path(temp) / "files"
        imported = []
        for f in files:
            src = root / f["path"]
            target = candidate / f["path"]
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, target)
            imported.append(target)
        meta = {"request": {k: v for k, v in req.items() if k != "output_dir"}, "generator": manifest.get("generator", generator.stem),
                "meta": manifest.get("meta", {}), "files": files, "seconds": round(time.time() - t0, 2), "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S")}
        (candidate / f"{req['id']}.meta.json").write_text(json.dumps(meta, indent=1), encoding="utf-8")
        reports = [validate(p) for p in imported if p.suffix.lower() not in (".json", ".bin")]
        for report in reports:
            report.path = Path(report.path).relative_to(candidate).as_posix()
        print_report(reports)
        full = {"assessment": technical_assessment(), "request": req["id"], "files": [r.to_json() for r in reports]}
        (candidate / f"{req['id']}.validation.json").write_text(json.dumps(full, indent=1), encoding="utf-8")
        errors = sum(len(r.errors) for r in reports)
        warnings = sum(1 for r in reports for f in r.findings if f["severity"] == "warning")
        if errors:
            return summary("asset gen", "failed-validation", EXIT_CHECK_FAILED, staging=str(work), errors=errors,
                           warnings=warnings, findings=full["files"])
        if dest.exists():
            raise ValueError(f"asset destination created during import: {dest}")
        candidate.rename(dest)
    imported = [dest / f["path"] for f in files]
    cooked = None
    models = [p for p in imported if p.suffix.lower() in (".glb", ".gltf")]
    if models:
        from .engine_run import exe_path
        exe = exe_path(REPO)
        if exe.exists() and (project_dir / "nova.json").exists():
            rels = [str(m.relative_to(project_dir)).replace("\\", "/") for m in models]
            cp = subprocess.run([str(exe), "cook", str(project_dir), *rels], capture_output=True, encoding="utf-8", errors="replace", timeout=600)
            cooked = cp.returncode == 0
            if not cooked:
                log("cook failed: " + (cp.stdout.strip().splitlines() or cp.stderr.strip().splitlines() or [""])[-1])
    return summary("asset gen", "cook-failed" if cooked is False else "ok", EXIT_ERROR if cooked is False else EXIT_OK,
                   id=req["id"], imported=str(dest), staging=str(work), files=len(imported),
                   errors=errors, warnings=warnings, cooked=cooked)


def main(args):
    rest = list(args.rest)
    if rest and rest[0] == "cook":
        from .cmd_cook import main as cook
        args.rest = rest[1:]
        return cook(args)
    if rest and rest[0] == "inspect":
        return cmd_inspect(rest[1:])
    if rest and rest[0] == "gen":
        return cmd_gen(rest[1:])
    if rest and rest[0] == "validate":
        deep = "--doctor" in rest
        if deep:
            rest.remove("--doctor")
        return cmd_validate(rest[1:], extended=deep)
    if rest and rest[0] == "doctor":
        return cmd_validate(rest[1:], extended=True)
    log("usage: nova asset --help")
    return summary("asset", "usage-error", EXIT_USAGE)
