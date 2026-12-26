"""Exercise local trial revisions and status against the real engine, without model-quality claims."""
import argparse
import hashlib
import io
import zipfile
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from nova_tools.cmd_new import instantiate
from nova_tools.common import REPO
from nova_tools.engine_run import exe_path, last_json
from nova_tools.task_brief import compile_task
from nova_tools.version import source_version
from nova_tools.project_inputs import inventory, file_digest
from nova_tools.cmd_trial import runtime_identity


def verify(output):
    output = output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    checks, commands = [], []
    def require(condition, name):
        if not condition:
            raise AssertionError(name)
        checks.append(name)
    def cli(label, arguments, expected=0):
        proc = subprocess.run([sys.executable, str(REPO / "tools/nova.py"), *map(str, arguments)],
                              cwd=REPO, capture_output=True, encoding="utf8", errors="replace", timeout=180)
        result = last_json(proc.stdout)
        commands.append({"label": label, "arguments": list(map(str, arguments)), "exit": proc.returncode,
                         "result": result, "stdout": proc.stdout, "stderr": proc.stderr})
        require(proc.returncode == expected and isinstance(result, dict), label)
        return result
    def verify_pair(view, identical):
        from PIL import Image
        pair = view["review_pair"]
        payload = Path(pair["share_after_pixel_review"]).read_bytes()
        key = json.loads(Path(pair["keep_private"]).read_bytes())
        require(hashlib.sha256(payload).hexdigest() == key["archive_sha256"] == pair["archive_sha256"] and
                pair["same_pixels"] is identical and pair["scores"] is None and not pair["independent_evaluation"],
                "pair receipt identifies the archive but makes no quality claim")
        require(key["first_runnable"] == 1 and key["latest_delivery"] == view["deliveries"][-1] and
                key["after_latest_delivery"] == view["after_latest_delivery"] and
                key["conditions"]["same_replay"] is not identical, "private evidence preserves replay drift and post-delivery failures")
        with zipfile.ZipFile(io.BytesIO(payload)) as z:
            manifest = json.loads(z.read("pair.json"))
            require(z.namelist() == ["A.png", "B.png", "pair.json"] and manifest["packet"] == key["packet"] and
                    {item["attempt"] for item in key["sources"].values()} == {1, key["latest_delivery"]}, "only the original and latest delivered images")
            for side in "AB":
                ref = key["sources"][side]
                row = view["attempts"][ref["attempt"] - 1]
                data = z.read(side + ".png")
                with Image.open(io.BytesIO(data)) as image, Image.open(row["capture"]) as original:
                    require(not image.info and image.size == original.size and image.tobytes() == original.convert("RGB").tobytes() and
                            hashlib.sha256(data).hexdigest() == manifest["images"][side]["sha256"] and
                            row["capture_sha256"] == ref["capture_sha256"] and row["report_sha256"] == ref["report_sha256"],
                            "preserved full-resolution RGB and original receipts " + side)

    result = {"scope": "local developer workflow regression", "independent_evaluation": False,
              "version": source_version(), "checks": checks, "commands": commands}
    try:
        with tempfile.TemporaryDirectory(prefix="nova-trial-workflow-") as tmp:
            project = Path(tmp).resolve() / "project"
            instantiate("blank", project)
            config = json.loads((project / "nova.json").read_bytes())
            config["window"] = dict(width=64, height=64)
            (project / "nova.json").write_bytes(json.dumps(config).encode("utf8"))
            (project / "brief.json").write_bytes(json.dumps(compile_task("Activate once when W is released, not when pressed.")).encode("utf8"))
            (project / "src/main.ts").write_bytes(b'\n'.join([
                b'import { Color, input, onFrame, PerspectiveCamera, Renderer, Scene } from "nova";',
                b'const renderer = new Renderer({ width: 64, height: 64, upscaler: "off" });',
                b'renderer.mode = "raster"; renderer.antialiasing = "none"; renderer.autoExposure = false;',
                b'renderer.gi.enabled = renderer.ao.enabled = false;',
                b'const scene = new Scene(), camera = new PerspectiveCamera();',
                b'const probe = { held: false, activations: 0 };',
                b'(globalThis as any).trialProbe = probe;',
                b'onFrame(() => { const down = input.isDown("w"); if (down && !probe.held) {',
                b'    probe.activations++; scene.background = new Color(down ? 0xff0000 : 0x00ff00);',
                b'} probe.held = down; renderer.render(scene, camera); });', b'']))
            (project / "custom").mkdir()
            (project / "custom/level.bin").write_bytes(b"project-owned content")
            cli("project typecheck", ["check", project])
            empty = cli("empty status", ["trial", project, "--status"])
            require(empty["result"] == "empty" and not (project / ".nova").exists(), "empty status writes nothing")
            no_audit = cli("empty audit", ["trial", project, "--audit"])
            require(not no_audit["attempts"] and not (project / ".nova").exists(), "audit never creates missing evidence")
            plan = {"version": 1, "events": [{"frame": 1, "type": "key", "key": "w", "down": True},
                                              {"frame": 4, "type": "key", "key": "w", "down": False}],
                    "checks": [{"frame": 3, "requirement_ids": ["user-request"], "eval": "trialProbe.activations > 0", "equals": False},
                               {"frame": 8, "eval": "!trialProbe.held && trialProbe.activations === 1", "equals": True}]}
            old = (json.dumps(plan, indent=2) + "\n").encode("utf8")
            replay = project / "input.json"
            replay.write_bytes(old)
            first = cli("original failed candidate", ["trial", project, "--replay", "input.json"], 2)
            require(first["attempt"] == first["first_runnable"] == first["first_runnable_in_plan"] == 1, "first runnable preserved despite assertion failure")
            require(any(row["kind"] == "replay_check" and row["expected"] is False and row["observed"]["actual"] is True
                        for row in first["findings"]), "failed assertion exposes actual and expected")
            require(first["replay_receipt"] == {"protocol": 1, "events_planned": 2, "events_queued": 2, "events_frame_ack": 2, "checks_planned": 2,
                                                "checks": 2, "complete": True}, "complete dispatch does not imply passing assertions")
            first_record = Path(first["report"])
            frozen = hashlib.sha256(first_record.read_bytes()).hexdigest()
            plan["checks"][0]["equals"] = True
            replay.write_bytes((json.dumps(plan, indent=2) + "\n").encode("utf8"))
            cli("new replay cannot skip candidate", ["trial", project, "--replay", "input.json", "--final"], 5)
            receipt = project.parent / "usage.json"
            receipt.write_bytes(json.dumps({"id": "fixture-only", "source": "synthetic test, not billing",
                                           "currency": "USD", "amount_micros": 7, "input_tokens": 2}).encode())
            second = cli("revised successful candidate", ["trial", project, "--replay", "input.json", "--usage", receipt])
            cli("duplicate receipt rejected", ["trial", project, "--replay", "input.json", "--usage", receipt], 5)
            receipt.unlink()
            require(second["attempt"] == 2 and second["first_runnable"] == 1 and second["first_runnable_in_plan"] == 2
                    and second["replay_revision"] == 2 and second["plan_attempt"] == 1, "new replay has separate candidate without resetting original")
            final = cli("revised delivery", ["trial", project, "--replay", "input.json", "--final"])
            require(final["attempt"] == 3 and final["delivery"] and final["plan_attempt"] == 2 and not final["findings"], "same replay delivery succeeds")
            view = cli("revised status", ["trial", project, "--status", "--replay", "input.json"])
            require(view["selected_attempts"] == 2 and view["latest"]["delivery"] and view["observation_only"]
                    and not view["independent_evaluation"], "status remains observation only")
            require(hashlib.sha256(first_record.read_bytes()).hexdigest() == frozen, "historical failure was not rewritten")
            replay.write_bytes(old)
            original = cli("original status", ["trial", project, "--status", "--replay", "input.json"])
            require(original["selected_attempts"] == 1 and original["latest"]["passed"] is False
                    and not original["replay_revisions"][0]["deliveries"], "original failure remains independently queryable")
            again = cli("original fails again", ["trial", project, "--replay", "input.json"], 2)
            require(again["attempt"] == 4 and again["replay_revision"] == 1 and again["plan_attempt"] == 2
                    and again["first_runnable"] == 1, "returning to original reuses revision and appends history")
            all_status = cli("all histories", ["trial", project, "--status"])
            require(all_status["attempts"] == 4 and len(all_status["replay_revisions"]) == 2
                    and all_status["replay_revisions"][1]["deliveries"] == [3], "both replay revisions remain visible")
            audit = cli("request audit", ["trial", project, "--audit"])
            diff = audit["first_to_latest_delivery"]
            require(audit["first_runnable"] == 1 and audit["first_passed"] == 2 and audit["deliveries"] == [3]
                    and audit["after_latest_delivery"] == [4] and not audit["independent_evaluation"], "audit retains post-delivery failure")
            require(not diff["same_ordered_checks"] and diff["changed_files"] == ["input.json"]
                    and not diff["changed_outside_replay"] and diff["same_events"] and diff["same_runtime"]
                    and diff["removed"][0]["check"]["equals"] is False and diff["added"][0]["check"]["equals"] is True,
                    "test-only revision is not a project correction")
            require(audit["usage"]["reported_micros_by_currency"] == {"USD": 7} and audit["usage"]["missing_attempts"] == [1, 3, 4]
                    and not audit["usage"]["all_attempts_reported"], "partial usage is not a complete cost")
            require(audit["attempts"][0]["requirements"][0]["failed_or_missing"] == [0]
                    and audit["attempts"][0]["unmapped_checks"] == [1], "authored links distinguish a failure from an unmapped assertion")
            pair_args = ["trial", project, "--audit", "--review-pair", output.resolve() / "same-pair"]
            verify_pair(cli("unchanged visual handoff", pair_args), True)
            cli("review cannot overwrite an earlier handoff", pair_args, 5)
            main = project / "src/main.ts"
            main.write_bytes(main.read_bytes().replace(b"down && !probe.held", b"!down && probe.held"))
            fixed = cli("implementation change, unchanged original replay", ["trial", project, "--replay", "input.json", "--final"])
            require(fixed["attempt"] == 5 and fixed["delivery"], "changed project can deliver under original conditions")
            final_audit = cli("compare source-only correction", ["trial", project, "--audit"])
            delta = final_audit["first_to_latest_delivery"]
            require(delta["same_replay"] and delta["same_ordered_checks"] and delta["changed_outside_replay"] == ["src/main.ts"]
                    and final_audit["deliveries"] == [3, 5], "audit identifies source-only change without claiming quality")
            require(final_audit["attempts"][0]["report_sha256"] == frozen, "audit ties first observation to archived bytes")
            require(final_audit["failed_attempts"] == [1, 4] and final_audit["recorded_trial_elapsed_s"] > 0,
                    "recorded duration and failed attempts span all replay revisions")
            binary_hash = hashlib.sha256(exe_path().read_bytes()).hexdigest()
            for folder in sorted(first_record.parent.parent.iterdir()):
                if not folder.name.isdigit():
                    continue
                row = json.loads((folder / "report.json").read_bytes())
                require((folder / "source/custom/level.bin").read_bytes() == b"project-owned content"
                        and "custom/level.bin" in row["source"], "project-owned content snapshot " + folder.name)
                require(row["binary_sha256"] == binary_hash and row["schema"] == 6, "binary identity " + folder.name)
                require(row["runtime"]["library"] == inventory(REPO / "engine")
                        and row["runtime_sha256"] == runtime_identity(row["runtime"])
                        and inventory(folder / "runtime/library") == row["runtime"]["library"],
                        "retained public library and runtime identity " + folder.name)
                require(row["stable_project_inputs"] and row["stable_runtime_inputs"], "separate stable inputs " + folder.name)
                require((folder / "capture.png").is_file() and row["stable_inputs"], "capture and stable inputs " + folder.name)
            require(all_status["latest"]["stable_runtime_inputs"] is True
                    and all_status["latest"]["runtime_sha256"] == again["runtime_sha256"]
                    and len(all_status["replay_revisions"][0]["runtime_revisions"]) == 1,
                    "status exposes the actual observed runtime revision")
            require(final_audit["attempts"][0]["replay_receipt"] == all_status["latest"]["replay_receipt"] == first["replay_receipt"],
                    "dispatch evidence visible in status and complete audit")
            partial = cli("explicit partial replay", ["run", project, "headless=1", "hot=0", "ctl=0", "frames=1", "input=input.json"])
            require(partial["replay"]["complete"] is False and partial["replay"]["events_queued"] == 1
                    and partial["replay"]["checks"] == 0, "a short preview is not complete replay evidence")
            invalid = [("globalThis.notPresent", None), ("NaN", "NaN"), ("Infinity", "Infinity"), ("9007199254740993n", "9007199254740993"),
                       ("Symbol()", "[symbol]"), ("(()=>42)", "[function]"), ("({x:undefined})", {"x": None}), ("new Array(1)", [None]),
                       ("new Float32Array([NaN])", [None]), ("Promise.resolve(1)", {}),
                       ("(()=>{const a={};a.self=a;return a})()", {"self": "[circular]"}), ("new Date(0)", {}),
                       ("new Map()", {}), ("new Set()", []), ("new DataView(new ArrayBuffer(0))", {}), ("new ArrayBuffer(0)", {})]
            controls = [("null", None), ('"NaN"', "NaN"), ("new Uint8Array([2,3])", [2, 3]),
                        ("({ok:[true,false,null,1.25]})", {"ok": [True, False, None, 1.25]}), ("1+2", 3)]
            plan["checks"] = [{"frame": 8, "eval": expr, "equals": value} for expr, value in invalid + controls]
            replay.write_bytes(json.dumps(plan).encode())
            for suffix in ([], ["--final"]):
                bad = cli("lossy values " + str(suffix), ["trial", project, "--replay", "input.json", *suffix], 2)
                run = json.loads(Path(bad["report"]).read_bytes())["result"]["replay"]
                require(not bad["delivery"] and run["failed"] == len(invalid) and run["complete"]
                        and all(not r["ok"] and r["evaluation_error"] for r in run["results"][:len(invalid)])
                        and all(r["ok"] for r in run["results"][len(invalid):]), "typed assertions distinguish debug labels from values " + str(suffix))
            final_audit = cli("audit after failed delivery", ["trial", project, "--audit"])
            require(final_audit["deliveries"] == [3, 5] and final_audit["failed_attempts"] == [1, 4, 6, 7],
                    "invalid assertions cannot create an additional delivery")
            replay.write_bytes(old)
            main.write_bytes(main.read_bytes() + b'import { nativePass } from "nova"; onFrame(() => nativePass("trial.absent", [], []));\n')
            skipped = cli("GPU failure despite passing assertions", ["trial", project, "--replay", "input.json", "--final"], 2)
            execution = json.loads(Path(skipped["report"]).read_bytes())["result"]
            require(execution["replay"]["complete"] and not execution["replay"]["failed"] and execution["validation"]["errors"] == 0
                    and skipped["gpu_command_errors"] == 8 and not skipped["delivery"]
                    and {"kind": "gpu_command_errors", "actual": 8} in skipped["findings"], "command failures are not validation or assertion failures")
            status = cli("GPU failure status", ["trial", project, "--status"])
            final_audit = cli("GPU failure audit", ["trial", project, "--audit"])
            require(final_audit["attempts"][-1]["gpu_command_errors"] == status["latest"]["gpu_command_errors"] == 8
                    and final_audit["deliveries"] == [3, 5] and final_audit["after_latest_delivery"] == [6, 7, 8]
                    and not status["latest"]["runnable"], "a broken render cannot displace a delivery")
            shutil.copytree(project / ".nova/trials", output / "trials")
            result["retained_trials"] = str(output / "trials")
            result["binary_sha256"] = binary_hash
            result["source_sha256"] = {name: hashlib.sha256((REPO / name).read_bytes()).hexdigest()
                                       for name in ("tools/verify_trial_workflow.py", "tools/nova_tools/cmd_trial.py",
                                                    "tools/nova_tools/trial_audit.py", "tools/nova_tools/trial_pair.py", "tools/nova_tools/task_brief.py", "tools/nova_tools/engine_run.py", "tools/nova_tools/project_inputs.py",
                                                    "native/app/src/run.cpp", "native/gpu/src/gpu.cpp", "engine/debug.ts")}
        # Only the retained copy is available now. No live project or current engine is needed.
        archived = output / "trials" / source_version() / final_audit["request_sha256"]
        copied = cli("read retained archive without original project", ["trial", archived, "--audit", "--archive"])
        require(copied["first_to_each_delivery"] == final_audit["first_to_each_delivery"]
                and [row["report_sha256"] for row in copied["attempts"]] == [row["report_sha256"] for row in final_audit["attempts"]]
                and all(Path(row["report"]).is_file() and Path(row["capture"]).is_file() for row in copied["attempts"]),
                "archive relocates evidence paths without changing results")
        verify_pair(cli("archived visual handoff", ["trial", archived, "--audit", "--archive", "--review-pair", output.resolve() / "changed-pair"]), False)
        # Exercise arithmetic only using clearly labelled synthetic responses. Not evidence of a reviewer.
        packet = output / "changed-pair"
        flags = ["trial", archived, "--audit", "--archive", "--review-results", packet]
        empty = cli("no submitted ratings", flags)["review_results"]
        require(not empty["responses"] and empty["scores"] is None, "empty ratings do not imply zero quality")
        folder = packet / "responses"
        folder.mkdir()
        private = json.loads((packet / "private.json").read_bytes())
        for i, (first, final) in enumerate([(1, 4), (3, 2)]):
            response = {key: private[key] for key in ("schema", "packet", "archive_sha256")}
            response.update(reviewer=f"synthetic-{i}", criterion="synthetic arithmetic regression only", scale=[1, 5])
            for side, source in private["sources"].items():
                response[side] = first if source["attempt"] == private["first_runnable"] else final
            (folder / f"synthetic-{i}.json").write_bytes(json.dumps(response).encode())
        tally = cli("synthetic responses on actual handoff", flags)["review_results"]
        require(tally["responses"] == 2 and tally["scores"]["first_mean"] == 2 and tally["scores"]["delivery_mean"] == 3
                and not tally["blinding_verified"] and not tally["independent_evaluation"], "paired arithmetic only, not external evidence")
        cli("stale handoff after later delivery", [*flags[:-1], output / "same-pair"], 5)
        result["result"] = "passed"
    except Exception as exc:
        result["result"] = "failed"
        result["error"] = str(exc)
    (output / "verification.json").write_bytes((json.dumps(result, indent=2) + "\n").encode("utf8"))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True, help="new local evidence directory, must not already exist")
    args = parser.parse_args()
    try:
        result = verify(args.output)
    except OSError as exc:
        print(json.dumps({"result": "error", "message": str(exc)}))
        return 1
    print(json.dumps({"result": result["result"], "checks": len(result["checks"]),
                      "error": result.get("error"), "report": str(args.output / "verification.json"),
                      "independent_evaluation": False}))
    return 0 if result["result"] == "passed" else 2


if __name__ == "__main__":
    sys.exit(main())
