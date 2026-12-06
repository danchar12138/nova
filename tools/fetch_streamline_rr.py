"""Fetches the DLSS Ray Reconstruction files of Streamline 2.14.16 into third_party/_downloads/streamline.

The SDK zip is 276 MB; the files nova needs are 22 MB of it, so this reads the zip's central directory and downloads only those members with HTTP
range requests. `nova fetch` verifies the files by sha256 (third_party/downloads.json, entry "streamline") and points here when they are missing.

    python tools/fetch_streamline_rr.py
"""
import hashlib
import struct
import sys
import urllib.request
import zlib
from pathlib import Path

URL = "https://github.com/NVIDIAGameWorks/Streamline/releases/download/v2.14.16/streamline-sdk-v2.14.16.zip"
DEST = Path(__file__).resolve().parents[1] / "third_party" / "_downloads" / "streamline"
# zip member -> destination files (relative to DEST). The production nvngx_dlssd.dll serves both folders.
MEMBERS = {
    "bin/x64/nvngx_dlssd.dll": ["bin/production/nvngx_dlssd.dll", "bin/development/nvngx_dlssd.dll"],
    "bin/x64/sl.dlss_d.dll": ["bin/production/sl.dlss_d.dll"],
    "bin/x64/development/sl.dlss_d.dll": ["bin/development/sl.dlss_d.dll"],
    "include/sl_dlss_d.h": ["include/sl_dlss_d.h"],
}


class Remote:
    def __init__(self, url):
        r = urllib.request.urlopen(urllib.request.Request(url, headers={"Range": "bytes=0-0"}), timeout=60)
        self.url = r.geturl()
        self.size = int(r.headers["Content-Range"].split("/")[1])

    def get(self, a, b):
        return urllib.request.urlopen(urllib.request.Request(self.url, headers={"Range": f"bytes={a}-{b}"}), timeout=300).read()


def main():
    remote = Remote(URL)
    tail = remote.get(remote.size - 65536, remote.size - 1)
    eocd = tail[tail.rfind(b"PK\x05\x06"):]
    csize, coff = struct.unpack("<II", eocd[12:20])
    directory = remote.get(coff, coff + csize - 1)
    entries, pos = {}, 0
    while pos < len(directory):
        method, = struct.unpack("<H", directory[pos + 10:pos + 12])
        cs, us, nl, el, cl = struct.unpack("<IIHHH", directory[pos + 20:pos + 34])
        offset, = struct.unpack("<I", directory[pos + 42:pos + 46])
        entries[directory[pos + 46:pos + 46 + nl].decode()] = (method, cs, us, offset)
        pos += 46 + nl + el + cl
    for member, targets in MEMBERS.items():
        method, cs, us, offset = entries[member]
        header = remote.get(offset, offset + 29)
        nl, el = struct.unpack("<HH", header[26:30])
        raw = remote.get(offset + 30 + nl + el, offset + 30 + nl + el + cs - 1)
        data = zlib.decompress(raw, -15) if method == 8 else raw
        assert len(data) == us, member
        for target in targets:
            path = DEST / target
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            print(f"{target} {len(data)} {hashlib.sha256(data).hexdigest()}")


if __name__ == "__main__":
    sys.exit(main())
