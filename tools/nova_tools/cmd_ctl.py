"""nova ctl: control a running game.

    nova ctl [--project <dir>] <method> [key=value ...]
    nova ctl --project <project> eval code="obj.x = 400"
    nova ctl time.step frames=10
    nova ctl set render.mode=pt render.debug=normal     (shorthand for param.set; `nova ctl param.list` shows the names)
    nova ctl list

The project directory is where the game was started (the pipe name is in <project>/.nova/ctl.json); it defaults to the
current directory. The answer is the last stdout line: {"nova":"ctl","result":"ok","method":...,"value":...}.
"""
import json

from .common import EXIT_ENV, EXIT_ERROR, EXIT_USAGE, log, summary
from .ctl_client import CtlClient, CtlError, parse_params

METHODS = {
    "eval": "code=<js>  run a script snippet in the game thread; returns the JSON-serialised value",
    "screenshot": "[path=<file>]  save the current frame, including HDR when available",
    "capture": "frames=N every=M [path=<contact.png>]  N images from the next advancing frame, spaced M simulation frames apart",
    "input.send": "events=[{...}]  queue for next simulation frame; mouse x/y are client pixels, omit both on a button to keep position; see perf.get input",
    "input.replay": "file=<replay.json>  play once, then release live input; see perf.get input.replay_active",
    "time.pause": "stop simulation (the picture stays)",
    "time.resume": "continue simulation",
    "time.step": "frames=N  advance exactly N simulation frames, then stay paused",
    "time.scale": "value=<0..100>  simulation speed",
    "time.get": "frame, paused, scale",
    "graphics.get": "last presented renderer settings and workload",
    "scene.render": "[audit=true] [offset=0] [limit=100]  packed objects, source attributes and material limitations",
    "scene.dump": "[root=<path>] [depth=N]  registered objects as a tree",
    "scene.query": "name=<n> | type=<t> | tag=<t>  find registered objects",
    "param.list": "all registered parameters",
    "param.get": "key=<name>",
    "param.set": "key=<name> value=<v>   (shorthand: nova ctl set <name>=<v> ...)",
    "perf.get": "CPU segments, GPU time per pass, memory, input queues and script frame acknowledgements (not gameplay)",
    "graph.get": "render graphs and their passes",
    "log.tail": "[n=20] [level=info]  recent log records",
    "reload": "what=ts|shaders|assets|all; queued changes need simulation ticks. Check perf.get script.reload, log.tail for assets",
    "state.hash": "hash of the registered simulation state",
    "quit": "exit the engine normally",
}


def main(args):
    rest = list(args.rest)
    project = "."
    pipe = None
    if rest.count("--project") + rest.count("--pipe") > 1:
        return summary("ctl", "usage-error", EXIT_USAGE, message="select one project or pipe")
    while rest and rest[0].startswith("--"):
        flag = rest.pop(0)
        if flag == "--project" and rest:
            project = rest.pop(0)
        elif flag == "--pipe" and rest:
            pipe = rest.pop(0)
        else:
            log(f"unknown option {flag}")
            return summary("ctl", "usage-error", EXIT_USAGE)
    if not rest:
        rest.append("list")
    method = rest.pop(0)
    method = {"graph": "graph.get"}.get(method, method)   # command alias `nova ctl graph`
    if method == "list":
        if rest:
            return summary("ctl", "usage-error", EXIT_USAGE, message="list takes no arguments")
        return summary("ctl", "ok", 0, methods=list(METHODS), contracts=METHODS, connected=False)
    try:
        params = parse_params(rest)
        if method == "graphics.get" and params:
            raise ValueError("graphics.get takes no parameters")
        if method == "scene.render":
            if set(params) - {"offset", "limit", "audit"} or not isinstance(params.get("audit", False), bool):
                raise ValueError("scene.render takes offset=N limit=N audit=true|false")
            for name, minimum in (("offset", 0), ("limit", 1)):
                if name in params and (type(params[name]) is not int or params[name] < minimum):
                    raise ValueError(f"{name} must be an integer >= {minimum}")
    except ValueError as e:
        return summary("ctl", "usage-error", EXIT_USAGE, message=str(e))
    try:
        if pipe:
            client = CtlClient(pipe)
            client.open()
        else:
            client = CtlClient.connect_project(project, wait=3.0)
        with client:
            if method == "set":   # `nova ctl set a=1 b=x`: one param.set per pair; the value maps each name to its new value
                if not params:
                    log("usage: nova ctl set <name>=<value> [...]")
                    return summary("ctl", "usage-error", EXIT_USAGE)
                value = {key: client.call("param.set", {"key": key, "value": v}) for key, v in params.items()}
            else:
                value = client.call(method, params or None)
    except CtlError as e:
        log(f"{method} failed: {e}")
        if e.code == -1:
            return summary("ctl", "not-running", EXIT_ENV, method=method, error=str(e))
        return summary("ctl", "error", EXIT_ERROR, method=method, error=str(e), code=e.nv_code, rpc_code=e.code)
    if method in ("graphics.get", "scene.render") and value is None:
        return summary("ctl", "unavailable", EXIT_ERROR, method=method, message="no presented frame")
    return summary("ctl", "ok", 0, method=method, value=value)
