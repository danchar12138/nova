// Procedural terrain (PLAN 12.15, P12): a quadtree of chunk meshes (clipmap-like level of detail: every chunk has 64 x 64 cells, a chunk twice as
// big is twice as coarse and sits twice as far away) built from a heightfield that is a pure function of the position (`TerrainHeight`), so physics,
// vegetation placement and rendering agree. The albedo is a "runtime virtual texture": every chunk gets its own texture generated from height, slope
// and noise (sand, grass, dirt, rock, snow blended by rules) a few chunks per frame, with a shared tiling detail normal map on top. Chunks have
// skirts against cracks between levels. The terrain works in all render modes because chunks are ordinary meshes.
import { Color } from "../math";
import type { WorldMaps } from "./worldmaps";
import { BufferAttribute, BufferGeometry } from "../scene/geometry";
import { MeshStandardMaterial } from "../scene/material";
import { Mesh } from "../scene/mesh";
import { Object3D } from "../scene/object3d";
import { DataTexture, Texture } from "../scene/texture";
import { VirtualTexture } from "../scene/virtualtexture";
import type { Camera } from "../scene/camera";
import { TerrainPageGenerator } from "./terrainvt";

function hash2(ix: number, iz: number, seed: number): number {
    let h = Math.imul(ix, 374761393) ^ Math.imul(iz, 668265263) ^ Math.imul(seed, 2147483647);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
}

function valueNoise(x: number, z: number, seed: number): number {
    const ix = Math.floor(x), iz = Math.floor(z);
    const fx = x - ix, fz = z - iz;
    const ux = fx * fx * (3 - 2 * fx), uz = fz * fz * (3 - 2 * fz);
    const a = hash2(ix, iz, seed), b = hash2(ix + 1, iz, seed), c = hash2(ix, iz + 1, seed), d = hash2(ix + 1, iz + 1, seed);
    return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}

function fbm(x: number, z: number, octaves: number, seed: number): number {
    let sum = 0, amp = 0.5, norm = 0;
    for (let i = 0; i < octaves; i++) {
        sum += valueNoise(x, z, seed + i * 31) * amp;
        norm += amp;
        x = x * 2.03 + 17.1;
        z = z * 2.03 + 5.3;
        amp *= 0.5;
    }
    return sum / norm;
}

function ridged(x: number, z: number, octaves: number, seed: number): number {
    let sum = 0, amp = 0.5, norm = 0;
    for (let i = 0; i < octaves; i++) {
        const n = 1 - Math.abs(valueNoise(x, z, seed + i * 17) * 2 - 1);
        sum += n * n * amp;
        norm += amp;
        x = x * 2.1 + 3.7;
        z = z * 2.1 + 11.9;
        amp *= 0.5;
    }
    return sum / norm;
}

const smoothstep = (a: number, b: number, x: number): number => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

/** Options of {@link TerrainHeight} and {@link Terrain}. */
export interface TerrainOptions {
    /** Offline metric height and environment channels from `nova world bake`; takes precedence over procedural size and relief. */
    maps?: WorldMaps;
    /** Macro landform: stock island, enclosed basin, open-ended valley along Z, or a coastline with sea on the -X side. Default island. */
    preset?: "island" | "basin" | "valley" | "coast";
    /** Side of the square terrain, meters, centered on the origin. Default 4096 (16 km^2). */
    size?: number;
    /** Random seed of the landscape. Default 1. */
    seed?: number;
    /** Multiplier of all heights. Default 1 (the highest peaks reach about 400 m). */
    heightScale?: number;
    /** Sea level offset: this much is subtracted from the heights, so more of the terrain is under water at `y = 0`. Default 0. */
    seaOffset?: number;
    /**
     * {@link Terrain} only: draws the terrain colour from one GPU virtual texture for the whole terrain (a power of two of 4 texels per meter, 16384 x 16384 for the
     * default 4 km) whose 128 x 128 pages the GPU generates when the screen needs them, instead of a CPU generated 128 x 128 texture per chunk: sharper close
     * up, no CPU cost, a fixed 64 MB page pool (`renderer.generatedVirtualTextures.settings.poolMB`). Default false. Baked maps use the CPU chunk material path.
     */
    virtualTexture?: boolean;
}

/**
 * The height of the terrain as a function of x and z: a heightmap of continents and mountains sampled at 4 m (computed once, bilinear) plus fine
 * detail noise (2 m to 0.25 m) evaluated on the fly.
 *
 * @example
 * const terrain = new TerrainHeight({ seed: 7, size: 2048 });
 * const y = terrain.heightAt(120, -40);   // metres above sea level
 */
export class TerrainHeight {
    readonly size: number;
    readonly seed: number;
    readonly maps: WorldMaps | undefined;
    readonly heightScale: number;
    private readonly preset: NonNullable<TerrainOptions["preset"]>;
    private readonly grid: Float32Array;
    private readonly res: number;
    private readonly cell: number;

    /** @internal The 4 m heightmap (`gridRes` x `gridRes` heights, `gridCell` meters apart from the corner (-size/2, -size/2)): the GPU terrain colour reads it. */
    get gridData(): Float32Array { return this.grid; }
    /** @internal */
    get gridRes(): number { return this.res; }
    /** @internal */
    get gridCell(): number { return this.cell; }

    constructor(options: TerrainOptions = {}) {
        this.maps = options.maps;
        this.size = this.maps?.size ?? options.size ?? 4096;
        this.seed = options.seed ?? 1;
        this.heightScale = options.heightScale ?? 1;
        this.preset = options.preset ?? "island";
        const sea = options.seaOffset ?? 0;
        this.cell = this.maps?.cellMeters ?? 4;
        this.res = this.maps?.resolution ?? Math.ceil(this.size / this.cell) + 1;
        this.grid = new Float32Array(this.res * this.res);
        const half = this.size / 2;
        for (let j = 0; j < this.res; j++) {
            for (let i = 0; i < this.res; i++) {
                const x = i * this.cell - half, z = j * this.cell - half;
                this.grid[j * this.res + i] = this.maps ? this.maps.at("height", i, j) : this.coarse(x, z) - sea;
            }
        }
    }

    private coarse(x: number, z: number): number {
        const s = this.seed * 101;
        if (this.preset !== "island") {
            const u = 2 * x / this.size, v = 2 * z / this.size;
            const bend = 0.27 * (fbm(v * 1.7, 53, 3, s) - 0.5);
            const relief = ridged(u * 4, v * 4, 5, s + 9);
            const floor = 8 + 12 * fbm(u * 6, v * 6, 3, s + 13);
            if (this.preset === "coast") {
                const inland = u - bend;
                const shelf = inland < 0 ? 55 * inland : 63 * inland + smoothstep(0.08, 0.75, inland) * (floor + relief * 85);
                return shelf * this.heightScale;
            }
            const across = this.preset === "basin" ? Math.hypot(u, v * 0.8) : Math.abs(u - bend);
            const walls = smoothstep(0.14, 0.9, across);
            return (floor + (75 + relief * 170) * walls) * this.heightScale;
        }
        const base = fbm(x * 0.00055, z * 0.00055, 5, s);
        const mask = smoothstep(0.48, 0.7, fbm(x * 0.0004 + 31, z * 0.0004 - 7, 3, s + 5));
        const ridge = ridged(x * 0.0011, z * 0.0011, 6, s + 9);
        const hills = fbm(x * 0.003, z * 0.003, 4, s + 13);
        let h = -45 + base * 190 + hills * 28 + mask * ridge * 360;
        // The edges of the world sink into the sea.
        const r = Math.hypot(x, z) / (this.size / 2);
        h -= smoothstep(0.55, 1.0, r) * 180;
        return h * this.heightScale;
    }

    /** Height of the terrain without the fine detail (bilinear heightmap), meters. */
    coarseHeight(x: number, z: number): number {
        const half = this.size / 2;
        const fx = Math.min(Math.max((x + half) / this.cell, 0), this.res - 1.001), fz = Math.min(Math.max((z + half) / this.cell, 0), this.res - 1.001);
        const ix = Math.floor(fx), iz = Math.floor(fz);
        const tx = fx - ix, tz = fz - iz;
        const g = this.grid, r = this.res;
        const a = g[iz * r + ix]!, b = g[iz * r + ix + 1]!, c = g[(iz + 1) * r + ix]!, d = g[(iz + 1) * r + ix + 1]!;
        return a + (b - a) * tx + (c - a) * tz + (a - b - c + d) * tx * tz;
    }

    /** Fine detail added to the heightmap; fades out at the sea level and in flat areas so beaches stay smooth. */
    detail(x: number, z: number): number {
        if (this.maps) return 0;
        const s = this.seed * 7;
        return ((valueNoise(x * 0.5, z * 0.5, s) - 0.5) * 1.2 + (valueNoise(x * 2, z * 2, s + 3) - 0.5) * 0.35 + (valueNoise(x * 6, z * 6, s + 5) - 0.5) * 0.08) * this.heightScale;
    }

    /** Height at a position, meters. */
    heightAt(x: number, z: number): number {
        return this.coarseHeight(x, z) + this.detail(x, z);
    }

    /** Unit surface normal at a position. */
    normalAt(x: number, z: number, step = 0.5): [number, number, number] {
        const dx = this.heightAt(x + step, z) - this.heightAt(x - step, z);
        const dz = this.heightAt(x, z + step) - this.heightAt(x, z - step);
        const nx = -dx / (2 * step), nz = -dz / (2 * step);
        const l = Math.hypot(nx, 1, nz);
        return [nx / l, 1 / l, nz / l];
    }
}

/** sRGB colors of the terrain layers. */
const SAND: [number, number, number] = [0.76, 0.69, 0.5];
const GRASS_A: [number, number, number] = [0.2, 0.3, 0.1];
const GRASS_B: [number, number, number] = [0.36, 0.44, 0.16];
const DIRT: [number, number, number] = [0.36, 0.28, 0.19];
const ROCK_A: [number, number, number] = [0.33, 0.31, 0.29];
const ROCK_B: [number, number, number] = [0.52, 0.49, 0.45];
const SNOW: [number, number, number] = [0.93, 0.94, 0.97];

const mix3 = (a: readonly number[], b: readonly number[], t: number): [number, number, number] => [a[0]! + (b[0]! - a[0]!) * t, a[1]! + (b[1]! - a[1]!) * t, a[2]! + (b[2]! - a[2]!) * t];

/**
 * The terrain layer blend (height, slope = 1 - normal.y, position): returns an sRGB color. Exported so vegetation can match the ground.
 *
 * @example
 * const rgb = terrainColor(terrain, x, z, terrain.heightAt(x, z), 1, 7);   // flat ground (normal.y = 1), sRGB 0..1
 */
export function terrainColor(height: HeightLike, x: number, z: number, h: number, ny: number, seed: number): [number, number, number] {
    const patch = fbm(x * 0.02, z * 0.02, 3, seed + 1);
    const fine = valueNoise(x * 0.9, z * 0.9, seed + 2);
    const slope = 1 - ny;
    let c = mix3(GRASS_A, GRASS_B, Math.min(1, Math.max(0, patch * 1.6 - 0.3 + (fine - 0.5) * 0.4)));
    const dirt = smoothstep(0.55, 0.75, fbm(x * 0.008 + 9, z * 0.008 + 4, 3, seed + 3)) * 0.8 + smoothstep(0.1, 0.25, slope) * 0.4;
    c = mix3(c, DIRT, Math.min(1, dirt));
    const rock = smoothstep(0.22, 0.4, slope + (patch - 0.5) * 0.1);
    c = mix3(c, mix3(ROCK_A, ROCK_B, valueNoise(x * 0.3, z * 0.3, seed + 4)), rock);
    if (height.maps) {
        const maps = height.maps;
        const wetness = maps.sample("wetness", x, z), exposure = maps.sample("sunHours", x, z) / 12;
        const moss = wetness * (1-exposure) * (1-rock) * (0.3 + patch * 0.5);
        const sand = smoothstep(0.04, 0.3, maps.sample("sediment", x, z)) * (1-wetness) * (1-rock);
        c = mix3(mix3(c, SAND, sand * 0.55), [0.22, 0.31, 0.12], moss);
        const bare = Math.max(maps.sample("road", x, z), maps.sample("building", x, z));
        c = mix3(c, DIRT, bare);
        const snow = smoothstep(2460, 2660, h - 120*exposure) * smoothstep(.6, .95, ny);
        return mix3([c[0] * (1-.27*wetness), c[1] * (1-.27*wetness), c[2] * (1-.24*wetness)], SNOW, snow);
    }
    const snow = smoothstep(240, 280, h + (patch - 0.5) * 60) * (1 - smoothstep(0.35, 0.6, slope));
    c = mix3(c, SNOW, snow);
    const sand = (1 - smoothstep(1.8, 4.5, h + (fine - 0.5) * 2)) * (1 - rock);
    c = mix3(c, SAND, sand);
    const wet = 1 - smoothstep(-0.5, 0.8, h);
    return mix3(c, [c[0] * 0.55, c[1] * 0.55, c[2] * 0.55], wet);
}

interface HeightLike { heightAt(x: number, z: number): number; readonly maps?: WorldMaps | undefined }

interface Chunk {
    key: string;
    level: number;
    ix: number;
    iz: number;
    mesh: Mesh;
    material: MeshStandardMaterial;
    textured: boolean;
    lastUsed: number;
    /** Albedo rows still to compute when texturing was cut short by the frame budget (see Terrain.texturize). */
    texData?: Uint8Array;
    texRow?: number;
}

const CELLS = 64;
const LEVELS = 7;
const BASE_SIZE = 32;

/**
 * The terrain object. Add it to the scene and call `update(camera)` once per frame (it builds the chunks the camera needs and hides the others).
 *
 * @example
 * const terrain = new Terrain({ size: 4096, seed: 3 });
 * scene.add(terrain);
 * onFrame(() => { terrain.update(camera); renderer.render(scene, camera); });
 */
export class Terrain extends Object3D {
    readonly height: TerrainHeight;
    /** Water height (m) for the island and coast presets. Basin and valley are dry by default. */
    readonly seaLevel?: number;
    /** A chunk is split into 4 finer ones while the camera is closer than `splitFactor` times its size. */
    splitFactor = 1.7;
    /** Chunks that get their albedo texture per frame (the geometry itself is built at once). */
    texturesPerFrame = 4;
    /**
     * Milliseconds per frame spent on albedo textures while only a few chunks wait for one (flying: a new chunk every few dozen frames). A chunk
     * is textured in row slices across frames, so a 128x128 chunk (about 6 ms) never lands in a single frame. With more than `textureBulk` chunks
     * waiting (start, teleport) the budget does not apply to the first chunk of a frame and the others only while it is not used up.
     */
    textureBudgetMs = 1.5;
    /** Number of waiting chunks above which textures are made in whole chunks (fast loading) instead of row slices (even frames). */
    textureBulk = 12;
    /** Normal map added by the detail normal tiling (meters per tile). */
    detailTile = 2.5;
    /** The albedo texture of a chunk this many texels per side for the finest chunks (coarser chunks use half). */
    textureSize = 128;
    /** Statistics of the last update. */
    readonly stats = { chunks: 0, visible: 0, triangles: 0, built: 0, textured: 0 };
    private readonly chunks = new Map<string, Chunk>();
    private readonly detailNormal: Texture;
    private frame = 0;
    private readonly seed: number;
    /** The GPU virtual texture of the terrain colour (null unless the terrain was made with `virtualTexture: true`): shared by every chunk, its uv are world positions. */
    readonly virtualTexture: VirtualTexture | null = null;
    /** Chunks built per frame while the view changes slowly: a split builds its 4 children over 2 frames and the parent stays visible until they all exist. */
    buildsPerFrame = 2;
    /** Number of missing chunks above which all of them are built in the same frame (loading a view). */
    buildBulk = 24;
    private prebuild: [number, number, number][] = [];
    /** Maximum number of chunks kept (hidden ones are freed least recently used first). */
    maxChunks = 600;
    private maxLevel: number;

    constructor(options: TerrainOptions = {}) {
        super();
        this.type = "Terrain";
        if (!options.maps && (!options.preset || options.preset === "island" || options.preset === "coast")) this.seaLevel = 0;
        this.height = new TerrainHeight(options);
        this.seed = this.height.seed;
        this.maxLevel = Math.max(0, Math.min(LEVELS - 1, Math.ceil(Math.log2(this.height.size / BASE_SIZE)) ));
        this.detailNormal = this.makeDetailNormal();
        if (options.virtualTexture && !options.maps) {
            let texels = 1024;
            while (texels < this.height.size * 4 && texels < 32768) texels *= 2;
            const generator = new TerrainPageGenerator(this.height, texels, this.seed).useColor((x, z) => {
                const h = this.height.heightAt(x, z);
                return terrainColor(this.height, x, z, h, this.height.normalAt(x, z, 4)[1], this.seed);
            });
            const paged = Math.log2(texels / 128) + 1;
            const vt = new VirtualTexture(null, 0, texels, texels, 1, paged, generator);   // sRGB, clamped at the edges
            vt.wrapS = vt.wrapT = "clamp";
            vt.name = "terrain colour";
            this.virtualTexture = vt;
        }
    }

    /** Height of the terrain at a position (same function the chunks are built from). */
    heightAt(x: number, z: number): number { return this.height.heightAt(x, z); }
    normalAt(x: number, z: number): [number, number, number] { return this.height.normalAt(x, z); }

    /** Approximate linear receiver tint for blending an opaque prop into terrain (coordinates in meters). */
    contactColorAt(x: number, z: number): Color {
        const rgb = terrainColor(this.height, x, z, this.heightAt(x, z), this.height.normalAt(x, z, 4)[1], this.seed);
        const linear = (v: number): number => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        return new Color(linear(rgb[0]), linear(rgb[1]), linear(rgb[2]));
    }

    private makeDetailNormal(): Texture {
        const n = 128;
        const data = new Uint8Array(n * n * 4);
        const h = new Float32Array(n * n);
        // Tileable value noise bumps (two octaves) turned into a normal map.
        const period = (x: number, z: number, f: number, seed: number): number => {
            const ix = Math.floor(x * f), iz = Math.floor(z * f);
            const fx = x * f - ix, fz = z * f - iz;
            const ux = fx * fx * (3 - 2 * fx), uz = fz * fz * (3 - 2 * fz);
            const w = (a: number): number => ((a % f) + f) % f;
            const a = hash2(w(ix), w(iz), seed), b = hash2(w(ix + 1), w(iz), seed), c = hash2(w(ix), w(iz + 1), seed), d = hash2(w(ix + 1), w(iz + 1), seed);
            return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
        };
        for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) h[y * n + x] = period(x / n, y / n, 8, 5) * 0.6 + period(x / n, y / n, 16, 9) * 0.3 + period(x / n, y / n, 32, 13) * 0.1;
        for (let y = 0; y < n; y++) {
            for (let x = 0; x < n; x++) {
                const dx = h[y * n + (x + 1) % n]! - h[y * n + (x + n - 1) % n]!;
                const dy = h[((y + 1) % n) * n + x]! - h[((y + n - 1) % n) * n + x]!;
                const nx = -dx * 3.5, ny = -dy * 3.5, nz = 1;
                const l = Math.hypot(nx, ny, nz);
                const o = (y * n + x) * 4;
                data[o] = Math.round((nx / l * 0.5 + 0.5) * 255);
                data[o + 1] = Math.round((ny / l * 0.5 + 0.5) * 255);
                data[o + 2] = Math.round((nz / l * 0.5 + 0.5) * 255);
                data[o + 3] = 255;
            }
        }
        const t = new DataTexture(data, n, n);
        t.colorSpace = "linear";
        return t;
    }

    private chunkBounds(level: number, ix: number, iz: number): [number, number, number, number] {
        const s = BASE_SIZE * 2 ** level;
        return [ix * s, iz * s, (ix + 1) * s, (iz + 1) * s];
    }

    /**
     * Selects the leaves of the quadtree for a camera position. With `builds` >= 0 a chunk is split only while the missing children fit in the
     * remaining count of chunk builds (the others keep showing the parent, which is still in the cache from when it was a leaf).
     */
    private select(cx: number, cy: number, cz: number, out: [number, number, number][], builds = -1): void {
        const half = this.height.size / 2;
        const top = this.maxLevel;
        const rootSize = BASE_SIZE * 2 ** top;
        const rootsPerSide = Math.max(1, Math.ceil(this.height.size / rootSize));
        const first = -Math.floor(rootsPerSide / 2);
        const visit = (level: number, ix: number, iz: number): void => {
            const [x0, z0, x1, z1] = this.chunkBounds(level, ix, iz);
            if (x1 <= -half || x0 >= half || z1 <= -half || z0 >= half) return;
            const s = x1 - x0;
            const dx = Math.max(x0 - cx, 0, cx - x1), dz = Math.max(z0 - cz, 0, cz - z1);
            const mid = this.height.coarseHeight(Math.min(Math.max((x0 + x1) / 2, -half), half), Math.min(Math.max((z0 + z1) / 2, -half), half));
            const dy = Math.abs(cy - mid) * 0.8;
            const dist = Math.hypot(dx, dz, dy);
            if (level > 0 && dist < s * this.splitFactor) {
                if (builds >= 0 && this.chunks.has(`${level}:${ix}:${iz}`)) {
                    const absent: [number, number, number][] = [];
                    for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) if (!this.chunks.has(`${level - 1}:${ix * 2 + i}:${iz * 2 + j}`)) absent.push([level - 1, ix * 2 + i, iz * 2 + j]);
                    const take = Math.min(builds, absent.length);
                    for (let k = 0; k < take; k++) this.prebuild.push(absent[k]!);
                    builds -= take;
                    if (take < absent.length) { out.push([level, ix, iz]); return; }   // the parent stays until all four children exist
                }
                for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) visit(level - 1, ix * 2 + i, iz * 2 + j);
            } else out.push([level, ix, iz]);
        };
        for (let j = 0; j < rootsPerSide; j++) for (let i = 0; i < rootsPerSide; i++) visit(top, first + i, first + j);
    }

    private build(level: number, ix: number, iz: number): Chunk {
        const [x0, z0, x1, z1] = this.chunkBounds(level, ix, iz);
        const s = x1 - x0;
        const cell = s / CELLS;
        const n = CELLS + 1;
        const useDetail = level <= 3;
        const hf = (x: number, z: number): number => (useDetail ? this.height.heightAt(x, z) : this.height.coarseHeight(x, z));
        const heights = new Float32Array(n * n);
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) heights[j * n + i] = hf(x0 + i * cell, z0 + j * cell);
        // Vertices: the grid plus a skirt ring (4 * n) hanging below the border.
        const skirt = Math.max(cell * 3, 0.8);
        const verts = n * n + 4 * n;
        const pos = new Float32Array(verts * 3), nor = new Float32Array(verts * 3), uv = new Float32Array(verts * 2);
        for (let j = 0; j < n; j++) {
            for (let i = 0; i < n; i++) {
                const v = j * n + i;
                const x = x0 + i * cell, z = z0 + j * cell;
                const h = heights[v]!;
                const hx = (heights[j * n + Math.min(i + 1, n - 1)]! - heights[j * n + Math.max(i - 1, 0)]!) / ((Math.min(i + 1, n - 1) - Math.max(i - 1, 0)) * cell);
                const hz = (heights[Math.min(j + 1, n - 1) * n + i]! - heights[Math.max(j - 1, 0) * n + i]!) / ((Math.min(j + 1, n - 1) - Math.max(j - 1, 0)) * cell);
                const l = Math.hypot(hx, 1, hz);
                pos[v * 3] = x; pos[v * 3 + 1] = h; pos[v * 3 + 2] = z;
                nor[v * 3] = -hx / l; nor[v * 3 + 1] = 1 / l; nor[v * 3 + 2] = -hz / l;
                if (this.virtualTexture) { uv[v * 2] = (x + this.height.size / 2) / this.height.size; uv[v * 2 + 1] = (z + this.height.size / 2) / this.height.size; }
                else { uv[v * 2] = i / CELLS; uv[v * 2 + 1] = j / CELLS; }
            }
        }
        const indices = new Uint32Array(CELLS * CELLS * 6 + 4 * (n - 1) * 6);
        let ni = 0;
        for (let j = 0; j < CELLS; j++) {
            for (let i = 0; i < CELLS; i++) {
                const a = j * n + i, b = a + 1, c = a + n, d = c + 1;
                indices[ni++] = a; indices[ni++] = c; indices[ni++] = b; indices[ni++] = b; indices[ni++] = c; indices[ni++] = d;
            }
        }
        // Skirts: for every border vertex a copy dropped by `skirt` with the same normal and uv.
        const border: number[][] = [[], [], [], []];
        for (let i = 0; i < n; i++) { border[0]!.push(i); border[1]!.push((n - 1) * n + i); border[2]!.push(i * n); border[3]!.push(i * n + n - 1); }
        let next = n * n;
        border.forEach((ring, side) => {
            const base = next;
            for (const v of ring) {
                pos[next * 3] = pos[v * 3]!; pos[next * 3 + 1] = pos[v * 3 + 1]! - skirt; pos[next * 3 + 2] = pos[v * 3 + 2]!;
                nor[next * 3] = nor[v * 3]!; nor[next * 3 + 1] = nor[v * 3 + 1]!; nor[next * 3 + 2] = nor[v * 3 + 2]!;
                uv[next * 2] = uv[v * 2]!; uv[next * 2 + 1] = uv[v * 2 + 1]!;
                next++;
            }
            for (let k = 0; k < ring.length - 1; k++) {
                const a = ring[k]!, b = ring[k + 1]!, c = base + k, d = base + k + 1;
                // Winding so that the skirt faces outward from the chunk (side 0: z min, 1: z max, 2: x min, 3: x max); the skirt is double sided anyway.
                if (side === 0 || side === 3) { indices[ni++] = a; indices[ni++] = b; indices[ni++] = c; indices[ni++] = b; indices[ni++] = d; indices[ni++] = c; }
                else { indices[ni++] = a; indices[ni++] = c; indices[ni++] = b; indices[ni++] = b; indices[ni++] = c; indices[ni++] = d; }
            }
        });
        const geometry = new BufferGeometry();
        geometry.setAttribute("position", new BufferAttribute(pos, 3));
        geometry.setAttribute("normal", new BufferAttribute(nor, 3));
        geometry.setAttribute("uv", new BufferAttribute(uv, 2));
        geometry.setIndex(new BufferAttribute(Uint16Array.from(indices), 1));   // 65 * 65 + 4 * 65 vertices: 16 bit indices
        const material = new MeshStandardMaterial({ color: 0x6a7a45, roughness: 0.95, metalness: 0 });
        material.detailNormalMap = this.detailNormal;
        material.detailNormalScale = level <= 2 ? 0.9 : 0.5;
        material.detailNormalTiling = this.virtualTexture ? Math.max(1, Math.round(this.height.size / this.detailTile)) : Math.max(1, Math.round(s / this.detailTile));
        if (this.virtualTexture) {
            material.map = this.virtualTexture;
            material.color.setRGB(1, 1, 1);
        }
        const mesh = new Mesh(geometry, material);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        this.add(mesh);
        const chunk: Chunk = { key: `${level}:${ix}:${iz}`, level, ix, iz, mesh, material, textured: this.virtualTexture !== null, lastUsed: this.frame };
        this.chunks.set(chunk.key, chunk);
        this.stats.built++;
        return chunk;
    }

    private texturize(chunk: Chunk, deadline = 0): boolean {
        const [x0, z0, x1] = this.chunkBounds(chunk.level, chunk.ix, chunk.iz);
        const s = x1 - x0;
        const res = chunk.level === 0 ? this.textureSize : chunk.level <= 2 ? Math.max(32, this.textureSize >> 1) : Math.max(32, this.textureSize >> 2);
        const data = chunk.texData ?? new Uint8Array(res * res * 4);
        const step = Math.min(s / res, 1);
        for (let j = chunk.texRow ?? 0; j < res; j++) {
            if (deadline > 0 && j > (chunk.texRow ?? 0) && performance.now() > deadline) { chunk.texData = data; chunk.texRow = j; return false; }
            for (let i = 0; i < res; i++) {
                const x = x0 + ((i + 0.5) / res) * s, z = z0 + ((j + 0.5) / res) * s;
                const hgt = chunk.level <= 3 ? this.height.heightAt(x, z) : this.height.coarseHeight(x, z);
                const nrm = chunk.level <= 3 ? this.height.normalAt(x, z, Math.max(step, 0.5)) : this.height.normalAt(x, z, 4);
                const c = terrainColor(this.height, x, z, hgt, nrm[1], this.seed);
                const o = (j * res + i) * 4;
                data[o] = Math.round(Math.min(1, c[0]) * 255);
                data[o + 1] = Math.round(Math.min(1, c[1]) * 255);
                data[o + 2] = Math.round(Math.min(1, c[2]) * 255);
                data[o + 3] = 255;
            }
        }
        const tex = new DataTexture(data, res, res);
        tex.colorSpace = "srgb";
        tex.wrapS = tex.wrapT = "clamp";
        chunk.material.map = tex;
        chunk.material.color.setRGB(1, 1, 1);
        chunk.material.needsUpdate = true;
        chunk.textured = true;
        chunk.texData = undefined;
        chunk.texRow = undefined;
        this.stats.textured++;
        return true;
    }

    /** Builds, textures and shows the chunks needed for the camera; hides and eventually frees the rest. Call it every frame. */
    update(camera: Camera): void {
        this.frame++;
        camera.updateWorldMatrix(true, false);
        const p = camera.position;
        let wanted: [number, number, number][] = [];
        this.select(p.x, p.y, p.z, wanted);
        // Flying: a few new chunks per frame are spread over frames (a split costs about 6 ms of building plus the BLASes) while the parents stay
        // visible; loading a view (start, teleport) builds everything at once.
        this.prebuild = [];
        let missing = 0;
        for (const [l, i, j] of wanted) if (!this.chunks.has(`${l}:${i}:${j}`)) missing++;
        if (missing > this.buildsPerFrame && missing <= this.buildBulk) { wanted = []; this.select(p.x, p.y, p.z, wanted, this.buildsPerFrame); }
        this.stats.built = 0;
        this.stats.textured = 0;
        const shown = new Set<string>();
        let triangles = 0;
        for (const [level, ix, iz] of wanted) {
            const key = `${level}:${ix}:${iz}`;
            const chunk = this.chunks.get(key) ?? this.build(level, ix, iz);
            chunk.lastUsed = this.frame;
            shown.add(key);
            triangles += CELLS * CELLS * 2;
        }
        for (const [l, i, j] of this.prebuild) if (!this.chunks.has(`${l}:${i}:${j}`)) this.build(l, i, j);   // children of a split that is spread over frames
        // Textures: nearest chunks first.
        let budget = this.texturesPerFrame;
        const start = performance.now();
        const pending = wanted.filter(([l, i, j]) => !this.chunks.get(`${l}:${i}:${j}`)!.textured).sort((a, b) => a[0] - b[0]);
        const bulk = pending.length > this.textureBulk;
        for (const [l, i, j] of pending) {
            if (budget-- <= 0 || (budget < this.texturesPerFrame - 1 && performance.now() - start > this.textureBudgetMs)) break;
            this.texturize(this.chunks.get(`${l}:${i}:${j}`)!, bulk ? 0 : start + this.textureBudgetMs);
        }
        let visible = 0;
        for (const [key, chunk] of this.chunks) {
            const on = shown.has(key);
            chunk.mesh.visible = on;
            if (on) visible++;
        }
        // Free the least recently used hidden chunks.
        if (this.chunks.size > this.maxChunks) {
            const hidden = [...this.chunks.values()].filter((c) => !shown.has(c.key)).sort((a, b) => a.lastUsed - b.lastUsed);
            for (const c of hidden) {
                if (this.chunks.size <= this.maxChunks) break;
                this.remove(c.mesh);
                c.mesh.geometry.dispose?.();
                this.chunks.delete(c.key);
            }
        }
        this.stats.chunks = this.chunks.size;
        this.stats.visible = visible;
        this.stats.triangles = triangles;
    }

    /** Whether every visible chunk has its texture (after the first frames; for tests and screenshots). */
    get ready(): boolean {
        for (const c of this.chunks.values()) if (c.mesh.visible && !c.textured) return false;
        return this.chunks.size > 0;
    }
}
