import { DataTexture } from "../scene/texture";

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

/** Evaluates `fn` at the center of every texel and returns the texture.
 * @example const uv = bakeTexture(32, 32, (u, v) => [u, v, 0], { srgb: false });
 */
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

/** Makes a 2D function periodic with period `p` in u and v (the blend of four shifted samples): the texture tiles without a seam.
 * @example const value = tileable((x, y) => x * y, 0.1, 0.8, 1);
 */
export function tileable(fn: (x: number, y: number) => number, x: number, y: number, period: number): number {
    const u = x / period, v = y / period;
    return fn(x, y) * (1 - u) * (1 - v) + fn(x - period, y) * u * (1 - v) + fn(x, y - period) * (1 - u) * v + fn(x - period, y - period) * u * v;
}
