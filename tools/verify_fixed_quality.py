"""Verify exact graphics requests using the real headless runtime; no unsupported GPU required."""
import argparse
import json
import tempfile
from pathlib import Path

from nova_tools.engine_run import exe_path, run_engine
from nova_tools.project_inputs import file_digest
from nova_tools.version import source_version


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    cases = []
    binary = file_digest(exe_path())
    with tempfile.TemporaryDirectory(prefix="nova-fixed-quality-") as folder:
        project = Path(folder)
        (project / "main.ts").write_bytes(b"export {};\n")

        def check(options, expected, render=None, gi=None):
            config = dict(name="fixed-quality", entry="main.ts", render=render or {})
            (project / "nova.json").write_bytes(json.dumps(config).encode())
            rc, result, log = run_engine(project, ["headless=1", "frames=2", "hot=0", "validation=0", *options])
            (args.output / f"{len(cases)}.log").write_bytes(log.encode())
            result = result or {}
            actual = result.get("upscaling", {})
            if expected.startswith("NV-"):
                ok = (rc == result.get("exit") == 4 and result.get("result") == "environment"
                      and result.get("error") == expected and bool(result.get("message")) and not actual)
            else:
                ok = (rc == result.get("exit") == 0 and result.get("result") == "ok" and result.get("frames") == 2
                      and actual.get("upscaler") == expected and actual.get("frameGeneration") == 1
                      and actual.get("reflex") is False and not result.get("script", {}).get("faulted", True))
            observed = None
            if gi is not None:
                path = project / ".nova/gi.json"
                if path.exists():
                    observed = json.loads(path.read_bytes())
                    path.unlink()
                ok = ok and observed == [gi, gi, not gi]
            cases.append(dict(options=options, render=render, expected=expected, code=rc, summary=result,
                              gi_expected=gi, gi_observed=observed, passed=ok))
            print(options, render, rc, actual.get("upscaler"), result.get("error"), ok, flush=True)

        for request in ("upscaler=dlss", "framegen=2x", "framegen=4x", "reflex=on"):
            check([request], "NV-UPSCALE-0003")
        check(["mode=hybrid", "denoiser=rr"], "NV-RENDER-0004")
        check([], "NV-RENDER-0004", {"denoiser": "rr", "mode": "pt"})
        check([], "NV-UPSCALE-0003", {"upscaler": "dlss"})
        check(["upscaler=off", "denoiser=nrd"], "off", {"upscaler": "dlss", "denoiser": "rr"})
        check([], "taa")
        check(["upscaler=auto"], "taa")
        check(["upscaler=taa", "reflex=off", "framegen=off"], "taa")
        # Read the registered control before touching the lazy GI object, then exercise a live override.
        (project / "main.ts").write_bytes(b'''import { Renderer, param } from "nova";
import { writeFile } from "nova/fs";
const renderer = new Renderer({ width: 32, height: 32, present: false });
const control = param("render.gi", false);
const initial = [control.value, renderer.gi.enabled];
control.value = !control.value;
writeFile(".nova/gi.json", JSON.stringify([...initial, renderer.gi.enabled]));
renderer.dispose();
''')
        check([], "taa", gi=True)
        check([], "taa", {"gi": {"enabled": False}}, gi=False)
        check(["gi=off"], "taa", gi=False)
        check(["gi=off"], "taa", {"gi": {"enabled": True}}, gi=False)
        check(["gi=on"], "taa", {"gi": {"enabled": False}}, gi=True)
    ok = all(c["passed"] for c in cases) and binary == file_digest(exe_path())
    receipt = dict(result="passed" if ok else "failed", independent_evaluation=False, version=source_version(),
                   binary_sha256=binary, source_sha256={"tools/verify_fixed_quality.py": file_digest(__file__)}, cases=cases)
    (args.output / "verification.json").write_bytes(json.dumps(receipt, indent=2).encode())
    return 0 if ok else 2


if __name__ == "__main__":
    raise SystemExit(main())
