"""numpy reference of the ACES 2.0 style output transform in lib/shaders/nova/tonemap.slang (mode 4, `ACES2ToneMapping`).

The Slang `aces2()` is a line-by-line port of `aces2()` below; the constants of the shader (matrices, N_bb, A_w, the 72 entry reach table)
come from `python tools/aces2_reference.py --tables`. Check a change to either side with `python tools/aces2_reference.py` (prints a ramp,
the neutral axis, saturated colours) and by rendering swatches through the engine and comparing the pixels (the port matched to 0.2/255).

Source: structure and constants of the Academy's ACES 2.0 output transform (Hellwig & Fairchild 2022 JMh model with L_A = 100, Y_b = 20,
dim surround; Daniele tone scale g = 1.15, c_d = 10.013, w_g = 0.14, t_1 = 0.04, r_hit 128..896; chroma compression constants 2.4 / 1.3 / 0.005
and the hue dependent norm; toe function; hyperbolic gamut compression with threshold 0.75), reconstructed from the published description
without access to the reference CTL. Deviations: Rec.709 in and out (no AP0/AP1 step, D65 adopted white), the reach gamut is AP1 primaries
re-whitepointed to D65 sampled at J = 100 into a 72 entry table, and the display gamut boundary is found by bisection instead of cusp tables.
SDR 100 nit only.
"""
import sys

import numpy as np

M709_XYZ = np.array([[0.4123908, 0.3575843, 0.1804808], [0.2126390, 0.7151687, 0.0721923], [0.0193308, 0.1191948, 0.9505322]])
M16 = np.array([[0.401288, 0.650173, -0.051461], [-0.250268, 1.204414, 0.045854], [-0.002079, 0.048952, 0.953127]])
XYZ_W = np.array([0.95047, 1.0, 1.08883])
RGB_W = M16 @ XYZ_W
MC = np.diag(1.0 / RGB_W) @ M16 @ M709_XYZ      # Rec.709 linear -> adapted cone responses (the white maps to 1, 1, 1)
MCI = np.linalg.inv(MC)
LA, YB, YW = 100.0, 20.0, 100.0
K = 1.0 / (5 * LA + 1)
FL = 0.2 * K ** 4 * (5 * LA) + 0.1 * (1 - K ** 4) ** 2 * (5 * LA) ** (1 / 3)
N = YB / YW
Z = 1.48 + np.sqrt(N)
NBB = 0.725 * (1 / N) ** 0.2
GAMMA = 0.59 * Z
NC43 = 43.0 * 0.9


def nl(x):
    f = (FL * np.abs(x)) ** 0.42
    return np.sign(x) * 400.0 * f / (27.13 + f)


def nli(r):
    a = np.minimum(np.abs(r), 399.0)
    return np.sign(r) * (27.13 * a / (400.0 - a)) ** (1 / 0.42) / FL


AW = NBB * 3.05 * nl(1.0)
NL1 = AW / (NBB * 3.05)
ABMI = np.linalg.inv(np.array([[2, 1, 0.05], [1, -12 / 11, 1 / 11], [1 / 9, 1 / 9, -2 / 9]]))


def rgb_to_jmh(rgb):
    ra = nl(MC @ rgb)
    A = NBB * (2 * ra[0] + ra[1] + 0.05 * ra[2])
    a = ra[0] - 12 / 11 * ra[1] + ra[2] / 11
    b = (ra[0] + ra[1] - 2 * ra[2]) / 9
    return 100.0 * (max(A, 0) / AW) ** GAMMA, NC43 * np.hypot(a, b), np.arctan2(b, a)


def jmh_to_rgb(J, M, h):
    A = AW * (max(J, 0) / 100.0) ** (1 / GAMMA)
    t = M / NC43
    return MCI @ nli(ABMI @ np.array([A / NBB, t * np.cos(h), t * np.sin(h)]))


def tone_scale(y):
    # peak 100 nit; derived parameters of the published tone scale
    g, t1, c, cd, wg = 1.15, 0.04, 0.18, 10.013, 0.14
    m0 = 1.0
    m1 = 0.5 * (m0 + np.sqrt(m0 * (m0 + 4 * t1)))
    rhit = 128.0
    ct = cd / 100.0
    gip = 0.5 * (ct + np.sqrt(ct * (ct + 4 * t1)))
    u = ((rhit / m1) / ((rhit / m1) + 1)) ** g
    m = m1 / u
    gipp2 = -(m1 * (gip / m) ** (1 / g)) / ((gip / m) ** (1 / g) - 1)
    w2 = c / gipp2
    s2 = w2 * m1
    u2 = ((rhit / m1) / ((rhit / m1) + w2)) ** g
    m2 = m1 / u2
    y = max(y, 0.0)
    f = m2 * (y / (y + s2)) ** g
    return f * f / (f + t1)


def y_of_j(J):
    return nli(NL1 * (max(J, 0) / 100.0) ** (1 / GAMMA))


def j_of_y(y):
    return 100.0 * (nl(y) / NL1) ** GAMMA


def mnorm(h):
    return (11.34072 * np.cos(h) + 16.46899 * np.cos(2 * h) + 7.88380 * np.cos(3 * h) + 14.66441 * np.sin(h)
            - 6.37224 * np.sin(2 * h) + 9.19364 * np.sin(3 * h) + 77.12896)


def toe(x, limit, k1_in, k2_in):
    if x > limit:
        return x
    k2 = max(k2_in, 0.001)
    k1 = np.sqrt(k1_in * k1_in + k2 * k2)
    k3 = (limit + k1) / (limit + k2)
    u = k3 * x - k1
    return 0.5 * (u + np.sqrt(max(u * u + 4 * k2 * k3 * x, 0.0)))


HUES = 72


def build_reach():
    """Max colourfulness M per 5 degrees of hue at J = 100 inside the AP1 gamut (D65 white, up to 1700 nit)."""
    prim = np.array([[0.713, 0.293], [0.165, 0.830], [0.128, 0.044]])
    P = np.stack([np.array([x / y, 1.0, (1 - x - y) / y]) for x, y in prim], axis=1)
    m_ap1 = P * np.linalg.solve(P, XYZ_W)
    g = np.linspace(0, 17, 500)
    a1, a2 = (v.ravel() for v in np.meshgrid(g, g, indexing="ij"))
    faces = []
    for fixed in (0.0, 17.0):
        faces += [np.stack([np.full_like(a1, fixed), a1, a2]), np.stack([a1, np.full_like(a1, fixed), a2]), np.stack([a1, a2, np.full_like(a1, fixed)])]
    rgb = np.concatenate(faces, axis=1)
    c = (np.diag(1 / RGB_W) @ M16) @ (m_ap1 @ rgb)
    ra = nl(c)
    A = NBB * (2 * ra[0] + ra[1] + 0.05 * ra[2])
    a = ra[0] - 12 / 11 * ra[1] + ra[2] / 11
    b = (ra[0] + ra[1] - 2 * ra[2]) / 9
    J = 100 * (np.maximum(A, 0) / AW) ** GAMMA
    M = NC43 * np.hypot(a, b)
    h = np.arctan2(b, a) % (2 * np.pi)
    sel = np.abs(J - 100.0) < 1.5
    best = np.zeros(HUES)
    np.maximum.at(best, (h[sel] / (2 * np.pi) * HUES).astype(int) % HUES, M[sel])
    return best


REACH = build_reach()


def reach_m(h):
    x = (h % (2 * np.pi)) / (2 * np.pi) * HUES
    i = int(np.floor(x)) % HUES
    return REACH[i] + (REACH[(i + 1) % HUES] - REACH[i]) * (x - np.floor(x))


def in_gamut(rgb):
    return rgb.min() >= -1e-4 and rgb.max() <= 1.0001


def aces2(rgb):
    rgb = np.clip(np.asarray(rgb, float), 0, 1e4)
    J, M, h = rgb_to_jmh(rgb)
    if J < 1e-5:
        return np.zeros(3)
    y_out = min(tone_scale(y_of_j(J)), 1.0)
    jts = min(j_of_y(y_out), 100.0)
    nj = jts / 100.0
    snj = max(0.0, 1 - nj)
    norm = mnorm(h)
    limit = nj ** GAMMA * reach_m(h) / norm
    mc = M * (jts / J) ** GAMMA / norm
    mc = limit - toe(limit - mc, limit - 0.001, snj * 1.3, np.sqrt(nj * nj + 0.005))
    mc = toe(mc, limit, nj * 2.4, snj) * norm
    lo, hi = 0.0, 110.0
    for _ in range(12):
        mid = 0.5 * (lo + hi)
        if in_gamut(jmh_to_rgb(jts, mid, h)):
            lo = mid
        else:
            hi = mid
    mf = 0.0
    if lo > 1e-4:
        thr = 0.75
        d, lim = mc / lo, max(limit * norm / lo, 1.0001)
        if d >= thr:
            s = (lim - thr) * (1 - thr) / (lim - 1)
            nd = (d - thr) / s
            d = thr + s * nd / (1 + nd)
        mf = min(d, 1.0) * lo
    return np.clip(jmh_to_rgb(jts, mf, h), 0, 1)


def print_tables():
    def mat(m):
        return "float3x3(" + ", ".join("%.8f" % v for v in m.ravel()) + ")"
    print("kAcesCone =", mat(MC))
    print("kAcesConeInv =", mat(MCI))
    print("kAcesOpponentInv =", mat(ABMI))
    print("FL %.8f  NBB %.8f  AW %.8f  GAMMA %.8f  NC43 %.4f  NL1 %.6f" % (FL, NBB, AW, GAMMA, NC43, NL1))
    print("kAcesReach =", ", ".join("%.2f" % v for v in REACH))


if __name__ == "__main__":
    if "--tables" in sys.argv:
        print_tables()
        sys.exit(0)
    print("neutral ramp (scene -> display fraction of peak; 0.18 -> 0.10):")
    for y in [0.0, 0.01, 0.18, 0.5, 1, 2, 4, 16, 128]:
        print("  %7.2f -> %s" % (y, np.round(aces2([y, y, y]), 4)))
    print("saturated colours at 1.0 and 4.0:")
    for name, c in [("red", [1, 0, 0]), ("green", [0, 1, 0]), ("blue", [0, 0, 1]), ("skin", [0.45, 0.3, 0.22])]:
        print("  %-5s %s %s" % (name, np.round(aces2(c), 3), np.round(aces2(np.array(c) * 4.0), 3)))
    bad = 0
    for c in ([1, 1, 1], [1, 0.1, 0.1], [0.1, 1, 0.1], [0.1, 0.1, 1], [1, 1, 0.1], [1, 0.3, 0]):
        prev = -1.0
        for s in np.geomspace(1e-3, 200, 200):
            o = aces2(np.array(c) * s)
            lum = o @ [0.2126, 0.7152, 0.0722]
            bad += lum < prev - 1e-4
            prev = lum
    print("ramps not monotonic:", bad)
