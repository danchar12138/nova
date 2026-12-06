// SDF modeling: shapes are signed distance functions (negative inside), combined with CSG operators (union, subtract, intersect, and their smooth
// versions), and turned into a triangle mesh by surface nets on a regular grid, at run time or at bake time (the mesh is an ordinary BufferGeometry).
//
//   const mug = sdf.smoothUnion(sdf.subtract(sdf.cylinder(0.5, 0.6), sdf.translate(sdf.cylinder(0.43, 0.6), 0, 0.1, 0)),
//                               sdf.translate(sdf.rotateX(sdf.torus(0.25, 0.06), Math.PI / 2), 0.6, 0, 0), 0.05);
//   const geometry = sdfToGeometry(mug, { min: [-1, -0.8, -0.5], max: [1, 0.8, 0.5], resolution: 64 });

import { BufferAttribute, BufferGeometry } from "../scene/geometry";

/** A signed distance function: negative inside, positive outside, roughly the distance to the surface. */
export type Sdf = (x: number, y: number, z: number) => number;

const len2 = (x: number, y: number): number => Math.sqrt(x * x + y * y);
const len3 = (x: number, y: number, z: number): number => Math.sqrt(x * x + y * y + z * z);

/** Shapes and operators. Shapes are centered at the origin; cylinder, cone and capsule stand along y. */
export const sdf = {
    sphere: (radius: number): Sdf => (x, y, z) => len3(x, y, z) - radius,
    /** Box with half extents and optional rounded edges. */
    box: (hx: number, hy: number, hz: number, round = 0): Sdf => (x, y, z) => {
        const qx = Math.abs(x) - hx + round, qy = Math.abs(y) - hy + round, qz = Math.abs(z) - hz + round;
        return len3(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qy, qz), 0) - round;
    },
    /** Cylinder with `halfHeight` along y. */
    cylinder: (radius: number, halfHeight: number): Sdf => (x, y, z) => {
        const dx = len2(x, z) - radius, dy = Math.abs(y) - halfHeight;
        return Math.min(Math.max(dx, dy), 0) + len2(Math.max(dx, 0), Math.max(dy, 0));
    },
    /** Torus in the xz plane: ring radius `major`, tube radius `minor`. */
    torus: (major: number, minor: number): Sdf => (x, y, z) => len2(len2(x, z) - major, y) - minor,
    /** Capsule between two points. */
    capsule: (ax: number, ay: number, az: number, bx: number, by: number, bz: number, radius: number): Sdf => (x, y, z) => {
        const pax = x - ax, pay = y - ay, paz = z - az, bax = bx - ax, bay = by - ay, baz = bz - az;
        const h = Math.min(1, Math.max(0, (pax * bax + pay * bay + paz * baz) / (bax * bax + bay * bay + baz * baz || 1)));
        return len3(pax - bax * h, pay - bay * h, paz - baz * h) - radius;
    },
    /** Cone with its tip at +halfHeight and a base circle of `radius` at -halfHeight (a distance bound, exact on the flanks). */
    cone: (radius: number, halfHeight: number): Sdf => (x, y, z) => {
        const h = 2 * halfHeight, l = Math.sqrt(h * h + radius * radius);
        const side = (len2(x, z) * h + (y + halfHeight - h) * radius) / l;
        return Math.max(side, -(y + halfHeight), y - halfHeight);
    },
    /** Half space below the plane y = height (inside is below). */
    plane: (height = 0): Sdf => (_x, y) => y - height,
    ellipsoid: (rx: number, ry: number, rz: number): Sdf => (x, y, z) => {
        const k0 = len3(x / rx, y / ry, z / rz), k1 = len3(x / (rx * rx), y / (ry * ry), z / (rz * rz));
        return k1 === 0 ? -Math.min(rx, ry, rz) : (k0 * (k0 - 1)) / k1;
    },

    union: (...shapes: Sdf[]): Sdf => (x, y, z) => { let d = Infinity; for (const s of shapes) d = Math.min(d, s(x, y, z)); return d; },
    intersect: (...shapes: Sdf[]): Sdf => (x, y, z) => { let d = -Infinity; for (const s of shapes) d = Math.max(d, s(x, y, z)); return d; },
    /** `a` with `b` cut out. */
    subtract: (a: Sdf, b: Sdf): Sdf => (x, y, z) => Math.max(a(x, y, z), -b(x, y, z)),
    /** Union with a blend of width `k` (meters). */
    smoothUnion: (a: Sdf, b: Sdf, k: number): Sdf => (x, y, z) => {
        const da = a(x, y, z), db = b(x, y, z);
        const h = Math.max(k - Math.abs(da - db), 0) / k;
        return Math.min(da, db) - h * h * k * 0.25;
    },
    smoothSubtract: (a: Sdf, b: Sdf, k: number): Sdf => (x, y, z) => {
        const da = a(x, y, z), db = -b(x, y, z);
        const h = Math.max(k - Math.abs(da - db), 0) / k;
        return Math.max(da, db) + h * h * k * 0.25;
    },
    smoothIntersect: (a: Sdf, b: Sdf, k: number): Sdf => (x, y, z) => {
        const da = a(x, y, z), db = b(x, y, z);
        const h = Math.max(k - Math.abs(da - db), 0) / k;
        return Math.max(da, db) + h * h * k * 0.25;
    },
    translate: (s: Sdf, tx: number, ty: number, tz: number): Sdf => (x, y, z) => s(x - tx, y - ty, z - tz),
    /** Uniform scale (distances scale with it). */
    scale: (s: Sdf, k: number): Sdf => (x, y, z) => s(x / k, y / k, z / k) * k,
    rotateX: (s: Sdf, angle: number): Sdf => { const c = Math.cos(angle), n = Math.sin(angle); return (x, y, z) => s(x, c * y + n * z, -n * y + c * z); },
    rotateY: (s: Sdf, angle: number): Sdf => { const c = Math.cos(angle), n = Math.sin(angle); return (x, y, z) => s(c * x - n * z, y, n * x + c * z); },
    rotateZ: (s: Sdf, angle: number): Sdf => { const c = Math.cos(angle), n = Math.sin(angle); return (x, y, z) => s(c * x + n * y, -n * x + c * y, z); },
    /** Grows (positive) or shrinks (negative) the shape by `amount`. */
    offset: (s: Sdf, amount: number): Sdf => (x, y, z) => s(x, y, z) - amount,
    /** A hollow shell of the given thickness. */
    shell: (s: Sdf, thickness: number): Sdf => (x, y, z) => Math.abs(s(x, y, z)) - thickness * 0.5,
    /** Twists around y by `rate` radians per meter. */
    twist: (s: Sdf, rate: number): Sdf => (x, y, z) => { const a = rate * y, c = Math.cos(a), n = Math.sin(a); return s(c * x - n * z, y, n * x + c * z); },
    /** Repeats the shape every `period` meters on the three axes. */
    repeat: (s: Sdf, px: number, py: number, pz: number): Sdf => (x, y, z) => s(x - px * Math.round(x / px), y - py * Math.round(y / py), z - pz * Math.round(z / pz)),
    /** Adds `fn(x, y, z)` (for example a noise) to the distance: bumps and erosion. */
    displace: (s: Sdf, fn: (x: number, y: number, z: number) => number): Sdf => (x, y, z) => s(x, y, z) + fn(x, y, z),
};

/** Options of {@link sdfToGeometry}. */
export interface SdfMeshOptions {
    /** Corners of the sampled box. */
    min: readonly [number, number, number];
    max: readonly [number, number, number];
    /** Cells along the longest side (default 48); the others follow the box proportions. */
    resolution?: number;
    /** Surface level (default 0). */
    iso?: number;
    /** Flat shaded (every triangle its own vertices) instead of smooth normals from the field gradient. */
    flat?: boolean;
}

/**
 * Extracts the surface of an SDF as a mesh (surface nets: one vertex per cell the surface crosses, placed at the mean of the edge crossings;
 * normals from the field gradient; uv from a box projection). The result is closed when the shape lies inside the box.
 */
export function sdfToGeometry(shape: Sdf, options: SdfMeshOptions): BufferGeometry {
    const [x0, y0, z0] = options.min, [x1, y1, z1] = options.max;
    const res = options.resolution ?? 48;
    const size = Math.max(x1 - x0, y1 - y0, z1 - z0);
    const cell = size / res;
    const nx = Math.max(2, Math.ceil((x1 - x0) / cell)), ny = Math.max(2, Math.ceil((y1 - y0) / cell)), nz = Math.max(2, Math.ceil((z1 - z0) / cell));
    const iso = options.iso ?? 0;
    const gx = nx + 1, gy = ny + 1, gz = nz + 1;
    const field = new Float32Array(gx * gy * gz);
    const at = (i: number, j: number, k: number): number => (k * gy + j) * gx + i;
    for (let k = 0; k < gz; k++) for (let j = 0; j < gy; j++) for (let i = 0; i < gx; i++) field[at(i, j, k)] = shape(x0 + i * cell, y0 + j * cell, z0 + k * cell) - iso;

    const vertexOfCell = new Int32Array(nx * ny * nz).fill(-1);
    const cellIndex = (i: number, j: number, k: number): number => (k * ny + j) * nx + i;
    const positions: number[] = [];
    const corner = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]] as const;
    const edges = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]] as const;
    for (let k = 0; k < nz; k++) {
        for (let j = 0; j < ny; j++) {
            for (let i = 0; i < nx; i++) {
                const v = new Array<number>(8);
                let inside = 0;
                for (let c = 0; c < 8; c++) { v[c] = field[at(i + corner[c]![0], j + corner[c]![1], k + corner[c]![2])]!; if (v[c]! < 0) inside++; }
                if (inside === 0 || inside === 8) continue;
                let sx = 0, sy = 0, sz = 0, n = 0;
                for (const [a, b] of edges) {
                    const va = v[a]!, vb = v[b]!;
                    if ((va < 0) === (vb < 0)) continue;
                    const t = va / (va - vb);
                    sx += corner[a]![0] + (corner[b]![0] - corner[a]![0]) * t;
                    sy += corner[a]![1] + (corner[b]![1] - corner[a]![1]) * t;
                    sz += corner[a]![2] + (corner[b]![2] - corner[a]![2]) * t;
                    n++;
                }
                vertexOfCell[cellIndex(i, j, k)] = positions.length / 3;
                positions.push(x0 + (i + sx / n) * cell, y0 + (j + sy / n) * cell, z0 + (k + sz / n) * cell);
            }
        }
    }
    // One quad per grid edge the surface crosses, joining the four cells around the edge.
    const indices: number[] = [];
    const quad = (a: number, b: number, c: number, d: number, flip: boolean): void => {
        if (a < 0 || b < 0 || c < 0 || d < 0) return;
        if (flip) indices.push(a, c, b, a, d, c); else indices.push(a, b, c, a, c, d);
    };
    for (let k = 1; k < nz; k++) {
        for (let j = 1; j < ny; j++) {
            for (let i = 1; i < nx; i++) {
                const here = field[at(i, j, k)]! < 0;
                // x edge (i,j,k)-(i+1,j,k)
                if (i < nx) {
                    const there = field[at(i + 1, j, k)]! < 0;
                    if (here !== there) quad(vertexOfCell[cellIndex(i, j - 1, k - 1)]!, vertexOfCell[cellIndex(i, j, k - 1)]!, vertexOfCell[cellIndex(i, j, k)]!, vertexOfCell[cellIndex(i, j - 1, k)]!, !here);
                }
                if (j < ny) {
                    const there = field[at(i, j + 1, k)]! < 0;
                    if (here !== there) quad(vertexOfCell[cellIndex(i - 1, j, k - 1)]!, vertexOfCell[cellIndex(i - 1, j, k)]!, vertexOfCell[cellIndex(i, j, k)]!, vertexOfCell[cellIndex(i, j, k - 1)]!, !here);
                }
                if (k < nz) {
                    const there = field[at(i, j, k + 1)]! < 0;
                    if (here !== there) quad(vertexOfCell[cellIndex(i - 1, j - 1, k)]!, vertexOfCell[cellIndex(i, j - 1, k)]!, vertexOfCell[cellIndex(i, j, k)]!, vertexOfCell[cellIndex(i - 1, j, k)]!, !here);
                }
            }
        }
    }
    const count = positions.length / 3;
    let pos = new Float32Array(positions);
    let idx = indices;
    if (options.flat) {
        const flatPos = new Float32Array(idx.length * 3);
        for (let t = 0; t < idx.length; t++) { flatPos[t * 3] = pos[idx[t]! * 3]!; flatPos[t * 3 + 1] = pos[idx[t]! * 3 + 1]!; flatPos[t * 3 + 2] = pos[idx[t]! * 3 + 2]!; }
        pos = flatPos;
        idx = Array.from({ length: idx.length }, (_v, i) => i);
    }
    const geometry = new BufferGeometry();
    geometry.type = "SdfGeometry";
    geometry.setAttribute("position", new BufferAttribute(pos, 3));
    geometry.setIndex(idx);
    // Normals: the field gradient (smooth) or the triangle normals (flat).
    const total = pos.length / 3;
    if (options.flat) geometry.computeVertexNormals();
    else {
        const normals = new Float32Array(total * 3);
        const e = cell * 0.5;
        for (let v = 0; v < total; v++) {
            const x = pos[v * 3]!, y = pos[v * 3 + 1]!, z = pos[v * 3 + 2]!;
            const nxv = shape(x + e, y, z) - shape(x - e, y, z), nyv = shape(x, y + e, z) - shape(x, y - e, z), nzv = shape(x, y, z + e) - shape(x, y, z - e);
            const l = Math.hypot(nxv, nyv, nzv) || 1;
            normals[v * 3] = nxv / l; normals[v * 3 + 1] = nyv / l; normals[v * 3 + 2] = nzv / l;
        }
        geometry.setAttribute("normal", new BufferAttribute(normals, 3));
    }
    // Box projection uv (the dominant axis of the normal picks the plane), 1 uv unit per meter.
    const uv = new Float32Array(total * 2);
    const nor = geometry.getAttribute("normal")!;
    for (let v = 0; v < total; v++) {
        const ax = Math.abs(nor.getX(v)), ay = Math.abs(nor.getY(v)), az = Math.abs(nor.getZ(v));
        const x = pos[v * 3]!, y = pos[v * 3 + 1]!, z = pos[v * 3 + 2]!;
        if (ay >= ax && ay >= az) { uv[v * 2] = x; uv[v * 2 + 1] = z; } else if (ax >= az) { uv[v * 2] = z; uv[v * 2 + 1] = y; } else { uv[v * 2] = x; uv[v * 2 + 1] = y; }
    }
    geometry.setAttribute("uv", new BufferAttribute(uv, 2));
    void count;
    return geometry;
}
