"""Serial real-engine checks for startup errors, repair, test exits and watched recovery."""
import argparse
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

from nova_tools.common import REPO
from nova_tools.engine_run import RunningEngine, exe_path, last_json, run_engine, wait_for
from nova_tools.project_inputs import file_digest
from nova_tools.version import source_version

SOURCES = ("VERSION", "native/gpu/src/gpu.cpp", "native/app/src/run.cpp", "native/script/src/host.cpp", "tools/nova_tools/cmd_test.py",
           "tools/nova_tools/engine_run.py", "tools/verify_script_startup.py")
FAILURES = (("syntax", "const broken = ;\n", "NV-SCRIPT-0001", "Unexpected"),
            ("import", 'import "./absent-startup-probe";\n', "NV-SCRIPT-0001", "absent-startup-probe"),
            ("entry", 'throw new Error("STARTUP_SENTINEL");\n', "NV-SCRIPT-0003", "STARTUP_SENTINEL"))


def check_audit(result, require_audit):
    """Dev and Debug require the validation layer. Shipping has no layer and must not claim an audit."""
    validation = result.get("validation", {})
    if validation.get("enabled") is not require_audit or validation.get("audited") is not require_audit:
        raise ValueError("unexpected validation mode or audit coverage")
    if validation.get("errors") != 0 or validation.get("live_objects") != 0:
        raise ValueError("missing clean teardown audit")


def check_failure(code, result, stderr, error, diagnostic, require_audit):
    if code != 1 or not isinstance(result, dict) or result.get("result") != "script-error" or result.get("error") != error:
        raise ValueError("script startup failure was not reported")
    if result.get("script") != {"entry": "main.ts", "entry_source": "nova.json", "loads": 0, "faulted": True} or result.get("frames") != 0:
        raise ValueError("failed startup entered the frame loop")
    if diagnostic not in stderr or "__nova is not defined" in stderr or "NV-LEAK-0001" in stderr:
        raise ValueError("original diagnostic missing or repeated control errors detected")
    check_audit(result, require_audit)


def check_loaded_script(result):
    """Check the stable execution contract and the concrete loaded bundle evidence."""
    script = result.get("script")
    if not isinstance(script, dict) or script.get("entry") != "main.ts" or script.get("entry_source") != "nova.json":
        return False
    if script.get("loads") != 1 or script.get("faulted") is not False:
        return False
    loaded = script.get("loaded")
    if not isinstance(loaded, dict) or loaded.get("prelude") != "engine/prelude.js":
        return False
    bundle = str(loaded.get("bundle", "")).replace("\\", "/")
    if not bundle.endswith("/.nova/cache/main.js"):
        return False
    for key in ("bundle_fnv1a64", "prelude_fnv1a64"):
        value = loaded.get(key)
        if not isinstance(value, str) or len(value) != 16 or any(char not in "0123456789abcdefABCDEF" for char in value):
            return False
    return True


def source_hashes():
    return {name: file_digest(REPO / name) for name in SOURCES}


def verify(output, config="dev"):
    output = output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    result = dict(version=source_version(), config=config, independent_evaluation=False, checks=[])
    try:
        require_audit = config != "shipping"
        validation = "validation=1" if require_audit else "validation=0"
        binary = exe_path(config=config)
        version = json.loads(subprocess.check_output([str(binary), "version"], timeout=15))
        if version.get("version") != source_version():
            raise ValueError("source and binary versions differ")
        result.update(binary_sha256=file_digest(binary), source_sha256=source_hashes())
        with tempfile.TemporaryDirectory(prefix="nova 运行 🌱-") as td:
            project = Path(td)
            spec = dict(name="StartupProbe", entry="main.ts", window=dict(width=32, height=32))
            (project / "nova.json").write_text(json.dumps(spec), encoding="utf8")
            main = project / "main.ts"
            for label, source, error, diagnostic in FAILURES:
                main.write_text(source, encoding="utf8")
                for finite in (False, True):
                    name = label + ("-bounded" if finite else "-unbounded")
                    args = ["headless=1", "hot=0", "seed=1", validation] + (["frames=2"] if finite else [])
                    started = time.monotonic()
                    code, summary, stderr = run_engine(project, args, config=config, timeout=60)
                    (output / (name + ".stderr.txt")).write_text(stderr, encoding="utf8")
                    result["checks"].append(dict(name=name, exit=code, engine=summary, seconds=time.monotonic()-started))
                    check_failure(code, summary, stderr, error, diagnostic, require_audit)
            entry = project / "帧 回调.ts"
            for hot, stage, source in [(0, "frame callback", 'import {onFrame} from "nova"; onFrame(() => {throw Error("FRAME");});'),
                                       (1, "timer callback", 'setTimeout(() => {throw Error("TIMER");}, 0);'),
                                       (0, "promise", 'Promise.reject(Error("ASYNC"));')]:
                main.write_text('import "./帧 回调";', encoding="utf8")
                entry.write_text(source, encoding="utf8")
                code, summary, stderr = run_engine(project, ["headless=1", f"hot={hot}", "frames=4", validation], config=config, timeout=60)
                result["checks"].append(dict(name=stage, exit=code, engine=summary))
                callback = (summary or {}).get("lastCallbackFailure") or {}
                if (code != 1 or summary["result"] != "script-error" or not summary["script"]["faulted"] or
                        callback.get("stage") != stage or callback.get("code") != summary.get("error") or
                        (stage == "frame callback" and "帧 回调.ts" not in callback.get("location", ""))):
                    raise ValueError("missing callback failure: " + stage)
                check_audit(summary, require_audit)
            main.write_text('import "nova/app"; globalThis.__startupProbe = 41;\n', encoding="utf8")
            code, summary, stderr = run_engine(project, ["headless=1", "hot=0", "frames=2", validation], config=config)
            result["checks"].append(dict(name="repaired-entry", exit=code, engine=summary))
            if code or summary.get("gpu_command_errors") != 0 or not check_loaded_script(summary):
                raise ValueError("repaired project did not load")
            check_audit(summary, require_audit)
            main.write_text("globalThis.__startupProbe = 41;\n", encoding="utf8")
            code, summary, stderr = run_engine(project, ["headless=1", "hot=0", "frames=2", validation], config=config)
            result["checks"].append(dict(name="no-optional-controls", exit=code, engine=summary))
            if code or "__nova is not defined" in stderr or not check_loaded_script(summary):
                raise ValueError("an entry without optional controls could not shut down cleanly")
            check_audit(summary, require_audit)
            main.write_text('import { onFrame, nativePass } from "nova"; onFrame(() => nativePass("probe.absent", [], []));\n', encoding="utf8")
            code, summary, stderr = run_engine(project, ["headless=1", "hot=0", "frames=2", validation], config=config)
            result["checks"].append(dict(name="missing-native-pass", exit=code, engine=summary))
            if (code != 1 or summary.get("result") != "render-error" or summary.get("error") != "NV-GPU-0007" or
                    summary.get("gpu_command_errors") != 2 or "probe.absent" not in stderr):
                raise ValueError("skipped GPU commands were not reported independently of validation")
            check_audit(summary, require_audit)
            if config != "shipping":
                tests = project / "tests"
                tests.mkdir()
                unit = tests / "startup.test.ts"
                cases = [(name, source, 1, error) for name, source, error, _ in FAILURES]
                cases += [("assertion", 'import { it, expect } from "nova/test"; it("expected failure", () => expect(1).toBe(2));\n', 2, None),
                          ("repair", 'import { it, expect } from "nova/test"; it("repaired", () => expect(1).toBe(1));\n', 0, None)]
                for label, source, expected, error in cases:
                    unit.write_text(source, encoding="utf8")
                    proc = subprocess.run([sys.executable, str(REPO / "tools/nova.py"), "test", str(project), "--config", config],
                                          capture_output=True, encoding="utf8", errors="replace", timeout=60)
                    summary = last_json(proc.stdout)
                    (output / ("test-" + label + ".stderr.txt")).write_text(proc.stderr, encoding="utf8")
                    result["checks"].append(dict(name="test-"+label, exit=proc.returncode, report=summary))
                    if proc.returncode != expected or not isinstance(summary, dict) or summary.get("exit") != expected:
                        raise ValueError("unexpected test command result")
                    if error and (summary.get("phase") != "startup" or summary.get("engine", {}).get("error") != error or
                                  ("startup.test.ts" not in summary["error"] and label != "entry")):
                        raise ValueError("test command lost the original startup diagnostic")
                    if expected == 2 and summary.get("ts", {}).get("failed") != 1:
                        raise ValueError("failed assertion was not preserved")
                for label, source, _, diagnostic in FAILURES:
                    main.write_text(source, encoding="utf8")
                    engine = RunningEngine(project, ["headless=1", "hot=1", "fps=30", "validation=1"], config=config)
                    try:
                        if not engine.alive() or diagnostic not in engine.stderr_text():
                            raise ValueError("watched initial failure did not remain recoverable")
                        main.write_text('import "nova/app"; globalThis.__startupProbe = 41;\n', encoding="utf8")
                        def recovered():
                            if not engine.alive():
                                raise ValueError("watched process exited before repair")
                            try:
                                return engine.ctl.call("eval", {"code": "globalThis.__startupProbe"}) == 41
                            except Exception:
                                return False
                        if not wait_for(recovered, timeout=30, interval=0.1):
                            raise ValueError("filesystem edit did not restore the watched project")
                    finally:
                        code, summary = engine.finish()
                        shutil.copyfile(project / ".nova/run.stderr.txt", output / ("watch-"+label+".stderr.txt"))
                    result["checks"].append(dict(name="watch-"+label, exit=code, engine=summary))
                    if code or summary.get("script", {}).get("faulted") or summary.get("script", {}).get("loads", 0) < 1:
                        raise ValueError("watched repair did not shut down cleanly")
                    check_audit(summary, require_audit)
        if result["source_sha256"] != source_hashes() or result["binary_sha256"] != file_digest(binary):
            raise ValueError("implementation changed during verification")
        result["result"] = "passed"
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RuntimeError, subprocess.SubprocessError) as exc:
        result.update(result="failed", error=str(exc))
    (output / "verification.json").write_bytes((json.dumps(result, indent=2, allow_nan=False)+"\n").encode("utf8"))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--config", choices=("dev", "debug", "shipping"), default="dev")
    args = parser.parse_args()
    try:
        result = verify(args.output, args.config)
    except OSError as exc:
        result = dict(result="failed", error=str(exc), checks=[])
    print(json.dumps(dict(result=result["result"], checks=len(result["checks"]), error=result.get("error"), independent_evaluation=False)))
    return 0 if result["result"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
