// Internal face-local polygon operations. Loops index the same table of metric XY coordinates.
import { NovaError } from "../errors";

/** Internal metric coordinate. */
type XY = readonly [number, number];

/** Include the source polygon when an edit cannot be represented. */
function invalid(face: number | null, reason: string): never {
    throw Object.assign(new NovaError("NV-GEOMETRY-0001", `${face === null ? "mesh" : `face ${face}`}: ${reason}`), { face, reason });
}

function turn(a: XY, b: XY, c: XY): number {
    return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

/** Twice the signed area, in square metres. */
function area2(poly: readonly XY[]): number {
    let area = 0;
    for (let i = 2; i < poly.length; i++) area += turn(poly[0], poly[i - 1], poly[i]);
    return area;
}

// Keep caller indices (outer, then holes). Reverse around corner 0 so seam placement is stable.
function outlineLoops(rings: readonly (readonly XY[])[]): number[][] {
    let offset = 0;
    return rings.map((ring, l) => {
        if (ring.length < 3) invalid(0, `loop ${l} needs at least three corners`);
        const ids = ring.map(([x, y], i) => {
            if (!Number.isFinite(x) || !Number.isFinite(y)) invalid(0, `non-finite corner ${i} of loop ${l}`);
            return offset++;
        });
        return (area2(ring) > 0) === (l === 0) ? ids : [ids[0], ...ids.slice(1).reverse()];
    });
}

/** Move every directed edge left by width metres, intersecting its neighbours at each corner. */
function offsetLoop(poly: readonly XY[], width: number, face: number): XY[] {
    const directions = poly.map(([x, y], i): XY => {
        const [u, v] = poly[(i + 1) % poly.length];
        const length = Math.hypot(u - x, v - y);
        if (!length) invalid(face, `zero length edge ${i}`);
        return [(u - x) / length, (v - y) / length];
    });
    const result = poly.map(([x, y], i): XY => {
        const [ax, ay] = directions[(i + poly.length - 1) % poly.length], [bx, by] = directions[i];
        const divisor = 1 + ax * bx + ay * by;
        if (divisor <= 1e-12) invalid(face, `reversed edges at corner ${i}`);
        return [x - (ay + by) * width / divisor, y + (ax + bx) * width / divisor];
    });
    for (const [i, [x, y]] of result.entries()) {
        const [u, v] = result[(i + 1) % result.length], [dx, dy] = directions[i];
        if ((u - x) * dx + (v - y) * dy <= 0) invalid(face, `offset ${width} m collapses edge ${i}`);
    }
    return result;
}

function contains(p: XY, ring: number[], points: XY[]): boolean {
    let inside = false;
    for (let i = 0; i < ring.length; i++) {
        const a = points[ring[i]], b = points[ring[(i + 1) % ring.length]];
        if ((a[1] > p[1]) !== (b[1] > p[1]) && (turn(a, b, p) > 0) === (b[1] > a[1])) inside = !inside;
    }
    return inside;
}

// Ear clipping can create long fans across narrow gaps. Improve only generated interior diagonals.
// The sum of cotangents opposite the shared edge is negative when the alternate diagonal improves
// the smaller angles. Keep the existing diagonal on near-ties and never move a boundary sample.
function improveDiagonals(points: XY[], triangles: number[], areaEps: number): void {
    const next = (i: number) => i%3 === 2 ? i-2 : i+1;
    const prev = (i: number) => i%3 === 0 ? i+2 : i-1;
    const mate = new Int32Array(triangles.length).fill(-1), pending: number[] = [];
    const open = new Map<string,number>();
    const pair = (i: number,j: number) => {
        mate[i] = j;
        if (j >= 0) { mate[j] = i; pending.push(i); }
    };
    for (let i = 0; i < triangles.length; i++) {
        const x = triangles[i], y = triangles[next(i)], j = open.get(`${y}:${x}`);
        if (j === undefined) open.set(`${x}:${y}`,i);
        else pair(i,j);
    }
    const dot = (a: XY,b: XY,c: XY) => (a[0]-c[0])*(b[0]-c[0]) + (a[1]-c[1])*(b[1]-c[1]);
    while (pending.length) {
        const i = pending.pop()!, j = mate[i];
        if (j < 0) continue;
        const k = next(i), l = prev(i), m = next(j), n = prev(j);
        const x = triangles[i], y = triangles[j], z = triangles[l], w = triangles[n];
        const a = points[x], b = points[y], c = points[z], d = points[w];
        if (turn(c,d,b) <= areaEps || turn(d,c,a) <= areaEps) continue;
        const acb = dot(a,b,c)/turn(a,b,c), adb = dot(a,b,d)/turn(b,a,d);
        if (acb+adb >= -1e-12*(1+Math.abs(acb)+Math.abs(adb))) continue;
        // (a,b,c) (b,a,d) -> (c,d,b) (d,c,a). Only the four exterior sides need revisiting.
        triangles[i] = z; triangles[k] = w; triangles[l] = y;
        triangles[j] = w; triangles[m] = z; triangles[n] = x;
        const p = mate[k], q = mate[l], r = mate[m], s = mate[n];
        pair(k,s); pair(l,p); pair(m,q); pair(n,r);
    }
}

/** Triangulate a CCW outer loop and disjoint CW holes. No coordinate welding or synthetic vertices. */
function triangulateFace(points: XY[], loops: number[][], face: number): number[] {
    let scale = 0;
    for (const [x, y] of points) scale = Math.max(scale, Math.abs(x), Math.abs(y));
    const eps = scale * 1e-10, areaEps = scale * scale * 1e-13;
    const orient = (a: XY, b: XY, c: XY): number => {
        const t = turn(a, b, c);
        return Math.abs(t) <= areaEps ? 0 : Math.sign(t);
    };
    // A long fan makes nearly every cap triangle overlap the other operand's bounds.
    // Split by index to keep most diagonals local. Strict left turns alone admit stars:
    // rays from corner 0 must also sweep once, in order, within the first half-plane.
    const ring = loops[0], n = ring.length;
    if (loops.length === 1 && n > 4 && ring.every((id, i) => {
        const a = points[id], b = points[ring[(i + 1) % n]], c = points[ring[(i + 2) % n]];
        return Math.hypot(b[0] - a[0], b[1] - a[1]) > eps && orient(a, b, c) > 0
            && (i < 2 || orient(points[ring[0]], points[ring[1]], a) > 0)
            && (i === 0 || i === n - 1 || orient(points[ring[0]], a, b) > 0);
    })) {
        const indices: number[] = [];
        const split = (a: number, b: number): void => {
            if (b - a < 2) return;
            const mid = Math.floor((a + b) / 2);
            indices.push(ring[a], ring[mid], ring[b]);
            split(a, mid);
            split(mid, b);
        };
        split(0, n - 1);
        return indices;
    }
    // Inclusive: touching, crossing and collinear overlap are all invalid between independent loops.
    const intersects = (a: XY, b: XY, c: XY, d: XY): boolean => {
        for (const k of [0, 1]) {
            if (Math.max(a[k], b[k]) + eps < Math.min(c[k], d[k]) || Math.max(c[k], d[k]) + eps < Math.min(a[k], b[k])) return false;
        }
        return orient(a, b, c) * orient(a, b, d) <= 0 && orient(c, d, a) * orient(c, d, b) <= 0;
    };
    const edges: [number, number][] = [];
    let area = 0;
    for (const [l, loop] of loops.entries()) {
        const signed = area2(loop.map(i => points[i]));
        if ((l === 0 ? signed : -signed) <= areaEps) invalid(face, `loop ${l} has zero area or wrong winding`);
        area += signed;
        for (const [i, a] of loop.entries()) {
            const b = loop[(i + 1) % loop.length], c = loop[(i + 2) % loop.length];
            const [x, y] = points[a], [u, v] = points[b], [w, z] = points[c];
            if (Math.hypot(u - x, v - y) <= eps) invalid(face, `collapsed edge at corner ${a}`);
            if (!orient(points[a], points[b], points[c]) && (u - x) * (w - u) + (v - y) * (z - v) < 0) invalid(face, `overlap at corner ${b}`);
            for (const [j, k] of edges) {
                if (a !== k && b !== j && intersects(points[a], points[b], points[j], points[k])) invalid(face, `intersecting edges ${a}-${b} and ${j}-${k}`);
            }
            edges.push([a, b]);
        }
    }
    const holes = loops.slice(1);
    for (const hole of holes) {
        const p = points[hole[0]];
        if (!contains(p, loops[0], points) || holes.some(other => other !== hole && contains(p, other, points))) {
            invalid(face, `hole at corner ${hole[0]} outside boundary or nested`);
        }
    }

    // Cut a visible bridge to the rightmost corner of each hole. Duplicate only the walk,
    // not vertex ids: the two bridge traversals must cancel in the final triangle incidence.
    let walk = [...loops[0]];
    const right = (hole: number[]) => hole.reduce((a, b) => points[a][0] >= points[b][0] ? a : b);
    holes.sort((a, b) => points[right(b)][0] - points[right(a)][0]);
    for (const hole of holes) {
        const h = right(hole), p = points[h];
        let at = -1, best = Infinity;
        for (const [i, v] of walk.entries()) {
            const q = points[v], dist = Math.hypot(q[0] - p[0], q[1] - p[1]);
            if (dist >= best || q[0] < p[0]) continue;
            const a = points[walk[(i + walk.length - 1) % walk.length]], b = points[walk[(i + 1) % walk.length]];
            const left = orient(a, q, p) > 0, next = orient(q, b, p) > 0;
            if (orient(a, q, b) >= 0 ? !(left && next) : !(left || next)) continue;
            if (edges.some(([j, k]) => {
                if (j === h || j === v || k === h || k === v) {
                    const r = points[j === h || j === v ? k : j];
                    return !orient(p, q, r) && (r[0] - p[0]) * (r[0] - q[0]) + (r[1] - p[1]) * (r[1] - q[1]) <= 0;
                }
                return intersects(p, q, points[j], points[k]);
            })) continue;
            at = i;
            best = dist;
        }
        if (at < 0) invalid(face, `no visible bridge for hole at corner ${h}`);
        edges.push([walk[at], h]);
        const start = hole.indexOf(h);
        walk = walk.slice(0, at + 1).concat(hole.slice(start), hole.slice(0, start), [h, walk[at]], walk.slice(at + 1));
    }

    const triangles: number[] = [];
    let sum = 0;
    while (walk.length >= 3) {
        const n = walk.length;
        for (let i = 0; i < n; i++) {
            const a = walk[(i + n - 1) % n], b = walk[i], c = walk[(i + 1) % n];
            const x = points[a], y = points[b], z = points[c];
            if (orient(x, y, z) <= 0) continue;
            if (walk.some(k => k !== a && k !== b && k !== c && orient(x, y, points[k]) >= 0 && orient(y, z, points[k]) >= 0 && orient(z, x, points[k]) >= 0)) continue;
            triangles.push(a, b, c);
            sum += turn(x, y, z);
            walk.splice(i, 1);
            break;
        }
        if (walk.length === n) invalid(face, "cannot triangulate without a degenerate triangle");
    }
    if (Math.abs(area - sum) > areaEps * triangles.length) invalid(face, "triangulation area mismatch");
    if (triangles.length > 6) improveDiagonals(points,triangles,areaEps);
    return triangles;
}

// Module-private helpers, not re-exported by nova/procgen.
export { type XY, area2, invalid, offsetLoop, outlineLoops, triangulateFace };
