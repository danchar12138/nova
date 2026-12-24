import { BufferAttribute, BufferGeometry } from "../scene/geometry";
import { tube } from "./surfaces";
export * from "./surfaces";

type Vec3 = readonly [number, number, number];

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
