"""Runtime developer regression for graph timing attribution. No images or acceptance claims.

python tools/verify_graph_timing.py --output build/quality/graph-timing-0082
The test project is temporary and outside the repository. GPU runs are sequential.
"""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import time

from nova_tools.common import REPO
from nova_tools.engine_run import RunningEngine

SOURCE = """import { BufferUsage, RenderGraph, createBuffer, onFrame, registerGraph } from "nova";
const control = { mode: "normal" };
(globalThis as unknown as { __graphControl: typeof control }).__graphControl = control;
const buffer = createBuffer({ name: "graph timing sentinel", size: 4, usage: BufferUsage.CopySrc | BufferUsage.CopyDst });
const write = () => buffer.write(new Uint32Array([0x19770127]));
const base = new RenderGraph().custom("base", write);
const a = new RenderGraph().custom("same", write).custom("same", write);
const b = new RenderGraph().custom("same", write);
const dormant = new RenderGraph().custom("same", write).custom("never", write);
const inner = new RenderGraph().custom("inner", write);
const outer = new RenderGraph().custom("outer", () => inner.execute()).custom("tail", write);
const overflow = new RenderGraph();
for (let i = 0; i < 400; ++i) overflow.custom(`capacity ${i}`, () => {});
overflow.custom("after capacity", write);
const extension = { describe: () => ({ extension: true, passes: [{ name: "same", kind: "custom" }] }) };
registerGraph(extension);
// Strong references ensure dormant graphs and extension metadata stay registered during collection.
(globalThis as unknown as { __graphRoots: unknown[] }).__graphRoots = [base, a, b, dormant, inner, outer, overflow, extension];
onFrame(() => {
    base.execute();
    if (control.mode === "overflow") overflow.execute();
    if (control.mode === "normal") { a.execute(); b.execute(); a.execute(); outer.execute(); }
});
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--watch", type=int, choices=(0, 1), default=0)
    args = parser.parse_args()
    output = args.output.resolve()
    if output.exists():
        parser.error("choose an unused output directory to preserve previous evidence")
    output.mkdir(parents=True)
    receipt = {"kind": "developer-runtime-regression", "snapshots": {}, "checks": []}
    def save():
        (output / "result.json").write_text(json.dumps(receipt, indent=2), encoding="utf-8")
    def check(condition, label):
        if not condition:
            raise AssertionError(label)
        receipt["checks"].append(label)
        save()
    exe = REPO / "build/native/dev/bin/nova.exe"
    receipt["binary_sha256"] = hashlib.sha256(exe.read_bytes()).hexdigest()
    version = subprocess.run([str(exe), "version"], capture_output=True, encoding="utf-8", check=True)
    receipt["binary_version"] = version.stdout.strip()
    inputs = ["VERSION", "engine/graph.ts", "native/app/src/graph_timing.h", "native/app/src/run.cpp",
              "native/gpu/include/nova/gpu/gpu.h", "native/gpu/src/gpu.cpp", "native/script/src/api_gpu.cpp",
              "native/script/generated/bindings.cpp", "native/script/src/host.cpp", "tools/verify_graph_timing.py"]
    receipt["source_sha256"] = {f: hashlib.sha256((REPO / f).read_bytes()).hexdigest() for f in inputs}
    with tempfile.TemporaryDirectory(prefix="nova-graph-timing-") as temporary:
        project = Path(temporary)
        (project / "src").mkdir()
        config = {"name": "graph-timing-regression", "entry": "src/main.ts", "window": {"width": 32, "height": 32}}
        (project / "nova.json").write_text(json.dumps(config), encoding="utf-8")
        (project / "src/main.ts").write_text(SOURCE, encoding="utf-8")
        (output / "input-main.ts").write_text(SOURCE, encoding="utf-8")
        (output / "input-nova.json").write_text(json.dumps(config, indent=2), encoding="utf-8")
        engine = None
        try:
            receipt["watch"] = args.watch
            engine = RunningEngine(project, ["headless=1", f"hot={args.watch}", "fps=30"])
            def snapshot(label, predicate):
                deadline = time.monotonic() + 45
                latest = None
                while time.monotonic() < deadline:
                    if not engine.alive():
                        raise RuntimeError("engine exited before " + label)
                    latest = engine.ctl.call("graph.get")
                    if isinstance(latest, list) and predicate(latest):
                        receipt["snapshots"][label] = latest
                        save()
                        return latest
                    time.sleep(0.05)
                receipt["snapshots"][label + "-timeout"] = latest
                save()
                raise TimeoutError(label)
            def names(graph):
                return [p.get("name") for p in graph.get("passes", [])]
            def graph_with(graphs, wanted):
                return next(g for g in graphs if names(g) == wanted)
            def normal(graphs):
                a = next((g for g in graphs if names(g) == ["same", "same"]), None)
                return bool(a and a.get("timing_available") and all(p["timing_invocations"] == 2 for p in a["passes"]))
            graphs = snapshot("normal", normal)
            a, b = graph_with(graphs, ["same", "same"]), graph_with(graphs, ["same"])
            check(a["timing_id"] != b["timing_id"], "graph identities separate equal names")
            keys = [p["timing_key"] for g in graphs for p in g["passes"] if "timing_key" in p]
            check(len(keys) == len(set(keys)), "every declared pass has a unique key")
            check(b["passes"][0]["timing_invocations"] == 1, "other graph invocation remains separate")
            for graph in graphs:
                if graph.get("timing_available"):
                    check(abs(graph["gpu_ms_total"] - sum(p["gpu_ms"] for p in graph["passes"])) < 1e-9,
                          "measured marker sum for " + graph["timing_id"])
                    check(graph["gpu_ms_total_scope"] == "marker_intervals", "scope is explicit for " + graph["timing_id"])
            dormant = graph_with(graphs, ["same", "never"])
            check(dormant["gpu_ms_total"] is None and all(p["gpu_ms"] is None for p in dormant["passes"]),
                  "unexecuted graph never borrows matching names")
            legacy = next(g for g in graphs if g.get("extension"))
            check(legacy["passes"][0]["timing_status"] == "missing_identity", "unkeyed extension stays unmeasured")
            check(graph_with(graphs, ["outer", "tail"])["timing_available"] and graph_with(graphs, ["inner"])["timing_available"],
                  "nested graph marker intervals retain their own keys")
            old_ids = {g["timing_id"] for g in graphs if "timing_id" in g}
            engine.ctl.call("eval", {"code": "globalThis.__graphControl.mode = 'idle'"})
            graphs = snapshot("idle", lambda gs: any(names(g) == ["base"] and g.get("timing_available") for g in gs)
                              and all(not g.get("timing_available") for g in gs if names(g) != ["base"]))
            check(graph_with(graphs, ["same", "same"])["gpu_ms_total"] is None, "old timing is absent after execution stops")
            engine.ctl.call("eval", {"code": "globalThis.__graphControl.mode = 'overflow'"})
            graphs = snapshot("overflow", lambda gs: len(gs) >= 8 and all(g.get("timing_frame") is None for g in gs))
            perf = engine.ctl.call("perf.get")
            receipt["overflow_perf"] = perf
            check(not perf["passes_available"] and perf["passes"] == [] and perf["passes_frame"] is None,
                  "query exhaustion stays unavailable")
            check(all(g["gpu_ms_total"] is None and g["frame_gpu_ms"] is None for g in graphs),
                  "query exhaustion invents no graph or frame total")
            engine.ctl.call("eval", {"code": "globalThis.__graphControl.mode = 'normal'"})
            snapshot("recovered", normal)
            check(engine.alive(), "normal timing recovers without a render-path change")
            if args.watch == 0:
                changed = SOURCE + "\n// Disabled watchers must not reload this edit automatically.\n"
                (project / "src/main.ts").write_text(changed, encoding="utf-8")
                (output / "input-reloaded-main.ts").write_text(changed, encoding="utf-8")
                time.sleep(0.3)
                still = engine.ctl.call("graph.get")
                check({g["timing_id"] for g in still if "timing_id" in g} == old_ids,
                      "disabled filesystem watcher does not reload source edits")
            engine.ctl.call("reload", {"what": "ts"})
            graphs = snapshot("reloaded", lambda gs: normal(gs) and all(g.get("timing_id") not in old_ids for g in gs))
            check(old_ids.isdisjoint({g["timing_id"] for g in graphs if "timing_id" in g}),
                  "script reload never reuses graph timing identities")
            receipt["result"] = "passed"
        except Exception as error:
            receipt["result"] = "failed"
            receipt["error"] = str(error)
            raise
        finally:
            if engine is not None:
                receipt["exit_code"], receipt["engine_summary"] = engine.finish()
                (output / "engine.stderr.txt").write_text(engine.stderr_text(), encoding="utf-8")
                summary = receipt["engine_summary"] or {}
                if receipt["exit_code"] != 0 or summary.get("result") != "ok" or summary.get("script", {}).get("faulted") or summary.get("validation", {}).get("errors", 0):
                    receipt["result"] = "failed"
                    receipt["error"] = "engine exit or reported runtime health failed"
            save()
    print(json.dumps({"result": receipt["result"], "checks": len(receipt["checks"]), "output": str(output)}))
    return 0 if receipt["result"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
