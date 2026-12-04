"""A tiny Chrome DevTools protocol client (stdlib only) used by the acceptance suites to drive the V8 inspector.

It speaks just enough WebSocket (RFC 6455) for text messages, and decodes source maps so a test can set a breakpoint on
a TypeScript line and check that the pause is reported at that line.
"""
import base64
import json
import os
import socket
import struct
import time
import urllib.request
from pathlib import Path

VLQ = {c: i for i, c in enumerate("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/")}


def _decode_vlq(segment):
    values, shift, value = [], 0, 0
    for ch in segment:
        digit = VLQ[ch]
        value += (digit & 31) << shift
        if digit & 32:
            shift += 5
        else:
            values.append(-(value >> 1) if value & 1 else value >> 1)
            shift = value = 0
    return values


class SourceMap:
    """Decoded v3 source map: original (source, line) <-> generated (line, column); all lines are 0-based."""

    def __init__(self, text):
        data = json.loads(text)
        self.sources = data["sources"]
        self.segments = []  # (gen_line, gen_col, source_index, src_line, src_col)
        src = line = col = 0
        for gen_line, group in enumerate(data["mappings"].split(";")):
            gen_col = 0
            for segment in group.split(","):
                if not segment:
                    continue
                fields = _decode_vlq(segment)
                gen_col += fields[0]
                if len(fields) >= 4:
                    src += fields[1]
                    line += fields[2]
                    col += fields[3]
                    self.segments.append((gen_line, gen_col, src, line, col))

    def source_index(self, suffix):
        for i, s in enumerate(self.sources):
            if s.replace("\\", "/").endswith(suffix):
                return i
        return None

    def generated_for(self, suffix, line):
        """First generated (line, column) that maps to the given 0-based source line."""
        index = self.source_index(suffix)
        best = None
        for gen_line, gen_col, src, src_line, src_col in self.segments:
            if src == index and src_line == line and (best is None or (gen_line, gen_col) < best):
                best = (gen_line, gen_col)
        return best

    def original_for(self, gen_line, gen_col):
        """(source path, 0-based line) of the segment at or before the generated position."""
        best = None
        for seg in self.segments:
            if (seg[0], seg[1]) <= (gen_line, gen_col):
                best = seg
            else:
                break
        if not best:
            return None
        return self.sources[best[2]], best[3]


class WebSocket:
    def __init__(self, host, port, path, timeout=10.0):
        self.sock = socket.create_connection((host, port), timeout=timeout)
        key = base64.b64encode(os.urandom(16)).decode()
        request = (f"GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                   f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n")
        self.sock.sendall(request.encode())
        response = b""
        while b"\r\n\r\n" not in response:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ConnectionError("connection closed during the WebSocket handshake")
            response += chunk
        if b" 101 " not in response.split(b"\r\n")[0]:
            raise ConnectionError("WebSocket upgrade refused: " + response.split(b"\r\n")[0].decode(errors="replace"))
        self.buffer = response.split(b"\r\n\r\n", 1)[1]

    def _read(self, n):
        while len(self.buffer) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise ConnectionError("connection closed")
            self.buffer += chunk
        data, self.buffer = self.buffer[:n], self.buffer[n:]
        return data

    def send(self, text):
        payload = text.encode()
        header = bytearray([0x81])
        if len(payload) < 126:
            header.append(0x80 | len(payload))
        elif len(payload) <= 0xFFFF:
            header.append(0x80 | 126)
            header += struct.pack(">H", len(payload))
        else:
            header.append(0x80 | 127)
            header += struct.pack(">Q", len(payload))
        mask = os.urandom(4)
        header += mask
        self.sock.sendall(bytes(header) + bytes(b ^ mask[i & 3] for i, b in enumerate(payload)))

    def receive(self, timeout=10.0):
        self.sock.settimeout(timeout)
        message = b""
        while True:
            b0, b1 = self._read(2)
            length = b1 & 0x7F
            if length == 126:
                length = struct.unpack(">H", self._read(2))[0]
            elif length == 127:
                length = struct.unpack(">Q", self._read(8))[0]
            payload = self._read(length)
            opcode = b0 & 0x0F
            if opcode == 0x8:
                raise ConnectionError("server closed the WebSocket")
            if opcode in (0x9, 0xA):
                continue
            message += payload
            if b0 & 0x80:
                return message.decode()

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


class Session:
    """CDP session: call() sends a command and returns its result, collecting events on the side."""

    def __init__(self, port, timeout=10.0):
        deadline = time.time() + timeout
        targets = None
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2) as response:
                    targets = json.loads(response.read())
                break
            except OSError:
                time.sleep(0.1)
        if not targets:
            raise ConnectionError(f"no inspector answered on port {port}")
        self.target = targets[0]
        url = self.target["webSocketDebuggerUrl"]
        path = "/" + url.split("/", 3)[3]
        self.ws = WebSocket("127.0.0.1", port, path, timeout)
        self.next_id = 1
        self.events = []

    def call(self, method, params=None, timeout=10.0):
        call_id = self.next_id
        self.next_id += 1
        self.ws.send(json.dumps({"id": call_id, "method": method, "params": params or {}}))
        while True:
            message = json.loads(self.ws.receive(timeout))
            if message.get("id") == call_id:
                if "error" in message:
                    raise RuntimeError(f"{method}: {message['error']}")
                return message.get("result", {})
            self.events.append(message)

    def wait_event(self, method, timeout=10.0):
        deadline = time.time() + timeout
        while True:
            for i, event in enumerate(self.events):
                if event.get("method") == method:
                    return self.events.pop(i)
            remaining = deadline - time.time()
            if remaining <= 0:
                raise TimeoutError(f"no {method} event within {timeout} s")
            self.events.append(json.loads(self.ws.receive(remaining)))

    def close(self):
        self.ws.close()


def read_map(bundle_dir):
    return SourceMap((Path(bundle_dir) / "main.js.map").read_text(encoding="utf-8"))
