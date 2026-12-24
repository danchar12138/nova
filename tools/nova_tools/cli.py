"""Argument parsing and command routing for `nova`."""
import argparse
import sys

from .common import EXIT_ERROR, EXIT_USAGE, LOCAL_TOOLS, summary

PASSTHROUGH = ("job", "inspect", "capabilities", "api", "docs", "trial", "run", "ctl", "test", "record", "bench", "cook", "sim", "new", "asset", "package", "crash", "audit", "review", "shots", "look", "brief", "world", "cinema")


def build_parser():
    parser = argparse.ArgumentParser(prog="nova", description="nova engine command line")
    parser.add_argument("--version", action="store_true", help="print the source engine version as JSON")
    sub = parser.add_subparsers(dest="command", metavar="<command>")

    if not LOCAL_TOOLS:
        p = sub.add_parser("workspace", help="prepare a local runtime copy and blank project outside this checkout")
        p.add_argument("directory")
        p.add_argument("--name")
        p = sub.add_parser("fetch", help="initialise submodules and download prebuilt dependencies")
        p.add_argument("--vendor", action="store_true", help="write third_party/vendor/*.zip from third_party/_downloads (maintainers)")

        p = sub.add_parser("build", help="build the engine and tools")
        p.add_argument("--config", default="dev", help="debug | dev | profile | shipping (default dev)")
        p.add_argument("--target", help="CMake target (default all; shipping builds runtime and tools, --target all includes native tests)")

        p = sub.add_parser("lint", help="engineering contracts, incremental clang-format and clang-tidy")
        p.add_argument("--fix", action="store_true", help="apply formatting to changed C++ lines")
        scope = p.add_mutually_exclusive_group()
        scope.add_argument("--base", default="HEAD", help="compare the working tree against this commit")
        scope.add_argument("--all", action="store_true", help="check all owned C++ files, including historical formatting")
        scope.add_argument("--staged", action="store_true", help="check staged C++ and the working-tree content boundary (pre-commit)")
        p.add_argument("--full-tidy", action="store_true", help="analyze all Dev translation units")

        p = sub.add_parser("accept", help="engineering checks")
        p.add_argument("phase", nargs="?", choices=("engineering",), default="engineering")

    p = sub.add_parser("doctor", help="environment and hardware self-check")
    p.add_argument("--json", action="store_true", help="print the full report as JSON")

    p = sub.add_parser("check", help="check TypeScript, entry coverage and nova.json; show resolved Nova declarations: nova check <project>")
    p.add_argument("rest", nargs=argparse.REMAINDER)

    for name, text in (("job", "run once and retrieve later: nova job PROJECT ID COMMAND ... | status | wait [SECONDS]"),
                       ("capabilities", "discover public tools and source files (not a device probe)"),
                       ("docs", "read a live error hint or API declaration: nova docs NV-... | SYMBOL"),
                       ("api", "look up a public API symbol, class member or search phrase"),
                       ("inspect", "query a running project: nova inspect graphics|scene <project> [offset=N limit=N audit=true]"),
                       ("trial", "record local gameplay evidence: nova trial <project> --replay FILE [--final] [--usage FILE] | --status | --audit [--archive] [--review-pair DIR | --review-results DIR | --playtest RELEASE [--ratings DIR]]"),
                       ("run", "run the engine on a project: nova run [--config X] <project> [key=value ...] (engine-cache=0: project-only shader cache)"),
                       ("ctl", "control a running game: nova ctl [--project <dir>] <method> [key=value ...]"),
                       ("test", "run TS tests and golden images: nova test [<project>] [--config dev|shipping|debug|profile|asan] [--filter X] [--timeout SECONDS] [--test-upscaler taa|off] [--golden] [--update-golden]"),
                       ("record", "nova record <project> frames=N [input=FILE] [fps=60] [audio=auto|1|0] [audio-checks=FILE] [probe=START:END:STEP]. Interrupted publication: next record rolls back automatically; nova record <project> recover restores without replay. Interrupted capture: .nova/capture-*/attempt.json has rerun_args from frame 1, not a partial video. On encode-error: nova record <project> retry=NAME reuses saved frames/settings without replay. Full: PNGs + MP4 in .nova/record (silent unless audio requested). capture.json keeps settings, replay receipt, final state hash and media evidence; capture-input.json is the actual replay. audio=auto: capture AudioSystem if initialized; 1 or audio-checks: require it; 0: explicit silence. Mixing: 60 Hz, default entry/speed, embedded AAC + WAV + levels. Decode checks same-channel peaks (PCM16 >=256: at least 1/8 within 50 ms), not waveform identity. Probe: sampled PNGs in .nova/probe, optional WAV, NO video."),
                       ("cinema", "render a fixed-time photo or movie: nova cinema <project> --out DIR [--frames N --video --resume --timeout SEC]"),
                       ("shots", "capture project-defined beauty, clay and diagnostic views: nova shots <project>"),
                       ("look", "measure screen regions and compare statistical features: nova look <image|shots.json> [--ref IMAGE]"),
                       ("world", "bake drainage and terrain maps or measure height-field statistics: nova world bake|stats"),
                       ("brief", "record a project brief: nova brief <project> <request> or nova brief <project> --check"),
                       ("bench", "performance benchmark: nova bench <project> [runs=3] [frames=N]"),
                       ("sim", "headless simulations with statistics: nova sim <project> [--runs=N] [--speed=max] [--frames=N]"),
                       ("review", "report measurable project diagnostics (static scan + headless run): nova review <project> [input=FILE] [frames=N] [--strict]"),
                       ("audit", "dependency and transparency audit of a package: nova audit --package <dir> [--out FILE]"),
                       ("crash", "symbolize a crash report of a packaged game: nova crash symbolize <report.txt> --pdb <file.pdb|dir>"),
                       ("package", "make a distributable game folder: nova package <project> [--out DIR] [--verify] [--trial-delivery] [--verify-replay FILE] [--soak SECONDS]. Verification replays also record shader/model variants through the last check unless --no-record (reuse intact recording only for unchanged game and shaders)."),
                       ("cook", "cook project glTF files into a cache: nova cook <project> [asset ...] [scale=N]"),
                       ("asset", "nova asset inspect FILE [--report out.json] | nova asset gen <generator> <request.json> [--doctor] | nova asset validate|doctor <file|dir> [--report out.json]"),
                       ("new", "create an empty project: nova new [blank] <dir> [--name N]")):
        p = sub.add_parser(name, help=text, description=text + "\nAll checks provide technical and engineering diagnostics. "
                           "The working model independently judges product quality using actual output and the request.")
        if name == "test":
            p.epilog = ("Timeout covers the entire TS process including startup; progress reports the current test. "
                        + ("Select a project in this workspace." if LOCAL_TOOLS else
                           "Without a project: native and library tests. Shipping first builds all targets."))
        if name in ("run", "record", "review", "trial"):
            p.epilog = ('Replay JSON (frames start at 1): {"version":1,"events":[{"frame":1,"type":"key",'
                        '"key":"A","down":true}]}. Optional checks: frame, eval, equals. '
                        'Capture actual input with nova run PROJECT record-input=FILE. With input=FILE its seed applies unless explicitly overridden by seed=N; see input.startup_seed.')
        p.add_argument("rest", nargs=argparse.REMAINDER)

    return parser


def main(argv):
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    if argv and argv[0] in PASSTHROUGH and "--help" in argv[1:]:
        build_parser().parse_args([argv[0], "--help"])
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
    import importlib
    return importlib.import_module(f".cmd_{args.command}", __package__).main(args)
