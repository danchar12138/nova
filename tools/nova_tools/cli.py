"""Argument parsing and command routing for `nova` (PLAN section 8.1)."""
import argparse
import sys

from .common import EXIT_ERROR, EXIT_USAGE, summary

# Commands that exist in the plan but are delivered in a later phase.
PLANNED = {}


PASSTHROUGH = ("job", "inspect", "capabilities", "trial", "run", "ctl", "test", "record", "bench", "cook", "sim", "new", "asset", "package", "crash", "audit", "review", "shots", "look", "brief", "explain", "world", "cinema", "gate", "lookbench")


def build_parser():
    parser = argparse.ArgumentParser(prog="nova", description="nova engine command line (docs/PLAN.md section 8.1)")
    parser.add_argument("--version", action="store_true", help="print the source engine version as JSON")
    sub = parser.add_subparsers(dest="command", metavar="<command>")

    p = sub.add_parser("fetch", help="initialise submodules and download prebuilt dependencies")
    p.add_argument("--test-data", nargs="?", const="all", choices=("all", "golden", "reference", "evidence", "assets"), help="restore optional historical test data from pinned local Git history only")
    p.add_argument("--bench", action="store_true", help="also download benchmark scene assets")
    p.add_argument("--vendor", action="store_true", help="write third_party/vendor/*.zip from third_party/_downloads (maintainers)")

    p = sub.add_parser("build", help="build the engine and tools")
    p.add_argument("--config", default="dev", help="debug | dev | profile | shipping (default dev)")
    p.add_argument("--target", help="build a single CMake target")

    p = sub.add_parser("lint", help="engineering contracts, incremental clang-format and clang-tidy")
    p.add_argument("--fix", action="store_true", help="apply formatting to changed C++ lines")
    scope = p.add_mutually_exclusive_group()
    scope.add_argument("--base", default="HEAD", help="compare the working tree against this commit")
    scope.add_argument("--all", action="store_true", help="check all owned C++ files, including historical formatting")
    scope.add_argument("--staged", action="store_true", help="only run C++ checks for staged files (pre-commit)")
    p.add_argument("--full-tidy", action="store_true", help="analyze all Dev translation units")

    p = sub.add_parser("doctor", help="environment and hardware self-check")
    p.add_argument("--json", action="store_true", help="print the full report as JSON")

    sub.add_parser("docs", help="generate docs/errors.md (and later API docs)")

    p = sub.add_parser("accept", help="engineering checks by default; historical P0..P15 or V1..V9 on request")
    p.add_argument("phase", nargs="?", default="engineering", help="engineering (default), P04, V1, ...")
    p.add_argument("--look-ai-baseline", help="V1 only: external manifest with all standard views from the original first-pass AI trial")
    p.add_argument("--look-benchmark", help="V9 only: directory with verified intake, sealed pack and independent reviews")

    p = sub.add_parser("check", help="type check a project (tsc) and validate nova.json: nova check <project>")
    p.add_argument("rest", nargs=argparse.REMAINDER)

    for name, text in (("job", "run once and retrieve later: nova job PROJECT ID COMMAND ... | status | wait [SECONDS]"),
                       ("capabilities", "discover public tools and source files (not a device probe)"),
                       ("inspect", "query a running project: nova inspect graphics|scene <project> [offset=N limit=N audit=true]"),
                       ("trial", "record local gameplay evidence: nova trial <project> --replay FILE [--final] [--usage FILE] | --status | --audit [--archive] [--review-pair DIR | --review-results DIR | --playtest RELEASE [--ratings DIR]]"),
                       ("run", "run the engine on a project: nova run [--config X] <project> [key=value ...]"),
                       ("ctl", "control a running game: nova ctl [--project <dir>] <method> [key=value ...]"),
                       ("test", "run TS tests and golden images: nova test [<project>] [--filter X] [--test-upscaler taa|off] [--golden] [--update-golden]"),
                       ("record", "record a PNG sequence and contact sheet: nova record <project> frames=N [fps=60] [audio=1] [audio-checks=FILE] [probe=START:END:STEP]"),
                       ("cinema", "render a fixed-time photo or movie: nova cinema <project> --out DIR [--frames N --video --resume --timeout SEC]"),
                       ("gate", "validate the visual workflow: nova gate <project> --shots MANIFEST"),
                       ("lookbench", "V9 independent benchmark: nova lookbench prompts|capture|pack|score"),
                       ("shots", "capture standard beauty, clay and diagnostic views: nova shots <project>"),
                       ("look", "measure screen regions and compare statistical features: nova look <image|shots.json> [--ref IMAGE]"),
                       ("world", "bake drainage and terrain maps or measure height-field statistics: nova world bake|stats"),
                       ("brief", "compile a visual brief: nova brief <project> <request> or nova brief <project> --check"),
                       ("explain", "explain a visual symptom or look metric ID: nova explain <query>"),
                       ("bench", "performance benchmark: nova bench <project> [runs=3] [frames=N]"),
                       ("sim", "headless simulations with statistics: nova sim <project> [--runs=N] [--speed=max] [--frames=N]"),
                       ("review", "find slow or ugly things in a project (static scan + headless run): nova review <project> [frames=120] [--strict]"),
                       ("audit", "dependency and transparency audit of a package: nova audit --package <dir> [--out FILE]"),
                       ("crash", "symbolize a crash report of a packaged game: nova crash symbolize <report.txt> --pdb <file.pdb|dir>"),
                       ("package", "make a distributable game folder: nova package <project> [--out DIR] [--verify] [--trial-delivery] [--verify-replay FILE] [--soak SECONDS]"),
                       ("asset", "generate and validate assets: nova asset gen <generator> <request.json> | nova asset validate <file|dir>"),
                       ("new", "create an empty project: nova new [blank] <dir> [--name N]")):
        p = sub.add_parser(name, help=text)
        p.add_argument("rest", nargs=argparse.REMAINDER)

    for name, phase in PLANNED.items():
        p = sub.add_parser(name, help=f"(not available until {phase})")
        p.add_argument("rest", nargs=argparse.REMAINDER)
    return parser


def main(argv):
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    if argv and argv[0] in PASSTHROUGH:
        # Everything after these commands is theirs; argparse would reject options such as --config.
        import importlib
        module = importlib.import_module(f".cmd_{argv[0]}", __package__)
        return module.main(argparse.Namespace(command=argv[0], rest=argv[1:]))
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.version:
        if args.command:
            return summary("version", "usage-error", EXIT_USAGE, message="--version does not take a command")
        from .version import source_version
        try:
            return summary("version", "ok", 0, version=source_version())
        except (OSError, ValueError) as exc:
            return summary("version", "error", EXIT_ERROR, message=str(exc))
    if not args.command:
        parser.print_help(sys.stderr)
        return summary("nova", "usage-error", EXIT_USAGE)
    if args.command in PLANNED:
        print(f"nova {args.command} is delivered in {PLANNED[args.command]} (docs/PLAN.md section 12)", file=sys.stderr)
        return summary(args.command, "not-implemented", EXIT_ERROR, phase=PLANNED[args.command])
    from . import cmd_accept, cmd_build, cmd_check, cmd_docs, cmd_doctor, cmd_fetch, cmd_lint
    handlers = {"fetch": cmd_fetch, "build": cmd_build, "lint": cmd_lint, "doctor": cmd_doctor,
                "docs": cmd_docs, "accept": cmd_accept, "check": cmd_check}
    return handlers[args.command].main(args)
