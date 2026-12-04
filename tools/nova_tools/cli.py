"""Argument parsing and command routing for `nova` (PLAN section 8.1)."""
import argparse
import sys

from .common import EXIT_ERROR, EXIT_USAGE, summary

# Commands that exist in the plan but are delivered in a later phase.
PLANNED = {
    "new": "P6", "cook": "P4", "record": "P3", "ctl": "P3", "test": "P3",
    "sim": "P6", "bench": "P3", "package": "P14", "asset": "P13",
}


def build_parser():
    parser = argparse.ArgumentParser(prog="nova", description="nova engine command line (docs/PLAN.md section 8.1)")
    sub = parser.add_subparsers(dest="command", metavar="<command>")

    p = sub.add_parser("fetch", help="initialise submodules and download prebuilt dependencies")
    p.add_argument("--bench", action="store_true", help="also download benchmark scene assets")

    p = sub.add_parser("build", help="build the engine and tools")
    p.add_argument("--config", default="dev", help="debug | dev | profile | shipping (default dev)")
    p.add_argument("--target", help="build a single CMake target")

    sub.add_parser("lint", help="module layering, error table sync, text hygiene, formatting")

    p = sub.add_parser("doctor", help="environment and hardware self-check")
    p.add_argument("--json", action="store_true", help="print the full report as JSON")

    sub.add_parser("docs", help="generate docs/errors.md (and later API docs)")

    p = sub.add_parser("accept", help="run a phase acceptance suite and write docs/acceptance/PNN.md")
    p.add_argument("phase", help="phase id such as P0 or P04")

    p = sub.add_parser("check", help="type check a project (tsc) and validate nova.json: nova check <project>")
    p.add_argument("rest", nargs=argparse.REMAINDER)

    p = sub.add_parser("run", help="run the engine on a project: nova run [--config X] <project> [key=value ...]")
    p.add_argument("rest", nargs=argparse.REMAINDER)

    for name, phase in PLANNED.items():
        p = sub.add_parser(name, help=f"(not available until {phase})")
        p.add_argument("rest", nargs=argparse.REMAINDER)
    return parser


def main(argv):
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    if argv and argv[0] == "run":
        # Everything after `run` belongs to the engine; argparse would reject options such as --config.
        from . import cmd_run
        return cmd_run.main(argparse.Namespace(command="run", rest=argv[1:]))
    parser = build_parser()
    args = parser.parse_args(argv)
    if not args.command:
        parser.print_help(sys.stderr)
        return summary("nova", "usage-error", EXIT_USAGE)
    if args.command in PLANNED:
        print(f"nova {args.command} is delivered in {PLANNED[args.command]} (docs/PLAN.md section 12)", file=sys.stderr)
        return summary(args.command, "not-implemented", EXIT_ERROR, phase=PLANNED[args.command])
    from . import cmd_accept, cmd_build, cmd_check, cmd_docs, cmd_doctor, cmd_fetch, cmd_lint, cmd_run
    handlers = {"fetch": cmd_fetch, "build": cmd_build, "lint": cmd_lint, "doctor": cmd_doctor,
                "docs": cmd_docs, "accept": cmd_accept, "run": cmd_run, "check": cmd_check}
    return handlers[args.command].main(args)
