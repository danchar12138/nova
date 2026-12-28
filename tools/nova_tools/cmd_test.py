"""nova test: C++ unit tests, TypeScript tests (nova/test) and golden-image tests.

    nova test                              C++ unit tests + the library's own TS tests (tests/projects/lib-tests)
    nova test <project> [--filter text]    the project's tests/**/*.test.ts, run inside the engine (headless)
    nova test <project> --golden           compare the project's golden screenshot with FLIP (exit 2 on a difference)
    nova test <project> --update-golden    write the reference image
    --test-upscaler taa|off               explicit startup override for headless project tests only, never golden images
    --timeout SECONDS                    total TS process budget, replacing the default per-test progress timeout
    options: --config dev|debug|...  (default dev)

Golden images: nova.json has  "golden": {"frame": 30, "flip_max": 0.01}  and the reference is <project>/golden/default.png.
"variants": {"fsr": {"args": ["upscaler=fsr"], "flip_max": 0.02}} adds more images of the same scene (<project>/golden/fsr.png) rendered
with extra engine arguments, for example another upscaler.
The run is deterministic (seed=1: fixed 1/60 s steps), headless, on the same machine and driver the reference came from.
"""
import json
import math
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from .common import LOCAL_TOOLS, ALL_CONFIGS as CONFIGS, EXIT_ENV, EXIT_USAGE, REPO, log, progress, summary
from .engine_run import default_seed, exe_path, flip_compare, flip_path, run_engine

EXIT_FAILED = 2
LIB_TESTS = "tests/projects/lib-tests"
TEST_IDLE_SECONDS = 180


def command_parser():
    from .contracts import Parser
    p = Parser(prog='nova test', description='Without PROJECT in a checkout, run engine tests. '
               f'Default TS timeout is {TEST_IDLE_SECONDS}s without starting or completing a test.')
    p.add_argument('project', nargs='?')
    p.add_argument('--filter', default='')
    p.add_argument('--test-upscaler', dest='upscaler', choices=['taa', 'off'])
    p.add_argument('--timeout', type=float, help='total TS process seconds including startup, replaces the progress timeout')
    p.add_argument('--config', choices=CONFIGS, default='dev')
    p.add_argument('--golden', action='store_true')
    p.add_argument('--update-golden', dest='update', action='store_true')
    return p


def parse(rest):
    opts = vars(command_parser().parse_args(rest))
    if opts['timeout'] is not None and (not math.isfinite(opts['timeout']) or opts['timeout'] <= 0):
        raise ValueError('--timeout requires finite positive seconds')
    opts['golden'] |= opts['update']
    if opts["upscaler"] and (opts["golden"] or not opts["project"]):
        raise ValueError("--test-upscaler is only for project TS tests, never golden images")
    if opts["golden"] and opts["timeout"] is not None:
        raise ValueError("--timeout applies to TS tests")
    if opts["filter"] and opts["golden"]:
        raise ValueError("--filter only selects TS tests, not golden images")
    return opts


def find_tests(project):
    tests = Path(project) / "tests"
    return sorted(tests.rglob("*.test.ts")) if tests.is_dir() else []


def read_progress(path):
    # The next test may atomically replace progress.json during this read. Ordinary Windows
    # opens deny rename, which can fail the test run precisely when the observer polls it.
    if os.name != 'nt':
        return path.read_bytes()
    import _winapi
    import msvcrt
    share_read_write_delete = 1 | 2 | 4
    handle = _winapi.CreateFile(str(path), _winapi.GENERIC_READ, share_read_write_delete, 0, _winapi.OPEN_EXISTING, 0, 0)
    try:
        fd = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
    except OSError:
        _winapi.CloseHandle(handle)
        raise
    with os.fdopen(fd, 'rb') as stream:
        return stream.read()


def run_ts_tests(project, root=REPO, config="dev", text_filter="", timeout=None, *, upscaler=None):
    """Runs the project's TS tests in the engine. Returns {"passed","failed","skipped","tests":[...]} or {"error": ...}."""
    project = Path(project).resolve()
    idle = timeout is None
    if idle:
        timeout = TEST_IDLE_SECONDS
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
        if config != "shipping":
            flags.append("ctl=0")
        if upscaler:
            flags.append(f"upscaler={upscaler}")

        def last_progress():
            try:
                state = json.loads(read_progress(folder / "progress.json"))
                return state if isinstance(state, dict) else None
            except (OSError, ValueError):
                return None

        def completed():
            state = last_progress() or {}
            counts = [state.get(k) for k in ("passed", "failed", "skipped")]
            return sum(counts) if all(type(n) is int and n >= 0 for n in counts) else -1

        engine_log = folder / "engine.stderr.log"

        def describe():
            state = last_progress() or {}
            detail = (f"{state.get('passed', 0)} passed, {state.get('failed', 0)} failed, "
                      f"current {state.get('current', 'starting')}")
            try:
                with engine_log.open('rb') as stream:
                    stream.seek(max(0, engine_log.stat().st_size - 1024))
                    lines = stream.read(1024).splitlines()
                if lines and lines[-1].startswith(b'[info] shader:'):
                    detail += ', last shader log ' + lines[-1][14:174].decode('utf-8', errors='replace').strip()
            except OSError:
                pass
            return detail

        budget = "progress timeout" if idle else "process budget"
        log(f"test: {project.name}, {config} {budget} {timeout:g}s")
        watch = {"capture_log": engine_log, "test_progress": completed} if idle else {}
        try:
            with progress(f"test: {project.name}", describe):
                code, final, err = run_engine(project, flags, root, config, timeout=timeout, **watch)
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
                    "phase": phase, "engine_exit": code, "engine": final, "timeout_seconds": timeout,
                    "timeout_scope": "progress" if idle else "process", "progress": last_progress()}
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
        tests_exe = REPO / "build/native" / config / "bin" / "nova_tests.exe"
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
