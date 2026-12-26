"""Real D3D12 regression of partial HDR jobs, same-input resume and authored reference settings."""
import argparse
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from nova_tools.cmd_new import instantiate
from nova_tools.common import REPO
from nova_tools.engine_run import exe_path, last_json
from nova_tools.project_inputs import file_digest
from nova_tools.version import source_version


def verify(output):
    output = output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    checks, commands = [], []
    result = {"scope": "local real-engine offline workflow regression", "independent_evaluation": False,
              "version": source_version(), "checks": checks, "commands": commands}
    def require(condition, label):
        if not condition:
            raise AssertionError(label)
        checks.append(label)
    def cli(label, args, expected=0):
        proc = subprocess.run([sys.executable, str(REPO / "tools/nova.py"), *map(str, args)], cwd=REPO,
                              capture_output=True, encoding="utf8", errors="replace", timeout=300)
        value = last_json(proc.stdout)
        commands.append({"label": label, "arguments": list(map(str, args)), "exit": proc.returncode,
                         "result": value, "stdout": proc.stdout, "stderr": proc.stderr})
        require(proc.returncode == expected and isinstance(value, dict), label)
        return value
    try:
        with tempfile.TemporaryDirectory(prefix="nova-cinema-workflow-") as temporary:
            project = Path(temporary).resolve() / "project"
            instantiate("blank", project)
            config = json.loads((project / "nova.json").read_bytes())
            config.update(cinema=True, render={"reference": {"maxRadiance": 0, "maxBounces": 12}})
            config["window"] = dict(width=32, height=24)
            (project / "nova.json").write_bytes(json.dumps(config).encode("utf8"))
            (project / "custom.bin").write_bytes(b"project-owned input")
            code = "\n".join([
                'import { CinemaSequence, Color, PerspectiveCamera, Renderer, Scene, onFrame, holdExit, encodeExrFloat } from "nova";',
                'import { exists, writeFile } from "nova/fs";',
                'const seconds = CinemaSequence.requestedTime ?? 0;',
                'if (seconds > 0 && !exists(".nova/expected-failure.once")) {',
                '  writeFile(".nova/expected-failure.once", "expected developer regression failure");',
                '  throw new Error("expected cinema interruption for resume regression");',
                '}',
                'const scene = new Scene(); scene.background = new Color(0.3, 0.4, 0.5);',
                'const camera = new PerspectiveCamera(45, 32 / 24, 0.01, 100);',
                'const shot = new CinemaSequence([{ seconds: 0, position: [0, 1, 4], target: [0, 0, 0], fov: 45 },',
                '  { seconds: 1, position: [1, 1, 4], target: [0, 0, 0], fov: 45 }]);',
                'shot.apply(camera, seconds);',
                'const renderer = new Renderer({ width: 32, height: 24 }); renderer.caustics.enabled = false;',
                'renderer.physicalCamera.shutter = 1 / 60;',
                'shot.lens(renderer, camera, seconds, { depthOfField: false });',
                'let capturing = false, captured = false, captureError: unknown = null;',
                'onFrame(() => {',
                '  if (captureError) throw captureError;',
                '  renderer.render(scene, camera);',
                '  if (captured) return;',
                '  holdExit(true);',
                '  if (!renderer.reference.converged || capturing) return;',
                '  capturing = true;',
                '  void renderer.reference.readRadiance().then((image) => {',
                '    writeFile(`.nova/observed-${seconds.toFixed(9)}.json`,',
                '      JSON.stringify({ mode: renderer.mode, samples: image.samples, maxBounces: image.maxBounces,',
                '        maxRadiance: image.maxRadiance, cameraMotion: image.cameraMotion, firstRgb: Array.from(image.pixels.slice(0, 3)) }));',
                '    writeFile(`.nova/observed-${seconds.toFixed(9)}.exr`, encodeExrFloat(image));',
                '    captured = true; holdExit(false);',
                '  }).catch((error) => { captureError = error; holdExit(false); });',
                '});', ''])
            (project / "src/main.ts").write_bytes(code.encode("utf8"))
            cli("typecheck", ["check", project])
            job = output / "job"
            flags = ["cinema", project, "--out", job, "--frames", "2", "--spp", "64", "--spf", "8", "--res", "32x24"]
            failed = cli("partial job with real script fault", flags, expected=1)
            require(failed["completed_frames"] == 1, "first frame survives second-frame script fault")
            initial = json.loads((job / "cinema.json").read_bytes())
            require(initial["result"] == "failed" and len(initial["attempts"]) == 2, "partial failure records both attempts")
            frozen = {suffix: file_digest(job / f"frame-0001.{suffix}") for suffix in ("png", "exr")}
            finished = cli("resume exact job", [*flags, "--resume"])
            require(finished["resumed_frames"] == 1 and finished["completed_frames"] == 2, "resume only renders missing frame")
            require(all(file_digest(job / f"frame-0001.{suffix}") == value for suffix, value in frozen.items()), "first PNG and EXR remain unchanged")
            completed = json.loads((job / "cinema.json").read_bytes())
            require(completed["result"] == "complete" and len(completed["attempts"]) == 3, "successful resume retains original failed attempt")
            require(completed["inputs"]["project"]["custom.bin"] == file_digest(project / "custom.bin"), "custom project input covered")
            require(not completed["independent_evaluation"], "developer run is not independent quality evidence")
            for seconds in ("0.000000000", "0.041666667"):
                shutil.copyfile(project / f".nova/observed-{seconds}.json", output / f"observed-{seconds}.json")
                observed = json.loads((output / f"observed-{seconds}.json").read_bytes())
                raw_exr = project / f".nova/observed-{seconds}.exr"
                shutil.copyfile(raw_exr, output / raw_exr.name)
                require(raw_exr.read_bytes()[:8] == bytes.fromhex("762f310102000000"),
                        "public scene-linear FLOAT EXR export observed at " + seconds)
                require({key: observed[key] for key in ("mode", "samples", "maxBounces", "maxRadiance")} ==
                        {"mode": "reference", "samples": 64, "maxBounces": 12, "maxRadiance": 0}, "authored reference mode, samples and integrator observed at " + seconds)
                motion = observed["cameraMotion"]
                require(abs(motion["shutterOpen"] + motion["shutterClose"] - 2 * float(seconds)) < 1e-12
                        and abs(motion["shutterClose"] - motion["shutterOpen"] - 1 / 60) < 1e-12
                        and motion["keyCount"] == (3 if float(seconds) == 0 else 2)
                        and abs(motion["aspect"] - 32 / 24) < 1e-6, "actual accumulated camera trajectory observed at " + seconds)
                require(all(abs(value - expected) < 1e-6 for value, expected in zip(observed["firstRgb"], [0.3, 0.4, 0.5])),
                        "scene-linear readback completed before delivery at " + seconds)
            again = cli("completed job resume", [*flags, "--resume"])
            require(again["resumed_frames"] == 2 and len(json.loads((job / "cinema.json").read_bytes())["attempts"]) == 3,
                    "completed resume does not add render attempts")
            (project / "custom.bin").write_bytes(b"changed authored input")
            cli("changed input rejects resume", [*flags, "--resume"], expected=5)
            require(json.loads((job / "cinema.json").read_bytes())["result"] == "complete", "rejected comparison leaves completed evidence intact")
            result["binary_sha256"] = file_digest(exe_path())
            result["source_sha256"] = {name: file_digest(REPO / name) for name in
                                       ("tools/verify_cinema_workflow.py", "tools/nova_tools/cmd_cinema.py",
                                        "tools/nova_tools/project_inputs.py", "tools/nova_tools/engine_run.py",
                                        "lib/nova/image.ts", "lib/nova/render/reference.ts", "lib/nova/render/camera-motion.ts", "lib/nova/render/cinema.ts",
                                        "lib/shaders/nova/refcamera.slang", "lib/shaders/nova/pathtrace.slang")}
        result["result"] = "passed"
    except Exception as exc:
        result["result"] = "failed"
        result["error"] = str(exc)
    (output / "verification.json").write_bytes((json.dumps(result, indent=2) + "\n").encode("utf8"))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path, help="new local output directory")
    args = parser.parse_args()
    try:
        result = verify(args.output)
    except OSError as exc:
        print(json.dumps({"result": "error", "message": str(exc)}))
        return 1
    print(json.dumps({"result": result["result"], "checks": len(result["checks"]), "error": result.get("error"),
                      "report": str(args.output / "verification.json"), "independent_evaluation": False}))
    return 0 if result["result"] == "passed" else 2


if __name__ == "__main__":
    sys.exit(main())
