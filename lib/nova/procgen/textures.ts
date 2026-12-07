// Procedural textures baked on the CPU: any function of (u, v) becomes a DataTexture, plus ready made seamless patterns (bricks, planks, roof tiles, stone,
// grass, plaster, dirt) and the masks that procedural materials are built from (wear, noise layering). For the GPU side see lib/shaders/nova/procmat.slang.
//
//   const brick = bakeTexture(256, 256, (u, v) => patterns.bricks(u, v, { seed: 2 }));
//   const material = new MeshStandardMaterial({ map: brick });

import { DataTexture } from "../scene/texture";
import { fbm3, perlin3, value3, worley3 } from "./noise";

/** A color 0..1 (linear or sRGB depending on how the texture is tagged). */
export type RGB = readonly [number, number, number];
/** What {@link bakeTexture} calls for every texel; u and v run 0..1. */
export type TexelFn = (u: number, v: number) => RGB | readonly [number, number, number, number];

/** Options of {@link bakeTexture}. */
export interface BakeOptions {
    /** The pixels hold sRGB colors (default true; use false for normal maps, roughness, masks). */
    srgb?: boolean;
    /** Wrap mode (default "repeat"). */
    wrap?: "repeat" | "clamp";
}

/** Evaluates `fn` at the center of every texel and returns the texture. */
export function bakeTexture(width: number, height: number, fn: TexelFn, options: BakeOptions = {}): DataTexture {
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const c = fn((x + 0.5) / width, (y + 0.5) / height);
            const o = (y * width + x) * 4;
            data[o] = Math.max(0, Math.min(255, Math.round(c[0] * 255)));
            data[o + 1] = Math.max(0, Math.min(255, Math.round(c[1] * 255)));
            data[o + 2] = Math.max(0, Math.min(255, Math.round(c[2] * 255)));
            data[o + 3] = Math.max(0, Math.min(255, Math.round((c.length > 3 ? (c[3] as number) : 1) * 255)));
        }
    }
    const tex = new DataTexture(data, width, height);
    tex.colorSpace = options.srgb === false ? "linear" : "srgb";
    const wrap = options.wrap ?? "repeat";
    tex.wrapS = tex.wrapT = wrap as never;
    return tex;
}

/** Makes a 2D function periodic with period `p` in u and v (the blend of four shifted samples): the texture tiles without a seam. */
export function tileable(fn: (x: number, y: number) => number, x: number, y: number, period: number): number {
    const u = x / period, v = y / period;
    return fn(x, y) * (1 - u) * (1 - v) + fn(x - period, y) * u * (1 - v) + fn(x, y - period) * (1 - u) * v + fn(x - period, y - period) * u * v;
}

const mix = (a: RGB, b: RGB, t: number): [number, number, number] => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));
const smoothstep = (a: number, b: number, x: number): number => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };

/**
 * Wear mask 0..1: high on edges-like noise ridges, for scuffed paint and worn stone. `amount` 0..1 sets how much is worn.
 *
 * @example
 * const wear = wearMask(u, v, 0.4, 3);   // 0..1: mix in the worn color where it is high
 */
export function wearMask(u: number, v: number, amount: number, seed = 0): number {
    const n = tileable((x, y) => fbm3(x * 6, y * 6, 0, { seed, octaves: 4 }), u, v, 1) * 0.5 + 0.5;
    const grain = value3(u * 64, v * 64, 0, seed + 5) * 0.5 + 0.5;
    return smoothstep(1 - amount, 1 - amount + 0.15, n * 0.8 + grain * 0.2);
}

/** Ready made seamless patterns: each returns a color for (u, v) in 0..1 that tiles. Parameters: `seed` and pattern specific counts. */
export const patterns = {
    bricks(u: number, v: number, o: { rows?: number; columns?: number; mortar?: number; seed?: number; brick?: RGB; mortarColor?: RGB } = {}): [number, number, number] {
        const rows = o.rows ?? 8, cols = o.columns ?? 4, mortar = o.mortar ?? 0.06, seed = o.seed ?? 0;
        const row = Math.floor(v * rows), shift = row % 2 === 0 ? 0 : 0.5;
        const bu = (u * cols + shift) % 1, bv = (v * rows) % 1;
        const id = Math.floor(u * cols + shift) % cols;
        const edge = Math.min(bu, 1 - bu, bv * 1.8, (1 - bv) * 1.8);
        const tint = value3(id * 1.7, row * 2.3, 0, seed) * 0.5 + 0.5;
        const base = mix(o.brick ?? [0.55, 0.24, 0.17], [0.7, 0.35, 0.24], tint);
        const grain = fbm3(u * cols * 12, v * rows * 12, 0, { seed: seed + 1, octaves: 3 }) * 0.08;
        const body: [number, number, number] = [base[0] + grain, base[1] + grain, base[2] + grain];
        return mix(body, o.mortarColor ?? [0.62, 0.6, 0.56], 1 - smoothstep(mortar * 0.5, mortar, edge));
    },
    planks(u: number, v: number, o: { planks?: number; seed?: number; light?: RGB; dark?: RGB } = {}): [number, number, number] {
        const n = o.planks ?? 6, seed = o.seed ?? 0;
        const id = Math.floor(v * n), local = (v * n) % 1;
        const tone = value3(id * 3.1, 0, 0, seed) * 0.5 + 0.5;
        const grain = Math.sin((u * 8 + value3(u * 3, id, 0, seed + 2) * 2.5 + id * 1.3) * Math.PI * 2) * 0.5 + 0.5;
        const base = mix(o.dark ?? [0.36, 0.22, 0.12], o.light ?? [0.55, 0.38, 0.22], tone * 0.6 + grain * 0.4);
        const gap = 1 - smoothstep(0.0, 0.05, Math.min(local, 1 - local));
        return mix(base, [0.1, 0.06, 0.04], gap * 0.85);
    },
    roofTiles(u: number, v: number, o: { rows?: number; columns?: number; seed?: number; color?: RGB } = {}): [number, number, number] {
        const rows = o.rows ?? 10, cols = o.columns ?? 8, seed = o.seed ?? 0;
        const row = Math.floor(v * rows), shift = row % 2 === 0 ? 0 : 0.5;
        const tu = (u * cols + shift) % 1, tv = (v * rows) % 1;
        const id = Math.floor(u * cols + shift);
        const tint = value3(id * 2.1, row * 1.7, 0, seed) * 0.5 + 0.5;
        const base = mix(o.color ?? [0.55, 0.2, 0.14], [0.72, 0.3, 0.2], tint);
        const rounded = 1 - smoothstep(0.55, 1, tv) * 0.5 - (1 - smoothstep(0, 0.08, Math.min(tu, 1 - tu))) * 0.35;
        return [base[0] * rounded, base[1] * rounded, base[2] * rounded];
    },
    stone(u: number, v: number, o: { scale?: number; seed?: number; light?: RGB; dark?: RGB } = {}): [number, number, number] {
        const s = o.scale ?? 6, seed = o.seed ?? 0;
        const w = tileable((x, y) => worley3(x * s, y * s, 0, seed).f1, u, v, 1);
        const w2 = tileable((x, y) => { const k = worley3(x * s, y * s, 0, seed); return k.f2 - k.f1; }, u, v, 1);
        const base = mix(o.dark ?? [0.34, 0.33, 0.32], o.light ?? [0.62, 0.6, 0.57], clamp01(w * 1.3));
        const crack = 1 - smoothstep(0.02, 0.09, w2);
        const m = mix(base, [0.12, 0.12, 0.12], crack * 0.8);
        const g = tileable((x, y) => perlin3(x * 40, y * 40, 0, seed + 3), u, v, 1) * 0.04;
        return [m[0] + g, m[1] + g, m[2] + g];
    },
    grass(u: number, v: number, o: { seed?: number; a?: RGB; b?: RGB } = {}): [number, number, number] {
        const seed = o.seed ?? 0;
        const patch = tileable((x, y) => fbm3(x * 5, y * 5, 0, { seed, octaves: 4 }), u, v, 1) * 0.5 + 0.5;
        const fine = tileable((x, y) => value3(x * 64, y * 64, 0, seed + 4), u, v, 1) * 0.5 + 0.5;
        return mix(o.a ?? [0.22, 0.42, 0.14], o.b ?? [0.4, 0.58, 0.2], clamp01(patch * 0.8 + fine * 0.3 - 0.1));
    },
    plaster(u: number, v: number, o: { seed?: number; color?: RGB } = {}): [number, number, number] {
        const seed = o.seed ?? 0, c = o.color ?? [0.86, 0.8, 0.68];
        const n = tileable((x, y) => fbm3(x * 10, y * 10, 0, { seed, octaves: 4 }), u, v, 1) * 0.06 + tileable((x, y) => value3(x * 90, y * 90, 0, seed + 1), u, v, 1) * 0.025;
        return [c[0] + n, c[1] + n, c[2] + n];
    },
    dirt(u: number, v: number, o: { seed?: number } = {}): [number, number, number] {
        const seed = o.seed ?? 0;
        const n = tileable((x, y) => fbm3(x * 7, y * 7, 0, { seed, octaves: 5 }), u, v, 1) * 0.5 + 0.5;
        const pebbles = 1 - smoothstep(0.05, 0.14, tileable((x, y) => worley3(x * 22, y * 22, 0, seed + 2).f1, u, v, 1));
        return mix(mix([0.3, 0.22, 0.14], [0.5, 0.38, 0.24], n), [0.55, 0.52, 0.48], pebbles * 0.5);
    },
};
