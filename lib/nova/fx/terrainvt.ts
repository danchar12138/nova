// The terrain's GPU virtual texture (Q9, ADR 0032): draws the pages of the terrain colour (the Slang port of `terrainColor`) into the RGBA8 page pool
// of the generated virtual texture system (lib/nova/render/vtex.ts) when the feedback pass asks for them.
import { BufferUsage, ComputePipeline, GpuBuffer, GpuTexture, createBuffer, createComputePipeline } from "../gpu";
import type { VirtualTextureGenerator } from "../scene/virtualtexture";
import type { TerrainHeight } from "./terrain";

const PAGE = 128;
const BORDER = 8;
const TILE = 144;

/**
 * Generates the pages of a terrain colour virtual texture of `texels` x `texels` (a power of two from 128) covering the whole terrain. `Terrain({ virtualTexture: true })` creates one; it is not meant to be constructed by games.
 *
 * @example
 * const terrain = new Terrain({ size: 4000, virtualTexture: true });   // draws pages with a TerrainPageGenerator
 * console.log(terrain.virtualTexture?.generator);
 */
export class TerrainPageGenerator implements VirtualTextureGenerator {
    private pipeline: ComputePipeline | null = null;
    private grid: GpuBuffer | null = null;
    private readonly seed: number;
    /** Pages generated so far. */
    generated = 0;

    constructor(private readonly height: TerrainHeight, readonly texels: number, private readonly colorSeed: number) {
        this.seed = colorSeed;
    }

    generate(level: number, x: number, y: number, pool: GpuTexture, tileX: number, tileY: number): void {
        this.pipeline ??= createComputePipeline({ file: "nova/terrain_vt.slang", entry: "main", name: "terrain virtual texture pages" });
        if (!this.grid) {
            const data = this.height.gridData;
            this.grid = createBuffer({ size: data.byteLength, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "terrain heightmap" });
            this.grid.write(data, 0);
        }
        const h = this.height;
        const texel = h.size / Math.max(1, this.texels >> level);
        const half = h.size / 2;
        // The page covers texels [x * 128, x * 128 + 128) of its level; the tile starts BORDER texels before that.
        const ox = -half + (x * PAGE - BORDER + 0.5) * texel, oz = -half + (y * PAGE - BORDER + 0.5) * texel;
        this.pipeline.dispatchThreads({
            pool: pool.uav, grid: this.grid, origin: [ox, oz], texel, tileOrigin: [tileX, tileY], res: h.gridRes, cell: h.gridCell, half,
            seed: this.seed, heightScale: h.heightScale, detail: texel <= 1 ? 1 : 0, pad: 0,
        }, [TILE, TILE]);
        this.generated++;
    }

    /** The always resident tail: a 64 x 64 image of the terrain colour with its 7 mip levels, RGBA8 (21844 bytes). */
    tail(): Uint8Array {
        const n = 64;
        const levels: Uint8Array[] = [];
        const top = new Uint8Array(n * n * 4);
        const h = this.height;
        for (let j = 0; j < n; j++) {
            for (let i = 0; i < n; i++) {
                const x = -h.size / 2 + ((i + 0.5) / n) * h.size, z = -h.size / 2 + ((j + 0.5) / n) * h.size;
                const c = this.colorAt(x, z);
                const o = (j * n + i) * 4;
                top[o] = Math.round(c[0] * 255); top[o + 1] = Math.round(c[1] * 255); top[o + 2] = Math.round(c[2] * 255); top[o + 3] = 255;
            }
        }
        levels.push(top);
        for (let l = 1; l < 7; l++) {
            const src = levels[l - 1]!, sn = n >> (l - 1), dn = n >> l;
            const dst = new Uint8Array(dn * dn * 4);
            for (let j = 0; j < dn; j++) for (let i = 0; i < dn; i++) for (let k = 0; k < 4; k++) {
                const a = src[((2 * j) * sn + 2 * i) * 4 + k]!, b = src[((2 * j) * sn + 2 * i + 1) * 4 + k]!, c = src[((2 * j + 1) * sn + 2 * i) * 4 + k]!, d = src[((2 * j + 1) * sn + 2 * i + 1) * 4 + k]!;
                dst[(j * dn + i) * 4 + k] = (a + b + c + d + 2) >> 2;
            }
            levels.push(dst);
        }
        const out = new Uint8Array(levels.reduce((s, l) => s + l.length, 0));
        let at = 0;
        for (const l of levels) { out.set(l, at); at += l.length; }
        return out;
    }

    /** Colour at a position as the CPU rules give it (used for the tail). */
    private colorAt: (x: number, z: number) => [number, number, number] = () => [0.4, 0.4, 0.4];

    /** @internal Wires the CPU colour function (terrain.ts owns the rules). */
    useColor(f: (x: number, z: number) => [number, number, number]): this {
        this.colorAt = f;
        return this;
    }

    dispose(): void {
        this.grid?.dispose();
        this.grid = null;
    }
}
