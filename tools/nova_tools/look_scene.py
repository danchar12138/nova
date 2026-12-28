"""Measurements that require raster data or a time series, never inferred from a lone photograph."""
from itertools import combinations

import numpy as np
from PIL import Image

from .look_image import FRAME, LUMA, box, mask_box, read_image


def read_data(path, size):
    with Image.open(path) as im:
        if im.format != "PNG" or im.mode not in ("RGB", "RGBA") or im.size != tuple(size):
            raise ValueError(f"{path}: expected engine RGB/A data PNG of size {size}")
        return np.asarray(im, dtype=np.uint32)[:, :, :3]


def axial_depth(packed):
    """Decode the V1 logarithmic axial depth channel to metres; background is zero."""
    z = (packed[..., 0] + (packed[..., 1] << 8)).astype(np.float32)
    return np.where(z > 0, np.expm1((z-1)*(np.log(2)*16/65534)), 0)


def air_curve(rgb, depth, edges):
    valid = depth > 0
    if valid.sum() < 256:
        return None
    if edges is None:
        min_z, max_z = np.quantile(depth[valid], [.02, .98])
        if max_z < min_z * 1.05:
            return None
        edges = np.r_[0, np.geomspace(min_z, max_z, 6)[1:-1], 65536]
    y = rgb @ LUMA
    chroma = np.ptp(rgb, axis=2)
    sat = chroma / np.maximum(rgb.max(axis=2), 1/255)
    bins = []
    for lo, hi in zip(edges[:-1], edges[1:]):
        m = valid & (depth >= lo) & (depth < hi)
        if m.sum() < 64:
            continue
        a, b = np.quantile(y[m], [.1, .9])
        bins.append({"meters": [float(lo), float(hi)], "pixels": int(m.sum()), "box": mask_box(m),
                     "contrast": float(b - a), "saturation": float(np.median(sat[m]))})
    if len(bins) < 3:
        return None
    return {"bins": bins, **{key: {"monotonic": all(a[key] >= b[key] for a, b in zip(bins, bins[1:])),
                                    "near_minus_far": bins[0][key] - bins[-1][key]} for key in ("contrast", "saturation")}}


def largest_groups(ids, min_pixels, limit):
    values, counts = np.unique(ids, return_counts=True)
    return [int(values[i]) for i in np.argsort(-counts, kind="stable") if values[i] and counts[i] >= min_pixels][:limit]


def entropy(values, limits):
    counts = np.histogram(values, bins=16, range=limits)[0]
    p = counts[counts > 0] / len(values)
    return float(-np.sum(p * np.log2(p)))


def material_regions(rgb, ids):
    out = []
    for i in largest_groups(ids, 64, 64):
        m = ids == i
        c = rgb[m]
        y = c @ LUMA
        # Signed opponent chroma retains hue variation, not just saturation changes.
        h = (entropy(c[:, 0]-c[:, 1], (-1, 1)) + entropy(c[:, 2]-c[:, 1], (-1, 1))) / 2
        out.append({"slot": i-1, "pixels": int(len(c)), "box": mask_box(m), "luma_bits": entropy(y, (0, 1)), "chroma_bits": h})
    return out


def instances(ids):
    h, w = ids.shape
    objects = {}
    for i in largest_groups(ids, 64, 256):
        sy, sx = np.nonzero(ids == i)
        x0, y0, x1, y1 = int(sx.min()), int(sy.min()), int(sx.max())+1, int(sy.max())+1
        nw, nh = x1-x0, y1-y0
        if min(nw, nh) < 7 or x0 == 0 or y0 == 0 or x1 == w or y1 == h:
            continue  # A clipped silhouette is not evidence of a clone or of object height.
        mask = ids[y0:y1, x0:x1] == i
        thumb = np.asarray(Image.fromarray(mask.astype(np.uint8) * 255).resize((24, 24), Image.Resampling.BOX)) >= 128
        # A triangle/cone silhouette ought to taper on both sides, not merely be taller than wide.
        width = mask.sum(axis=1)
        j = max(3, int(nh * .82))
        xs = np.arange(j)
        slope, intercept = np.polyfit(xs, width[:j], 1)
        variation = np.sum((width[:j] - width[:j].mean())**2)
        fit = 1 - np.sum((width[:j] - slope * xs - intercept)**2) / variation if variation > 0 else 0
        tapered = bool(fit > .9 and width[:max(1, j//5)].mean() < nw * .38 and width[j//2:j].mean() > nw * .54)
        objects[i] = {"box": box(x0, y0, x1, y1, ids.shape), "bounds": (x0, y0, x1, y1),
                      "thumb": thumb, "aspect": nw/nh, "tapered": tapered}
    return objects


def clones(objects):
    candidates = []
    for (i, a), (j, b) in combinations(objects.items(), 2):
        if abs(np.log(a["aspect"] / b["aspect"])) > .16:
            continue
        ma, mb = a["thumb"], b["thumb"]
        if not (ma.any() and mb.any()):
            continue
        match = float(np.count_nonzero(ma & mb) / np.count_nonzero(ma | mb))
        if match >= .83:
            candidates.append({"ids": [i, j], "boxes": [a["box"], b["box"]], "mask_iou": match,
                               "tapered_pair": a["tapered"] and b["tapered"]})
    return sorted(candidates, key=lambda c: (-c["tapered_pair"], -c["mask_iou"]))[:20]


def scales(ids, depth, objects, shot):
    h, w = ids.shape
    focal = h / (2 * np.tan(np.deg2rad(shot["vertical_fov_deg"]) / 2)) if "vertical_fov_deg" in shot else None
    result = []
    for s in shot.get("scale_checks", []):
        x, y = s["pick"]
        i = ids[min(h-1, int(y*h)), min(w-1, int(x*w))]
        o = objects.get(i)
        if focal is None or o is None:
            result.append({"name": s["name"], "box": FRAME, "pick": [x, y], "height_m": None})
            continue
        values = depth[(ids == i) & (depth > 0)]
        if not len(values):
            continue
        z = float(np.median(values))
        height = (o["bounds"][3] - o["bounds"][1]) * z / focal
        expected = s["expected_m"]
        result.append({"name": s["name"], "box": o["box"], "height_m": float(height), "expected_m": expected,
                       "relative_error": float((height - expected) / expected)})
    return result


def contacts(rgb, ids, depth, ao, objects):
    # Compare the patch directly below the silhouette with a lateral patch of the same receiver and similar depth.
    y = rgb @ LUMA
    h, w = y.shape
    evidence = []
    for i, o in objects.items():
        x0, y0, x1, y1 = o["bounds"]
        wing = max(2, min(10, (x1 - x0)//5))
        row = min(h-1, y1 + 1)
        center = int(np.median(np.nonzero(ids[y1-1] == i)[0]))
        a, b = max(0, center-wing), min(w, center+wing+1)
        l, r = max(0, center-3*wing), min(w, center+3*wing+1)
        end = min(h, row+wing)
        if a == 0 or b == w or ids[row, center] in (0, i) or not depth[row, center]:
            continue
        region = (slice(row, end), slice(l, r))
        receiver = (ids[region] == ids[row, center]) & (np.abs(depth[region]-depth[row, center]) < max(.25, depth[row, center]*.05))
        middle = (np.arange(l, r) >= a) & (np.arange(l, r) < b)
        inner, outer = receiver & middle, receiver & ~middle
        if min(inner.sum(), outer.sum()) < 4:
            continue
        darkening = float(np.median(y[region][outer]) - np.median(y[region][inner]))
        av = ao[region]
        av_inner, av_outer = av[inner & np.isfinite(av)], av[outer & np.isfinite(av)]
        ao_drop = float(np.median(av_outer) - np.median(av_inner)) if min(av_inner.size, av_outer.size) >= 4 else None
        evidence.append({"id": i, "box": box(l, row, r, end, y.shape), "ao_drop": ao_drop, "luma_drop": darkening})
    if not evidence:
        return None
    ao_samples = [e for e in evidence if e["ao_drop"] is not None]
    return {"samples": evidence, "ao_presence": sum(e["ao_drop"] > 1/254 for e in ao_samples)/len(ao_samples) if ao_samples else None,
            "shadow_proxy_presence": sum(e["luma_drop"] > 1/255 for e in evidence)/len(evidence)}


def geometry(rgb, folder, images, shot, size):
    def data(key):
        p = images.get(key)
        if p is None:
            return None
        return read_data(folder / p, size)

    def ids_of(key):
        a = data(key)
        return None if a is None else a[..., 0] + (a[..., 1] << 8) + (a[..., 2] << 16)

    measurements = {"material": None, "depth": None, "scale": None, "contact": None, "clones": None}
    packed = data("look-depth-ao")
    inst, mats = ids_of("look-instance"), ids_of("look-material")
    if mats is not None:
        measurements["material"] = material_regions(rgb, mats)
    objects = None
    if inst is not None:
        objects = instances(inst)
        measurements["clones"] = clones(objects)
    if packed is not None:
        depth = axial_depth(packed)
        ao = np.where(packed[..., 2] > 0, (packed[..., 2].astype(np.float32)-1)/254, np.nan)
        measurements["depth"] = air_curve(rgb, depth, shot.get("depth_edges_m"))
        if inst is not None:
            measurements["scale"] = scales(inst, depth, objects, shot)
            measurements["contact"] = contacts(rgb, inst, depth, ao, objects)
    return measurements


def flow_spectrum(paths, fps):
    """Local block-matching optical flow; temporal power averaged across vectors, not over their directions."""
    prev = read_image(paths[0], side=192) @ LUMA
    h, w = prev.shape
    offsets = sorted(((dy, dx) for dy in range(-4, 5) for dx in range(-4, 5)), key=lambda d: np.hypot(*d))
    vectors, valid = [], []
    r = 5
    gy, gx = np.mgrid[10:h-10:12, 10:w-10:12]
    ys, xs = gy.ravel(), gx.ravel()
    index_y = ys[:, None, None] + np.arange(-r, r+1)[None, :, None]
    index_x = xs[:, None, None] + np.arange(-r, r+1)[None, None, :]
    for path in paths[1:]:
        cur = read_image(path, side=192) @ LUMA
        if cur.shape != prev.shape:
            raise ValueError(f"inconsistent frame size: {path}")
        base = prev[index_y, index_x]
        mask = base.std(axis=(1, 2)) > .012
        best, flow = np.full(len(xs), np.inf), np.zeros((len(xs), 2))
        for dy, dx in offsets:
            err = np.mean(np.abs(base - cur[index_y+dy, index_x+dx]), axis=(1, 2))
            update = err < best - 1e-7
            flow[update] = [dx, dy]
            best[update] = err[update]
        vectors.append(flow)
        valid.append(mask & (best < .04) & (np.abs(flow).max(axis=1) < 4))
        prev = cur
    valid = np.asarray(valid)
    keep = np.mean(valid, axis=0) >= .8
    if not np.any(keep):
        return None
    flow = np.array(vectors)[:, keep, :]
    ok = valid[:, keep]
    for i in range(flow.shape[1]):
        for j in range(2):
            flow[:, i, j] = np.interp(np.arange(len(flow)), np.flatnonzero(ok[:, i]), flow[ok[:, i], i, j])
    # Remove a common translation to reduce fixed-camera jiggle / pan contamination; not a general motion model.
    relative = flow - np.median(flow, axis=1, keepdims=True) if flow.shape[1] >= 5 else flow
    power = np.square(np.abs(np.fft.rfft((relative-relative.mean(axis=0))*np.hanning(len(flow))[:, None, None], axis=0))).mean(axis=(1, 2))
    freq = np.fft.rfftfreq(len(flow), 1/fps)
    total = power[1:].sum()
    bands = [{"hz": [lo, hi], "fraction": float(power[(freq >= lo) & (freq < hi) & (freq > 0)].sum()/total) if total > 0 else None}
             for lo, hi in ((0, 1), (1, 4), (4, fps/2+1e-9)) if hi > lo]
    return {"box": box(int(xs[keep].min())-r, int(ys[keep].min())-r, int(xs[keep].max())+r+1, int(ys[keep].max())+r+1, prev.shape),
            "frames": len(paths), "fps": fps, "bin_width_hz": float(freq[1]), "tracking_coverage": float(keep.mean()),
            "median_flow_192px_per_frame": float(np.median(np.linalg.norm(flow, axis=2))), "bands": bands}


def temporal_changes(frames, region):
    """Screen-space SDR luma differences, including intentional motion. Keep two crops at a time."""
    x, y, w, h = region
    previous = size = None
    total = changed = brightness = 0
    peak = -1
    for number, path in frames:
        with Image.open(path) as image:
            if size is None:
                size = image.size
            if image.size != size or x < 0 or y < 0 or min(w, h) <= 0 or x+w > size[0] or y+h > size[1]:
                raise ValueError(f'inconsistent frames or out-of-bounds region at {path}')
            current = np.asarray(image.crop((x, y, x+w, y+h)).convert('L'), dtype=np.int16)
        brightness += int(current.sum())
        if previous is not None:
            delta = np.abs(current - previous)
            total += int(delta.sum())
            changed += int(np.count_nonzero(delta > 20))
            if delta.max() > peak:
                peak = int(delta.max())
                row, col = np.unravel_index(delta.argmax(), delta.shape)
                location = dict(frame=number, x=x+int(col), y=y+int(row))
        previous = current
    pairs = len(frames) - 1
    return dict(region=region, pairs=pairs, mean_luma=brightness/(len(frames)*w*h), mean_absolute_delta=total/(pairs*w*h),
                pixels_over_20_per_pair=changed/pairs, peak_delta=peak, peak_at=location,
                scope='fixed screen pixels, 8-bit SDR luma, includes camera and object motion')
