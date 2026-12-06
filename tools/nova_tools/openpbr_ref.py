"""CPU reference renderer of the B8 material spheres (PLAN 11.3: reference path tracer vs OpenPBR reference render, FLIP <= 0.05).

An independent implementation (numpy, written from the OpenPBR specification and the layering of docs/architecture/render.md, sharing no code with
lib/shaders/nova/pbr.slang) of what one sphere of bench/scenes/b8-materials looks like: a uniform sky of radiance 1, the sun, a convex sphere, so the
radiance leaving each pixel is the sun term (closed form) plus the directional albedo of the BSDF under the sky (numerical integration, tabulated
over the view angle). Smooth glass is traced analytically through the sphere. Produces the 8-bit image the engine's screenshot has (no tone mapping,
exposure `EXPOSURE`, sRGB).
"""
import math
from pathlib import Path

import numpy as np

EXPOSURE = 0.6
SUN_COLOR = 0xFFF4E0
SUN_INTENSITY = 3.0
SUN_POSITION = (2.0, 3.0, 4.0)
CAMERA = (0.0, 0.0, 3.6)
FOV = 30.0
RADIUS = 0.9

DEFAULTS = {
    "baseWeight": 1.0, "baseColor": 0xCCCCCC, "baseMetalness": 0.0, "specularWeight": 1.0, "specularColor": 0xFFFFFF, "specularRoughness": 0.3,
    "specularIor": 1.5, "specularRoughnessAnisotropy": 0.0, "anisotropyAngle": 0.0, "coatWeight": 0.0, "coatRoughness": 0.0, "coatIor": 1.6,
    "fuzzWeight": 0.0, "fuzzColor": 0xFFFFFF, "fuzzRoughness": 0.5, "thinFilmWeight": 0.0, "thinFilmThickness": 400.0, "thinFilmIor": 1.4,
    "subsurfaceWeight": 0.0, "subsurfaceColor": 0xCCCCCC, "subsurfaceRadius": 0.01, "transmissionWeight": 0.0, "transmissionColor": 0xFFFFFF, "transmissionDepth": 0.0,
}
COLOR_KEYS = ("baseColor", "specularColor", "fuzzColor", "transmissionColor", "subsurfaceColor")


def srgb_to_linear(c):
    c = np.asarray(c, np.float64)
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(c):
    c = np.clip(c, 0.0, 1.0)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * c ** (1 / 2.4) - 0.055)


def hex_linear(h):
    return srgb_to_linear(np.array([(h >> 16) & 255, (h >> 8) & 255, h & 255], np.float64) / 255.0)


def material(params):
    m = dict(DEFAULTS)
    m.update(params)
    for k in COLOR_KEYS:
        m[k] = hex_linear(int(m[k]))
    m["baseColor"] = m["baseColor"] * m["baseWeight"]
    return m


# ---- BSDF terms ---------------------------------------------------------------------------------------------------------------------
def d_ggx(noh, a):
    a2 = a * a
    d = noh * noh * (a2 - 1) + 1
    return a2 / (math.pi * d * d)


def v_smith(nov, nol, a):
    a2 = a * a
    gv = nol * np.sqrt(nov * nov * (1 - a2) + a2)
    gl = nov * np.sqrt(nol * nol * (1 - a2) + a2)
    return 0.5 / np.maximum(gv + gl, 1e-5)


def d_aniso(noh, toh, boh, ax, ay):
    d = toh * toh / (ax * ax) + boh * boh / (ay * ay) + noh * noh
    return 1.0 / (math.pi * ax * ay * d * d)


def v_aniso(nov, nol, tov, bov, tol, bol, ax, ay):
    lv = nol * np.sqrt((ax * tov) ** 2 + (ay * bov) ** 2 + nov * nov)
    ll = nov * np.sqrt((ax * tol) ** 2 + (ay * bol) ** 2 + nol * nol)
    return 0.5 / np.maximum(lv + ll, 1e-5)


def d_charlie(noh, alpha):
    inv = 1.0 / alpha
    sin2 = np.maximum(1 - noh * noh, 0.0078125)
    return (2 + inv) * sin2 ** (inv * 0.5) / (2 * math.pi)


def v_neubelt(nov, nol):
    return 1.0 / (4 * (nol + nov - nol * nov))


def schlick(f0, f90, c):
    return f0 + (f90 - f0) * (1 - np.clip(c, 0, 1)) ** 5


def thin_film(cos_t, n2, d, f0):
    """Reflectance of a film (index n2, thickness d nm) on a substrate whose normal incidence reflectance is f0 (per channel): complex Airy sum."""
    lam = np.array([650.0, 532.0, 450.0])
    sin2_1 = 1 - cos_t * cos_t
    sin2_2 = sin2_1 / (n2 * n2)
    c1 = np.sqrt(np.maximum(1 - sin2_1, 0))
    c2 = np.sqrt(np.maximum(1 - sin2_2, 1e-4))
    out = []
    for ch in range(3):
        sq = math.sqrt(min(max(float(f0[ch]), 0.0), 0.97))
        n3 = (1 + sq) / max(1 - sq, 0.03)
        c3 = np.sqrt(np.maximum(1 - (n2 / n3) ** 2 * sin2_2, 1e-4))
        delta = 4 * math.pi * n2 * d * c2 / lam[ch]
        e = np.exp(1j * delta)
        r = 0.0
        for rs12, rs23 in (((c1 - n2 * c2) / (c1 + n2 * c2), (n2 * c2 - n3 * c3) / (n2 * c2 + n3 * c3)),
                           ((n2 * c1 - c2) / (n2 * c1 + c2), (n3 * c2 - n2 * c3) / (n3 * c2 + n2 * c3))):
            amp = (rs12 + rs23 * e) / (1 + rs12 * rs23 * e)
            r = r + 0.5 * np.abs(amp) ** 2
        out.append(np.clip(r, 0, 1))
    return np.stack(out, axis=-1)


_dfg_cache = {}


def dfg(nov, rough, n=1 << 16):
    """(A, B) of the split sum with GGX visible-normal-free importance sampling (distribution sampling), height correlated Smith."""
    key = (round(float(nov), 5), round(float(rough), 5))
    if key in _dfg_cache:
        return _dfg_cache[key]
    a = max(rough, 0.02) ** 2
    i = np.arange(n)
    xi1 = (i + 0.5) / n
    xi2 = (i * 0.6180339887498949) % 1.0
    phi = 2 * math.pi * xi1
    cos_t = np.sqrt((1 - xi2) / (1 + (a * a - 1) * xi2))
    sin_t = np.sqrt(1 - cos_t * cos_t)
    h = np.stack([sin_t * np.cos(phi), sin_t * np.sin(phi), cos_t], -1)
    v = np.array([math.sqrt(1 - nov * nov), 0.0, nov])
    voh = h @ v
    l = 2 * voh[:, None] * h - v
    nol = l[:, 2]
    ok = nol > 0
    vis = v_smith(nov, np.where(ok, nol, 1.0), a)
    w = np.where(ok, vis * 4 * np.clip(voh, 0, 1) * nol / np.maximum(h[:, 2], 1e-6), 0.0)
    fc = (1 - np.clip(voh, 0, 1)) ** 5
    res = (float(np.mean((1 - fc) * w)), float(np.mean(fc * w)))
    _dfg_cache[key] = res
    return res


def sheen_albedo(nov, alpha, n=1 << 16):
    i = np.arange(n)
    u1 = (i + 0.5) / n
    u2 = (i * 0.6180339887498949) % 1.0
    r = np.sqrt(u1)
    phi = 2 * math.pi * u2
    l = np.stack([r * np.cos(phi), r * np.sin(phi), np.sqrt(np.maximum(1 - u1, 0))], -1)
    v = np.array([math.sqrt(1 - nov * nov), 0.0, nov])
    h = l + v
    h /= np.linalg.norm(h, axis=-1, keepdims=True)
    return float(min(np.mean(d_charlie(h[:, 2], alpha) * v_neubelt(nov, l[:, 2]) * math.pi), 1.0))


class Bsdf:
    """The BSDF of a material seen at the cosine `nov` (and in the tangent plane at `view_t`, `view_b` for anisotropic materials)."""

    def __init__(self, m, nov):
        self.m = m
        self.nov = nov
        rough = max(m["specularRoughness"], 0.045)
        self.alpha = rough * rough
        self.ax = self.ay = self.alpha
        a = min(max(m["specularRoughnessAnisotropy"], 0.0), 0.99)
        self.aniso = a > 0
        if self.aniso:
            self.ax = self.alpha * math.sqrt(2 / (1 + (1 - a) ** 2))
            self.ay = (1 - a) * self.ax
        self.coat = min(max(m["coatWeight"], 0.0), 1.0)
        self.coat_alpha = max(m["coatRoughness"], 0.045) ** 2
        self.coat_f0 = ((m["coatIor"] - 1) / (m["coatIor"] + 1)) ** 2
        cview = 1.0
        if self.coat > 0:
            ab = dfg(nov, max(m["coatRoughness"], 0.045))
            cview = 1 - self.coat * (self.coat_f0 * ab[0] + ab[1])
        self.sheen = m["fuzzColor"] * min(max(m["fuzzWeight"], 0.0), 1.0)
        self.sheen_alpha = min(max(m["fuzzRoughness"], 0.1), 1.0)
        sview = 1.0
        if m["fuzzWeight"] > 0:
            sview = 1 - float(self.sheen.max()) * sheen_albedo(nov, self.sheen_alpha)
        layer = cview * sview
        ior = m["specularIor"]
        if self.coat > 0:
            ior = ior + (max(ior / m["coatIor"], 1.0) - ior) * self.coat
        sw = m["specularWeight"]
        spec_color = m["specularColor"]
        metal = m["baseMetalness"]
        diel = ((ior - 1) / (ior + 1)) ** 2 * sw * spec_color
        base = m["baseColor"]
        self.f0base = np.minimum(diel + (base - diel) * metal, 1.0)
        self.f90 = min(max(sw, 0.0), 1.0) * spec_color * (1 - metal) + spec_color * metal
        self.film = min(max(m["thinFilmWeight"], 0.0), 1.0)
        f0 = self.f0base
        if self.film > 0:
            f0 = self.f0base + (thin_film(nov, max(m["thinFilmIor"], 1.01), m["thinFilmThickness"], self.f0base) - self.f0base) * self.film
        ab = dfg(nov, rough)
        ess = ab[0] + ab[1]
        fss = f0 * ab[0] + self.f90 * ab[1]
        ems = 1 - ess
        favg = f0 + (self.f90 - f0) / 21
        fms = fss * favg / (1 - ems * favg)
        self.energy = (1 + f0 * (1 / max(ess, 1e-3) - 1)) * layer
        # subsurface: the diffuse albedo is the color of a thick medium (OpenPBR subsurface_color) in proportion to the weight
        sw = min(max(m["subsurfaceWeight"], 0.0), 1.0)
        diffuse_color = base * (1 - sw) + m["subsurfaceColor"] * sw
        self.diffuse = diffuse_color * (1 - metal) * (1 - fss - fms * ems) * layer * (1 - min(max(m["transmissionWeight"], 0), 1))

    def f_cos(self, n_dot_l, n_dot_h, v_dot_h, tov, bov, tol, bol, toh, boh):
        """(diffuse, specular) times the cosine for arrays of light directions (vectors given by their components)."""
        nov = self.nov
        m = self.m
        nol = n_dot_l
        light_scale = 1.0
        if self.coat > 0:
            light_scale = 1 - self.coat * (self.coat_f0 + (1 - self.coat_f0) * (1 - nol) ** 5)
        fr = schlick(self.f0base, self.f90, v_dot_h[..., None])
        if self.film > 0:
            tf = thin_film(v_dot_h, max(m["thinFilmIor"], 1.01), m["thinFilmThickness"], self.f0base) * self.f90
            fr = fr + (tf - fr) * self.film
        if self.aniso:
            d = d_aniso(n_dot_h, toh, boh, self.ax, self.ay)
            vis = v_aniso(nov, nol, tov, bov, tol, bol, self.ax, self.ay)
        else:
            d = d_ggx(n_dot_h, self.alpha)
            vis = v_smith(nov, nol, self.alpha)
        spec = (d * vis * nol * light_scale)[..., None] * fr * self.energy
        if self.coat > 0:
            dc = d_ggx(n_dot_h, self.coat_alpha)
            vc = v_smith(nov, nol, self.coat_alpha)
            fc = self.coat_f0 + (1 - self.coat_f0) * (1 - v_dot_h) ** 5
            spec = spec + (self.coat * dc * vc * fc * nol)[..., None]
        if m["fuzzWeight"] > 0:
            spec = spec + (d_charlie(n_dot_h, self.sheen_alpha) * v_neubelt(nov, nol) * nol)[..., None] * self.sheen
        diff = (nol * light_scale)[..., None] * self.diffuse / math.pi
        return diff, spec


def _lobe_dirs(n=1 << 16):
    i = np.arange(n)
    u1 = (i + 0.5) / n
    u2 = (i * 0.6180339887498949) % 1.0
    r = np.sqrt(u1)
    phi = 2 * math.pi * u2
    return np.stack([r * np.cos(phi), r * np.sin(phi), np.sqrt(np.maximum(1 - u1, 0))], -1)


def sky_albedo_table(m, n_nov=40, n_phi=1, samples=1 << 16):
    """Directional albedo of the material under a sky of radiance 1 on a grid of cos(view angle) (and the view azimuth in the tangent frame)."""
    dirs = _lobe_dirs(samples)
    novs = np.linspace(0.02, 1.0, n_nov)
    phis = np.linspace(0, math.pi / 2, n_phi) if n_phi > 1 else [0.0]
    table = np.zeros((n_nov, len(phis), 3))
    for i, nov in enumerate(novs):
        b = Bsdf(m, nov)
        for j, ph in enumerate(phis):
            # view in the tangent frame (x = tangent, y = bitangent, z = normal)
            st = math.sqrt(1 - nov * nov)
            v = np.array([st * math.cos(ph), st * math.sin(ph), nov])
            h = dirs + v
            h = h / np.linalg.norm(h, axis=-1, keepdims=True)
            vh = h @ v
            d, s = b.f_cos(dirs[:, 2], h[:, 2], vh, v[0], v[1], dirs[:, 0], dirs[:, 1], h[:, 0], h[:, 1])
            # sample weight: f cos / pdf with pdf = cos / pi
            table[i, j] = ((d + s) * math.pi / np.maximum(dirs[:, 2], 1e-6)[:, None]).mean(0)
    return novs, np.array(phis), table


def _interp_table(table, novs, phis, nov, phi):
    x = np.clip((nov - novs[0]) / (novs[-1] - novs[0]) * (len(novs) - 1), 0, len(novs) - 1 - 1e-6)
    i0 = np.floor(x).astype(int)
    fx = (x - i0)[..., None]
    if len(phis) == 1:
        return table[i0, 0] * (1 - fx) + table[i0 + 1, 0] * fx
    y = np.clip(phi / (math.pi / 2) * (len(phis) - 1), 0, len(phis) - 1 - 1e-6)
    j0 = np.floor(y).astype(int)
    fy = (y - j0)[..., None]
    a = table[i0, j0] * (1 - fy) + table[i0, j0 + 1] * fy
    b = table[i0 + 1, j0] * (1 - fy) + table[i0 + 1, j0 + 1] * fy
    return a * (1 - fx) + b * fx


def _camera_rays(width, height):
    tan = math.tan(math.radians(FOV) / 2)
    xs = ((np.arange(width) + 0.5) / width * 2 - 1) * tan * (width / height)
    ys = (1 - (np.arange(height) + 0.5) / height * 2) * tan
    d = np.stack(np.broadcast_arrays(xs[None, :], ys[:, None], -np.ones((height, width))), -1)
    return d / np.linalg.norm(d, axis=-1, keepdims=True)


def _sphere_hit(origin, dirs):
    o = np.asarray(origin)
    b = dirs @ o
    c = o @ o - RADIUS * RADIUS
    disc = b * b - c
    t = -b - np.sqrt(np.maximum(disc, 0))
    return disc > 0, t


def _glass(m, dirs_hit, normals, view_dirs):
    """Smooth glass sphere under a uniform sky: Fresnel-weighted reflect/refract tree through the sphere with Beer-Lambert absorption."""
    ior = m["specularIor"]
    depth = m["transmissionDepth"]
    sigma = -np.log(np.clip(m["transmissionColor"], 1e-3, 1.0)) / depth if depth > 0 else np.zeros(3)

    def fres(cos_i, eta):
        sin2 = eta * eta * (1 - cos_i * cos_i)
        cos_t = np.sqrt(np.maximum(1 - sin2, 0))
        rs = (eta * cos_i - cos_t) / (eta * cos_i + cos_t)
        rp = (cos_i - eta * cos_t) / (cos_i + eta * cos_t)
        return np.where(sin2 >= 1, 1.0, 0.5 * (rs * rs + rp * rp))

    pos = normals * RADIUS
    d = view_dirs.copy()
    n = normals.copy()
    result = np.zeros(pos.shape)
    weight = np.ones(pos.shape)
    # first interface: reflection goes to the sky, transmission enters
    cos_i = -np.sum(d * n, -1)
    f = fres(cos_i, 1 / ior)
    result += (weight * f[..., None])
    weight = weight * (1 - f)[..., None]
    eta = 1 / ior
    cos_t = np.sqrt(np.maximum(1 - eta * eta * (1 - cos_i * cos_i), 0))
    d = eta * d + (eta * cos_i - cos_t)[..., None] * n
    for _ in range(14):
        # travel inside to the far side of the sphere
        b = np.sum(pos * d, -1)
        c = np.sum(pos * pos, -1) - RADIUS * RADIUS
        t = -b + np.sqrt(np.maximum(b * b - c, 0))
        weight = weight * np.exp(-sigma * t[..., None])
        pos = pos + d * t[..., None]
        n_out = pos / RADIUS
        cos_i = np.sum(d * n_out, -1)   # leaving: angle to the outward normal
        f = fres(cos_i, ior)
        # transmitted out: sky radiance 1 (the radiance scale n^2 of entering and leaving cancels)
        result += weight * (1 - f)[..., None]
        weight = weight * f[..., None]
        d = d - 2 * np.sum(d * n_out, -1)[..., None] * n_out
    return result


def render(params, sun, width=192, height=192):
    """The 8-bit image (height, width, 3) of the material `params` (a B8 table entry) as the CPU reference sees it."""
    m = material(params)
    dirs = _camera_rays(width, height)
    hit, t = _sphere_hit(CAMERA, dirs)
    pos = np.asarray(CAMERA) + dirs * t[..., None]
    n = pos / RADIUS
    v = -dirs
    nov = np.clip(np.sum(n * v, -1), 0.02, 1.0)
    out = np.ones((height, width, 3))   # white background: the sky
    if m["transmissionWeight"] > 0:
        out_hit = _glass(m, None, n, dirs)
    else:
        aniso = m["specularRoughnessAnisotropy"] > 0
        novs, phis, table = sky_albedo_table(m, 40, 17 if aniso else 1)
        phi = np.zeros(nov.shape)
        t_vec = b_vec = None
        if aniso:
            # sphere tangent: azimuthal direction about the y axis (the u direction of SphereGeometry)
            t_vec = np.cross(np.array([0.0, 1.0, 0.0]), n)
            tn = np.linalg.norm(t_vec, axis=-1, keepdims=True)
            t_vec = t_vec / np.maximum(tn, 1e-6)
            b_vec = np.cross(n, t_vec)
            phi = np.arctan2(np.abs(np.sum(v * b_vec, -1)), np.abs(np.sum(v * t_vec, -1)))
        out_hit = _interp_table(table, novs, phis, nov, phi)
        if sun:
            l = np.asarray(SUN_POSITION) / np.linalg.norm(SUN_POSITION)
            nol = np.sum(n * l, -1)
            lit = nol > 0
            h = l + v
            h = h / np.linalg.norm(h, axis=-1, keepdims=True)
            noh = np.clip(np.sum(n * h, -1), 0, 1)
            voh = np.clip(np.sum(v * h, -1), 0, 1)
            e = hex_linear(SUN_COLOR) * SUN_INTENSITY
            res = np.zeros(pos.shape)
            # the BSDF depends on nov per pixel: evaluate on a table of nov again (the sun term is smooth in nov)
            flat_nov = nov[hit & lit]
            tov = bov = tol = bol = toh = boh = np.zeros(flat_nov.shape)
            if aniso:
                tv, bv = t_vec[hit & lit], b_vec[hit & lit]
                tov, bov = np.sum(v[hit & lit] * tv, -1), np.sum(v[hit & lit] * bv, -1)
                tol, bol = tv @ l, bv @ l
                toh, boh = np.sum(h[hit & lit] * tv, -1), np.sum(h[hit & lit] * bv, -1)
            uniq = np.unique(np.round(flat_nov, 3))
            acc = np.zeros((flat_nov.size, 3))
            for u in uniq:
                sel = np.round(flat_nov, 3) == u
                b = Bsdf(m, float(u))
                d, s = b.f_cos(nol[hit & lit][sel], noh[hit & lit][sel], voh[hit & lit][sel], tov[sel], bov[sel], tol[sel], bol[sel], toh[sel], boh[sel])
                acc[sel] = (d + s) * e
            res[hit & lit] = acc
            out_hit = out_hit + res
    out[hit] = out_hit[hit]
    return np.round(linear_to_srgb(out * EXPOSURE) * 255).astype(np.uint8)
