"""Exercise release regeneration and retained local evidence against the real engine."""
import argparse
import contextlib
import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace

from nova_tools import cmd_package as package
from nova_tools.cmd_new import instantiate
from nova_tools.common import REPO
from nova_tools.engine_run import last_json
from nova_tools.pak_writer import read_pak
from nova_tools.project_inputs import file_digest
from nova_tools.version import source_version


def verify(output):
    output = output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    checks, commands = [], []
    report = {"version": source_version(), "scope": "local developer release regression",
              "independent_evaluation": False, "checks": checks, "commands": commands}
    def require(condition, label):
        if not condition:
            raise AssertionError(label)
        checks.append(label)
    runner = package.run_exe
    def headless(exe, args, **kwargs):
        # Suppress the recording preview window. All release checks already request headless explicitly.
        if not any(arg.startswith("headless=") for arg in args):
            args = [*args, "headless=1"]
        return runner(exe, args, **kwargs)
    try:
        with tempfile.TemporaryDirectory(prefix="nova-package-workflow-") as tmp:
            project = Path(tmp).resolve() / "project"
            instantiate("blank", project)
            spec = json.loads((project / "nova.json").read_bytes())
            spec["name"] = "ReleaseProbe"
            spec["window"].update(width=64, height=64)
            spec["package"] = {"frames": 8, "record": [["input=tests/press.json"]], "include": ["dist/**/*"]}
            (project / "nova.json").write_text(json.dumps(spec), encoding="utf8")
            (project / "src/main.ts").write_text('\n'.join([
                'import { Color, input, onFrame, PerspectiveCamera, Renderer, Scene } from "nova";',
                'const renderer = new Renderer({ width: 64, height: 64, upscaler: "off" });',
                'renderer.mode = "raster"; renderer.antialiasing = "none"; renderer.autoExposure = false;',
                'renderer.gi.enabled = renderer.ao.enabled = false;',
                'const scene = new Scene(), camera = new PerspectiveCamera();',
                'const probe = { activated: false }; (globalThis as any).releaseProbe = probe;',
                'onFrame(() => { probe.activated = input.isDown("w");',
                'scene.background = new Color(probe.activated ? 0xff0000 : 0x0000ff); renderer.render(scene, camera); });',
                '']), encoding="utf8", newline="\n")
            (project / "tests").mkdir()
            plan = {"version": 1, "events": [{"frame": 1, "type": "key", "key": "w", "down": True}],
                    "checks": [{"frame": 4, "eval": "releaseProbe.activated", "equals": True}]}
            (project / "tests/press.json").write_text(json.dumps(plan), encoding="utf8")
            out = project / "dist/ReleaseProbe"
            def run(label, extra, expected):
                stream = io.StringIO()
                with contextlib.redirect_stdout(stream):
                    code = package.main(SimpleNamespace(rest=[str(project), "--out", str(out), "--frames", "8", *extra]))
                result = last_json(stream.getvalue())
                commands.append({"label": label, "exit": code, "result": result})
                require(code == expected and result is not None, label)
                return result
            package.run_exe = headless
            a = run("record and verify interaction", ["--verify-replay", "tests/press.json"], 0)
            evidence = Path(a["verify"]["evidence_dir"])
            original = file_digest(evidence / "report.json")
            require(a["verification_status"] == "passed" and a["verify"]["stable_package_inputs"], "verified release status persisted")
            bad = json.loads(json.dumps(plan))
            bad["checks"][0]["equals"] = False
            (project / "tests/bad.json").write_text(json.dumps(bad), encoding="utf8")
            b = run("rebuild and retain failed interaction", ["--no-record", "--verify-replay", "tests/bad.json"], 2)
            saved = json.loads((out.parent / "ReleaseProbe.package.json").read_bytes())
            require(saved["verify"] == b["verify"] and saved["verification_status"] == "failed", "latest report keeps a real failed check")
            require(b["verify"]["smoke_ok"] and b["verify"]["replays"][0]["findings"], "startup success does not hide interaction failure")
            require(file_digest(evidence / "report.json") == original, "earlier evidence unchanged after rebuilding")
            release = json.loads(json.dumps(plan))
            release["events"][0]["down"] = False
            release["checks"][0]["equals"] = False
            (project / "tests/release.json").write_text(json.dumps(release), encoding="utf8")
            c = run("rebuild and verify both input states", ["--no-record", "--verify-replay", "tests/press.json",
                                                               "--verify-replay", "tests/release.json"], 0)
            require(len({r["verify"]["evidence_dir"] for r in [a, b, c]}) == 3, "each verification retains a separate directory")
            archive = read_pak(out / "data/game.pak")
            require(not any(key.startswith("dist/") for key in archive), "output, symbols, reports and evidence never enter the next archive, even via include")
            require("tests/press.json" not in archive and "tests/bad.json" not in archive, "private assertions remain outside the release")
            for r in [a, b, c]:
                for row in [r["verify"], *r["verify"].get("replays", [])]:
                    folder = Path(row["engine_summary"]).parent
                    require((folder / "stdout.txt").is_file() and (folder / "stderr.txt").is_file()
                            and list((folder / "logs").glob("*.jsonl")), "complete engine outputs retained")
                    require(row["compiled_pipelines"] == 0 and row["compiler_dlls"] == [], "release runs without a compiler")
            # Keep all three run directories and reports for inspection after the temporary project is removed.
            import shutil
            shutil.copytree(out.parent / "ReleaseProbe.verify", output / "evidence")
            (output / "latest-package.json").write_bytes((out.parent / "ReleaseProbe.package.json").read_bytes())
            manifest = json.loads((evidence / "package-files.json").read_bytes())
            require(manifest["ReleaseProbe.exe"]["sha256"] == file_digest(out / "ReleaseProbe.exe"), "file manifest identifies the executable bytes")
            report["result"] = "passed"
    finally:
        package.run_exe = runner
        (output / "verification.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf8")
    print(json.dumps(report))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    verify(parser.parse_args().output)
