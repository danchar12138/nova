"""nova test: C++ unit tests, TypeScript tests (nova/test) and golden-image tests.

    nova test                              C++ unit tests + the library's own TS tests (tests/projects/lib-tests)
    nova test <project> [--filter text]    the project's tests/**/*.test.ts, run inside the engine (headless)
    nova test <project> --golden           compare the project's golden screenshot with FLIP (exit 2 on a difference)
    nova test <project> --update-golden    write the reference image
    --test-upscaler taa|off               explicit startup override for headless project tests only, never golden images
    --timeout SECONDS                    TS process budget including startup and shader compilation (default 180)
    options: --config dev|debug|...  (default dev)

Golden images: nova.json has  "golden": {"frame": 30, "flip_max": 0.01}  and the reference is <project>/golden/default.png.
"variants": {"fsr": {"args": ["upscaler=fsr"], "flip_max": 0.02}} adds more images of the same scene (<project>/golden/fsr.png) rendered
with extra engine arguments, for example another upscaler.
The run is deterministic (seed=1: fixed 1/60 s steps), headless, on the same machine and driver the reference came from.
"""
import json
import math
import shutil
import subprocess
import tempfile
from pathlib import Path

from .common import LOCAL_TOOLS, ALL_CONFIGS as CONFIGS, EXIT_ENV, EXIT_USAGE, REPO, log, progress, summary
from .engine_run import default_seed, exe_path, flip_compare, flip_path, run_engine

EXIT_FAILED = 2
LIB_TESTS = "tests/projects/lib-tests"


def parse(rest):
    opts = {"project": None, "filter": "", "golden": False, "update": False, "config": "dev", "upscaler": None, "timeout": 180}
    i = 0
    while i < len(rest):
        a = rest[i]
        if a == "--filter" and i + 1 < len(rest):
            opts["filter"] = rest[i + 1]
            i += 1
        elif a == "--test-upscaler" and i + 1 < len(rest):
            if opts["upscaler"] is not None or rest[i + 1] not in ("taa", "off"):
                raise ValueError("specify --test-upscaler taa|off once")
            opts["upscaler"] = rest[i + 1]
            i += 1
        elif a == "--timeout" and i + 1 < len(rest):
            try:
                seconds = float(rest[i + 1])
            except ValueError as exc:
                raise ValueError("--timeout requires finite positive seconds") from exc
            if not math.isfinite(seconds) or seconds <= 0:
                raise ValueError("--timeout requires finite positive seconds")
            opts["timeout"] = seconds
            i += 1
        elif a == "--golden":
            opts["golden"] = True
        elif a == "--update-golden":
            opts["update"] = True
            opts["golden"] = True
        elif a == "--config" and i + 1 < len(rest):
            opts["config"] = rest[i + 1]
            i += 1
        elif a.startswith("--"):
            raise ValueError(f"unknown option {a}")
        elif opts["project"] is None:
            opts["project"] = a
        else:
            raise ValueError(f"unexpected argument {a}")
        i += 1
    if opts["config"] not in CONFIGS:
        raise ValueError(f"--config must be one of {', '.join(CONFIGS)}")
    if opts["upscaler"] and (opts["golden"] or not opts["project"]):
        raise ValueError("--test-upscaler is only for project TS tests, never golden images")
    if opts["golden"] and "--timeout" in rest:
        raise ValueError("--timeout applies to TS tests")
    if opts["filter"] and opts["golden"]:
        raise ValueError("--filter only selects TS tests, not golden images")
    return opts


def find_tests(project):
    tests = Path(project) / "tests"
    return sorted(tests.rglob("*.test.ts")) if tests.is_dir() else []


def run_ts_tests(project, root=REPO, config="dev", text_filter="", timeout=180, *, upscaler=None):
    """Runs the project's TS tests in the engine. Returns {"passed","failed","skipped","tests":[...]} or {"error": ...}."""
    project = Path(project).resolve()
    if not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("expected finite positive test timeout")
    if upscaler not in (None, "taa", "off"):
        raise ValueError("expected test upscaler taa or off")
    files = find_tests(project)
    if not files:
        return {"error": "no tests/**/*.test.ts", "phase": "discovery", "filter": text_filter}
    base = project / ".nova"
    if base.resolve() != base:
        return {"error": "expected unlinked .nova directory", "phase": "discovery"}
    base.mkdir(exist_ok=True)
    # One process, one private receipt. No ctl/eval polling or startup handshake (absent in Shipping).
    with tempfile.TemporaryDirectory(dir=base, prefix="test-") as work:
        folder = Path(work)
        relative = folder.relative_to(project).as_posix()
        lines = [f'import {json.dumps("../../" + f.relative_to(project).as_posix())};' for f in files]
        lines += ['import { runAll } from "nova/test";', 'import { writeFile } from "nova/fs";',
                  'import { quit } from "nova/app";',
                  f'globalThis.__novaTestFilter = {json.dumps(text_filter)};',
                  f'const dir = "{relative}/";',
                  'void runAll(({passed,failed,skipped,current}) => writeFile(dir+"progress.json",',
                  '  JSON.stringify({passed,failed,skipped,current}))).then(report => {',
                  '  writeFile(dir+"report.json",JSON.stringify(report)); quit(); });']
        (folder / "entry.ts").write_text("\n".join(lines) + "\n", encoding="utf-8")
        flags = [f"entry={relative}/entry.ts", "headless=1", "hot=0", "seed=1"]
        if upscaler:
            flags.append(f"upscaler={upscaler}")

        def last_progress():
            try:
                return json.loads((folder / "progress.json").read_bytes())
            except (OSError, ValueError):
                return None

        def describe():
            state = last_progress() or {}
            return (f"{state.get('passed', 0)} passed, {state.get('failed', 0)} failed, "
                    f"current {state.get('current', 'starting')}")

        log(f"test: {project.name}, {config} process budget {timeout:g}s")
        try:
            with progress(f"test: {project.name}", describe):
                code, final, err = run_engine(project, flags, root, config, timeout=timeout)
        except OSError as exc:
            return {"error": f"the engine did not start ({exc})", "phase": "startup"}
        (base / "run.stderr.txt").write_text(err, encoding="utf-8")
        path = folder / "report.json"
        if not path.is_file():
            phase = "timeout" if code == 124 else "execution"
            if isinstance(final, dict) and final.get("result") in ("script-error", "usage-error", "error"):
                phase = "startup" if not last_progress() else "execution"
            diagnostic = err[-4000:]
            if not upscaler and (final or {}).get("error") == "NV-UPSCALE-0003" and "upscaler=dlss" in diagnostic:
                diagnostic += "\nFor logic tests only, explicitly retry with --test-upscaler taa. This does not verify DLSS."
            return {"error": f"the engine did not finish the tests (exit {code}): {(final or {}).get('message', '')}\n{diagnostic}",
                    "phase": phase, "engine_exit": code, "engine": final, "timeout_seconds": timeout, "progress": last_progress()}
        try:
            report = json.loads(path.read_bytes())
            if (not isinstance(report, dict) or report.get('done') is not True or not isinstance(report.get('tests'), list)
                    or any(type(report.get(k)) is not int or report[k] < 0 for k in ('passed', 'failed', 'skipped'))):
                raise ValueError('incomplete test report')
        except (OSError, ValueError) as exc:
            return {"error": f"cannot read test report: {exc}", "phase": "report", "engine_exit": code, "engine": final}
    if code != 0 or not isinstance(final, dict) or final.get("exit") != 0:
        return {"error": f"the engine exited unsuccessfully after reporting tests (exit {code})\n{err[-1500:]}",
                "phase": "shutdown", "engine_exit": code, "engine": final, "test_report": report}
    if upscaler and report.get("startupUpscaler") != upscaler:
        return {"error": f"expected startup upscaler {upscaler}, got {report.get('startupUpscaler')}",
                "phase": "configuration", "test_report": report}
    if not report.get("passed") and not report.get("failed"):
        return {"error": f"no TS tests executed (filter={text_filter!r}, skipped={report.get('skipped', 0)})",
                "phase": "selection", "filter": text_filter, "test_report": report}
    return report


def print_ts_report(report, label):
    for t in report.get("tests", []):
        mark = {"passed": "ok  ", "failed": "FAIL", "skipped": "skip"}[t["status"]]
        extra = f"  {t.get('error', '')}  [{t.get('location', '')}]" if t["status"] == "failed" else ""
        log(f"  {mark} {t['name']} ({t['ms']:.0f} ms){extra}")
    log(f"{label}: {report.get('passed', 0)} passed, {report.get('failed', 0)} failed, {report.get('skipped', 0)} skipped")


def golden_spec(project):
    cfg = Path(project) / "nova.json"
    if not cfg.exists():
        return None
    try:
        return json.loads(cfg.read_text(encoding="utf-8")).get("golden")
    except ValueError:
        return None


def golden_variants(project):
    """Names of the golden images of a project: None for default.png, then the declared variants."""
    spec = golden_spec(project) or {}
    return [None, *spec.get("variants", {})]


def run_golden(project, root=REPO, config="dev", update=False, variant=None):
    """One golden-image comparison. Returns a dict with "ok" and either "flip" numbers or an "error"."""
    project = Path(project).resolve()
    spec = golden_spec(project)
    label = project.name + (f"[{variant}]" if variant else "")
    if not spec:
        return {"project": label, "ok": False, "error": 'nova.json has no "golden" section'}
    frame = int(spec.get("frame", 30))
    limit = float(spec.get("flip_max", 0.01))
    args = list(spec.get("args", []))
    if variant:
        extra = spec["variants"][variant]
        args += extra.get("args", [])
        limit = float(extra.get("flip_max", limit))
    reference = project / "golden" / f"{variant or 'default'}.png"
    rc, result, err = run_engine(project, ["headless=1", "hot=0", *([] if config == "shipping" else ["ctl=0"]), *default_seed(args), f"autoshot={frame}", *args], root, config)
    if rc != 0 or not result or not result.get("shots"):
        return {"project": label, "ok": False, "error": f"the engine run failed (exit {rc}): {err[-400:]}"}
    shot = Path(next(s for s in result["shots"] if s.endswith(".png")))
    if update:
        reference.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(shot, reference)
        return {"project": label, "ok": True, "updated": str(reference)}
    if not reference.exists():
        return {"project": label, "ok": False, "error": f"no reference image {reference}; only create a new project baseline deliberately with --update-golden"}
    heat = project / ".nova" / "golden" / "diff.png"
    flip = flip_compare(reference, shot, heat, root, config)
    if flip.get("result") != "ok":
        return {"project": label, "ok": False, "error": flip.get("message", "FLIP failed")}
    ok = flip["mean"] <= limit
    return {"project": label, "ok": ok, "flip_mean": flip["mean"], "flip_max_pixel": flip["max"], "limit": limit,
            "screenshot": str(shot), "reference": str(reference), "heatmap": str(heat) if not ok else ""}


def main(args):
    try:
        opts = parse(list(args.rest))
    except ValueError as e:
        log(str(e))
        return summary("test", "usage-error", EXIT_USAGE)
    if LOCAL_TOOLS and not opts["project"]:
        return summary("test", "usage-error", EXIT_USAGE, message="select the project to test")
    config = opts["config"]
    if not opts["project"] and not opts["golden"] and config == "shipping":
        from .cmd_build import build
        code, details = build(config, "all")
        if code or details["warnings"]:
            return summary("test", "build-error", code or EXIT_FAILED, build=details)
    if not exe_path(REPO, config).exists():
        log(f"{exe_path(REPO, config)} does not exist; build it first: nova build --config {config}")
        return summary("test", "not-built", EXIT_ENV, config=config)
    failed = False
    out = {"config": config}

    if opts["golden"]:
        if not opts["project"]:
            return summary("test", "usage-error", EXIT_USAGE, message="--golden requires an explicit project")
        projects = [Path(opts["project"])]
        if not flip_path(REPO, config).exists():
            log("nova_flip.exe is missing; run nova build")
            return summary("test", "not-built", EXIT_ENV)
        results = [run_golden(p, REPO, config, opts["update"], v) for p in projects for v in golden_variants(p)]
        for r in results:
            if r["ok"]:
                detail = f"FLIP {r['flip_mean']:.5f} <= {r['limit']}" if "flip_mean" in r else f"updated {r.get('updated')}"
                log(f"  ok   golden {r['project']}: {detail}")
            else:
                failed = True
                detail = r.get("error") or f"FLIP {r['flip_mean']:.5f} > {r['limit']}; heat map {r['heatmap']}"
                log(f"  FAIL golden {r['project']}: {detail}")
        out["golden"] = results
    elif opts["project"]:
        if opts["upscaler"]:
            out["test_upscaler_override"] = opts["upscaler"]
            log(f"explicit headless test override: upscaler={opts['upscaler']}; not a project graphics verification")
        report = run_ts_tests(opts["project"], REPO, config, opts["filter"], timeout=opts["timeout"], upscaler=opts["upscaler"])
        if "error" in report:
            log(report["error"])
            return summary("test", "error", 1, **out, **report)
        print_ts_report(report, f"{Path(opts['project']).name}")
        failed = report["failed"] > 0
        out["ts"] = report
    else:
        tests_exe = REPO / "build" / config / "bin" / "nova_tests.exe"
        if not tests_exe.is_file():
            return summary("test", "not-built", EXIT_ENV, config=config, message=f"missing native tests; nova build --config {config} --target nova_tests")
        proc = subprocess.run([str(tests_exe)], capture_output=True, encoding="utf-8", errors="replace", timeout=600)
        totals = next((ln for ln in proc.stdout.splitlines() if ln.startswith("[doctest] test cases:")), None)
        log("C++ unit tests: " + (totals or "no summary") + (" (FAILED)" if proc.returncode else ""))
        out["cpp"] = {"exit": proc.returncode, "totals": totals}
        failed = not totals or proc.returncode != 0
        report = run_ts_tests(REPO / LIB_TESTS, REPO, config, opts["filter"], timeout=opts["timeout"])
        if "error" in report:
            log(report["error"])
            return summary("test", "error", 1, **out, **report)
        print_ts_report(report, "lib tests")
        out["ts"] = report
        failed = failed or report["failed"] > 0
    return summary("test", "failed" if failed else "ok", EXIT_FAILED if failed else 0, **out)
