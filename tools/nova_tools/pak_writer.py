"""Writer and reader of the NPK1 game archive (engine/core/src/pak.cpp is the C++ side).

Layout: 32-byte header ("NPK1", u32 version, u64 index offset, u64 index size, u32 entry count, u32 reserved), the entry data, the index.
Index entry: u16 path length, path (UTF-8), u64 offset, u64 size, u64 stored size, u32 flags (bit 0: zlib stream), u32 CRC-32 of the raw data.
"""
import hashlib
import struct
import zlib
from pathlib import Path

HEADER = struct.Struct("<4sIQQII")
ENTRY = struct.Struct("<QQQII")

# Formats that are compressed already: deflating them again costs start-up time and saves nothing.
STORED_SUFFIXES = {".png", ".jpg", ".jpeg", ".ogg", ".mp3", ".flac", ".ktx2", ".nbake", ".zip", ".mp4", ".webm"}


def normalize(name):
    parts = []
    for part in str(name).replace("\\", "/").split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            if parts:
                parts.pop()
            continue
        parts.append(part)
    return "/".join(parts)


def write_pak(path, files, *, expected=None):
    """Writes `files` (a dict archive name -> bytes or a Path to read) as an archive. Returns a dict with the counts."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    index = bytearray()
    raw_total = 0
    stored_total = 0
    with open(path, "wb") as out:
        out.write(b"\0" * HEADER.size)
        for name in sorted(files):
            source = files[name]
            raw = Path(source).read_bytes() if isinstance(source, (str, Path)) else bytes(source)
            if expected is not None and name in expected and hashlib.sha256(raw).hexdigest() != expected[name]:
                raise ValueError('package input changed after recording: ' + name)
            key = normalize(name)
            packed = zlib.compress(raw, 9) if raw and Path(key).suffix.lower() not in STORED_SUFFIXES else raw
            compressed = len(packed) < len(raw) * 0.95
            data = packed if compressed else raw
            offset = out.tell()
            out.write(data)
            encoded = key.encode("utf-8")
            index += struct.pack("<H", len(encoded)) + encoded
            index += ENTRY.pack(offset, len(raw), len(data), 1 if compressed else 0, zlib.crc32(raw) & 0xFFFFFFFF)
            raw_total += len(raw)
            stored_total += len(data)
        index_offset = out.tell()
        out.write(index)
        out.seek(0)
        out.write(HEADER.pack(b"NPK1", 1, index_offset, len(index), len(files), 0))
    return {"entries": len(files), "raw_bytes": raw_total, "stored_bytes": stored_total, "file_bytes": path.stat().st_size}


def read_pak(path):
    """The archive as a dict name -> bytes (for tests and `nova package --list`)."""
    blob = Path(path).read_bytes()
    magic, version, index_offset, index_size, count, _ = HEADER.unpack_from(blob, 0)
    if magic != b"NPK1" or version != 1:
        raise ValueError(f"{path} is not a version 1 game archive")
    result = {}
    at = index_offset
    for _ in range(count):
        (length,) = struct.unpack_from("<H", blob, at)
        at += 2
        name = blob[at:at + length].decode("utf-8")
        at += length
        offset, size, stored, flags, crc = ENTRY.unpack_from(blob, at)
        at += ENTRY.size
        data = blob[offset:offset + stored]
        if flags & 1:
            data = zlib.decompress(data)
        if len(data) != size or (zlib.crc32(data) & 0xFFFFFFFF) != crc:
            raise ValueError(f"{name} is corrupt in {path}")
        result[name] = data
    return result
