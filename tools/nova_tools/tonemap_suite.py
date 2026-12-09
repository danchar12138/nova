"""Q10 imaging pipeline suite (docs/roadmap-quality.md Q10, ADR 0034): compares the engine's tone mapping operators and checks the HDR10 output path.

    python tools/nova_tools/tonemap_suite.py --synthetic           # numpy operators: hue shift, highlight detail, mid grey and skin on synthetic stimuli (no GPU)
    python tools/nova_tools/tonemap_suite.py --card               # renders bench/scenes/q-tonemap with every operator and checks the numpy operators against the shaders
    python tools/nova_tools/tonemap_suite.py --scenes             # scene-linear captures (EXR) of the Q scenes and examples, metrics per operator, comparison sheet in bench/tonemap/
    python tools/nova_tools/tonemap_suite.py --hdr                # HDR10 path: hdr=pq screenshots (16-bit PNG, cICP) against the PQ / BT.2020 formulas
    python tools/nova_tools/tonemap_suite.py --all                # everything; the last line is a JSON summary

The operators are numpy ports of lib/shaders/nova/tonemap.slang (ACES Hill fit, ACES 2.0 output transform, AgX, Khronos PBR Neutral); `--card` is the proof that
they are the shader's. The comparison does not use FLIP against the path traced reference: the reference goes through the same tone mapping, so it says nothing about the
operator. The metrics are about colour and detail: (a) hue shift of saturated highlights in OKLab, (b) detail kept in highlights (monotonic, distinct 8-bit codes,
gradient, clip point), (c) mid grey and skin: CIEDE2000 against the colorimetric rendition (the patch's own sRGB), raw and with the exposure that puts mid grey where the colorimetric
rendition has it.
"""
import argparse
import json
import math
import struct
import sys
import zlib
from pathlib import Path

import numpy as np

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "tools"))
from nova_tools.engine_run import run_engine  # noqa: E402
from nova_tools.pngio import read_png, write_png  # noqa: E402

CARD = REPO / "bench" / "scenes" / "q-tonemap"
OUT = REPO / "bench" / "tonemap"
OPS = ["aces", "aces2", "agx", "neutral"]
LABEL = {"aces": "ACES (Hill fit)", "aces2": "ACES 2.0", "agx": "AgX", "neutral": "PBR Neutral"}

# ---- colour science ----------------------------------------------------------------------------------------------------------------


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


def patches():
    return {n: srgb_decode(np.array([r, g, b]) / 255.0) for n, r, g, b in [*COLORCHECKER, *EXTRA_SKIN]}


def hue_sweep(count=36):
    out = []
    for i in range(count):
        h = i / count * 6
        x = 1 - abs(h % 2 - 1)
        out.append([(1, x, 0), (x, 1, 0), (0, 1, x), (0, x, 1), (x, 0, 1), (1, 0, x)][int(h) % 6])
    return np.array(out, float)


def card_swatches():
    """The 96 swatches of the card (12 x 8): ColorChecker, extra skin tones, a grey ramp, saturated hues at several brightnesses."""
    sw = [list(v) for v in patches().values()]
    sw += [[0.18 * 2.0 ** k] * 3 for k in range(-4, 8)]                                # 12 greys from -4 to +7 stops around mid grey
    for name in ("red", "orange", "yellow", "green", "cyan", "blue", "magenta"):         # 7 hues x 8 brightnesses (1x to 128x of a max channel of 1)
        sw += [[c * 2.0 ** k for c in HUES[name]] for k in range(0, 8)]
    sw = sw[:96]
    while len(sw) < 96:
        sw.append([0.0, 0.0, 0.0])
    return np.array(sw, float)


def synthetic():
    """Metrics on synthetic stimuli. Returns {op: {...}} (all numbers JSON friendly)."""
    result = {}
    sweep = hue_sweep()
    ramp = 2.0 ** np.linspace(0, 6, 241)
    pats = patches()
    names = list(pats)
    scene = np.array([pats[n] for n in names])
    skin_idx = [names.index(n) for n in SKIN]
    for op in [*OPS, "none"]:
        f = OPERATORS[op]
        r = {}
        # (a) hue shift of saturated highlights
        diffs, whiteout, total, named = [], 0, 0, {}
        for k in range(0, 7):
            c = sweep * 2.0 ** k
            h_in, _ = ok_hue_chroma(c)
            h_out, ch_out = ok_hue_chroma(f(c))
            keep = ch_out > 0.03
            total += len(c)
            whiteout += int((~keep).sum())
            diffs += list(np.abs(hue_diff(h_in, h_out))[keep])
        for name, rgb in HUES.items():
            row = {}
            for k in (1, 3, 5):
                c = np.array(rgb, float) * 2.0 ** k
                h_in, _ = ok_hue_chroma(c)
                h_out, ch_out = ok_hue_chroma(f(c))
                row[f"+{k}"] = round(float(hue_diff(h_in, h_out)), 1) if ch_out > 0.03 else None
            named[name] = row
        r["hue_shift_mean_deg"] = round(float(np.mean(diffs)), 2)
        r["hue_shift_p95_deg"] = round(float(np.percentile(diffs, 95)), 2)
        r["hue_shift_max_deg"] = round(float(np.max(diffs)), 1)
        r["whiteout_fraction"] = round(whiteout / total, 3)
        r["hue_shift_named_deg"] = named
        # (b) highlight detail
        for label, tint in (("neutral", (1, 1, 1)), ("orange", (1.0, 0.55, 0.15))):
            out = f(ramp[:, None] * np.array(tint)[None])
            code = np.round(srgb_encode(out) * 255)
            lum = np.round(srgb_encode(out @ np.array([0.2126, 0.7152, 0.0722])) * 255)
            stops = np.log2(ramp)
            in16 = (ramp >= 1) & (ramp <= 16)
            r[f"{label}_monotonic"] = bool(np.all(np.diff(code, axis=0) >= 0))
            r[f"{label}_codes_1_16x"] = int(len(np.unique(lum[in16])))
            i8 = int(np.argmin(np.abs(ramp - 8)))
            r[f"{label}_codes_per_stop_at_8x"] = round(float((lum[i8 + 20] - lum[i8 - 20]) / (stops[i8 + 20] - stops[i8 - 20])), 1)
            clipped = np.where(code.max(1) >= 255)[0]
            r[f"{label}_clip_stops"] = round(float(stops[clipped[0]]), 2) if len(clipped) else None
        # (c) mid grey, neutrality, skin
        grey = f(np.full((1, 3), 0.18))[0]
        r["mid_grey_display_linear"] = round(float(grey[1]), 4)
        r["mid_grey_Lstar"] = round(float(lab(grey)[0]), 1)
        gl = lab(f(np.repeat(0.01 * 2 ** np.linspace(0, 8, 60)[:, None], 3, 1)))
        r["grey_axis_max_chroma"] = round(float(np.hypot(gl[:, 1], gl[:, 2]).max()), 2)
        e_lab = lab(scene)
        de = delta_e00(e_lab, lab(f(scene)))
        r["colorchecker_dE00_mean"] = round(float(de[:24].mean()), 2)
        r["skin_dE00_mean"] = round(float(de[skin_idx].mean()), 2)
        lo, hi = 0.05, 20.0   # the exposure that puts mid grey where the colorimetric rendition has it (display linear 0.18)
        for _ in range(50):
            mid = math.sqrt(lo * hi)
            if f(np.full((1, 3), 0.18 * mid))[0, 1] < 0.18:
                lo = mid
            else:
                hi = mid
        s = math.sqrt(lo * hi)
        out_m = f(scene * s)
        de_m = delta_e00(e_lab, lab(out_m))
        r["grey_matched_exposure"] = round(s, 3)
        r["colorchecker_dE00_grey_matched"] = round(float(de_m[:24].mean()), 2)
        r["skin_dE00_grey_matched"] = round(float(de_m[skin_idx].mean()), 2)
        sh, _ = ok_hue_chroma(scene[skin_idx])
        oh, _ = ok_hue_chroma(out_m[skin_idx])
        r["skin_hue_shift_deg_grey_matched"] = round(float(np.mean(np.abs(hue_diff(sh, oh)))), 2)
        result[op] = r
    return result


# ---- engine runs ---------------------------------------------------------------------------------------------------------------------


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


def engine(project, extra, frames=40, res="960x540", mode="raster"):
    """One headless run with a screenshot at the last frame; returns (png path, exr path or None, pq png path or None)."""
    args = ["headless=1", "hot=0", "ctl=0", "seed=1", f"res={res}", f"mode={mode}", f"frames={frames}", f"autoshot={frames}", *extra]
    rc, result, err = run_engine(project, args, REPO, timeout=900)
    shots = (result or {}).get("shots", [])
    if rc != 0 or not shots:
        raise RuntimeError(f"{project} {extra}: exit {rc}: {err[-300:]}")
    png = next(Path(s) for s in shots if s.endswith(".png") and not s.endswith(".pq.png"))
    exr = next((Path(s) for s in shots if s.endswith(".exr")), None)
    pq = next((Path(s) for s in shots if s.endswith(".pq.png")), None)
    return png, exr, pq


def card_centers(img_h, img_w, count, columns=12):
    """Pixel centres of the card's swatches for an image of the given size (the camera of bench/scenes/q-tonemap)."""
    rows = math.ceil(count / columns)
    pitch = 1.1
    width, height = columns * pitch, rows * pitch
    aspect = img_w / img_h
    dist = max(width / aspect, height) * 0.5 / math.tan(math.radians(15)) * 1.12
    half_h = dist * math.tan(math.radians(15))
    pts = []
    for i in range(count):
        x = ((i % columns) - (columns - 1) / 2) * pitch
        y = ((rows - 1) / 2 - i // columns) * pitch
        pts.append((int(round(img_w / 2 + x / (half_h * aspect) * img_w / 2)), int(round(img_h / 2 - y / half_h * img_h / 2))))
    return pts


def sample(img, pts, r=3):
    return np.array([img[y - r:y + r + 1, x - r:x + r + 1].reshape(-1, img.shape[-1]).mean(0) for x, y in pts])


def write_swatches():
    sw = card_swatches()
    (CARD / "swatches.json").write_text(json.dumps([[round(float(v), 6) for v in row] for row in sw]) + "\n", encoding="utf-8", newline="\n")
    return sw


def card_check():
    """Renders the card with each operator, compares the swatch centres with the numpy operators (encoded 8-bit values)."""
    sw = write_swatches()
    res = {}
    for op in [*OPS, "none"]:
        png, exr, _ = engine(CARD, [f"tonemap={op}", "hdr=on", "paper-white=80"], frames=8, res="1280x720")
        img = read_png(png)
        pts = card_centers(img.shape[0], img.shape[1], len(sw))
        got = sample(img, pts) * 255
        want = srgb_encode(OPERATORS[op](sw)) * 255
        err = np.abs(got - want)
        res[op] = {"max_8bit": round(float(err.max()), 2), "mean_8bit": round(float(err.mean()), 3), "worst_swatch": int(err.max(1).argmax())}
        if op == "none":
            lin = sample(read_exr(exr), pts)
            res[op]["card_exr_vs_swatch_max_rel"] = round(float(np.max(np.abs(lin - sw) / np.maximum(sw, 0.02))), 4)
    return res


SCENES = [  # (label, project, extra args, frames)
    ("q-gi room", "bench/scenes/q-gi", ["view=room"], 60), ("q-gi corridor", "bench/scenes/q-gi", ["view=corridor"], 60),
    ("q-skin face", "bench/scenes/q-skin", ["view=face"], 60), ("q-skin profile", "bench/scenes/q-skin", ["view=profile"], 60),
    ("q-foliage dapple", "bench/scenes/q-foliage", ["view=dapple"], 60), ("q-foliage lamp", "bench/scenes/q-foliage", ["view=lamp"], 60),
    ("q-fog hall", "bench/scenes/q-fog", ["view=hall"], 60), ("q-fog shafts (sunset)", "bench/scenes/q-fog", ["view=shafts"], 60),
    ("q-mirror corridor", "bench/scenes/q-mirror", ["view=corridor"], 60), ("q-mirror chrome", "bench/scenes/q-mirror", ["view=chrome"], 60),
    ("q-lights plaza (night)", "bench/scenes/q-lights", ["view=plaza"], 60), ("b4-lights (neon city)", "bench/scenes/b4-lights", [], 60),
    ("26 sunrise", "examples/26-atmosphere", [], 60), ("26 noon", "examples/26-atmosphere", [], 370), ("26 sunset", "examples/26-atmosphere", [], 760), ("26 dusk", "examples/26-atmosphere", [], 960),
    ("15 highlight ramp", "examples/15-exposure-ramp", [], 40), ("14 material gallery", "examples/14-material-gallery", [], 40),
]


SHEET = ["q-skin face", "q-foliage lamp", "q-fog shafts (sunset)", "q-lights plaza (night)", "b4-lights (neon city)", "26 sunset", "26 dusk", "15 highlight ramp", "14 material gallery", "q-gi room"]


def scene_metrics(lin, op):
    f = OPERATORS[op]
    out = f(lin.reshape(-1, 3)).reshape(lin.shape)
    y_in = lin @ np.array([0.2126, 0.7152, 0.0722])
    h_in, c_in = ok_hue_chroma(lin)
    h_out, c_out = ok_hue_chroma(out)
    r = {}
    sel = (y_in > 1.0) & (c_in > 0.05) & (c_out > 0.03)
    r["sat_highlight_pixels"] = int(((y_in > 1.0) & (c_in > 0.05)).sum())
    if sel.sum() >= 100:
        d = np.abs(hue_diff(h_in[sel], h_out[sel]))
        r["hue_shift_mean_deg"] = round(float(d.mean()), 2)
        r["hue_shift_p95_deg"] = round(float(np.percentile(d, 95)), 2)
    else:
        r["hue_shift_mean_deg"] = r["hue_shift_p95_deg"] = None
    hl = y_in > 1.0
    r["highlight_fraction"] = round(float(hl.mean()), 4)
    enc = np.round(srgb_encode(out) * 255)
    if hl.sum() >= 100:
        r["highlight_clipped"] = round(float((enc[hl].max(-1) >= 254).mean()), 4)
        lum_out = srgb_encode(out @ np.array([0.2126, 0.7152, 0.0722]))[hl]
        a = np.argsort(np.argsort(y_in[hl]))
        b = np.argsort(np.argsort(lum_out))
        r["highlight_rank_corr"] = round(float(np.corrcoef(a, b)[0, 1]), 4)
        r["highlight_distinct_codes"] = int(len(np.unique(np.round(lum_out * 255))))
    else:
        r["highlight_clipped"] = r["highlight_rank_corr"] = r["highlight_distinct_codes"] = None
    r["mean_Lstar"] = round(float(lab(out.reshape(-1, 3)[::7])[:, 0].mean()), 1)
    return r, out


def scenes(only=None):
    OUT.mkdir(parents=True, exist_ok=True)
    table, rows = {}, []
    for label, project, extra, frames in SCENES:
        if only and only not in label:
            continue
        png, exr, _ = engine(REPO / project, ["hdr=on", "tonemap=none", "paper-white=80", *extra], frames=frames)
        lin = read_exr(exr)
        h2, w2 = lin.shape[0] // 2, lin.shape[1] // 2
        lin = lin[: h2 * 2, : w2 * 2].reshape(h2, 2, w2, 2, 3).mean((1, 3))   # 2x2 box
        entry, panels = {"peak_scene_luminance": round(float((lin @ np.array([0.2126, 0.7152, 0.0722])).max()), 1)}, []
        for op in OPS:
            m, out = scene_metrics(lin, op)
            entry[op] = m
            panels.append(out)
        table[label] = entry
        rows.append(panels)
        print(f"  {label}: " + ", ".join(f"{op} hue {entry[op]['hue_shift_mean_deg']} clip {entry[op]['highlight_clipped']}" for op in OPS), file=sys.stderr)
    keep = [i for i, label in enumerate(table) if label in SHEET]
    if keep:   # the comparison sheet: one row per scene of SHEET (the rest carry no highlights), four columns in OPS order, 192x108 cells (about 0.8 MB)
        cw, ch = 192, 108
        sheet = np.zeros((len(keep) * ch, len(OPS) * cw, 3), np.float32)
        for r, i in enumerate(keep):
            for j, p in enumerate(rows[i]):
                ys = np.arange(ch) * p.shape[0] // ch
                xs = np.arange(cw) * p.shape[1] // cw
                sheet[r * ch:(r + 1) * ch, j * cw:(j + 1) * cw] = srgb_encode(p[ys][:, xs])
        write_png(OUT / ("scenes.png" if not only else "scenes-part.png"), sheet)
    return table


def pq_encode(n):
    m1, m2, c1, c2, c3 = 0.1593017578125, 78.84375, 0.8359375, 18.8515625, 18.6875
    y = np.power(np.clip(n, 0, 10000) / 10000, m1)
    return np.power((c1 + c2 * y) / (1 + c3 * y), m2)


def pq_decode(code):
    m1, m2, c1, c2, c3 = 0.1593017578125, 78.84375, 0.8359375, 18.8515625, 18.6875
    e = np.power(np.clip(code, 0, 1), 1 / m2)
    return 10000 * np.power(np.maximum(e - c1, 0) / (c2 - c3 * e), 1 / m1)


def hdr_check():
    """HDR10 path: hdr=pq screenshots of the card against the PQ / BT.2020 formulas (paper white 203, peak 1000)."""
    sw = write_swatches()
    ok, notes = True, {}
    pw, peak = 203.0, 1000.0
    m2020 = np.array([[0.627404, 0.329283, 0.043313], [0.069097, 0.919540, 0.011362], [0.016391, 0.088013, 0.895595]])
    for op in ("none", "aces", "aces2"):
        _, exr, pqpng = engine(CARD, [f"tonemap={op}", "hdr=pq", f"paper-white={pw:g}", f"peak-nits={peak:g}"], frames=8, res="1280x720")
        codes, names = read_png16(pqpng)
        notes[op] = {"chunks": [n for n in names if n.startswith("cICP")], "exr_written": exr is not None}
        img = codes.astype(np.float64) / 65535.0
        pts = card_centers(img.shape[0], img.shape[1], len(sw))
        got = sample(img, pts)
        if op == "none":
            err = np.abs(got - pq_encode(np.maximum(sw @ m2020.T, 0) * pw)) * 1023
            notes[op]["max_error_10bit_codes"] = round(float(err.max()), 2)
            ok &= bool(err.max() <= 1.6)
        else:   # the grey ramp against the analytic HDR curve, as PQ codes of a neutral Rec.2020 colour
            idx = list(range(GREY_FIRST, GREY_FIRST + 12))
            nits = hdr_curve(op, sw[idx, 1], peak / pw) * pw
            err = np.abs(got[idx, 1] - pq_encode(nits)) * 1023
            notes[op]["grey_ramp_max_error_10bit_codes"] = round(float(err.max()), 2)
            notes[op]["brightest_grey_nits"] = round(float(pq_decode(got[idx, 1]).max()), 1)
            ok &= bool(err.max() <= 4.0)
        ok &= notes[op]["chunks"] == ["cICP9,16,0,1"] and not notes[op]["exr_written"]
    return {"ok": bool(ok), "details": notes}


def main():
    ap = argparse.ArgumentParser()
    for flag in ("synthetic", "card", "scenes", "hdr", "all"):
        ap.add_argument(f"--{flag}", action="store_true")
    ap.add_argument("--scene", default=None, help="only the scenes whose label contains this text (with --scenes)")
    a = ap.parse_args()
    summary = {}
    OUT.mkdir(parents=True, exist_ok=True)
    if a.synthetic or a.all:
        summary["synthetic"] = synthetic()
        (OUT / "synthetic.json").write_text(json.dumps(summary["synthetic"], indent=1, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    if a.card or a.all:
        summary["card"] = card_check()
    if a.scenes or a.all:
        summary["scenes"] = scenes(a.scene)
        if not a.scene:
            (OUT / "scenes.json").write_text(json.dumps(summary["scenes"], indent=1, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    if a.hdr or a.all:
        summary["hdr"] = hdr_check()
    print(json.dumps(summary, ensure_ascii=False))
    ok = True
    if "card" in summary:
        ok &= all(v["max_8bit"] <= 3.0 for v in summary["card"].values())
    if "hdr" in summary:
        ok &= summary["hdr"]["ok"]
    return 0 if ok else 3


if __name__ == "__main__":
    sys.exit(main())
