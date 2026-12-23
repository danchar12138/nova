"""nova asset gen|validate: AI and procedural asset generation through generator plugins, and the asset validation report.

    nova asset gen <generator> <request.json> [--project <dir>] [--out <dir>] [--timeout S]
    nova asset validate <file|dir> ... [--report out.json]
    nova asset inspect <file.glb|file.gltf> [--report out.json]
    nova asset doctor <file|dir> ... [--report out.json]

`gen` runs a project-provided generator script or executable with the request JSON on stdin,
reads the JSON manifest on the last stdout line, checks that every listed file stays inside the output directory, imports the files into
<project>/assets/generated/<id>/ with a provenance file, cooks glTF models when the engine is built, and validates everything. The exit code is
2 when the validation report has errors. `validate` only reports. The last stdout line is a JSON summary; the full report is printed to stderr
as text and written with --report.
"""
import json
import shutil
import struct
import subprocess
import sys
import time
from pathlib import Path

from .assessment import technical_assessment
from .asset_validate import collect, validate
from .common import EXIT_CHECK_FAILED, EXIT_ERROR, EXIT_OK, EXIT_USAGE, REPO, log, summary

KINDS = ("texture", "model", "audio")


def find_generator(name):
    p = Path(name)
    return p.resolve() if p.is_file() else None


def check_request(req):
    problems = []
    if not isinstance(req, dict):
        return ["the request must be a JSON object"]
    if not isinstance(req.get("id"), str) or not req["id"].replace("_", "").replace("-", "").isalnum():
        problems.append("'id' must be a name made of letters, digits, '-' and '_'")
    if req.get("type") not in KINDS:
        problems.append(f"'type' must be one of {', '.join(KINDS)}")
    if not isinstance(req.get("prompt"), str) or not req["prompt"].strip():
        problems.append("'prompt' must be a non empty string")
    return problems


def parse_manifest(text):
    for line in reversed((text or "").strip().splitlines()):
        line = line.strip()
        if line.startswith("{"):
            try:
                return json.loads(line)
            except ValueError:
                continue
    return None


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
            output = Path(rest[2])
            if output.resolve() == path.resolve() or output.suffix.lower() != ".json":
                raise ValueError("report must be a separate JSON file")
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
        if a == "--report":
            report_path = next(it, "")
            if not report_path or report_path.startswith("--"):
                return summary(command, "usage-error", EXIT_USAGE, message="--report needs a path")
        elif a.startswith("--"):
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
        Path(report_path).parent.mkdir(parents=True, exist_ok=True)
        Path(report_path).write_text(json.dumps(out, indent=1), encoding="utf-8")
    code = EXIT_CHECK_FAILED if out["errors"] else EXIT_OK
    return summary(command, "failed" if out["errors"] else "ok", code, files=len(files), errors=out["errors"], warnings=out["warnings"],
                   **({"findings": out["files"]} if extended else {}))


def cmd_gen(rest):
    project, out_dir, timeout = None, None, 600.0
    gate = False
    positional = []
    it = iter(rest)
    for a in it:
        if a == "--project":
            project = next(it, None)
        elif a == "--out":
            out_dir = next(it, None)
        elif a == "--timeout":
            timeout = float(next(it, "600"))
        elif a == "--doctor":
            gate = True
        else:
            positional.append(a)
    if len(positional) != 2:
        log("usage: nova asset gen <generator> <request.json> [--project <dir>] [--out <dir>] [--timeout S]")
        return summary("asset", "usage-error", EXIT_USAGE)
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
    project_dir = Path(project) if project else Path(positional[1]).resolve().parent
    work = Path(out_dir) if out_dir else project_dir / ".nova" / "generated" / req["id"]
    if work.exists():
        shutil.rmtree(work)
    work.mkdir(parents=True)
    send = dict(req)
    send["output_dir"] = str(work.resolve())
    cmd = [sys.executable, str(generator)] if generator.suffix == ".py" else [str(generator)]
    t0 = time.time()
    try:
        proc = subprocess.run(cmd, input=json.dumps(send), capture_output=True, encoding="utf-8", errors="replace", timeout=timeout)
    except subprocess.TimeoutExpired:
        log(f"the generator did not finish within {timeout:.0f} s")
        return summary("asset gen", "timeout", EXIT_ERROR)
    manifest = parse_manifest(proc.stdout)
    if proc.stderr.strip():
        log(proc.stderr.strip()[-600:])
    if manifest is None:
        log("the generator printed no JSON manifest on its last stdout line")
        return summary("asset gen", "no-manifest", EXIT_ERROR, generator_exit=proc.returncode)
    if not manifest.get("ok"):
        log(f"the generator failed: {manifest.get('error', 'no reason given')}")
        return summary("asset gen", "generator-failed", EXIT_ERROR, error=manifest.get("error", ""))
    files = manifest.get("files") or []
    if not files:
        log("the manifest lists no files")
        return summary("asset gen", "empty-manifest", EXIT_ERROR)
    root = work.resolve()
    manifested = set()
    for f in files:
        name = f.get("path", "")
        if not isinstance(name, str) or not name or Path(name).is_absolute() or ".." in Path(name).parts:
            return summary("asset gen", "bad-manifest", EXIT_ERROR, path=name)
        target = (root / name).resolve()
        if root not in target.parents or not target.is_file() or target in manifested:
            log(f"the manifest names '{f.get('path')}' which is not a file inside the output directory")
            return summary("asset gen", "bad-manifest", EXIT_ERROR, path=f.get("path"))
        manifested.add(target)
    asset_files = {p for p in manifested if p.suffix.lower() in (".gltf", ".glb", ".png", ".jpg", ".jpeg", ".wav")}
    if gate:
        from .asset_doctor import doctor
        kind_files = {"model": (".gltf", ".glb"), "texture": (".png", ".jpg", ".jpeg"), "audio": (".wav",)}
        primary = sorted(p for p in asset_files if p.suffix.lower() in kind_files[req["type"]])
        unlisted = [p.name for p in primary if p.with_name(p.name + ".asset.json").exists() and p.with_name(p.name + ".asset.json").resolve() not in manifested]
        checked = [doctor(p) for p in primary]
        print_report(checked)
        errors = sum(len(r.errors) for r in checked)
        if not primary or unlisted or errors:
            return summary("asset gen", "failed-doctor", EXIT_CHECK_FAILED, errors=errors, unlisted_declarations=unlisted,
                           staging=str(root))
    dest = project_dir / "assets" / "generated" / req["id"]
    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True)
    imported = []
    for f in files:
        src = root / f["path"]
        target = dest / f["path"]
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, target)
        imported.append(target)
    meta = {"request": {k: v for k, v in req.items() if k != "output_dir"}, "generator": manifest.get("generator", generator.stem),
            "meta": manifest.get("meta", {}), "files": files, "seconds": round(time.time() - t0, 2), "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S")}
    (dest / f"{req['id']}.meta.json").write_text(json.dumps(meta, indent=1), encoding="utf-8")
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
    reports = [validate(p) for p in imported if p.suffix.lower() not in (".json", ".bin")]
    print_report(reports)
    full = {"assessment": technical_assessment(), "request": req["id"], "files": [r.to_json() for r in reports]}
    (dest / f"{req['id']}.validation.json").write_text(json.dumps(full, indent=1), encoding="utf-8")
    errors = sum(len(r.errors) for r in reports)
    warnings = sum(1 for r in reports for f in r.findings if f["severity"] == "warning")
    code = EXIT_CHECK_FAILED if errors else EXIT_OK
    return summary("asset gen", "failed-validation" if errors else "ok", code, id=req["id"], imported=str(dest), files=len(imported),
                   errors=errors, warnings=warnings, cooked=cooked)


def main(args):
    rest = list(args.rest)
    if rest and rest[0] == "inspect":
        return cmd_inspect(rest[1:])
    if rest and rest[0] == "gen":
        return cmd_gen(rest[1:])
    if rest and rest[0] == "validate":
        return cmd_validate(rest[1:])
    if rest and rest[0] == "doctor":
        return cmd_validate(rest[1:], extended=True)
    log("usage: nova asset gen <generator> <request.json> [...] | nova asset inspect FILE | nova asset validate|doctor <file|dir> ...")
    return summary("asset", "usage-error", EXIT_USAGE)
