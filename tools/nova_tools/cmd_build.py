"""nova build: configure and build the engine with CMake + Ninja under MSVC."""
from contextlib import nullcontext
from pathlib import Path
import re
import subprocess
import time

from .common import ALL_CONFIGS as CONFIGS, EXIT_ENV, EXIT_ERROR, EXIT_OK, REPO, log, msvc_env, progress, run, summary
from .provenance import BuildOrigin, TARGETS, prepare_directory

WARNING_RE = re.compile(r"\bwarning (?:C|LNK|D|MSB)\d+", re.IGNORECASE)


def build(config="dev", target=None, root=None, quiet=False, refresh_stale=False):
    """Configure + build. Returns (exit_code, details). Used by the CLI, doctor and accept."""
    root = Path(root or REPO).resolve()
    try:
        return _build(root, config, target, quiet, refresh_stale)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        return EXIT_ERROR, {'config': config, 'error': 'native build origin: ' + str(exc)}


def _build(root, config, target, quiet, refresh_stale=False):
    from .cmd_fetch import restore_tools
    if root == REPO:
        if (root / 'SDK.json').is_file():
            from .cmd_fetch import restore
            if not (root / 'third_party/vendor/kit.zip').is_file():
                return EXIT_ENV, {'error': 'Game SDK has no C++ toolchain. Clone the engine, or supply the matching checkout third_party/vendor here.'}
            restore(root, native=True)
        restore_tools(root, ('msvc',))
    env = msvc_env()
    if env is None:
        return EXIT_ENV, {"error": "incomplete bundled MSVC, Windows SDK or CMake kit under build/dependencies"}
    started = time.time()
    build_dir = root / "build/native" / config
    # Shipping's LTCG test binary costs more than the runtime. Build it on demand for the full test command.
    targets = [target] if target else (list(TARGETS) if config == "shipping" else ["all"])
    # On Windows CreateProcess can resolve the executable before applying the child PATH.
    kit = root / 'build/dependencies/kit/bin'
    cmake = str(kit / 'cmake.exe')
    configure = [cmake, '--preset', config,
                 '-DCMAKE_MAKE_PROGRAM:FILEPATH=' + (kit / 'ninja.exe').as_posix()]
    steps = [configure, [cmake, '--build', str(build_dir), '--target', *targets]]
    warnings = 0
    retry = {}
    backup = prepare_directory(root, config)
    if backup:
        retry['previous_cmake_state'] = backup
    # Library/test-only builds must never certify an existing runtime.
    origin = BuildOrigin(root, config, target, refresh_stale) if target in (None, 'all', *TARGETS) else None
    check = build_dir / 'CMakeFiles/cmake.check_cache'
    previous = check.stat().st_mtime_ns if check.exists() else None
    for step in steps:
        if not quiet:
            log("> " + " ".join(step))
        with nullcontext() if quiet else progress(" ".join(step)):
            rc, out = run(step, cwd=root, env=env)
            # The failed incremental link can invalidate its own ILK. Let Ninja
            # retry just the unfinished work once, without deleting any outputs.
            if rc and step[1] == '--build' and config == 'dev':
                errors = re.findall(r'\b(?:fatal )?error ((?:LNK|C|MSB)\d+):', out, re.I)
                if errors == ['LNK1235'] and 'LNK1168' not in out.upper():
                    retry['link_retry'] = next(line.strip() for line in out.splitlines() if 'LNK1235:' in line)
                    if not quiet:
                        log(retry['link_retry'] + ' (retrying unfinished build once)')
                    rc, again = run([arg for arg in step if arg != '--clean-first'], cwd=root, env=env)
                    out += '\n' + again
        # Only the engine's own warnings count; third-party code is built with its own flags.
        warnings += sum(1 for line in out.splitlines()
                        if WARNING_RE.search(line) and "third_party" not in line.replace("/", "\\").lower())
        if rc != 0:
            if not quiet:
                log(out[-6000:])
            locked = next((line.strip() for line in out.splitlines() if 'LNK1168' in line.upper()), None)
            if locked and step[1] == '--build':
                args = ['build', '--sdk'] if refresh_stale else ['build', '--config', config]
                if target:
                    args.extend(['--target', target])
                hint = (f'{config} link blocked. Close any running tests or processes using the output named below, '
                        f'then retry nova {" ".join(args)} without cleaning.\n{locked}')
                retry.update(link_error='LNK1168', message=hint, retry_args=args)
                if origin and origin.full:
                    retry['link_retry_saved'] = origin.save_link_retry()
                if not quiet:
                    log(hint)
            return EXIT_ERROR, {"config": config, "warnings": warnings, "log_tail": out[-3000:],
                                "seconds": round(time.time() - started, 1), **retry}
        if origin and step[1] == '--preset':
            # Publish only after observing a new configure pass for this directory.
            if 'Build files have been written to:' not in out and (not check.exists() or check.stat().st_mtime_ns == previous):
                origin = None
                retry['origin'] = {'status': 'no configure evidence'}
            elif origin.configure(env):
                steps[1].insert(3, '--clean-first')
            elif origin.resumed:
                retry['resumed_link'] = True
                if not quiet:
                    log('Resuming unfinished Ninja work after LNK1168.')
    if origin:
        retry['origin'] = origin.finish()
    return EXIT_OK, {"config": config, "targets": targets, "bin": str(build_dir / "bin"), "warnings": warnings,
                     "seconds": round(time.time() - started, 1), **retry}


def hook_status(root):
    from .cmd_workspace import git_env
    args = ['git', '-C', str(root), 'config', '--local']
    key = 'core.hooksPath'
    hook = root / '.githooks/pre-commit'
    data = dict(scope='local', hook='.githooks/pre-commit', optional=True)
    try:
        result = subprocess.run([*args, '--get', key], capture_output=True, env=git_env(), timeout=10)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return dict(data, state='unknown', message=str(exc))
    if result.returncode not in (0, 1):
        return dict(data, state='unknown', message=result.stderr.decode('utf8', 'replace').strip())
    path = result.stdout.decode('utf8', 'replace').rstrip('\r\n') if not result.returncode else None
    data['core.hooksPath'] = path
    if not hook.is_file():
        return dict(data, state='missing-script')
    try:
        with hook.open(encoding='utf8', errors='replace') as script:
            data['pre_commit'] = script.read(512).strip()
    except OSError as exc:
        return dict(data, state='unknown', message=str(exc))
    if path is None:
        return dict(data, state='unset', enable_git_args=[*args, key, '.githooks'],
                    note='Cloning does not set local hooks. Check inherited and .git/hooks settings before opting in.')
    if root / path == hook.parent:
        return dict(data, state='configured', unset_git_args=[*args, '--fixed-value', '--unset', key, path])
    return dict(data, state='custom')


def main(args):
    extra = {'hooks': hook_status(REPO)} if hasattr(args, 'hooks') else {}
    if getattr(args, 'hooks', False):
        if args.target or args.config != 'dev':
            raise ValueError('--hooks only inspects Git configuration')
        if extra['hooks']['state'] in ('unknown', 'missing-script'):
            return summary('build', 'error', EXIT_ENV, **extra)
        return summary('build', 'ok', EXIT_OK, **extra)
    if args.config not in CONFIGS:
        log(f"unknown config '{args.config}', expected one of {', '.join(CONFIGS)}")
        return summary("build", "usage-error", 5)
    if getattr(args, 'sdk', False):
        from .release import clean_commit, package_sdk
        from .common import WORKSPACE_CONFIGS
        if args.target or args.config != 'dev':
            raise ValueError('--sdk builds both configurations and all runtime targets')
        clean_commit(REPO)
        for config in WORKSPACE_CONFIGS:
            code, details = build(config, refresh_stale=True)
            if code or details.get('warnings'):
                return summary('build', 'failed', code or 2, **extra, **details)
        return summary('build', 'ok', EXIT_OK, **extra, **package_sdk(REPO))
    code, details = build(args.config, args.target)
    details.update(extra)
    if code == EXIT_OK and details["warnings"] > 0:
        log(f"build produced {details['warnings']} warnings; engine code must be warning-free")
        return summary("build", "warnings", 2, **details)
    return summary("build", "ok" if code == EXIT_OK else "failed", code, **details)
