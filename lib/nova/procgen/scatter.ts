// Scattering and placement rules: Poisson disk sampling, and rule based placement of things on a height field (trees on slopes below the snow line, rocks
// near water, houses on flat ground ...). Deterministic for a seed.
//
//   const spots = scatter({ area: [-200, -200, 200, 200], spacing: 6, seed: 3, height: (x, z) => terrain.heightAt(x, z),
//                           rules: [{ name: "tree", minHeight: 2, maxSlope: 0.5, density: (x, z) => 0.5 + 0.5 * noise.perlin2(x * 0.01, z * 0.01) }] });

import { Random } from "../random";

/** A point set sample from {@link poissonDisk}. */
export type Point2 = [number, number];

/** Bridson's Poisson disk sampling (泊松盘采样) places irregular points in a rectangle (矩形内随机采样，任意两点保留最小间距) [0, width] x [0, height].
 * A repeatable seed controls placement. The minimum gap between points is `minDistance`.
 * @example const points = poissonDisk(2, 2, 0.1);
 */
export function poissonDisk(width: number, height: number, minDistance: number, seed = 1, maxPoints = 200000, attempts = 24): Point2[] {
    const rng = new Random(seed);
    const cell = minDistance / Math.SQRT2;
    const gw = Math.max(1, Math.ceil(width / cell)), gh = Math.max(1, Math.ceil(height / cell));
    const grid = new Int32Array(gw * gh).fill(-1);
    const points: Point2[] = [];
    const active: number[] = [];
    const add = (p: Point2): void => {
        points.push(p);
        active.push(points.length - 1);
        grid[Math.min(gh - 1, Math.floor(p[1] / cell)) * gw + Math.min(gw - 1, Math.floor(p[0] / cell))] = points.length - 1;
    };
    add([rng.next() * width, rng.next() * height]);
    while (active.length > 0 && points.length < maxPoints) {
        const ai = Math.floor(rng.next() * active.length);
        const base = points[active[ai]!]!;
        let found = false;
        for (let k = 0; k < attempts && !found; k++) {
            const a = rng.next() * Math.PI * 2, r = minDistance * (1 + rng.next());
            const p: Point2 = [base[0] + Math.cos(a) * r, base[1] + Math.sin(a) * r];
            if (p[0] < 0 || p[1] < 0 || p[0] >= width || p[1] >= height) continue;
            const gx = Math.floor(p[0] / cell), gy = Math.floor(p[1] / cell);
            let ok = true;
            for (let y = Math.max(0, gy - 2); y <= Math.min(gh - 1, gy + 2) && ok; y++) {
                for (let x = Math.max(0, gx - 2); x <= Math.min(gw - 1, gx + 2); x++) {
                    const q = grid[y * gw + x]!;
                    if (q >= 0 && Math.hypot(points[q]![0] - p[0], points[q]![1] - p[1]) < minDistance) { ok = false; break; }
                }
            }
            if (ok) { add(p); found = true; }
        }
        if (!found) { active[ai] = active[active.length - 1]!; active.pop(); }
    }
    return points;
}

/** One placement rule of {@link scatter}. */
export interface ScatterRule {
    name: string;
    /** Relative chance among the rules that accept a point (default 1). */
    weight?: number;
    /** Accepted ground height range and steepest slope (1 - normal.y; 0 flat, 1 vertical). */
    minHeight?: number;
    maxHeight?: number;
    maxSlope?: number;
    minSlope?: number;
    /** Probability 0..1 of keeping the point at (x, z) (default 1): put a noise here for forests that form groves. */
    density?: (x: number, z: number) => number;
    /** Extra test; return false to reject the point. */
    accept?: (x: number, z: number, y: number) => boolean;
    /** Scale range (default 1). */
    scale?: readonly [number, number];
    /** Random turn about the vertical axis (default true). */
    randomYaw?: boolean;
    /** Tilt the up vector toward the ground normal by this fraction 0..1 (default 0). */
    alignToGround?: number;
}

/** A placement produced by {@link scatter}. */
export interface Placement {
    rule: string;
    position: [number, number, number];
    yaw: number;
    scale: number;
    normal: [number, number, number];
}

/** Options of {@link scatter}. */
export interface ScatterOptions {
    /** Rectangle [minX, minZ, maxX, maxZ]. */
    area: readonly [number, number, number, number];
    /** Closest distance between two placements, meters. */
    spacing: number;
    seed?: number;
    /** Ground height at (x, z); default flat at 0. */
    height?: (x: number, z: number) => number;
    rules: readonly ScatterRule[];
    /** Placements that must stay clear: [x, z, radius]. */
    exclude?: readonly (readonly [number, number, number])[];
}

/** Scatter objects such as trees on slopes (按坡度和海拔散布). Filter Poisson disk points by height, slope, density and custom rules, then assign scale and yaw. */
export function scatter(options: ScatterOptions): Placement[] {
    const [x0, z0, x1, z1] = options.area;
    const heightAt = options.height ?? ((): number => 0);
    const seed = options.seed ?? 1;
    const rng = new Random(seed * 7919 + 13);
    const out: Placement[] = [];
    const e = Math.max(0.25, options.spacing * 0.25);
    for (const [px, pz] of poissonDisk(x1 - x0, z1 - z0, options.spacing, seed)) {
        const x = x0 + px, z = z0 + pz;
        if (options.exclude?.some(([cx, cz, r]) => Math.hypot(x - cx, z - cz) < r)) continue;
        const y = heightAt(x, z);
        const dx = heightAt(x + e, z) - heightAt(x - e, z), dz = heightAt(x, z + e) - heightAt(x, z - e);
        const nl = Math.hypot(dx / (2 * e), 1, dz / (2 * e));
        const normal: [number, number, number] = [-dx / (2 * e) / nl, 1 / nl, -dz / (2 * e) / nl];
        const slope = 1 - normal[1];
        const ok = options.rules.filter((r) =>
            (r.minHeight === undefined || y >= r.minHeight) && (r.maxHeight === undefined || y <= r.maxHeight) &&
            (r.maxSlope === undefined || slope <= r.maxSlope) && (r.minSlope === undefined || slope >= r.minSlope) &&
            (r.accept === undefined || r.accept(x, z, y)));
        if (ok.length === 0) continue;
        let total = 0;
        for (const r of ok) total += r.weight ?? 1;
        let pick = rng.next() * total;
        let rule = ok[0]!;
        for (const r of ok) { pick -= r.weight ?? 1; if (pick <= 0) { rule = r; break; } }
        if (rule.density && rng.next() > rule.density(x, z)) continue;
        const [smin, smax] = rule.scale ?? [1, 1];
        out.push({ rule: rule.name, position: [x, y, z], yaw: rule.randomYaw === false ? 0 : rng.next() * Math.PI * 2, scale: smin + (smax - smin) * rng.next(), normal: rule.alignToGround ? normal : [0, 1, 0] });
    }
    return out;
}
