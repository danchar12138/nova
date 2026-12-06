"""PNG helpers on numpy arrays (8-bit RGB / RGBA): the acceptance checks of the material and character phases compare images and write montages."""
import struct
import zlib
from pathlib import Path

import numpy as np

from .accept_p1 import decode_png


def read_png(path):
    """The image as a float32 array (height, width, 3) in 0..1 (display values, alpha dropped)."""
    width, height, channels, rows = decode_png(path)
    data = np.frombuffer(b"".join(bytes(r) for r in rows), dtype=np.uint8).reshape(height, width, channels)
    return data[:, :, :3].astype(np.float32) / 255.0


def write_png(path, image):
    """Writes a float (0..1) or uint8 array (height, width, 3) as PNG."""
    a = np.asarray(image)
    if a.dtype != np.uint8:
        a = np.clip(a * 255.0 + 0.5, 0, 255).astype(np.uint8)
    h, w = a.shape[:2]
    raw = b"".join(b"\x00" + a[y].tobytes() for y in range(h))

    def chunk(kind, body):
        c = struct.pack(">I", len(body)) + kind + body
        return c + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)

    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b""))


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
