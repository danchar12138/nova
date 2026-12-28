"""Client for the nova ctl protocol: JSON-RPC 2.0, one JSON object per line over \\\\.\\pipe\\nova-<pid>."""
import json
import math
import os
import time
from pathlib import Path


class CtlError(Exception):
    def __init__(self, code, message, nv_code=""):
        super().__init__(message)
        self.code = code
        self.nv_code = nv_code


class CtlClient:
    def __init__(self, pipe, timeout=30.0):
        if not math.isfinite(timeout) or timeout <= 0:
            raise ValueError("control timeout must be finite and positive")
        self.pipe = pipe
        self.timeout = timeout
        self._next_id = 1
        self._buffer = b""
        self._file = None
        self._kernel = None
        self._handle = None

    @staticmethod
    def pipe_for_project(project, pid=None):
        folder = Path(project) / '.nova'
        entries = [folder / f'ctl-{pid}.json'] if pid else folder.glob('ctl-*.json')
        live = set(os.listdir('\\\\.\\pipe\\')) if os.name == 'nt' else None
        matches = []
        for info in entries:
            try:
                data = json.loads(info.read_text(encoding='utf8'))
                child = data['pid']
                name = f'nova-{child}'
                if (type(child) is int and child > 0 and info.name == f'ctl-{child}.json'
                        and data['pipe'] == rf'\\.\pipe\{name}' and (live is None or name in live)):
                    matches.append(data['pipe'])
            except (OSError, ValueError, TypeError, KeyError):
                continue
        if len(matches) > 1:
            raise CtlError(-1, 'Multiple instances. Select nova ctl --pipe PIPE METHOD from ' + ', '.join(sorted(matches)))
        if not matches:
            raise ValueError('no live control pipe')
        return matches[0]

    @classmethod
    def connect_project(cls, project, timeout=30.0, wait=15.0, process=None):
        """Waits up to `wait` seconds for the engine to publish and open its pipe."""
        deadline = time.time() + wait
        last = None
        while time.time() < deadline:
            try:
                if process is not None and process.poll() is not None:
                    raise CtlError(-1, f"engine exited before opening ctl (exit {process.returncode})")
                pipe = cls.pipe_for_project(project, process.pid if process is not None else None)
                if process is not None and pipe != rf"\\.\pipe\nova-{process.pid}":
                    raise ValueError("waiting for this run's ctl pipe")
                client = cls(pipe, timeout)
                client.open()
                return client
            except (OSError, ValueError, KeyError) as e:  # not started yet, or a stale instance file
                last = e
                time.sleep(0.05)
        raise CtlError(-1, f"cannot connect to the engine of {project}: {last}")

    def open(self):
        # buffering=0: raw pipe handle; reads return whatever is available.
        self._file = open(self.pipe, "r+b", buffering=0)
        try:
            if os.name == "nt":
                import ctypes
                import msvcrt
                from ctypes import wintypes
                kernel = ctypes.WinDLL("kernel32", use_last_error=True)
                set_mode = kernel.SetNamedPipeHandleState
                set_mode.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p, ctypes.c_void_p]
                set_mode.restype = wintypes.BOOL
                kernel.ReadFile.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
                kernel.ReadFile.restype = wintypes.BOOL
                kernel.WriteFile.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
                kernel.WriteFile.restype = wintypes.BOOL
                self._handle = msvcrt.get_osfhandle(self._file.fileno())
                mode = wintypes.DWORD(1)  # PIPE_NOWAIT, byte read mode
                if not set_mode(self._handle, ctypes.byref(mode), None, None):
                    raise ctypes.WinError(ctypes.get_last_error())
                self._kernel = kernel
            else:
                os.set_blocking(self._file.fileno(), False)
            self._buffer = b""
        except Exception:
            self.close()
            raise

    def close(self):
        if self._file:
            self._file.close()
            self._file = None
        self._kernel = None
        self._handle = None

    def _read(self):
        if self._kernel is None:
            return self._file.read(65536)
        import ctypes
        from ctypes import wintypes
        data = ctypes.create_string_buffer(65536)
        count = wintypes.DWORD()
        if not self._kernel.ReadFile(self._handle, data, len(data), ctypes.byref(count), None):
            error = ctypes.get_last_error()
            if error == 232:  # ERROR_NO_DATA for an empty non-blocking pipe
                return None
            if error == 109:  # ERROR_BROKEN_PIPE
                return b""
            raise ctypes.WinError(error)
        return data.raw[:count.value]

    def _write(self, data):
        if self._kernel is None:
            return self._file.write(data)
        import ctypes
        from ctypes import wintypes
        count = wintypes.DWORD()
        if not self._kernel.WriteFile(self._handle, data, len(data), ctypes.byref(count), None):
            error = ctypes.get_last_error()
            if error == 232:
                return None
            raise ctypes.WinError(error)
        return count.value

    def __enter__(self):
        if not self._file:
            self.open()
        return self

    def __exit__(self, *exc):
        self.close()

    def call(self, method, params=None):
        """One bounded JSON-RPC exchange, matching replies to their request IDs."""
        if self._file is None:
            raise CtlError(-3, "the control pipe is closed")
        request_id = self._next_id
        request = {"jsonrpc": "2.0", "id": request_id, "method": method}
        self._next_id += 1
        if params is not None:
            request["params"] = params
        payload = (json.dumps(request) + "\n").encode("utf-8")
        deadline = time.monotonic() + self.timeout
        offset = 0
        while offset < len(payload):
            if time.monotonic() >= deadline:
                # An incomplete JSON line cannot be reused for another request.
                self.close()
                raise CtlError(-2, f"timeout writing request to {method}")
            try:
                written = self._write(payload[offset:])
            except OSError as exc:
                if isinstance(exc, BlockingIOError) or getattr(exc, "winerror", None) == 232:
                    written = None
                else:
                    self.close()
                    raise CtlError(-3, f"cannot write the control pipe: {exc}") from exc
            if written:
                offset += written
            else:
                time.sleep(min(0.005, max(0, deadline - time.monotonic())))
        while time.monotonic() < deadline:
            if b"\n" not in self._buffer:
                try:
                    chunk = self._read()
                except OSError as exc:
                    if isinstance(exc, BlockingIOError) or getattr(exc, "winerror", None) == 232:
                        chunk = None
                    else:
                        self.close()
                        raise CtlError(-3, f"cannot read the control pipe: {exc}") from exc
                if chunk is None:
                    time.sleep(min(0.005, max(0, deadline - time.monotonic())))
                    continue
                if not chunk:
                    self.close()
                    raise CtlError(-3, "the engine closed the control pipe")
                self._buffer += chunk
                if b"\n" not in self._buffer:
                    continue
            line, self._buffer = self._buffer.split(b"\n", 1)
            try:
                response = json.loads(line.decode("utf-8"))
            except (UnicodeError, ValueError) as exc:
                self.close()
                raise CtlError(-4, "invalid JSON in the control reply") from exc
            if not isinstance(response, dict) or response.get("jsonrpc") != "2.0" or type(response.get("id")) is not int:
                self.close()
                raise CtlError(-4, "invalid JSON-RPC control reply")
            if response["id"] < request_id:
                continue  # A late answer to a timed-out request cannot satisfy this request.
            if response["id"] != request_id:
                self.close()
                raise CtlError(-4, f"unexpected control reply id {response['id']}, expected {request_id}")
            if ("error" in response) == ("result" in response):
                self.close()
                raise CtlError(-4, "control reply must contain exactly one of result or error")
            if "error" in response:
                error = response["error"]
                if (not isinstance(error, dict) or type(error.get("code")) is not int
                        or not isinstance(error.get("message"), str)):
                    self.close()
                    raise CtlError(-4, "invalid error object in the control reply")
                data = error.get("data")
                nv_code = data.get("code", "") if isinstance(data, dict) else ""
                raise CtlError(error["code"], error["message"], nv_code)
            return response["result"]
        raise CtlError(-2, f"timeout waiting for the answer to {method}")


def parse_params(pairs):
    """`key=value` pairs to a dict. Values that parse as JSON (numbers, true, arrays, objects) are used as such."""
    params = {}
    for pair in pairs:
        if "=" not in pair:
            raise ValueError(f"parameter '{pair}' is not in key=value form")
        key, value = pair.split("=", 1)
        if not key or key in params:
            raise ValueError(f"empty or duplicate parameter {key!r}")
        try:
            params[key] = json.loads(value)
        except ValueError:
            params[key] = value
    return params
