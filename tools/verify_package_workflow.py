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
            vector = REPO / "tests/projects/lib-tests/assets/transmission.gltf"
            (project / "inputs").mkdir()
            (project / "inputs/triangle.gltf").write_bytes(vector.read_bytes())
            spec = json.loads((project / "nova.json").read_bytes())
            spec["name"] = "ReleaseProbe"
            spec["window"] = dict(width=64, height=64)
            spec["package"] = {"frames": 2, "record": [], "include": ["dist/**/*"]}
            (project / "nova.json").write_text(json.dumps(spec), encoding="utf8")
            (project / "src/main.ts").write_text('\n'.join([
                'import { createComputePipeline, GLTFLoader, Color, input, onFrame, PerspectiveCamera, Renderer, Scene } from "nova";',
                'import { native } from "nova-native";',
                'new GLTFLoader().load("inputs/triangle.gltf");',
                'const renderer = new Renderer({ width: 64, height: 64, upscaler: "off" });',
                'renderer.mode = "raster"; renderer.antialiasing = "none"; renderer.autoExposure = false;',
                'renderer.gi.enabled = renderer.ao.enabled = false;',
                'const scene = new Scene(), camera = new PerspectiveCamera();',
                'let variant: ReturnType<typeof createComputePipeline> | undefined;',
                'const probe = { activated: false }; (globalThis as any).releaseProbe = probe;',
                'onFrame(() => { probe.activated = input.isDown("w") && (native as any).config.seed === 73;',
                'if (probe.activated) variant ??= createComputePipeline({ file: "nova/dfg.slang", entry: "main", defines: ["REPLAY_ONLY"] });',
                'scene.background = new Color(probe.activated ? 0xff0000 : 0x0000ff); renderer.render(scene, camera); });',
                '']), encoding="utf8", newline="\n")
            (project / "tests").mkdir()
            plan = {"version": 1, "seed": 73, "events": [{"frame": 1, "type": "key", "key": "w", "down": True}],
                    "checks": [{"frame": 4, "eval": "releaseProbe.activated", "equals": True}]}
            (project / "tests/press.json").write_text(json.dumps(plan), encoding="utf8")
            out = project / "dist/ReleaseProbe"
            def run(label, extra, expected):
                return invoke(package, label, "--out", str(out), "--frames", "8", *extra, expected=expected)
            package.run_exe = headless
            from nova_tools import cmd_trial
            from nova_tools.task_brief import compile_task
            (project / "brief.json").write_text(json.dumps(compile_task("Respond to W while held.")), encoding="utf8")
            def invoke(module, label, *flags, expected=0):
                stream = io.StringIO()
                with contextlib.redirect_stdout(stream):
                    code = module.main(SimpleNamespace(rest=[str(project), *flags]))
                result = last_json(stream.getvalue())
                commands.append({"label": label, "exit": code, "result": result})
                require(code == expected and result is not None, label)
                return result
            invoke(cmd_trial, "first candidate", "--replay", "tests/press.json")
            invoke(cmd_trial, "delivery", "--replay", "tests/press.json", "--final")
            linked = invoke(package, "package current trial", "--trial-delivery")
            require(any(r.get("replay", {}).get("checks") == 1 for r in linked["recording"]["runs"]),
                    "delivery replay recorded automatically beyond the default frame count")
            play = ["--audit", "--playtest", linked["out"]]
            review = invoke(cmd_trial, "identify playable release", *play)["playtest"]
            require(review["scores"] is None and review["responses"] == 0, "never infer ratings from release success")
            answers = project.parent / "responses"
            answers.mkdir()
            for i in [1, 2]:
                data = {"schema": 1, "playtest_id": review["playtest_id"], "reviewer": f"synthetic{i}",
                        "rubric": "arithmetic regression only", "scale": [0, 10],
                        "scores": {axis: i + j for j, axis in enumerate(review["axes"])}}
                (answers / f"{i}.json").write_text(json.dumps(data), encoding="utf8")
            scores = [*play, "--ratings", str(answers)]
            rated = invoke(cmd_trial, "synthetic five-axis regression", *scores)["playtest"]
            require(list(rated["scores"].values()) == [1.5, 2.5, 3.5, 4.5, 5.5] and not rated["independent_evaluation"],
                    "no composite verdict or inferred independence")
            data["reviewer"] = "SYNTHETIC1"
            (answers / "2.json").write_text(json.dumps(data), encoding="utf8")
            invoke(cmd_trial, "reject duplicate rating", *scores, expected=5)
            data["reviewer"] = "synthetic2"
            data["playtest_id"] = "wrong"
            (answers / "2.json").write_text(json.dumps(data), encoding="utf8")
            invoke(cmd_trial, "reject wrong package ratings", *scores, expected=5)
            (Path(linked["out"]) / "added.txt").write_bytes(b"later edit")
            invoke(cmd_trial, "reject modified release", *play, expected=5)
            (project / "tests/extra.txt").write_bytes(b"later edit")
            invoke(package, "reject changed project", "--trial-delivery", expected=5)
            a = run("record and verify interaction", ["--verify-replay", "tests/press.json"], 0)
            require(a["recording"]["runs"][-1]["verification_replay_sha256"] == a["verify"]["replays"][0]["replay_sha256"],
                    "replay-only pipeline recorded from the same snapshot used in compiler-free verification")
            evidence = Path(a["verify"]["evidence_dir"])
            original = file_digest(evidence / "report.json")
            require(a["verification_status"] == "passed" and a["verify"]["stable_package_inputs"], "verified release status persisted")
            override = project / 'shaders/nova/dfg.slang'
            override.parent.mkdir(parents=True)
            override.write_bytes((REPO / 'lib/shaders/nova/dfg.slang').read_bytes().replace(b'1024;', b'128;'))
            before = file_digest(out / 'data/game.pak')
            stale = run('reject changed shader with the same pipeline key', ['--no-record'], 1)
            require('shaders/nova/dfg.slang' in stale['message'] and file_digest(out / 'data/game.pak') == before,
                    'report the changed shader before touching the release')
            override.unlink()
            bad = json.loads(json.dumps(plan))
            bad["checks"][0]["equals"] = False
            (project / "tests/bad.json").write_text(json.dumps(bad), encoding="utf8")
            released = [out / "data/game.pak", out / "ReleaseProbe.exe", out.parent / "ReleaseProbe.package.json",
                        out.parent / "ReleaseProbe.symbols/ReleaseProbe.pdb"]
            fingerprints = [file_digest(f) for f in released]
            b = run("rebuild and retain failed interaction", ["--no-record", "--verify-replay", "tests/bad.json"], 2)
            saved = json.loads(Path(b["attempt_report"]).read_bytes())
            require(not b["published"] and saved["verify"] == b["verify"] and saved["verification_status"] == "failed",
                    "a real failed check survives independently of the release receipt")
            require([file_digest(f) for f in released] == fingerprints, "failed interaction preserves release, symbols and receipt")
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
            require(not a['recording']['reused'] and c['recording']['reused']
                    and a['recording']['generation'] == c['recording']['generation'], 'replay checks reuse the recorded game')
            require(not any(str(REPO).encode() in value or project.as_posix().encode() in value for value in archive.values()),
                    'no build paths in shader or script caches')
            keys = json.loads(archive["bakes.json"])
            require(len(keys) == 1 and next(iter(keys)).startswith("inputs/triangle.gltf|")
                    and next(iter(keys.values())) in archive, "project-relative baked triangle in rebuilt archive")
            require(not any(key.startswith("dist/") for key in archive), "output, symbols, reports and evidence never enter the next archive, even via include")
            require("tests/press.json" not in archive and "tests/bad.json" not in archive, "private assertions remain outside the release")
            for r in [a, b, c]:
                for row in [r["verify"], *r["verify"].get("replays", [])]:
                    folder = Path(row["engine_summary"]).parent
                    require((folder / "stdout.txt").is_file() and (folder / "stderr.txt").is_file()
                            and list((folder / "logs").glob("*.jsonl")), "complete engine outputs retained")
                    require(row["compiled_pipelines"] == 0 and row["compiler_dlls"] == [], "release runs without a compiler")
            # A shader requested after the capture must fail before any release file is exchanged.
            fingerprints = [file_digest(f) for f in released]
            spec["package"]["frames"] = 36
            (project / "nova.json").write_text(json.dumps(spec), encoding="utf8")
            with (project / "src/main.ts").open("a", encoding="utf8") as entry:
                entry.write('let tick=0; onFrame(() => { if (++tick===31) createComputePipeline({ '
                            'file: "nova/dfg.slang", entry: "main", defines: ["LATE_VARIANT"] }); });\n')
            late = run("reject unrecorded shader after startup capture", ["--verify"], 2)
            missing = late["verify"]["missing_shader"]
            require(missing["frame"] == 31 and missing["file"] == "nova/dfg.slang" and late["verify"]["requested_frames"] == 36,
                    "capture at 30 does not truncate the startup check")
            require(not late["published"] and [file_digest(f) for f in released] == fingerprints,
                    "a missed shader preserves the previous release, symbols and receipt")
            # Keep the evidence after the temporary project is removed.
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
