"""Client for the nova ctl protocol: JSON-RPC 2.0, one JSON object per line over \\\\.\\pipe\\nova-<pid> (PLAN section 8.3)."""
import json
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
        self.pipe = pipe
        self.timeout = timeout
        self._next_id = 1
        self._buffer = b""
        self._file = None

    @staticmethod
    def pipe_for_project(project):
        info = Path(project) / ".nova" / "ctl.json"
        data = json.loads(info.read_text(encoding="utf-8"))
        return data["pipe"]

    @classmethod
    def connect_project(cls, project, timeout=30.0, wait=15.0, process=None):
        """Waits up to `wait` seconds for the engine to publish and open its pipe."""
        deadline = time.time() + wait
        last = None
        while time.time() < deadline:
            try:
                if process is not None and process.poll() is not None:
                    raise CtlError(-1, f"engine exited before opening ctl (exit {process.returncode})")
                pipe = cls.pipe_for_project(project)
                if process is not None and pipe != rf"\\.\pipe\nova-{process.pid}":
                    raise ValueError("waiting for this run's ctl pipe")
                client = cls(pipe, timeout)
                client.open()
                return client
            except (OSError, ValueError, KeyError) as e:  # not started yet, or a stale ctl.json
                last = e
                time.sleep(0.05)
        raise CtlError(-1, f"cannot connect to the engine of {project}: {last}")

    def open(self):
        # buffering=0: raw pipe handle; reads return whatever is available.
        self._file = open(self.pipe, "r+b", buffering=0)

    def close(self):
        if self._file:
            self._file.close()
            self._file = None

    def __enter__(self):
        if not self._file:
            self.open()
        return self

    def __exit__(self, *exc):
        self.close()

    def call(self, method, params=None):
        """Sends one request and returns its `result`; raises CtlError for a JSON-RPC error."""
        request = {"jsonrpc": "2.0", "id": self._next_id, "method": method}
        self._next_id += 1
        if params is not None:
            request["params"] = params
        self._file.write((json.dumps(request) + "\n").encode("utf-8"))
        deadline = time.time() + self.timeout
        while b"\n" not in self._buffer:
            if time.time() > deadline:
                raise CtlError(-2, f"timeout waiting for the answer to {method}")
            chunk = self._file.read(65536)
            if not chunk:
                raise CtlError(-3, "the engine closed the control pipe")
            self._buffer += chunk
        line, self._buffer = self._buffer.split(b"\n", 1)
        response = json.loads(line.decode("utf-8"))
        if "error" in response:
            e = response["error"]
            raise CtlError(e.get("code", -1), e.get("message", "error"), (e.get("data") or {}).get("code", ""))
        return response.get("result")


def parse_params(pairs):
    """`key=value` pairs to a dict. Values that parse as JSON (numbers, true, arrays, objects) are used as such."""
    params = {}
    for pair in pairs:
        if "=" not in pair:
            raise ValueError(f"parameter '{pair}' is not in key=value form")
        key, value = pair.split("=", 1)
        try:
            params[key] = json.loads(value)
        except ValueError:
            params[key] = value
    return params
