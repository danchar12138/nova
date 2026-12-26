"""Resolution-normalized SDR measurements. Regions use normalized half-open xyxy boxes."""
import io
from itertools import product

import numpy as np
from PIL import Image, ImageCms, ImageOps

LUMA = np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)
FRAME = [0.0, 0.0, 1.0, 1.0]
SCALES = (1, 4, 12)
LONG_SIDE = 512


def read_image(path, side=LONG_SIDE):
    with Image.open(path) as original:
        if getattr(original, "n_frames", 1) != 1 or original.mode in ("I", "F") or original.mode.startswith("I;16") or "cicp" in original.info or "cICP" in original.info:
            raise ValueError(f"expected one SDR image: {path}")
        im = ImageOps.exif_transpose(original)
        if "icc_profile" in im.info:
            im = ImageCms.profileToProfile(im, ImageCms.ImageCmsProfile(io.BytesIO(im.info["icc_profile"])),
                                           ImageCms.createProfile("sRGB"), outputMode="RGB")
        im = im.convert("RGB")
        size = tuple(round(n * side / max(im.size)) for n in im.size)
        if min(size) < side // 8 or min(im.size) < 64:
            raise ValueError(f"image too narrow or small to measure: {path}")
        return np.asarray(im.resize(size, Image.Resampling.BOX), dtype=np.float32) / 255


def box(x0, y0, x1, y1, shape):
    h, w = shape[:2]
    return [x0 / w, y0 / h, x1 / w, y1 / h]


def mask_box(mask):
    ys, xs = np.nonzero(mask)
    return box(int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1, mask.shape)


def grid(shape, cells=3):
    h, w = shape[:2]
    for y, x in product(range(cells), repeat=2):
        x0, x1, y0, y1 = x * w // cells, (x + 1) * w // cells, y * h // cells, (y + 1) * h // cells
        yield (slice(y0, y1), slice(x0, x1)), box(x0, y0, x1, y1, shape)


def detail(y):
    # Average before differencing at the coarser scales to avoid aliasing and counting grain three times.
    values = []
    h, w = y.shape
    for step in SCALES:
        hh, ww = h // step, w // step
        if min(hh, ww) < 2:
            values.append(None)
            continue
        t = y[:hh * step, :ww * step].reshape(hh, step, ww, step).mean(axis=(1, 3))
        e = (np.square(np.diff(t, axis=0)).mean() + np.square(np.diff(t, axis=1)).mean()) / 2
        values.append(float(e**0.5))
    return values


def spectrum(y):
    if y.std() < 1e-6:
        return {"slope": None, "fit_r2": None}
    h, w = y.shape
    a = np.abs(np.fft.fft2((y - y.mean()) * np.hanning(h)[:, None] * np.hanning(w)))
    radius = np.hypot(np.fft.fftfreq(h)[:, None], np.fft.fftfreq(w))
    edges = np.geomspace(4 / min(h, w), 0.4, 14)
    rings = [a[(radius >= lo) & (radius < hi)] for lo, hi in zip(edges[:-1], edges[1:])]
    x = np.log(np.sqrt(edges[:-1] * edges[1:]))
    z = np.log([max(1e-12, b.mean()) for b in rings])
    m, b = np.polyfit(x, z, 1)
    var = np.sum((z - z.mean())**2)
    return {"slope": float(m), "fit_r2": float(1 - np.sum((m * x + b - z)**2) / var) if var > 0 else None}


def repetition(y):
    # Zero-padded autocorrelation of a local high-pass signal; check the peak by matching overlapping pixels.
    t = y[1:-1, 1:-1] - 0.25 * (y[:-2, 1:-1] + y[2:, 1:-1] + y[1:-1, :-2] + y[1:-1, 2:])
    h, w = t.shape
    if min(h, w) < 16 or t.std() < 1e-5:
        return {"repeat_score": 0.0, "acf_peak": 0.0, "offset_px": None}
    t = t - t.mean()
    p = (2 * h, 2 * w)
    a = np.fft.irfft2(np.abs(np.fft.rfft2(t, s=p, axes=(0, 1)))**2, s=p, axes=(0, 1))
    dy, dx = np.mgrid[-h//2:h//2+1, -w//2:w//2+1]
    overlap = (h - np.abs(dy)) * (w - np.abs(dx))
    norm = a[dy, dx] / overlap / (a[0, 0] / (h * w))
    norm[(overlap < h * w * 0.55) | (np.hypot(dy, dx) < max(6, min(h, w) / 12))] = -np.inf
    # Per-shift correlation validates that a peak comes from a repeating patch rather than a few edges.
    best = {"repeat_score": 0.0, "acf_peak": 0.0, "offset_px": None}
    for k in np.argpartition(norm.ravel(), -12)[-12:]:
        r, c = np.unravel_index(k, norm.shape)
        sy, sx = int(dy[r, c]), int(dx[r, c])
        a0 = t[max(0, -sy):min(h, h-sy), max(0, -sx):min(w, w-sx)]
        a1 = t[max(0, sy):min(h, h+sy), max(0, sx):min(w, w+sx)]
        den = float(np.linalg.norm(a0) * np.linalg.norm(a1))
        match = float(np.sum(a0 * a1) / den) if den > 0 else 0.0
        score = min(1.0, match, float(norm[r, c]))
        if score > best["repeat_score"]:
            best = {"repeat_score": score, "acf_peak": float(norm[r, c]), "offset_px": [sx, sy]}
    return best


def lab(rgb):
    linear = np.where(rgb <= .04045, rgb / 12.92, ((rgb + .055) / 1.055)**2.4)
    xyz = linear @ np.array([[.4124564, .3575761, .1804375], [.2126729, .7151522, .0721750], [.0193339, .1191920, .9503041]]).T
    t = xyz / [.95047, 1, 1.08883]
    x, y, z = np.where(t > (6/29)**3, np.cbrt(t), t / (3 * (6/29)**2) + 4/29).T
    return np.stack((116*y-16, 500*(x-y), 200*(y-z)), axis=1)


def color_clusters(rgb, count=5):
    xs = rgb.reshape(-1, 3)[::max(1, rgb.size // 3 // 12000)]
    data = lab(xs)
    centers = [data[np.argmin(np.sum((data - data.mean(axis=0))**2, axis=1))]]
    for _ in range(count - 1):
        centers.append(data[np.argmax(np.min(np.sum((data[:, None] - centers)**2, axis=2), axis=1))])
    for _ in range(12):
        labels = np.argmin(np.sum((data[:, None] - centers)**2, axis=2), axis=1)
        for i in range(count):
            if np.any(labels == i):
                centers[i] = data[labels == i].mean(axis=0)
    clusters = [{"lab": centers[i].tolist(), "srgb": xs[labels == i].mean(axis=0).tolist(), "weight": float(np.mean(labels == i))}
                for i in range(count) if np.any(labels == i)]
    return sorted(clusters, key=lambda c: -c["weight"])


def exposure(rgb, y):
    return {"dark": float(np.mean(y < 1/3)), "mid": float(np.mean((y >= 1/3) & (y < 2/3))), "bright": float(np.mean(y >= 2/3)),
            "black_clip": float(np.mean(rgb.max(axis=2) <= 1/255)), "white_clip": float(np.mean(rgb.min(axis=2) >= 254/255)),
            "channel_high_clip": float(np.mean(rgb.max(axis=2) >= 254/255))}


def features(rgb, subject=None, palette=None):
    y = rgb @ LUMA
    chroma = np.ptp(rgb, axis=2)
    hsv_s = chroma / np.maximum(1/255, rgb.max(axis=2))
    regions = [{"box": b, "detail": detail(y[s]), **repetition(y[s]), **exposure(rgb[s], y[s])} for s, b in grid(y.shape)]
    contrast = None
    if subject is not None:
        x0, y0, x1, y1 = np.rint(np.array(subject) * np.array(y.shape[::-1] * 2)).astype(int)
        m = np.zeros(y.shape, dtype=bool)
        m[y0:y1, x0:x1] = True
        if m.any() and not m.all():
            foreground, background = float(np.median(y[m])), float(np.median(y[~m]))
            contrast = {"box": subject, "subject": foreground, "background": background, "delta": foreground-background}
    clusters = color_clusters(rgb)
    distance = None
    if palette:
        target = lab(np.array([[int(c[i:i+2], 16) / 255 for i in (1, 3, 5)] for c in palette]))
        distance = sum(c["weight"] * float(np.linalg.norm(target - c["lab"], axis=1).min()) for c in clusters)
    return {"spectrum": spectrum(y), "detail": detail(y), "detail_tile_p20": [float(np.quantile([r["detail"][i] for r in regions if r["detail"][i] is not None], .2))
             if any(r["detail"][i] is not None for r in regions) else None for i in range(len(SCALES))],
            "repeat_score": max(r["repeat_score"] for r in regions),
            "repetition": max(regions, key=lambda r: r["repeat_score"]), "regions": regions,
            "exposure": exposure(rgb, y), "subject_contrast": contrast,
            "color": {"clusters": clusters, "palette_delta_e76": distance, "saturation_p95": float(np.quantile(hsv_s, .95)),
                      "saturation_high": float(np.mean(hsv_s >= .95)), "chroma_mean": float(np.mean(chroma))}}


def calibration_values(measures):
    return {"spectrum_slope": measures["spectrum"]["slope"], "repeat_score": measures["repeat_score"],
            **{f"detail_{step}px_p20": v for step, v in zip(SCALES, measures["detail_tile_p20"])},
            **{k: measures["exposure"][k] for k in ("black_clip", "white_clip", "channel_high_clip")},
            "saturation_p95": measures["color"]["saturation_p95"]}
