"""Exercise local trial revisions and status against the real engine, without model-quality claims."""
import argparse
import hashlib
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
    result = {"scope": "local developer workflow regression", "independent_evaluation": False,
              "version": source_version(), "checks": checks, "commands": commands}
    try:
        with tempfile.TemporaryDirectory(prefix="nova-trial-workflow-") as tmp:
            project = Path(tmp).resolve() / "project"
            instantiate("blank", project)
            config = json.loads((project / "nova.json").read_bytes())
            config["window"].update(width=64, height=64)
            (project / "nova.json").write_bytes(json.dumps(config).encode("utf8"))
            (project / "brief.json").write_bytes(json.dumps(compile_task("Verify authored key input and local trial evidence.")).encode("utf8"))
            (project / "src/main.ts").write_bytes(b'\n'.join([
                b'import { input, onFrame } from "nova";',
                b'const probe = { held: false, heldFrames: 0 };',
                b'(globalThis as any).trialProbe = probe;',
                b'onFrame(() => { probe.held = input.isDown("w"); if (probe.held) probe.heldFrames++; });', b'']))
            (project / "custom").mkdir()
            (project / "custom/level.bin").write_bytes(b"project-owned content")
            cli("project typecheck", ["check", project])
            empty = cli("empty status", ["trial", project, "--status"])
            require(empty["result"] == "empty" and not (project / ".nova").exists(), "empty status writes nothing")
            plan = {"version": 1, "events": [{"frame": 1, "type": "key", "key": "w", "down": True},
                                              {"frame": 4, "type": "key", "key": "w", "down": False}],
                    "checks": [{"frame": 3, "eval": "trialProbe.held && trialProbe.heldFrames > 0", "equals": False},
                               {"frame": 8, "eval": "trialProbe.held === false && trialProbe.heldFrames > 0", "equals": True}]}
            old = (json.dumps(plan, indent=2) + "\n").encode("utf8")
            replay = project / "input.json"
            replay.write_bytes(old)
            first = cli("original failed candidate", ["trial", project, "--replay", "input.json"], 2)
            require(first["attempt"] == first["first_runnable"] == first["first_runnable_in_plan"] == 1, "first runnable preserved despite assertion failure")
            require(any(row["kind"] == "replay_check" and row["expected"] is False and row["observed"]["actual"] is True
                        for row in first["findings"]), "failed assertion exposes actual and expected")
            first_record = Path(first["report"])
            frozen = hashlib.sha256(first_record.read_bytes()).hexdigest()
            plan["checks"][0]["equals"] = True
            replay.write_bytes((json.dumps(plan, indent=2) + "\n").encode("utf8"))
            cli("new replay cannot skip candidate", ["trial", project, "--replay", "input.json", "--final"], 5)
            second = cli("revised successful candidate", ["trial", project, "--replay", "input.json"])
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
            binary_hash = hashlib.sha256(exe_path().read_bytes()).hexdigest()
            for folder in sorted(first_record.parent.parent.iterdir()):
                if not folder.name.isdigit():
                    continue
                row = json.loads((folder / "report.json").read_bytes())
                require((folder / "source/custom/level.bin").read_bytes() == b"project-owned content"
                        and "custom/level.bin" in row["source"], "project-owned content snapshot " + folder.name)
                require(row["binary_sha256"] == binary_hash and row["schema"] == 3, "binary identity " + folder.name)
                require(row["runtime"]["library"] == inventory(REPO / "lib")
                        and row["runtime_sha256"] == runtime_identity(row["runtime"])
                        and inventory(folder / "runtime/library") == row["runtime"]["library"],
                        "retained public library and runtime identity " + folder.name)
                require(row["stable_project_inputs"] and row["stable_runtime_inputs"], "separate stable inputs " + folder.name)
                require((folder / "capture.png").is_file() and row["stable_inputs"], "capture and stable inputs " + folder.name)
            require(all_status["latest"]["stable_runtime_inputs"] is True
                    and all_status["latest"]["runtime_sha256"] == again["runtime_sha256"]
                    and len(all_status["replay_revisions"][0]["runtime_revisions"]) == 1,
                    "status exposes the actual observed runtime revision")
            shutil.copytree(project / ".nova/trials", output / "trials")
            result["retained_trials"] = str(output / "trials")
            result["binary_sha256"] = binary_hash
            result["source_sha256"] = {name: hashlib.sha256((REPO / name).read_bytes()).hexdigest()
                                       for name in ("tools/verify_trial_workflow.py", "tools/nova_tools/cmd_trial.py",
                                                    "tools/nova_tools/task_brief.py", "tools/nova_tools/engine_run.py", "tools/nova_tools/project_inputs.py")}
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
