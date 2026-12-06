"""Icon and version information of a packaged game's executable (UpdateResource through ctypes) and a generated default icon."""
import colorsys
import ctypes
import hashlib
import struct
import zlib
from pathlib import Path

RT_ICON, RT_GROUP_ICON, RT_VERSION = 3, 14, 16
LANG_US = 0x0409


def _pad4(data):
    return b"\0" * (-len(data) % 4)


def _block(key, value=b"", value_len=0, text=False, children=()):
    body = struct.pack("<HH", value_len, 1 if text else 0) + key.encode("utf-16le") + b"\0\0"
    body = b"\0\0" + body  # wLength placeholder, filled in below
    body += _pad4(body) + value
    for child in children:
        body += _pad4(body) + child
    return struct.pack("<H", len(body)) + body[2:]


def version_info(version, strings):
    """A VS_VERSION_INFO resource. `version` is "1.2.3" or "1.2.3.4"; `strings` maps names (ProductName, ...) to text."""
    numbers = [int(p) if p.isdigit() else 0 for p in (version.split(".") + ["0", "0", "0", "0"])[:4]]
    ms = (numbers[0] << 16) | numbers[1]
    ls = (numbers[2] << 16) | numbers[3]
    fixed = struct.pack("<13I", 0xFEEF04BD, 0x00010000, ms, ls, ms, ls, 0x3F, 0, 0x40004, 1, 0, 0, 0)
    table = _block("040904B0", children=[
        _block(name, (text + "\0").encode("utf-16le"), len(text) + 1, text=True) for name, text in strings.items() if text], text=True)
    string_info = _block("StringFileInfo", children=[table], text=True)
    var_info = _block("VarFileInfo", children=[_block("Translation", struct.pack("<HH", 0x0409, 0x04B0), 4)], text=True)
    return _block("VS_VERSION_INFO", fixed, len(fixed), children=[string_info, var_info])


def _png(width, height, rgba):
    def chunk(kind, body):
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)

    raw = b"".join(b"\0" + rgba[y * width * 4:(y + 1) * width * 4] for y in range(height))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")


def default_icon(name):
    """A .ico (PNG entries) with a rounded gradient tile whose colour comes from the project name."""
    digest = hashlib.sha256(name.encode("utf-8")).digest()
    hue = digest[0] / 255.0
    entries = []
    for size in (256, 64, 32, 16):
        pixels = bytearray()
        radius = size * 0.22
        for y in range(size):
            for x in range(size):
                # distance to the rounded square's edge
                dx = max(abs(x + 0.5 - size / 2) - (size / 2 - radius), 0.0)
                dy = max(abs(y + 0.5 - size / 2) - (size / 2 - radius), 0.0)
                inside = (dx * dx + dy * dy) ** 0.5 <= radius
                t = y / max(size - 1, 1)
                r, g, b = colorsys.hsv_to_rgb(hue, 0.55, 0.95 - 0.45 * t)
                pixels += bytes((int(r * 255), int(g * 255), int(b * 255), 255 if inside else 0))
        entries.append((size, _png(size, size, bytes(pixels))))
    header = struct.pack("<HHH", 0, 1, len(entries))
    offset = 6 + 16 * len(entries)
    directory = b""
    data = b""
    for size, png in entries:
        directory += struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32, len(png), offset + len(data))
        data += png
    return header + directory + data


def apply(exe, icon_bytes=None, version=None, strings=None):
    """Writes the icon and the version information into `exe`. Raises OSError when Windows refuses."""
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.BeginUpdateResourceW.restype = ctypes.c_void_p
    k32.BeginUpdateResourceW.argtypes = [ctypes.c_wchar_p, ctypes.c_int]
    k32.UpdateResourceW.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ushort, ctypes.c_void_p, ctypes.c_ulong]
    k32.EndUpdateResourceW.argtypes = [ctypes.c_void_p, ctypes.c_int]
    handle = k32.BeginUpdateResourceW(str(Path(exe)), 0)
    if not handle:
        raise OSError(ctypes.get_last_error(), f"cannot open {exe} for resource update")

    def put(kind, ident, data):
        buf = ctypes.create_string_buffer(data, len(data))
        if not k32.UpdateResourceW(handle, ctypes.c_void_p(kind), ctypes.c_void_p(ident), LANG_US, buf, len(data)):
            raise OSError(ctypes.get_last_error(), "UpdateResource failed")

    ok = False
    try:
        if icon_bytes:
            _, kind, count = struct.unpack_from("<HHH", icon_bytes, 0)
            group = struct.pack("<HHH", 0, 1, count)
            for i in range(count):
                w, h, colors, _r, planes, bits, size, offset = struct.unpack_from("<BBBBHHII", icon_bytes, 6 + 16 * i)
                put(RT_ICON, i + 1, icon_bytes[offset:offset + size])
                group += struct.pack("<BBBBHHIH", w, h, colors, 0, planes, bits, size, i + 1)
            put(RT_GROUP_ICON, 1, group)
        if version:
            put(RT_VERSION, 1, version_info(version, strings or {}))
        ok = True
    finally:
        k32.EndUpdateResourceW(handle, 0 if ok else 1)
