"""PNG helpers on numpy arrays (8-bit RGB / RGBA): the acceptance checks of the material and character phases compare images and write montages."""
import struct
import zlib
from pathlib import Path

import numpy as np

def decode_png(path):
    """Minimal 8-bit RGBA/RGB non-interlaced PNG decoder. Returns (width, height, channels, rows)."""
    data = Path(path).read_bytes()
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "not a PNG"
    pos, idat, header = 8, b"", None
    while pos < len(data):
        length, kind = struct.unpack(">I4s", data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + length]
        if kind == b"IHDR":
            header = struct.unpack(">IIBBBBB", body)
        elif kind == b"IDAT":
            idat += body
        pos += 12 + length
    width, height, depth, color, _, _, interlace = header
    assert depth == 8 and interlace == 0 and color in (2, 6), f"unsupported PNG layout {header}"
    channels = 4 if color == 6 else 3
    raw = zlib.decompress(idat)
    stride = width * channels
    rows, prev = [], bytearray(stride)
    for y in range(height):
        ft = raw[y * (stride + 1)]
        line = bytearray(raw[y * (stride + 1) + 1:(y + 1) * (stride + 1)])
        for i in range(stride):
            a = line[i - channels] if i >= channels else 0
            b = prev[i]
            c = prev[i - channels] if i >= channels else 0
            if ft == 1:
                line[i] = (line[i] + a) & 255
            elif ft == 2:
                line[i] = (line[i] + b) & 255
            elif ft == 3:
                line[i] = (line[i] + ((a + b) >> 1)) & 255
            elif ft == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pred = a if pa <= pb and pa <= pc else (b if pb <= pc else c)
                line[i] = (line[i] + pred) & 255
        rows.append(line)
        prev = line
    return width, height, channels, rows


def read_png(path):
    """The image as a float32 array (height, width, 3) in 0..1 (display values, alpha dropped)."""
    width, height, channels, rows = decode_png(path)
    data = np.frombuffer(b"".join(bytes(r) for r in rows), dtype=np.uint8).reshape(height, width, channels)
    return data[:, :, :3].astype(np.float32) / 255.0


def write_png(path, image):
    """Writes a float (0..1) or uint8 array (height, width, 3 or 4) as PNG."""
    a = np.asarray(image)
    if a.dtype != np.uint8:
        a = np.clip(a * 255.0 + 0.5, 0, 255).astype(np.uint8)
    if a.ndim != 3 or a.shape[2] not in (3, 4):
        raise ValueError('expected an RGB or RGBA image')
    h, w, channels = a.shape
    raw = b"".join(b"\x00" + a[y].tobytes() for y in range(h))

    def chunk(kind, body):
        c = struct.pack(">I", len(body)) + kind + body
        return c + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)

    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6 if channels == 4 else 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b""))


def montage(images, columns, cell=256):
    """Tiles images (float arrays) on a grid, each resized by block averaging / repetition to `cell` square."""
    rows = (len(images) + columns - 1) // columns
    out = np.zeros((rows * cell, columns * cell, 3), np.float32)
    for i, im in enumerate(images):
        h, w = im.shape[:2]
        ys = (np.arange(cell) * h // cell)
        xs = (np.arange(cell) * w // cell)
        out[(i // columns) * cell:(i // columns + 1) * cell, (i % columns) * cell:(i % columns + 1) * cell] = im[ys][:, xs]
    return out
