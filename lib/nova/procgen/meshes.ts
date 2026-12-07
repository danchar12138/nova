// Procedural mesh builders: extrude a 2D outline, lathe (revolve) a profile, loft rings into a surface, sweep a tube along a path, grow plants from
// L-systems, and merge the pieces into one geometry. Every builder returns an ordinary BufferGeometry (position, normal, uv) with counter-clockwise
// front faces.
//
//   const roof = extrude([[-2, 0], [2, 0], [0, 1.4]], 6);                       // gable roof prism, 6 m long (along z)
//   const vase = lathe([[0.01, 0], [0.4, 0.1], [0.5, 0.5], [0.3, 0.9], [0.25, 1.0]], 24);
//   const tree = lsystemGeometry(lsystem("F", { F: "FF+[+F-F-F]-[-F+F+F]" }, 3), { angle: 25, length: 0.5, radius: 0.08 });

import { BufferAttribute, BufferGeometry } from "../scene/geometry";

type Vec2 = readonly [number, number];
type Vec3 = readonly [number, number, number];

/** Builds a geometry from raw arrays: smooth normals are computed when `normals` is omitted. */
function build(positions: number[], uvs: number[], indices: number[], normals?: number[]): BufferGeometry {
    const g = new BufferGeometry();
    g.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
    g.setAttribute("uv", new BufferAttribute(new Float32Array(uvs), 2));
    g.setIndex(indices);
    if (normals) g.setAttribute("normal", new BufferAttribute(new Float32Array(normals), 3));
    else g.computeVertexNormals();
    return g;
}

/** Signed area of a polygon (positive: counter-clockwise). */
function area(poly: readonly Vec2[]): number {
    let a = 0;
    for (let i = 0; i < poly.length; i++) { const p = poly[i]!, q = poly[(i + 1) % poly.length]!; a += p[0] * q[1] - q[0] * p[1]; }
    return a / 2;
}

/**
 * Ear clipping triangulation of a simple polygon (counter-clockwise); returns index triples into `poly`.
 *
 * @example
 * const triangles = triangulate([[0, 0], [2, 0], [2, 1], [0, 1]]);   // two index triples into the polygon
 */
export function triangulate(poly: readonly Vec2[]): number[] {
    const n = poly.length;
    const idx = Array.from({ length: n }, (_v, i) => i);
    if (area(poly) < 0) idx.reverse();
    const out: number[] = [];
    const cross = (a: Vec2, b: Vec2, c: Vec2): number => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    const inside = (p: Vec2, a: Vec2, b: Vec2, c: Vec2): boolean => cross(a, b, p) >= 0 && cross(b, c, p) >= 0 && cross(c, a, p) >= 0;
    let guard = n * n;
    while (idx.length > 3 && guard-- > 0) {
        let clipped = false;
        for (let i = 0; i < idx.length; i++) {
            const a = idx[(i + idx.length - 1) % idx.length]!, b = idx[i]!, c = idx[(i + 1) % idx.length]!;
            if (cross(poly[a]!, poly[b]!, poly[c]!) <= 1e-12) continue;
            let ear = true;
            for (const k of idx) if (k !== a && k !== b && k !== c && inside(poly[k]!, poly[a]!, poly[b]!, poly[c]!)) { ear = false; break; }
            if (!ear) continue;
            out.push(a, b, c);
            idx.splice(i, 1);
            clipped = true;
            break;
        }
        if (!clipped) break;
    }
    if (idx.length === 3) out.push(idx[0]!, idx[1]!, idx[2]!);
    return out;
}

/**
 * Extrudes a closed 2D outline (x, y) along +z for `depth` meters, with flat caps (ear clipping, so concave outlines work) and flat side faces.
 * The outline may run in either direction.
 */
export function extrude(outline: readonly Vec2[], depth: number, options: { caps?: boolean } = {}): BufferGeometry {
    const poly = area(outline) < 0 ? [...outline].reverse() : outline;
    const n = poly.length;
    const pos: number[] = [], uv: number[] = [], nor: number[] = [], idx: number[] = [];
    // Sides: one quad per edge with its own flat normal.
    let perimeter = 0;
    for (let i = 0; i < n; i++) {
        const a = poly[i]!, b = poly[(i + 1) % n]!;
        const dx = b[0] - a[0], dy = b[1] - a[1];
        const l = Math.hypot(dx, dy) || 1;
        const nx = dy / l, ny = -dx / l;
        const base = pos.length / 3;
        pos.push(a[0], a[1], 0, b[0], b[1], 0, b[0], b[1], depth, a[0], a[1], depth);
        uv.push(perimeter, 0, perimeter + l, 0, perimeter + l, depth, perimeter, depth);
        for (let k = 0; k < 4; k++) nor.push(nx, ny, 0);
        idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
        perimeter += l;
    }
    if (options.caps !== false) {
        const tri = triangulate(poly);
        for (const [z, nz] of [[0, -1], [depth, 1]] as const) {
            const base = pos.length / 3;
            for (const p of poly) { pos.push(p[0], p[1], z); uv.push(p[0], p[1]); nor.push(0, 0, nz); }
            for (let t = 0; t < tri.length; t += 3) {
                if (nz > 0) idx.push(base + tri[t]!, base + tri[t + 1]!, base + tri[t + 2]!);
                else idx.push(base + tri[t]!, base + tri[t + 2]!, base + tri[t + 1]!);
            }
        }
    }
    return build(pos, uv, idx, nor);
}

/** Revolves a profile of (radius, height) points around the y axis (`segments` around). Points run bottom to top; smooth normals. */
export function lathe(profile: readonly Vec2[], segments = 24, options: { phiStart?: number; phiLength?: number } = {}): BufferGeometry {
    const start = options.phiStart ?? 0, length = options.phiLength ?? Math.PI * 2;
    const pos: number[] = [], uv: number[] = [], idx: number[] = [];
    const rows = profile.length;
    for (let s = 0; s <= segments; s++) {
        const a = start + (s / segments) * length;
        const c = Math.cos(a), sn = Math.sin(a);
        for (let r = 0; r < rows; r++) {
            const p = profile[r]!;
            pos.push(p[0] * sn, p[1], p[0] * c);
            uv.push(s / segments, r / Math.max(1, rows - 1));
        }
    }
    for (let s = 0; s < segments; s++) {
        for (let r = 0; r < rows - 1; r++) {
            const a = s * rows + r, b = (s + 1) * rows + r;
            idx.push(a, b, a + 1, a + 1, b, b + 1);
        }
    }
    return build(pos, uv, idx);
}

/**
 * Lofts a surface through rings of the same number of points (each ring is a list of 3D points around the cross section, all in the same direction).
 * `closed` joins the last point of every ring to its first.
 *
 * @example
 * const ring = (y: number, r: number): [number, number, number][] => Array.from({ length: 8 }, (_, i) => [Math.cos(i * Math.PI / 4) * r, y, Math.sin(i * Math.PI / 4) * r]);
 * const vase = loft([ring(0, 0.5), ring(1, 0.3), ring(2, 0.45)]);
 */
export function loft(rings: readonly (readonly Vec3[])[], options: { closed?: boolean; caps?: boolean } = {}): BufferGeometry {
    const closed = options.closed ?? true;
    const m = rings[0]!.length;
    const pos: number[] = [], uv: number[] = [], idx: number[] = [];
    const cols = closed ? m + 1 : m;
    for (let r = 0; r < rings.length; r++) {
        for (let c = 0; c < cols; c++) {
            const p = rings[r]![c % m]!;
            pos.push(p[0], p[1], p[2]);
            uv.push(c / (cols - 1 || 1), r / Math.max(1, rings.length - 1));
        }
    }
    for (let r = 0; r < rings.length - 1; r++) {
        for (let c = 0; c < cols - 1; c++) {
            const a = r * cols + c, b = (r + 1) * cols + c;
            idx.push(a, b, a + 1, a + 1, b, b + 1);
        }
    }
    if (options.caps && closed) {
        for (const ring of [0, rings.length - 1]) {
            const center = rings[ring]!.reduce((s, p) => [s[0] + p[0] / m, s[1] + p[1] / m, s[2] + p[2] / m] as [number, number, number], [0, 0, 0] as [number, number, number]);
            const base = pos.length / 3;
            pos.push(center[0], center[1], center[2]);
            uv.push(0.5, 0.5);
            for (let c = 0; c < m; c++) { const p = rings[ring]![c]!; pos.push(p[0], p[1], p[2]); uv.push(0.5, 0.5); }
            for (let c = 0; c < m; c++) {
                const p = base + 1 + c, q = base + 1 + ((c + 1) % m);
                if (ring === 0) idx.push(base, p, q); else idx.push(base, q, p);
            }
        }
    }
    return build(pos, uv, idx);
}

/** Sweeps a circle along a polyline: `radius` is a number or a function of the position along the path (0..1). Caps are closed. */
export function tube(path: readonly Vec3[], radius: number | ((t: number) => number), sides = 8): BufferGeometry {
    const rings: Vec3[][] = [];
    let up: Vec3 = [0, 1, 0];
    const norm = (v: Vec3): Vec3 => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
    const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    for (let i = 0; i < path.length; i++) {
        const prev = path[Math.max(0, i - 1)]!, next = path[Math.min(path.length - 1, i + 1)]!;
        const tangent = norm([next[0] - prev[0], next[1] - prev[1], next[2] - prev[2]]);
        if (Math.abs(tangent[0] * up[0] + tangent[1] * up[1] + tangent[2] * up[2]) > 0.98) up = Math.abs(tangent[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0];
        const side = norm(cross(tangent, up));
        const top = norm(cross(side, tangent));
        up = top;
        const r = typeof radius === "number" ? radius : radius(i / Math.max(1, path.length - 1));
        const ring: Vec3[] = [];
        for (let s = 0; s < sides; s++) {
            const a = (s / sides) * Math.PI * 2, c = Math.cos(a) * r, sn = Math.sin(a) * r;
            ring.push([path[i]![0] + side[0] * c + top[0] * sn, path[i]![1] + side[1] * c + top[1] * sn, path[i]![2] + side[2] * c + top[2] * sn]);
        }
        rings.push(ring);
    }
    return loft(rings, { closed: true, caps: true });
}

/** Rewrites `axiom` `iterations` times with the production `rules` (a character without a rule stays as it is). */
export function lsystem(axiom: string, rules: Record<string, string>, iterations: number): string {
    let s = axiom;
    for (let i = 0; i < iterations; i++) {
        let out = "";
        for (const ch of s) out += rules[ch] ?? ch;
        s = out;
        if (s.length > 2_000_000) throw new Error("lsystem: the string grew beyond 2 million symbols");
    }
    return s;
}

/** Options of {@link lsystemGeometry}. */
export interface TurtleOptions {
    /** Turn angle for + - & ^ \ / in degrees (default 25). */
    angle?: number;
    /** Length of one F step, meters (default 1). */
    length?: number;
    /** Branch radius at the start, meters (default 0.05). */
    radius?: number;
    /** Radius multiplier per nesting level of [ ] (default 0.75). */
    taper?: number;
    /** Length multiplier per nesting level (default 0.9). */
    shrink?: number;
    /** Sides of the branch tubes (default 6). */
    sides?: number;
    /** Seeded random variation of the angle, 0..1 (default 0). */
    jitter?: number;
    seed?: number;
}

/** Result of interpreting an L-system string: the branch segments and the places where a leaf symbol `L` was found. */
export interface TurtleResult {
    segments: { from: Vec3; to: Vec3; radius: number }[];
    leaves: { position: Vec3; direction: Vec3 }[];
}

/**
 * Interprets an L-system string with a 3D turtle: F draws, f moves, + - turn (yaw), & ^ pitch, \ / roll, [ ] push and pop, L marks a leaf.
 *
 * @example
 * const { segments, leaves } = turtle(lsystem("F", { F: "F[+F]F[-F]F" }, 2), { angle: 25, length: 0.5 });
 */
export function turtle(program: string, options: TurtleOptions = {}): TurtleResult {
    const angle = ((options.angle ?? 25) * Math.PI) / 180, taper = options.taper ?? 0.75, shrink = options.shrink ?? 0.9, jitter = options.jitter ?? 0;
    let seed = (options.seed ?? 1) >>> 0 || 1;
    const rand = (): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    // Orientation as three axes: heading H, left L, up U (start pointing up the y axis).
    type State = { p: [number, number, number]; h: [number, number, number]; l: [number, number, number]; u: [number, number, number]; r: number; len: number };
    let st: State = { p: [0, 0, 0], h: [0, 1, 0], l: [-1, 0, 0], u: [0, 0, 1], r: options.radius ?? 0.05, len: options.length ?? 1 };
    const stack: State[] = [];
    const rot = (a: [number, number, number], b: [number, number, number], t: number): [[number, number, number], [number, number, number]] => {
        const c = Math.cos(t), s = Math.sin(t);
        return [[a[0] * c + b[0] * s, a[1] * c + b[1] * s, a[2] * c + b[2] * s], [b[0] * c - a[0] * s, b[1] * c - a[1] * s, b[2] * c - a[2] * s]];
    };
    const out: TurtleResult = { segments: [], leaves: [] };
    const turn = (sign: number): number => sign * angle * (1 + (rand() * 2 - 1) * jitter);
    for (const ch of program) {
        switch (ch) {
            case "F": case "f": {
                const to: [number, number, number] = [st.p[0] + st.h[0] * st.len, st.p[1] + st.h[1] * st.len, st.p[2] + st.h[2] * st.len];
                if (ch === "F") out.segments.push({ from: st.p, to, radius: st.r });
                st = { ...st, p: to };
                break;
            }
            case "+": case "-": { const [h, l] = rot(st.h, st.l, turn(ch === "+" ? 1 : -1)); st = { ...st, h, l }; break; }
            case "&": case "^": { const [h, u] = rot(st.h, st.u, turn(ch === "&" ? 1 : -1)); st = { ...st, h, u }; break; }
            case "\\": case "/": { const [l, u] = rot(st.l, st.u, turn(ch === "\\" ? 1 : -1)); st = { ...st, l, u }; break; }
            case "[": stack.push(st); st = { ...st, r: st.r * taper, len: st.len * shrink }; break;
            case "]": st = stack.pop() ?? st; break;
            case "L": out.leaves.push({ position: st.p, direction: st.h }); break;
            default: break;
        }
    }
    return out;
}

/** Builds the branches of an L-system string as one geometry (tubes) and returns the leaf placements. */
export function lsystemGeometry(program: string, options: TurtleOptions = {}): BufferGeometry & { leaves: TurtleResult["leaves"] } {
    const result = turtle(program, options);
    const sides = options.sides ?? 6;
    const parts = result.segments.map((s) => tube([s.from, s.to], (t) => s.radius * (1 - 0.25 * t), sides));
    const merged = mergeGeometries(parts) as BufferGeometry & { leaves: TurtleResult["leaves"] };
    merged.leaves = result.leaves;
    return merged;
}

/** Concatenates geometries (position, normal and uv are copied; all inputs need those attributes). */
export function mergeGeometries(geometries: readonly BufferGeometry[]): BufferGeometry {
    const out = new BufferGeometry();
    if (geometries.length === 0) return out;
    let vertices = 0, indices = 0;
    for (const g of geometries) { vertices += g.vertexCount; indices += g.indexCount; }
    const pos = new Float32Array(vertices * 3), nor = new Float32Array(vertices * 3), uv = new Float32Array(vertices * 2);
    const idx = new Uint32Array(indices);
    let vo = 0, io = 0;
    for (const g of geometries) {
        const p = g.getAttribute("position")!, n = g.getAttribute("normal"), t = g.getAttribute("uv");
        pos.set(p.array as Float32Array, vo * 3);
        if (n) nor.set(n.array as Float32Array, vo * 3);
        if (t) uv.set(t.array as Float32Array, vo * 2);
        if (g.index) for (let i = 0; i < g.index.count; i++) idx[io + i] = g.index.array[i]! + vo;
        else for (let i = 0; i < g.vertexCount; i++) idx[io + i] = vo + i;
        vo += g.vertexCount;
        io += g.indexCount;
    }
    out.setAttribute("position", new BufferAttribute(pos, 3));
    out.setAttribute("normal", new BufferAttribute(nor, 3));
    out.setAttribute("uv", new BufferAttribute(uv, 2));
    out.setIndex(new BufferAttribute(idx, 1));
    return out;
}
