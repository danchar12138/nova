"""Shared helpers: repo paths, process execution, MSVC environment, JSON summary output."""
from contextlib import contextmanager
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

from .assessment import technical_assessment

REPO = Path(__file__).resolve().parents[2]
LOCAL_TOOLS = (REPO / "local-tools.json").is_file()

EXIT_OK, EXIT_ERROR, EXIT_CHECK_FAILED, EXIT_TARGET_MISSED, EXIT_ENV, EXIT_USAGE = 0, 1, 2, 3, 4, 5
WORKSPACE_CONFIGS = ("dev", "shipping")
CONFIGS = WORKSPACE_CONFIGS if LOCAL_TOOLS else ("debug", "dev", "profile", "shipping")
ALL_CONFIGS = CONFIGS if LOCAL_TOOLS else CONFIGS + ("asan",)


def rename_new(stage, target, *, retry=True):
    """Windows directory enumeration can hold a short-lived, non-shareable handle."""
    attempts = 8 if retry else 1
    for attempt in range(attempts):
        try:
            if os.path.lexists(target):
                raise FileExistsError(str(target))
            stage.rename(target)
            return
        except OSError as error:
            if attempt + 1 == attempts or getattr(error, 'winerror', None) not in (5, 32, 33):
                raise
            time.sleep(0.005 * 2 ** attempt)


def log(msg=""):
    """Human-readable progress goes to stderr so stdout stays machine-readable."""
    print(msg, file=sys.stderr, flush=True)


@contextmanager
def progress(phase, detail=None, interval=10):
    """Only slow stages get periodic stderr. Keep stdout reserved for the result."""
    start = time.monotonic()
    stop = threading.Event()

    def report():
        while not stop.wait(interval):
            log(f'{phase}: {time.monotonic() - start:.1f}s elapsed' + (f', {detail()}' if detail else ''))

    worker = threading.Thread(target=report, daemon=True)
    worker.start()
    try:
        yield
    finally:
        stop.set()
        worker.join()


def summary(command, result, exit_code, **extra):
    """Print the final one-line JSON summary on stdout and return the exit code."""
    payload = {"nova": command, "result": result, "exit": exit_code}
    payload.update(extra)
    if result != 'help':
        links = payload.setdefault('next', {})
        links.setdefault('tools', ['--help', '--json'])
        if command in ('new', 'workspace', 'check', 'api'):
            links.setdefault('catalog', ['api'])
            if command != 'api' or payload.get('mode') == 'catalog':
                links.setdefault('config', ['api', 'nova.json'])
        if command in ('run', 'record', 'trial', 'sim', 'review', 'bench'):
            links.setdefault('replay', ['run', 'input', '-h', '--json'])
        if command == 'ctl' and payload.get('method'):
            links['method'] = ['ctl', payload['method'], '-h', '--json']
        code = payload.get('error') or payload.get('code')
        if isinstance(code, str) and code.startswith('NV-'):
            links['error'] = ['api', code]
        if result == 'usage-error' and payload.get('help') != 'nova --help':
            links['help'] = links['tools'] if command == 'nova' else [*command.split(), '-h', '--json']
    if command.partition(' ')[0] in {"check", "test", "review", "record", "trial", "package", "accept", "lint", "doctor",
                   "audit", "look", "shots", "cinema", "bench", "sim", "asset", "brief", "inspect", "run", "cook"}:
        payload["assessment"] = technical_assessment()
    if command in ('check','run','new') and result != 'help':
        from .onboarding import enrich
        enrich(payload)
    print(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), flush=True)
    return exit_code


def run(cmd, cwd=None, env=None, timeout=None, input_text=None):
    """Run a command; returns (returncode, combined output). Never raises on a non-zero exit."""
    try:
        proc = subprocess.run(
            cmd, cwd=str(cwd) if cwd else None, env=env, timeout=timeout,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, input=input_text, encoding="utf-8", errors="replace")
        return proc.returncode, (proc.stdout or "")
    except FileNotFoundError as exc:
        return 127, f"command not found: {exc}"
    except subprocess.TimeoutExpired as exc:
        return 124, f"timeout after {timeout}s: {exc}"


def msvc_env():
    """Build only with the checkout's x64 compiler, headers, libraries and SDK utilities."""
    third = REPO / 'third_party'
    deps = third.parent / 'build/dependencies'
    versions = json.loads((third / 'bootstrap.json').read_bytes())['msvc']['tools']
    vc = deps / 'msvc/VC/Tools/MSVC' / versions['MSVC']
    sdk = deps / 'msvc/Windows Kits/10'
    version = versions['WindowsSDK']
    compiler = vc / 'bin/Hostx64/x64'
    win = sdk / 'bin' / version / 'x64'
    kit = deps / 'kit/bin'
    include = [vc / 'include', *(sdk / 'Include' / version / n for n in ('ucrt', 'shared', 'um', 'winrt', 'cppwinrt'))]
    libs = [vc / 'lib/x64', *(sdk / 'Lib' / version / n / 'x64' for n in ('ucrt', 'um'))]
    files = [compiler / n for n in ('cl.exe', 'link.exe', 'lib.exe')]
    files += [win / 'mt.exe', win / 'rc.exe', kit / 'cmake.exe', kit / 'ninja.exe', vc / 'include/vector',
              include[1] / 'stdio.h', include[3] / 'Windows.h', libs[0] / 'libcmt.lib', libs[2] / 'kernel32.lib']
    if not all(p.is_file() for p in files):
        return None
    env = dict(os.environ)
    for name in ('CL', '_CL_', 'LINK', '_LINK_', 'CC', 'CXX', 'CMAKE_TOOLCHAIN_FILE', 'CMAKE_PREFIX_PATH', 'LIBPATH'):
        env.pop(name, None)
    paths = [compiler, win, win / 'ucrt', kit, deps / 'crt', deps / 'git/cmd', Path(sys.executable).parent,
             Path(os.environ['SystemRoot']) / 'System32', Path(os.environ['SystemRoot'])]
    env.update(PATH=os.pathsep.join(map(str, paths)), INCLUDE=os.pathsep.join(map(str, include)),
               LIB=os.pathsep.join(map(str, libs)), VSCMD_ARG_HOST_ARCH='x64', VSCMD_ARG_TGT_ARCH='x64',
               VCToolsVersion=versions['MSVC'], VCToolsInstallDir=str(vc) + os.sep,
               WindowsSdkDir=str(sdk) + os.sep, WindowsSdkBinPath=str(sdk / 'bin') + os.sep,
               WindowsSDKVersion=version + os.sep)
    return env


def tool_version(exe, args=("--version",), env=None):
    """Return the first dotted version found in a tool's output, or None if the tool is missing."""
    path = shutil.which(exe, path=(env or os.environ).get("PATH"))
    if not path:
        return None
    rc, out = run([path, *args], env=env, timeout=30)
    if rc:
        return None
    match = re.search(r"(\d+)\.(\d+)(?:\.(\d+))?", out)
    return match.group(0) if match else None


def version_tuple(text):
    return tuple(int(p) for p in re.findall(r"\d+", text or "")[:3])


def repo_files(root=None):
    """All files git tracks or would add (respecting .gitignore), as absolute paths."""
    root = root or REPO
    rc, out = run(["git", "ls-files", "-z", "-co", "--exclude-standard"], cwd=root)
    return [root / p for p in out.split("\0") if p] if rc == 0 else []
