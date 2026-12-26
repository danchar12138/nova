"""Numerical colour transforms and reference image readers."""
import math
import struct
import sys
import zlib
from pathlib import Path

import numpy as np
OPS = ["aces", "aces2", "agx", "neutral"]
LABEL = {"aces": "ACES (Hill fit)", "aces2": "ACES 2.0", "agx": "AgX", "neutral": "PBR Neutral"}
def srgb_encode(x):
    x = np.clip(x, 0, 1)
    return np.where(x <= 0.0031308, 12.92 * x, 1.055 * np.power(x, 1 / 2.4) - 0.055)


def srgb_decode(x):
    x = np.clip(x, 0, 1)
    return np.where(x <= 0.04045, x / 12.92, np.power((x + 0.055) / 1.055, 2.4))


_OK1 = np.array([[0.4122214708, 0.5363325363, 0.0514459929], [0.2119034982, 0.6806995451, 0.1073969566], [0.0883024619, 0.2817188376, 0.6299787005]])
_OK2 = np.array([[0.2104542553, 0.7936177850, -0.0040720468], [1.9779984951, -2.4285922050, 0.4505937099], [0.0259040371, 0.7827717662, -0.8086757660]])


def oklab(rgb):
    lms = np.cbrt(np.maximum(rgb @ _OK1.T, 0))
    return lms @ _OK2.T


def ok_hue_chroma(rgb):
    lab_ = oklab(rgb)
    return np.degrees(np.arctan2(lab_[..., 2], lab_[..., 1])) % 360.0, np.hypot(lab_[..., 1], lab_[..., 2])


def hue_diff(a, b):
    """Signed difference b - a of hue angles in degrees, wrapped to (-180, 180]."""
    return (b - a + 180.0) % 360.0 - 180.0


_XYZ = np.array([[0.4124564, 0.3575761, 0.1804375], [0.2126729, 0.7151522, 0.0721750], [0.0193339, 0.1191920, 0.9503041]])
_WHITE = np.array([0.95047, 1.0, 1.08883])


def lab(rgb):
    t = (np.maximum(rgb, 0) @ _XYZ.T) / _WHITE
    f = np.where(t > 216 / 24389, np.cbrt(t), (24389 / 27 * t + 16) / 116)
    return np.stack([116 * f[..., 1] - 16, 500 * (f[..., 0] - f[..., 1]), 200 * (f[..., 1] - f[..., 2])], -1)


def delta_e00(l1, l2):
    L1, a1, b1 = l1[..., 0], l1[..., 1], l1[..., 2]
    L2, a2, b2 = l2[..., 0], l2[..., 1], l2[..., 2]
    C1, C2 = np.hypot(a1, b1), np.hypot(a2, b2)
    Cb = (C1 + C2) / 2
    G = 0.5 * (1 - np.sqrt(Cb ** 7 / (Cb ** 7 + 25.0 ** 7)))
    a1p, a2p = (1 + G) * a1, (1 + G) * a2
    C1p, C2p = np.hypot(a1p, b1), np.hypot(a2p, b2)
    h1 = np.degrees(np.arctan2(b1, a1p)) % 360
    h2 = np.degrees(np.arctan2(b2, a2p)) % 360
    dL, dC = L2 - L1, C2p - C1p
    dh = h2 - h1
    dh = np.where(dh > 180, dh - 360, np.where(dh < -180, dh + 360, dh))
    dh = np.where(C1p * C2p == 0, 0, dh)
    dH = 2 * np.sqrt(C1p * C2p) * np.sin(np.radians(dh) / 2)
    Lb, Cpb = (L1 + L2) / 2, (C1p + C2p) / 2
    hs = h1 + h2
    hb = np.where(np.abs(h1 - h2) > 180, np.where(hs < 360, hs + 360, hs - 360) / 2, hs / 2)
    hb = np.where(C1p * C2p == 0, hs, hb)
    T = 1 - 0.17 * np.cos(np.radians(hb - 30)) + 0.24 * np.cos(np.radians(2 * hb)) + 0.32 * np.cos(np.radians(3 * hb + 6)) - 0.20 * np.cos(np.radians(4 * hb - 63))
    SL = 1 + 0.015 * (Lb - 50) ** 2 / np.sqrt(20 + (Lb - 50) ** 2)
    SC, SH = 1 + 0.045 * Cpb, 1 + 0.015 * Cpb * T
    RT = -2 * np.sqrt(Cpb ** 7 / (Cpb ** 7 + 25.0 ** 7)) * np.sin(np.radians(60 * np.exp(-(((hb - 275) / 25) ** 2))))
    return np.sqrt((dL / SL) ** 2 + (dC / SC) ** 2 + (dH / SH) ** 2 + RT * (dC / SC) * (dH / SH))


# ---- the operators (numpy ports of lib/shaders/nova/tonemap.slang; input linear Rec.709 where 1.0 = diffuse white, output display linear 0..1) --------------------


def hill(c):
    inm = np.array([[0.59719, 0.35458, 0.04823], [0.07600, 0.90834, 0.01566], [0.02840, 0.13383, 0.83777]])
    outm = np.array([[1.60475, -0.53108, -0.07367], [-0.10208, 1.10813, -0.00605], [-0.00327, -0.07276, 1.07602]])
    v = c @ inm.T
    a = v * (v + 0.0245786) - 0.000090537
    b = v * (0.983729 * v + 0.4329510) + 0.238081
    return np.clip((a / b) @ outm.T, 0, 1)


def agx(c):
    agx_in = np.array([[0.842479062253094, 0.0784335999999992, 0.0792237451477643], [0.0423282422610123, 0.878468636469772, 0.0791661274605434], [0.0423756549057051, 0.0784336, 0.879142973793104]])
    agx_out = np.array([[1.19687900512017, -0.0980208811401368, -0.0990297440797205], [-0.0528968517574562, 1.15190312990417, -0.0989611768448433], [-0.0529716355144438, -0.0980434501171241, 1.15107367264116]])
    lo, hi = -12.47393, 4.026069
    v = np.log2(np.maximum(c @ agx_in.T, 1e-10))
    v = (np.clip(v, lo, hi) - lo) / (hi - lo)
    x2 = v * v
    x4 = x2 * x2
    v = 15.5 * x4 * x2 - 40.14 * x4 * v + 31.96 * x4 - 6.868 * x2 * v + 0.4298 * x2 + 0.1191 * v - 0.00232
    v = v @ agx_out.T
    return np.clip(np.power(np.maximum(v, 0), 2.2), 0, 1)


def neutral(c):
    start, desat = 0.8 - 0.04, 0.15
    x = c.min(-1, keepdims=True)
    offset = np.where(x < 0.08, x - 6.25 * x * x, 0.04)
    c = c - offset
    peak = c.max(-1, keepdims=True)
    d = 1 - start
    new_peak = 1 - d * d / (peak + d - start)
    scaled = c * new_peak / np.maximum(peak, 1e-9)
    g = 1 - 1 / (desat * (peak - new_peak) + 1)
    return np.where(peak < start, c, scaled + (new_peak - scaled) * g)


_CONE = np.array([[0.31033153, 0.61743835, 0.07221231], [0.15129194, 0.76473838, 0.08398343], [0.02579023, 0.13631775, 0.83809220]])
_CONE_INV = np.array([[5.31386371, -4.28526469, -0.02843974], [-1.05210296, 2.17986766, -0.12778783], [0.00760600, -0.22269230, 1.21484631]])
_OPP_INV = np.array([[0.32786885, 0.32145403, 0.20527441], [0.32786885, -0.63506771, -0.18602994], [0.32786885, -0.15680684, -4.49037776]])
_FL, _NBB, _AW, _GAMMA, _NC43, _NL1 = 0.79370053, 1.00030400, 39.50099686, 1.13705602, 38.7, 12.947211
_REACH = np.array([
    190.29, 191.17, 192.39, 193.46, 194.62, 195.48, 164.37, 146.10, 128.97, 116.78, 108.12, 101.49, 94.81, 90.95, 88.05, 86.18, 84.03, 82.98,
    83.21, 83.71, 85.80, 87.57, 91.00, 94.57, 99.81, 105.58, 115.61, 127.89, 140.86, 151.08, 139.34, 126.46, 114.99, 106.66, 100.26, 95.72,
    91.92, 88.64, 87.24, 85.68, 85.06, 85.42, 86.67, 88.53, 91.02, 95.15, 99.39, 105.91, 113.51, 123.59, 137.61, 154.54, 179.45, 215.47,
    218.10, 206.79, 199.31, 192.43, 187.23, 182.82, 180.03, 177.98, 176.86, 176.66, 177.49, 178.69, 180.57, 182.35, 184.34, 185.88, 187.88, 189.31])


def _nl(x):
    f = (_FL * np.abs(x)) ** 0.42
    return np.sign(x) * 400.0 * f / (27.13 + f)


def _nli(r):
    a = np.minimum(np.abs(r), 399.0)
    return np.sign(r) * (27.13 * a / (400.0 - a)) ** (1 / 0.42) / _FL


def _to_jmh(rgb):
    ra = _nl(rgb @ _CONE.T)
    A = _NBB * (2 * ra[..., 0] + ra[..., 1] + 0.05 * ra[..., 2])
    a = ra[..., 0] - 12 / 11 * ra[..., 1] + ra[..., 2] / 11
    b = (ra[..., 0] + ra[..., 1] - 2 * ra[..., 2]) / 9
    return 100.0 * (np.maximum(A, 0) / _AW) ** _GAMMA, _NC43 * np.hypot(a, b), np.arctan2(b, a)


def _from_jmh(J, M, h):
    A = _AW * (np.maximum(J, 0) / 100.0) ** (1 / _GAMMA)
    t = M / _NC43
    ra = np.stack([A / _NBB, t * np.cos(h), t * np.sin(h)], -1) @ _OPP_INV.T
    return _nli(ra) @ _CONE_INV.T


def _tone_scale(y):
    f = 1.0471038 * (np.maximum(y, 0) / (np.maximum(y, 0) + 0.91985825)) ** 1.15
    return f * f / (f + 0.04)


def _toe(x, limit, k1_in, k2_in):
    k2 = np.maximum(k2_in, 0.001)
    k1 = np.sqrt(k1_in * k1_in + k2 * k2)
    k3 = (limit + k1) / (limit + k2)
    u = k3 * x - k1
    return np.where(x > limit, x, 0.5 * (u + np.sqrt(np.maximum(u * u + 4 * k2 * k3 * x, 0))))


def aces2(rgb_in):
    shape = rgb_in.shape
    rgb = np.clip(rgb_in.reshape(-1, 3), 0, 1e4)
    J, M, h = _to_jmh(rgb)
    live = J >= 1e-5
    Js = np.where(live, J, 1.0)
    y_in = _nli(np.stack([_NL1 * (Js / 100) ** (1 / _GAMMA), 0 * Js, 0 * Js], -1))[..., 0]
    y_out = np.minimum(_tone_scale(y_in), 1.0)
    Jts = np.minimum(100.0 * (_nl(np.stack([y_out, 0 * y_out, 0 * y_out], -1))[..., 0] / _NL1) ** _GAMMA, 100.0)
    nJ = Jts / 100
    snJ = np.maximum(0.0, 1 - nJ)
    ch, sh = np.cos(h), np.sin(h)
    c2, s2 = ch * ch - sh * sh, 2 * ch * sh
    norm = 11.34072 * ch + 16.46899 * c2 + 7.88380 * (ch * c2 - sh * s2) + 14.66441 * sh - 6.37224 * s2 + 9.19364 * (sh * c2 + ch * s2) + 77.12896
    rf = ((h / (2 * math.pi)) % 1.0) * 72
    i0 = np.floor(rf).astype(int) % 72
    reach = _REACH[i0] + (_REACH[(i0 + 1) % 72] - _REACH[i0]) * (rf - np.floor(rf))
    limit = nJ ** _GAMMA * reach / norm
    Mc = M * (Jts / Js) ** _GAMMA / norm
    Mc = limit - _toe(limit - Mc, limit - 0.001, snJ * 1.3, np.sqrt(nJ * nJ + 0.005))
    Mc = _toe(Mc, limit, nJ * 2.4, snJ) * norm
    limit_m = limit * norm
    lo, hi = np.zeros_like(Jts), np.full_like(Jts, 110.0)
    for _ in range(12):
        mid = 0.5 * (lo + hi)
        c = _from_jmh(Jts, mid, h)
        ok = (c.min(-1) >= -1e-4) & (c.max(-1) <= 1.0001)
        lo = np.where(ok, mid, lo)
        hi = np.where(ok, hi, mid)
    thr = 0.75
    d = Mc / np.maximum(lo, 1e-9)
    lim = np.maximum(limit_m / np.maximum(lo, 1e-9), 1.0001)
    s = (lim - thr) * (1 - thr) / (lim - 1.0)
    nd = (d - thr) / s
    d = np.where(d >= thr, thr + s * nd / (1 + nd), d)
    Mf = np.where(lo > 1e-4, np.minimum(d, 1.0) * lo, 0.0)
    out = np.clip(_from_jmh(Jts, Mf, h), 0, 1)
    out[~live] = 0
    return out.reshape(shape)


OPERATORS = {"aces": hill, "aces2": aces2, "agx": agx, "neutral": neutral, "none": lambda c: np.clip(c, 0, 1)}


def hdr_curve(op, y, headroom):
    """Display fraction (1 = paper white) of grey luminance y in HDR: the SDR operator to the knee, the exponential shoulder above (tonemap.slang hdrExtend)."""
    knee = 0.5

    def g(v):
        v = np.asarray(v, float)
        return OPERATORS[op](np.stack([v, v, v], -1))[..., 1]

    gk = float(g(knee))
    slope = float((g(knee + 0.01) - g(knee - 0.01)) / 0.02)
    room = max(headroom - gk, 1e-3)
    y = np.asarray(y, float)
    return np.where(y <= knee, g(y), gk + room * (1 - np.exp(-(y - knee) * slope / room)))


# ---- synthetic stimuli -----------------------------------------------------------------------------------------------------------------

COLORCHECKER = [  # BabelColor average sRGB values (D65) of the 24 patches
    ("dark skin", 115, 82, 68), ("light skin", 194, 150, 130), ("blue sky", 98, 122, 157), ("foliage", 87, 108, 67), ("blue flower", 133, 128, 177), ("bluish green", 103, 189, 170),
    ("orange", 214, 126, 44), ("purplish blue", 80, 91, 166), ("moderate red", 193, 90, 99), ("purple", 94, 60, 108), ("yellow green", 157, 188, 64), ("orange yellow", 224, 163, 46),
    ("blue", 56, 61, 150), ("green", 70, 148, 73), ("red", 175, 54, 60), ("yellow", 231, 199, 31), ("magenta", 187, 86, 149), ("cyan", 8, 133, 161),
    ("white", 243, 243, 242), ("neutral 8", 200, 200, 200), ("neutral 6.5", 160, 160, 160), ("neutral 5", 122, 122, 121), ("neutral 3.5", 85, 85, 85), ("black", 52, 52, 52)]
EXTRA_SKIN = [("skin I", 241, 194, 155), ("skin III", 198, 134, 66), ("skin V", 141, 85, 36), ("skin VI", 87, 50, 32)]
SKIN = ["dark skin", "light skin", *[s[0] for s in EXTRA_SKIN]]
HUES = {"red": (1, 0, 0), "orange": (1, 0.5, 0), "yellow": (1, 1, 0), "green": (0, 1, 0), "cyan": (0, 1, 1), "blue": (0, 0, 1), "magenta": (1, 0, 1)}
GREY_FIRST = 28   # index of the first swatch of the grey ramp on the card (24 ColorChecker + 4 extra skin tones)


def read_exr(path):
    """Reader for the engine's uncompressed half float scanline EXR (channels A, B, G, R): returns a float32 array (height, width, 3) RGB."""
    data = Path(path).read_bytes()
    pos = 8
    window = None
    while data[pos] != 0:
        end = data.index(b"\0", pos)
        name = data[pos:end].decode()
        pos = data.index(b"\0", end + 1) + 1
        size = struct.unpack_from("<i", data, pos)[0]
        pos += 4
        if name == "dataWindow":
            window = struct.unpack_from("<4i", data, pos)
        pos += size
    pos += 1
    w, h = window[2] - window[0] + 1, window[3] - window[1] + 1
    block = 8 + 4 * w * 2
    first = struct.unpack_from("<Q", data, pos)[0]
    raw = np.frombuffer(data, dtype=np.uint8, count=h * block, offset=first).reshape(h, block)[:, 8:]
    ch = np.ascontiguousarray(raw).view("<f2").reshape(h, 4, w).astype(np.float32)   # A, B, G, R
    return np.stack([ch[:, 3], ch[:, 2], ch[:, 1]], -1)


def read_png16(path):
    """A 16-bit RGB PNG written by the engine (filter 0 only): returns (uint16 array (h, w, 3), chunk names; a cICP chunk is listed with its bytes)."""
    data = Path(path).read_bytes()
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    pos, idat, names, ihdr = 8, b"", [], None
    while pos < len(data):
        n = struct.unpack_from(">I", data, pos)[0]
        kind = data[pos + 4:pos + 8].decode()
        body = data[pos + 8:pos + 8 + n]
        names.append(kind)
        if kind == "IHDR":
            ihdr = struct.unpack(">IIBBBBB", body)
        elif kind == "IDAT":
            idat += body
        elif kind == "cICP":
            names[-1] = "cICP" + ",".join(str(b) for b in body)
        pos += 12 + n
    w, h, depth, ctype = ihdr[0], ihdr[1], ihdr[2], ihdr[3]
    assert depth == 16 and ctype == 2, "not a 16-bit RGB PNG"
    raw = np.frombuffer(zlib.decompress(idat), dtype=np.uint8).reshape(h, 1 + w * 6)
    assert not raw[:, 0].any(), "unexpected PNG filters"
    pairs = raw[:, 1:].reshape(h, w, 3, 2).astype(np.uint32)
    return (pairs[..., 0] * 256 + pairs[..., 1]).astype(np.uint16), names
