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


_msvc_cache = None


def msvc_env():
    """Environment with the MSVC compiler on PATH, or None when no compiler can be found.

    Lookup order: cl already on PATH, %NOVA_MSVC_SETUP% (a setup_x64.bat / vcvars64.bat), the portable MSVC in
    %USERPROFILE%/tools/msvc, then a Visual Studio installation found with vswhere.
    """
    global _msvc_cache
    if _msvc_cache is not None:
        return _msvc_cache or None
    env = dict(os.environ)
    kit = REPO / 'third_party/_downloads/kit/bin'
    if kit.is_dir():
        env['PATH'] = str(kit) + os.pathsep + env.get('PATH', '')
    # A stray _CL_ (for example /WX-) would silently defeat the engine's zero-warning rule.
    env.pop("_CL_", None)
    if shutil.which("cl", path=env.get("PATH")):
        _msvc_cache = env
        return env
    candidates = []
    if os.environ.get("NOVA_MSVC_SETUP"):
        candidates.append(Path(os.environ["NOVA_MSVC_SETUP"]))
    candidates.append(Path.home() / "tools" / "msvc" / "msvc" / "setup_x64.bat")
    pf86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
    vswhere = Path(pf86) / "Microsoft Visual Studio" / "Installer" / "vswhere.exe"
    if vswhere.exists():
        rc, out = run([str(vswhere), "-latest", "-property", "installationPath"])
        if rc == 0 and out.strip():
            candidates.append(Path(out.strip()) / "VC" / "Auxiliary" / "Build" / "vcvars64.bat")
    for bat in candidates:
        if not bat.exists():
            continue
        # One command string: list quoting would escape the inner quotes and cmd.exe would not understand them.
        rc, out = run(f'cmd /c call "{bat}" >nul && set')
        if rc != 0:
            continue
        loaded = {}
        for line in out.splitlines():
            if "=" in line and not line.startswith("="):
                key, _, value = line.partition("=")
                loaded[key] = value
        if kit.is_dir():
            loaded['PATH'] = str(kit) + os.pathsep + loaded.get('PATH', '')
        loaded.pop("_CL_", None)
        if shutil.which("cl", path=loaded.get("PATH")):
            _msvc_cache = loaded
            return loaded
    _msvc_cache = False
    return None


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
