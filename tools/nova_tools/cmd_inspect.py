"""Read-only renderer queries via the same live control pipe as nova ctl."""
from .common import EXIT_USAGE, summary
from .ctl_client import CtlClient, CtlError, parse_params


def main(args):
    methods = {"graphics": "graphics.get", "scene": "scene.render"}
    try:
        if len(args.rest) < 2 or args.rest[0] not in methods:
            raise ValueError("nova inspect graphics|scene <running project> [offset=N limit=N audit=true]")
        kind, project, *pairs = args.rest
        params = parse_params(pairs)
        if params and (kind != "scene" or set(params) - {"offset", "limit", "audit"}):
            raise ValueError("only scene accepts offset, limit and audit")
        if not isinstance(params.get("audit", False), bool):
            raise ValueError("use audit=true or audit=false")
        with CtlClient.connect_project(project, wait=3.0) as client:
            data = client.call(methods[kind], params)
        if data is None:
            return summary("inspect", "unavailable", 1, message="no presented frame")
        return summary("inspect", "ok", 0, kind=kind, value=data)
    except (ValueError, OSError, CtlError) as exc:
        usage = isinstance(exc, ValueError)
        return summary("inspect", "usage-error" if usage else "error", EXIT_USAGE if usage else 1, message=str(exc))
