"""Offline height-field processing. Rows run south (+Z), columns east (+X)."""
import heapq
import math
import os
import struct
import tempfile

import numpy as np


FIELDS = ("height", "slope", "aspect", "curvature", "area", "water_depth", "wetness", "sun_hours",
          "soil", "lithology", "biome", "road", "building", "sediment", "flow_x", "flow_z",
          "canopy", "subcanopy", "shrubs", "herbs", "groundcover", "litter")
NEIGHBORS = ((0, 1), (1, 0), (0, -1), (-1, 0), (1, 1), (1, -1), (-1, -1), (-1, 1))


def route(height):
    """Priority flood establishes outlets; D8 chooses the steepest already-ranked route."""
    n = len(height)
    ground = height.ravel()
    filled = ground.copy()
    rank = np.full(ground.size, -1, dtype=np.int32)
    parent = np.full(ground.size, -1, dtype=np.int32)
    rim = [*range(n), *range(n*(n-1), n*n)]
    for r in range(1, n-1):
        rim.extend((r*n, r*n+n-1))
    queue = [(float(ground[i]), i) for i in rim]
    visited = np.zeros(ground.size, dtype=bool)
    visited[rim] = True
    heapq.heapify(queue)
    order = []
    while queue:
        level, a = heapq.heappop(queue)
        rank[a] = len(order)
        order.append(a)
        r, c = divmod(a, n)
        for dr, dc in NEIGHBORS:
            rr, cc = r + dr, c + dc
            if not (0 <= rr < n and 0 <= cc < n):
                continue
            b = rr*n+cc
            if not visited[b]:
                visited[b] = True
                parent[b] = a
                filled[b] = max(level, ground[b])
                heapq.heappush(queue, (float(filled[b]), b))
    receiver = parent.copy()
    area = np.ones(ground.size, dtype=np.float64)
    for a in reversed(order):
        r, c = divmod(a, n)
        best = 0.0
        for dr, dc in NEIGHBORS:
            rr, cc = r + dr, c + dc
            if not (0 <= rr < n and 0 <= cc < n):
                continue
            b = rr*n+cc
            if rank[b] >= rank[a]:
                continue
            grade = (filled[a] - filled[b]) / (math.sqrt(2) if dr and dc else 1)
            if grade > best:
                best, receiver[a] = grade, b
        if receiver[a] >= 0:
            area[receiver[a]] += area[a]
    return filled.reshape(height.shape), receiver, area.reshape(height.shape)


def derivatives(height, cell):
    dz, dx = np.gradient(height, cell)
    curvature = np.gradient(dx, cell, axis=1) + np.gradient(dz, cell, axis=0)
    return dz, dx, np.arctan(np.hypot(dx, dz)), curvature


def thermal(height, cell, talus):
    """Conserve volume through simultaneous four-neighbor talus fluxes."""
    change = np.zeros_like(height)
    for axis in (0, 1):
        a, b = (height[:-1], height[1:]) if axis == 0 else (height[:, :-1], height[:, 1:])
        ca, cb = (change[:-1], change[1:]) if axis == 0 else (change[:, :-1], change[:, 1:])
        dz = a - b
        amount = np.sign(dz) * np.maximum(np.abs(dz) - talus * cell, 0) * .14
        ca -= amount
        cb += amount
    return change


def ecology(height, slope, dz, water, wetness, sun, soil, blocked, cell, treeline):
    """Return normalized relative densities for six strata from the same environment raster."""
    rz, rx = np.indices(height.shape) * cell
    # Overlapping seed patches at distinct scales leave openings and diffuse edges.
    seeds = .51 + .19*np.sin(rx/62 + .7*np.cos(rz/94)) + .19*np.cos(rz/43 - rx/76) + .13*np.sin((rx + rz)/27)
    groves = np.clip((seeds-.27)*1.7, 0, 1)
    line = treeline + 170*np.clip(dz, -1, 1)
    altitude = np.clip((line-height)/120, 0, 1)
    plantable = (1-blocked) * np.clip(1-water/.22, 0, 1)
    rooted = np.clip((soil-.08)/.36, 0, 1) * np.clip((.95-slope)/.6, 0, 1)
    canopy = plantable * rooted * altitude * groves * (.32 + .68*wetness)
    shade = np.clip(canopy*1.4, 0, 1)
    edge = 4*shade*(1-shade)
    subcanopy = plantable * rooted * altitude * np.clip(.16+.45*edge+.2*wetness-.25*shade, 0, 1)
    shrubs = plantable * np.clip((1.05-slope) * (.25+.36*edge+.3*wetness) * (1-.5*shade), 0, 1)
    herbs = plantable * rooted * np.clip(.16+.05*sun-.68*shade, 0, 1)
    groundcover = plantable * wetness * (.45+.55*shade)
    litter = plantable * np.clip(.11+.77*shade+.1*edge, 0, 1)
    return canopy, subcanopy, shrubs, herbs, groundcover, litter


def bake(source, cell, steps=4, road=None, building=None, treeline=2550):
    height = np.array(source, dtype=np.float64, copy=True)
    if (height.ndim != 2 or height.shape[0] != height.shape[1] or not 3 <= len(height) <= 1025 or
            not np.isfinite(height).all() or np.max(np.abs(height)) > 100_000 or not 0.1 <= cell <= 1000 or not 0 <= steps <= 64 or
            not -500 <= treeline <= 9000):
        raise ValueError("expected a finite square height grid (3..1025 samples, ±100 km elevation), a 0.1..1000 m cell and 0..64 steps")
    n = len(height)
    sediment = np.zeros_like(height)
    ids = np.arange(n*n)
    for _ in range(steps):
        filled, receiver, area = route(height)
        downstream = np.where(receiver >= 0, receiver, ids)
        distance = np.hypot(ids//n - downstream//n, ids % n - downstream % n).reshape(height.shape) * cell
        drop = filled - filled.ravel()[downstream].reshape(height.shape)
        grade = np.divide(drop, distance, out=np.zeros_like(drop), where=distance > 0)
        cut = np.minimum(cell * .06, .004 * np.sqrt(area) * grade * cell)
        # Deposit a fraction where a channel flattens; the remainder exits the modeled domain.
        below_grade = grade.ravel()[downstream].reshape(height.shape)
        deposited = np.bincount(downstream, (cut * np.maximum(0, 1 - below_grade*4) * .35).ravel(), minlength=n*n).reshape(height.shape)
        talus_flux = thermal(height, cell, .67)
        height += deposited + talus_flux - cut
        sediment += deposited + np.maximum(talus_flux, 0)
    filled, receiver, area = route(height)
    dz, dx, slope, curvature = derivatives(height, cell)
    downstream = np.where(receiver >= 0, receiver, ids)
    flow_x = (downstream % n - ids % n).reshape(height.shape)
    flow_z = (downstream//n - ids//n).reshape(height.shape)
    water_depth = filled - height
    wetness = np.clip((np.log1p(area) - 1) / 8 - np.tan(slope) * .38 + water_depth / cell, 0, 1)
    # Hours proxy for a 12 h day in the northern hemisphere. Terrain shadowing is unmodeled.
    sun = np.clip(8 + 8 * dz - 2 * np.abs(dx), 0, 12)
    soil = np.clip(.25 + .9 * sediment / cell + .8 * wetness - .8 * np.tan(slope), .02, 1.5)
    lithology = (np.cos(height * .09 + np.indices(height.shape)[1] * .034) > 0).astype(float)
    biome = np.where(water_depth > .15, 0, np.where(slope > .65, 1, np.where(wetness > .65, 2, 3)))

    def mask(values):
        if values is None:
            return np.zeros_like(height)
        values = np.asarray(values)
        if values.shape != height.shape or not np.isfinite(values).all() or values.min() < 0 or values.max() > 1:
            raise ValueError("road/building mask must match the grid and contain values from 0 to 1")
        return values

    road, building = mask(road), mask(building)
    strata = ecology(height, slope, dz, water_depth, wetness, sun, soil, np.maximum(road, building), cell, treeline)
    return dict(zip(FIELDS, (height, slope, np.arctan2(-dx, -dz), curvature, area * cell**2, water_depth,
                             wetness, sun, soil, lithology, biome, road, building, sediment, flow_x, flow_z, *strata)))


def statistics(height, cell):
    if (height.ndim != 2 or min(height.shape) < 5 or not np.isfinite(height).all() or not 0.1 <= cell <= 1000):
        raise ValueError("statistics require a finite elevation grid at least 5 by 5 and a metric cell size")
    _, _, slope, curvature = derivatives(height, cell)
    trim = np.s_[2:-2, 2:-2]
    slope = np.degrees(slope[trim])
    curvature = curvature[trim]
    return {"slope_deg_p50": float(np.median(slope)), "slope_deg_p90": float(np.quantile(slope, .90)),
            "slope_bins_deg": [0, 5, 15, 30, 45, 90],
            "slope_fraction": (np.histogram(slope, [0, 5, 15, 30, 45, 90])[0] / slope.size).tolist(),
            "curvature_abs_per_m_p90": float(np.quantile(np.abs(curvature), .90)),
            "curvature_bins_per_m": [None, -.02, -.005, .005, .02, None],
            "curvature_fraction": (np.histogram(curvature, [-np.inf, -.02, -.005, .005, .02, np.inf])[0] / curvature.size).tolist()}


def ecology_statistics(height, maps, cell, treeline, seed=23):
    """Measure a sampled canopy pattern against a same-count uniform control on the same extent."""
    rng = np.random.default_rng(seed)
    weights = maps["canopy"][1:-1, 1:-1]
    rows, cols = np.where(rng.random(weights.shape) < weights)
    pos = (np.column_stack((cols, rows)) + rng.random((len(rows), 2))) * cell
    rng_count = min(len(pos), 3000)
    if rng_count < 2:
        return {"sample_count": int(len(pos)), "pair_ratio": None, "north_line_m": None, "south_line_m": None}
    pos = pos[rng.choice(len(pos), rng_count, replace=False)]
    control = rng.random((rng_count, 2)) * ((len(height) - 2) * cell)
    edges = np.array([0, 20, 45, 90, 180], dtype=float)

    def pairs(points):
        totals = np.zeros(len(edges)-1, dtype=np.int64)
        for i in range(0, len(points), 128):
            distance = np.linalg.norm(points[i:i+128, None, :] - points[None, :, :], axis=2)
            upper = np.arange(len(points))[None, :] > np.arange(i, min(i+128, len(points)))[:, None]
            totals += np.histogram(distance[upper], bins=edges)[0]
        return totals

    seen, random = pairs(pos), pairs(control)
    dz, _, _, _ = derivatives(height, cell)
    # Range of actual nonzero mapped density on slopes facing each of the two opposite aspects.
    canopy = maps["canopy"] > .01
    north = height[canopy & (dz > .12)]
    south = height[canopy & (dz < -.12)]
    configured = treeline + 170*np.clip(dz, -1, 1)
    return {"sample_count": int(len(pos)), "bins_m": edges.tolist(),
            "pair_ratio": [float(s/r) if r else None for s, r in zip(seen, random)],
            "north_line_m": float(np.quantile(north, .98)) if north.size else None,
            "south_line_m": float(np.quantile(south, .98)) if south.size else None,
            "density_beyond_aspect_line": int(np.count_nonzero(canopy & (height >= configured)))}


def write_world(path, cell, maps):
    """Atomically replace an output after all channels have been processed."""
    n = len(maps["height"])
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        name = tmp.name
        try:
            tmp.write(struct.pack("<4sIfI", b"NWM1", n, cell, len(FIELDS)))
            for field in FIELDS:
                tmp.write(maps[field].astype("<f4", copy=False).tobytes(order="C"))
            tmp.close()
            os.replace(name, path)
        finally:
            if os.path.exists(name):
                os.unlink(name)
